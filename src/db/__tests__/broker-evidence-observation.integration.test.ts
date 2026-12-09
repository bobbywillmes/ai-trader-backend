import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Client } from 'pg';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  acquireBrokerEvidence, inspectQuantityEvidence, interruptBrokerEvidenceAttempt, publishQuantityDiagnostic,
} from '../../services/broker-evidence-observation.service.js';
import { createDisposablePostgresDatabase, type DisposablePostgresDatabase } from './disposable-postgres.js';

const enabled = process.env.RUN_DATABASE_INTEGRITY_TESTS === '1' && process.env.DATABASE_URL;
const describeDatabase = enabled ? describe : describe.skip;
const query = { after: '2026-01-01T00:00:00Z', until: '2026-01-02T00:00:00Z', pageSize: 1 };

describeDatabase('B1 broker evidence, PostgreSQL', () => {
  let disposable: DisposablePostgresDatabase;
  let db: PrismaClient;

  beforeAll(async () => {
    disposable = await createDisposablePostgresDatabase(process.env.DATABASE_URL!, 'b1_observation');
    await disposable.migrate();
    await disposable.verify();
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: disposable.url }) });
  }, 120_000);

  afterAll(async () => {
    await db?.$disconnect();
    await disposable?.drop();
  });

  async function fixture() {
    const key = randomUUID();
    const user = await db.user.create({ data: { email: key + '@example.invalid', platformRole: 'SYSTEM_OWNER' } });
    const account = await db.tradingAccount.create({
      data: { accountHolderUserId: user.id, displayName: key, brokerAccountId: key },
    });
    const security = await db.security.create({ data: { symbol: key, name: key, assetType: 'STOCK' } });
    const position = await db.trackedPosition.create({ data: {
      broker: 'alpaca', symbol: security.symbol, securityId: security.id, side: 'long',
      tradingAccountId: account.id, openedAt: new Date(query.after), lastSyncedAt: new Date(query.until), qty: 10, avgEntryPrice: 20, currentPrice: 20,
      marketValue: 200, costBasis: 200, unrealizedPnL: 0, unrealizedPnLPct: 0, rawPositionJson: { qty: '10' },
    } });
    return { accountId: account.id, positionId: position.id, symbol: security.symbol };
  }

  function fill(symbol: string, qty = '10') {
    return { id: 'opaque-id', activity_type: 'FILL', order_id: 'manual-order', side: 'buy',
      symbol, qty, transaction_time: '2026-01-01T12:00:00Z' };
  }

  function scan(accountId: number, responses: unknown[], maxPages = responses.length, predecessorId?: string) {
    let index = 0;
    return acquireBrokerEvidence(db, { async readPage() {
      const response = responses[index++];
      if (response instanceof Error) throw response;
      return response;
    } }, { accountId, query, maxPages, ...(predecessorId && { predecessorId }) });
  }

  it('requires the terminal continuation and preserves failed attempts across restart', async () => {
    const f = await fixture();
    const first = await scan(f.accountId, [[fill(f.symbol)]]);
    expect(first.outcome).toBe('PAGE_CAP');
    const interrupted = await scan(f.accountId, [[fill(f.symbol)], new Error('disconnected')], 2, first.attemptId);
    expect(interrupted.outcome).toBe('PROVIDER_ERROR');
    const finished = await scan(f.accountId, [[fill(f.symbol)], []], 2, interrupted.attemptId);
    expect(finished.outcome).toBe('TRAVERSAL_EXHAUSTED');
    const result = await inspectQuantityEvidence(db, { ...f, attemptId: finished.attemptId });
    expect(result?.acquisition?.pages.map(page => page.requested)).toEqual([null, 'opaque-id']);
    expect(await db.brokerEvidenceFact.count({ where: { accountId: f.accountId } })).toBe(1);
    await expect(db.brokerEvidencePage.create({ data: {
      attemptId: finished.attemptId, sequence: 3, responseHash: 'invalid', factIds: [],
      requestedAt: new Date(), receivedAt: new Date(),
    } })).rejects.toThrow(/acquisition is terminal/);
  });

  it('seals an interrupted attempt before retry without admitting a late page', async () => {
    const f = await fixture();
    const { owned } = await openingOrder(f);
    const entry = { ...fill(f.symbol), order_id: owned.brokerOrderId, cum_qty: '10' };
    let requestArrived!: () => void;
    let releaseResponse!: (value: unknown) => void;
    const requested = new Promise<void>(resolve => { requestArrived = resolve; });
    const response = new Promise<unknown>(resolve => { releaseResponse = resolve; });
    const running = acquireBrokerEvidence(db, { async readPage(input) {
      if (!input.pageToken) return [entry];
      requestArrived();
      return response;
    } }, { accountId: f.accountId, query, maxPages: 2 }).catch((error: unknown) => error);
    await requested;
    const attempt = await db.brokerEvidenceAttempt.findFirstOrThrow({ where: { accountId: f.accountId } });
    try {
      expect((await interruptBrokerEvidenceAttempt(db, { accountId: f.accountId, attemptId: attempt.id })).outcome)
        .toBe('INTERRUPTED');
    } finally {
      releaseResponse([]);
    }
    expect(await running).toBeInstanceOf(Error);
    expect(await db.brokerEvidencePage.count({ where: { attemptId: attempt.id } })).toBe(1);
    const inspected = (await inspectQuantityEvidence(db, f))!;
    expect(await publishQuantityDiagnostic(db, { ...f, attemptId: attempt.id,
      expectedGeneration: inspected.generation, expectedVersion: 0n, expectedSample: inspected.position.sample }))
      .toMatchObject({ state: 'UNVERIFIED', reason: 'INCOMPLETE_ACQUISITION',
        evidence: { outcome: 'INTERRUPTED', incomplete: true, mismatch: false } });
    expect((await scan(f.accountId, [[entry], []], 2, attempt.id)).outcome).toBe('TRAVERSAL_EXHAUSTED');
  });

  it('preserves contradictions, stalls and disappearance as evidence', async () => {
    const f = await fixture();
    const first = await scan(f.accountId, [[fill(f.symbol)], []]);
    const stalled = await scan(f.accountId, [[fill(f.symbol)], [fill(f.symbol, '15')]]);
    expect(stalled.outcome).toBe('CURSOR_STALLED');
    expect(await db.brokerEvidenceFact.count({ where: { accountId: f.accountId } })).toBe(2);
    const missing = await scan(f.accountId, [[]], 1, first.attemptId);
    expect(missing.outcome).toBe('TRAVERSAL_EXHAUSTED');
    const event = await db.brokerEvidenceGeneration.findFirstOrThrow({ where: { accountId: f.accountId }, orderBy: { version: 'desc' } });
    expect(event.reason).toBe('ACTIVITY_DISAPPEARED');
    expect((await scan(f.accountId, [{ error: 'not an array' }])).outcome).toBe('MALFORMED');
  });

  it('publishes unverified observations, rejects stale samples and excludes execution authority', async () => {
    const f = await fixture();
    // The fake broker omits any independent activity. Exhaustion cannot certify it.
    const acquired = await scan(f.accountId, [[]]);
    const inspected = (await inspectQuantityEvidence(db, f))!;
    const input = { ...f, attemptId: acquired.attemptId, expectedGeneration: inspected.generation,
      expectedSample: inspected.position.sample, expectedVersion: 0n };
    const observation = await publishQuantityDiagnostic(db, input);
    expect(observation.state).toBe('UNVERIFIED');
    expect((await inspectQuantityEvidence(db, { ...f, maxObservationAgeMs: 60000 }))?.limitations)
      .toEqual({ brokerHistoryComplete: false, verifiedOwnership: false, executionAuthority: false });
    await expect(publishQuantityDiagnostic(db, input)).rejects.toThrow('Stale quantity diagnostic version');
    await db.trackedPosition.update({ where: { id: f.positionId }, data: { qty: 15 } });
    expect((await inspectQuantityEvidence(db, { ...f, maxObservationAgeMs: 60000 }))?.stale).toBe(true);
    await expect(publishQuantityDiagnostic(db, { ...input, expectedVersion: 1n })).rejects.toThrow('Stale position observation');
    await expect(db.$executeRaw`UPDATE "PositionQuantityObservation" SET reason = 'rewrite' WHERE "positionId" = ${f.positionId}`)
      .rejects.toThrow(/append-only/);
    await expect(db.$executeRaw`INSERT INTO "PositionQuantityObservation"
      ("attemptId","positionId",version,generation,state,reason,sample,evidence)
      VALUES (${acquired.attemptId}::uuid,${f.positionId},2,0,'VERIFIED','invalid','{}','{}')`)
      .rejects.toThrow(/VERIFIED/);
  });

  it('serializes concurrent publication and accepts only the expected generation', async () => {
    const f = await fixture();
    const acquired = await scan(f.accountId, [[]]);
    const initial = (await inspectQuantityEvidence(db, f))!;
    const input = { ...f, attemptId: acquired.attemptId, expectedGeneration: 0n,
      expectedSample: initial.position.sample, expectedVersion: 0n };
    const outcomes = await Promise.allSettled([
      publishQuantityDiagnostic(db, input), publishQuantityDiagnostic(db, input),
    ]);
    expect(outcomes.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    await scan(f.accountId, [[fill(f.symbol)], []]);
    await expect(publishQuantityDiagnostic(db, { ...input, expectedVersion: 1n }))
      .rejects.toThrow('Stale quantity diagnostic version');
    expect((await inspectQuantityEvidence(db, { ...f, maxObservationAgeMs: 60_000 }))?.stale).toBe(true);
  });

  it('allows restricted acquisition inserts while rejecting rewrites and truncation', async () => {
    const f = await fixture();
    const role = 'b1_' + randomUUID().replaceAll('-', '');
    await db.$executeRawUnsafe('CREATE ROLE ' + role + ' NOLOGIN');
    try {
      for (const table of ['BrokerEvidenceAttempt', 'BrokerEvidencePage', 'BrokerEvidencePageFact', 'BrokerEvidenceTerminal']) {
        await db.$executeRawUnsafe('GRANT SELECT, INSERT, UPDATE, DELETE ON "' + table + '" TO ' + role);
      }
      await db.$executeRawUnsafe('GRANT SELECT, UPDATE ON "TradingAccount" TO ' + role);
      await db.$executeRawUnsafe('GRANT SELECT ON "BrokerEvidenceFact" TO ' + role);
      const attemptId = randomUUID();
      await db.$transaction(async tx => {
        await tx.$executeRawUnsafe('SET LOCAL ROLE ' + role);
        await tx.brokerEvidenceAttempt.create({ data: {
          id: attemptId, accountId: f.accountId, brokerAccountId: f.symbol, environment: 'PAPER',
          namespace: 'ALPACA_TRADING', query: { ...query, endpoint: '/v2/account/activities', contract: 1, direction: 'asc' },
        } });
        await tx.brokerEvidencePage.create({ data: {
          attemptId, sequence: 1, responseHash: '0'.repeat(64), factIds: [], requestedAt: new Date(), receivedAt: new Date(),
        } });
        await tx.brokerEvidenceTerminal.create({ data: { attemptId, outcome: 'TRAVERSAL_EXHAUSTED' } });
      });
      const current = (await inspectQuantityEvidence(db, f))!;
      await publishQuantityDiagnostic(db, { ...f, attemptId, expectedGeneration: current.generation,
        expectedSample: current.position.sample, expectedVersion: 0n });
      await db.$executeRawUnsafe('GRANT SELECT ON ALL TABLES IN SCHEMA public TO ' + role);
      await db.$executeRawUnsafe('GRANT UPDATE ON "Security", "TrackedPosition", "OrderIntent", '
        + '"EntryExposureClaim", "BrokerOrder" TO ' + role);
      await db.$executeRawUnsafe('GRANT INSERT ON "PositionQuantityObservation" TO ' + role);
      for (const candidate of [
        { state: 'UNVERIFIED', reason: 'PROVIDER_COMPLETENESS_UNPROVEN', evidence: {} },
        { state: 'UNVERIFIED', reason: 'DERIVE', evidence: { providerCompleteness: 'PROVEN' } },
        { state: 'HELD', reason: 'DERIVE', evidence: {} },
      ]) {
        await expect(db.$transaction(async tx => {
          await tx.$executeRawUnsafe('SET LOCAL ROLE ' + role);
          await tx.$executeRaw`INSERT INTO "PositionQuantityObservation"
            ("attemptId","positionId",version,generation,state,reason,sample,evidence)
            VALUES (${attemptId}::uuid,${f.positionId},2,${current.generation},
              ${candidate.state}::"QuantityDiagnosticState",${candidate.reason},
              ${current.position.sample}::jsonb,${candidate.evidence}::jsonb)`;
        })).rejects.toThrow(/classification is database derived/);
      }
      expect(await db.positionQuantityObservation.count({ where: { positionId: f.positionId } })).toBe(1);
      for (const [statement, error] of [
        ['DELETE FROM "BrokerEvidenceAttempt"', /append-only/],
        ['TRUNCATE "BrokerEvidencePage"', /permission denied/],
        ['ALTER TABLE "BrokerEvidenceAttempt" DISABLE TRIGGER ALL', /owner/],
      ] as const) {
        await expect(db.$transaction(async tx => {
          await tx.$executeRawUnsafe('SET LOCAL ROLE ' + role);
          await tx.$executeRawUnsafe(statement);
        })).rejects.toThrow(error);
      }
    } finally {
      await db.$executeRawUnsafe('DROP OWNED BY ' + role);
      await db.$executeRawUnsafe('DROP ROLE ' + role);
    }
  });

  async function openingOrder(f: Awaited<ReturnType<typeof fixture>>) {
    const position = await db.trackedPosition.findUniqueOrThrow({ where: { id: f.positionId } });
    const clientOrderId = randomUUID();
    const intent = await db.orderIntent.create({ data: {
      source: 'b1_evidence_fixture', symbol: f.symbol, side: 'buy', orderType: 'limit', timeInForce: 'gtc',
      qty: 10, status: 'filled', clientOrderId, rawRequestJson: {}, createdAt: new Date('2025-12-29T00:00:00Z'),
      tradingAccountId: f.accountId, trackedPositionId: f.positionId,
    } });
    await db.entryExposureClaim.create({ data: {
      tradingAccountId: f.accountId, securityId: position.securityId, ownerKey: randomUUID(),
      trackedPositionId: f.positionId, orderIntentId: intent.id, status: 'POSITION_OPEN',
    } });
    const owned = await db.brokerOrder.create({ data: {
      orderIntentId: intent.id, broker: 'alpaca', brokerOrderId: 'owned-gtc', clientOrderId,
      symbol: f.symbol, side: 'buy', status: 'filled', rawBrokerJson: { filled_qty: '10' },
      securityId: position.securityId, tradingAccountId: f.accountId, trackedPositionId: f.positionId,
    } });
    return { position, intent, owned };
  }

  it('requires exact v4 evidence and excludes a rejected page from a different traversal', async () => {
    const f = await fixture();
    const { position, owned } = await openingOrder(f);
    const account = await db.tradingAccount.findUniqueOrThrow({ where: { id: f.accountId } });
    const entry = { ...fill(f.symbol), order_id: owned.brokerOrderId, cum_qty: '10' };
    const predecessor = await scan(f.accountId, [[entry], []]);
    const terminal = await scan(f.accountId, [[entry], []], 2, predecessor.attemptId);
    const current = (await inspectQuantityEvidence(db, f))!;
    const observation = await publishQuantityDiagnostic(db, {
      ...f, attemptId: terminal.attemptId, expectedGeneration: current.generation,
      expectedVersion: 0n, expectedSample: current.position.sample,
    });
    const eligibility = async (version: bigint, cutoff: Date) => {
      const [result] = await db.$queryRaw<Array<{ eligible: boolean }>>`
        SELECT public.b2_b1_episode_eligible(${f.accountId}::integer, ${f.positionId}::integer,
          ${position.securityId}::integer, ${position.openedAt}::timestamptz AT TIME ZONE 'UTC',
          ${account.brokerAccountId}, 'ALPACA_TRADING', ${version}, ${terminal.attemptId}::uuid,
          ${current.generation}, ${cutoff}::timestamptz, 1000) AS eligible`;
      return result?.eligible;
    };
    expect(await eligibility(observation.version, observation.observedAt)).toBe(true);
    expect(await eligibility(observation.version + 1n, observation.observedAt)).toBe(false);
    expect(await eligibility(observation.version, new Date(observation.observedAt.getTime() + 1000))).toBe(false);

    const unrelated = { ...fill('UNRELATED'), id: 'unrelated-fill', order_id: 'unrelated-order' };
    const rejected = await acquireBrokerEvidence(db, { async readPage() { return [unrelated]; } }, {
      accountId: f.accountId, query: { ...query, orderId: unrelated.order_id }, maxPages: 2,
    });
    expect(rejected.outcome).toBe('CURSOR_STALLED');
    expect(await db.brokerEvidencePage.count({ where: { attemptId: rejected.attemptId, rejected: true } })).toBe(1);
    const [result] = await db.$queryRaw<Array<{ contradiction: boolean }>>`
      SELECT public.b2_b1_account_contradiction(${f.accountId}::integer, ${account.brokerAccountId},
        'ALPACA_TRADING', ${current.generation}) AS contradiction`;
    expect(result?.contradiction).toBe(true);
    expect(await eligibility(observation.version, observation.observedAt)).toBe(false);
  });

  it.each((['cap', 'error', 'filtered', 'overlap'] as const).flatMap(variant =>
    (['PROVIDER_CREATED_AT', 'CONTAINED_SOURCE_QUERY'] as const).flatMap(basis =>
      (['source', 'comparison'] as const).map(startsFirst => ({ variant, basis, startsFirst })),
    ),
  ))('compares durable $variant fills using $basis with $startsFirst started first', async ({ variant, basis, startsFirst }) => {
    const f = await fixture();
    const { owned } = await openingOrder(f);
    const predecessor = await scan(f.accountId, [[]]);
    const entry = { ...fill(f.symbol), id: 'x1', order_id: owned.brokerOrderId, cum_qty: '10',
      ...(basis === 'PROVIDER_CREATED_AT' && { created_at: '2026-01-01T13:00:00Z' }) };
    let continuation!: () => void;
    let resume!: () => void;
    const waiting = new Promise<void>(resolve => { continuation = resolve; });
    const resumed = new Promise<void>(resolve => { resume = resolve; });
    let comparisonWaiting!: () => void;
    let allowComparison!: () => void;
    const comparisonStarted = new Promise<void>(resolve => { comparisonWaiting = resolve; });
    const comparisonReleased = new Promise<void>(resolve => { allowComparison = resolve; });
    const comparison = startsFirst === 'comparison' ? acquireBrokerEvidence(db, { async readPage() {
      comparisonWaiting();
      await comparisonReleased;
      return [];
    } }, { accountId: f.accountId, query, maxPages: 1, predecessorId: predecessor.attemptId }) : null;
    if (comparison) await comparisonStarted;
    const source = acquireBrokerEvidence(db, { async readPage(input) {
      if (!input.pageToken) return [entry];
      if (variant === 'error') throw new Error('fixture provider error');
      if (variant === 'overlap') {
        continuation();
        await resumed;
      }
      return [];
    } }, { accountId: f.accountId, maxPages: variant === 'cap' ? 1 : 2,
      query: variant === 'filtered' ? { ...query, orderId: owned.brokerOrderId } : query });
    let terminal;
    try {
      if (variant === 'overlap') await waiting;
      else await source;
      allowComparison();
      terminal = comparison ? await comparison : await scan(f.accountId, [[]], 1, predecessor.attemptId);
    } finally {
      allowComparison();
      resume();
      await Promise.all([source, comparison]);
    }
    const inspected = (await inspectQuantityEvidence(db, f))!;
    const observation = await publishQuantityDiagnostic(db, { ...f, attemptId: terminal.attemptId,
      expectedGeneration: inspected.generation, expectedSample: inspected.position.sample, expectedVersion: 0n });
    const events = await db.brokerEvidenceGeneration.findMany({
      where: { accountId: f.accountId }, orderBy: { version: 'asc' },
    });
    const snapshot = await inspectQuantityEvidence(db, f);
    expect(events.at(-1)).toMatchObject({ attemptId: terminal.attemptId, reason: 'ACTIVITY_DISAPPEARED',
      evidence: { disappeared: ['x1'], factVersions: [{ activityId: 'x1', coverageBasis: basis, sourceAttemptIds: [(await source).attemptId] }] } });
    expect(observation).toMatchObject({ state: 'HELD', evidence: { conflict: true, disappearance: true } });
    expect(snapshot?.outstandingConflict).toBe(true);
    const failed = await scan(f.accountId, [new Error('fixture provider error')]);
    const updated = (await inspectQuantityEvidence(db, f))!;
    expect(await publishQuantityDiagnostic(db, { ...f, attemptId: failed.attemptId,
      expectedGeneration: updated.generation, expectedSample: updated.position.sample, expectedVersion: 1n }))
      .toMatchObject({ state: 'HELD', evidence: { incomplete: true, mismatch: false, disappearance: true } });
  });

  it('keeps an absent opening BUY unverified without independent fill evidence', async () => {
    const f = await fixture();
    await openingOrder(f);
    const incomplete = await scan(f.accountId, [new Error('unavailable')]);
    let current = (await inspectQuantityEvidence(db, f))!;
    const first = await publishQuantityDiagnostic(db, { ...f, attemptId: incomplete.attemptId,
      expectedGeneration: current.generation, expectedSample: current.position.sample, expectedVersion: 0n });
    expect(first).toMatchObject({ state: 'UNVERIFIED', reason: 'INCOMPLETE_ACQUISITION',
      evidence: { expectedOpeningBuy: true, openingBuyObserved: false, disappearance: false } });
    const complete = await scan(f.accountId, [[]]);
    current = (await inspectQuantityEvidence(db, f))!;
    const result = await publishQuantityDiagnostic(db, { ...f, attemptId: complete.attemptId,
      expectedGeneration: current.generation, expectedSample: current.position.sample, expectedVersion: 1n });
    expect(result).toMatchObject({ state: 'UNVERIFIED', reason: 'OPENING_ENTRY_EVIDENCE_UNESTABLISHED', attributable: null,
        evidence: { expectedOpeningBuy: true, openingBuyObserved: false, predecessorCompared: false,
          incomplete: true, mismatch: false, disappearance: false } });

    const unknown = await fixture();
    const unknownPredecessor = await scan(unknown.accountId, [[]]);
    const unknownScan = await scan(unknown.accountId, [[]], 1, unknownPredecessor.attemptId);
    current = (await inspectQuantityEvidence(db, unknown))!;
    expect(await publishQuantityDiagnostic(db, { ...unknown, attemptId: unknownScan.attemptId,
      expectedGeneration: current.generation, expectedSample: current.position.sample, expectedVersion: 0n }))
      .toMatchObject({ state: 'UNVERIFIED', reason: 'OPENING_ENTRY_EVIDENCE_UNESTABLISHED',
        evidence: { expectedOpeningBuy: false, openingBuyObserved: false } });
  });

  it('does not infer coverage from local openedAt after the broker fill', async () => {
    const f = await fixture();
    const { owned } = await openingOrder(f);
    const lateQuery = { ...query, after: '2026-01-01T16:00:00Z' };
    await db.trackedPosition.update({ where: { id: f.positionId }, data: { openedAt: new Date('2026-01-01T18:00:00Z') } });
    await scan(f.accountId, [[{ ...fill(f.symbol), order_id: owned.brokerOrderId, cum_qty: '10',
      created_at: '2026-01-01T13:00:00Z' }]], 1);
    const empty = (predecessorId?: string) => acquireBrokerEvidence(db, { async readPage() { return []; } },
      { accountId: f.accountId, query: lateQuery, maxPages: 1, ...(predecessorId && { predecessorId }) });
    const predecessor = await empty();
    const terminal = await empty(predecessor.attemptId);
    const current = (await inspectQuantityEvidence(db, f))!;
    const result = await publishQuantityDiagnostic(db, { ...f, attemptId: terminal.attemptId,
      expectedGeneration: current.generation, expectedSample: current.position.sample, expectedVersion: 0n });
    expect(result).toMatchObject({ state: 'UNVERIFIED', reason: 'OPENING_ENTRY_COVERAGE_UNESTABLISHED',
      evidence: { predecessorCompared: true, traversalComplete: true, coveringScanComplete: false,
        incomplete: true, knownAttributableOmission: true, mismatch: false, disappearance: false } });
  });

  it.each(['mismatch', 'missing-aggregate', 'missing-creation', 'cumulative-gap', 'unconfirmed'] as const)(
    'derives the corroborated opening ledger for %s', async variant => {
      const f = await fixture();
      const { owned } = await openingOrder(f);
      const entry = { ...fill(f.symbol, variant === 'cumulative-gap' ? '6' : '10'),
        order_id: owned.brokerOrderId, cum_qty: '10',
        ...(!['missing-creation', 'unconfirmed'].includes(variant) && { created_at: '2026-01-01T13:00:00Z' }) };
      if (variant === 'mismatch' || variant === 'missing-aggregate') {
        await db.trackedPosition.update({ where: { id: f.positionId }, data: {
          rawPositionJson: variant === 'mismatch' ? { qty: '9' } : {},
        } });
      }
      const predecessor = await scan(f.accountId, variant === 'unconfirmed' ? [[]] : [[entry], []]);
      const terminal = await scan(f.accountId, [[entry], []], 2, predecessor.attemptId);
      const current = (await inspectQuantityEvidence(db, f))!;
      const observe = (expectedVersion: bigint) => publishQuantityDiagnostic(db, { ...f, attemptId: terminal.attemptId,
        expectedGeneration: current.generation, expectedSample: current.position.sample, expectedVersion });
      const incomplete = variant === 'cumulative-gap' || variant === 'unconfirmed';
      const mismatch = variant === 'mismatch';
      const first = await observe(0n);
      expect(first).toMatchObject({ contractVersion: 4, state: mismatch ? 'HELD' : 'UNVERIFIED',
        reason: mismatch ? 'OBSERVED_QUANTITY_MISMATCH' : {
          'missing-aggregate': 'BROKER_AGGREGATE_UNAVAILABLE',
          'missing-creation': 'PROVIDER_COMPLETENESS_UNPROVEN',
          'cumulative-gap': 'OPENING_ENTRY_COVERAGE_UNESTABLISHED',
          unconfirmed: 'OPENING_ENTRY_COVERAGE_UNESTABLISHED',
        }[variant],
        evidence: { openingBuyObserved: true, openingFillCoverage: !incomplete, incomplete, mismatch,
          conflict: false, providerCompleteness: 'UNPROVEN' } });
      expect(first.attributable?.toString() ?? null).toBe(incomplete ? null : '10');
      expect(await observe(1n)).toMatchObject({ state: first.state, reason: first.reason, version: 2n });
    },
  );

  it('compares creation time, type and persisted broker identity independently of execution time', async () => {
    const f = await fixture();
    const unrelated = await fixture();
    const acquire = (scope: typeof query & { activityTypes?: string[] }, rows: unknown[]) =>
      acquireBrokerEvidence(db, { async readPage({ pageToken }) { return pageToken ? [] : rows; } },
        { accountId: f.accountId, query: scope, maxPages: 1 });
    const sourceQuery = { ...query, after: '2025-12-30T00:00:00Z', until: '2026-01-04T00:00:00Z' };
    await acquire(sourceQuery, [{ ...fill(f.symbol), id: 'outside', created_at: '2026-01-03T12:00:00Z' }]);
    await acquire(sourceQuery, [{ ...fill(f.symbol), id: 'unknown-creation' }]);
    await acquire(sourceQuery, [{ id: 'dividend', activity_type: 'DIV', created_at: '2026-01-01T13:00:00Z' }]);
    await acquire(sourceQuery, [{ ...fill(f.symbol), id: 'inside', created_at: '2026-01-01T13:00:00Z',
      transaction_time: '2025-12-31T13:00:00Z' }]);
    await scan(unrelated.accountId, [[{ ...fill(f.symbol), id: 'other-account', created_at: '2026-01-01T13:00:00Z' }]]);
    await db.tradingAccount.update({ where: { id: f.accountId }, data: { brokerAccountId: 'old-' + f.symbol } });
    await acquire(sourceQuery, [{ ...fill(f.symbol), id: 'old-broker', created_at: '2026-01-01T13:00:00Z' }]);
    await db.tradingAccount.update({ where: { id: f.accountId }, data: { brokerAccountId: f.symbol, environment: 'LIVE' } });
    await acquire(sourceQuery, [{ ...fill(f.symbol), id: 'live', created_at: '2026-01-01T13:00:00Z' }]);
    await db.tradingAccount.update({ where: { id: f.accountId }, data: { environment: 'PAPER' } });
    const typeQuery = { ...query, activityTypes: ['FILL'] };
    const first = await acquire(typeQuery, []);
    const second = await acquire(typeQuery, []);
    const events = await db.brokerEvidenceGeneration.findMany({
      where: { accountId: f.accountId, reason: 'ACTIVITY_DISAPPEARED' }, orderBy: { version: 'asc' },
    });
    expect(events.map(event => [event.attemptId, event.evidence])).toEqual([first, second].map(attempt => [
      attempt.attemptId, expect.objectContaining({ disappeared: ['inside'] }),
    ]));
  });

  it('canonicalizes predecessor bounds and activity-type sets while rejecting scope changes', async () => {
    const f = await fixture();
    const provider = { async readPage() { return []; } };
    const first = await acquireBrokerEvidence(db, provider, { accountId: f.accountId, maxPages: 1,
      query: { ...query, activityTypes: ['FILL', 'DIV'] } });
    const input = { accountId: f.accountId, maxPages: 1, predecessorId: first.attemptId,
      query: { ...query, after: '2025-12-31T19:00:00-05:00', until: '2026-01-02T00:00:00.000Z',
        activityTypes: ['DIV', 'FILL', 'DIV'] } };
    expect((await acquireBrokerEvidence(db, provider, input)).outcome).toBe('TRAVERSAL_EXHAUSTED');
    for (const changed of [{ until: '2026-01-02T00:00:00.000000001Z' }, { activityTypes: ['FILL'] },
      { orderId: 'owned-gtc' }, { pageSize: 2 }]) {
      await expect(acquireBrokerEvidence(db, provider, { ...input, query: { ...input.query, ...changed } }))
        .rejects.toThrow(/Invalid B1 predecessor/);
    }
  });

  it('commits disappearance with its terminal and rejects a forged benign publication', async () => {
    const f = await fixture();
    await openingOrder(f);
    const prior = await scan(f.accountId, [[]]);
    await scan(f.accountId, [[{ ...fill(f.symbol), order_id: 'owned-gtc' }]]);
    const compared = await db.brokerEvidenceAttempt.create({ data: { id: randomUUID(), accountId: f.accountId,
      brokerAccountId: f.symbol, environment: 'PAPER', namespace: 'ALPACA_TRADING', predecessorId: prior.attemptId,
      query: { ...query, endpoint: '/v2/account/activities', direction: 'asc', contract: 1 } } });
    await db.brokerEvidencePage.create({ data: { attemptId: compared.id, sequence: 1,
      responseHash: '0'.repeat(64), factIds: [], requestedAt: new Date(), receivedAt: new Date() } });
    const data = { attemptId: compared.id, outcome: 'TRAVERSAL_EXHAUSTED' } as const;
    const current = (await inspectQuantityEvidence(db, f))!;
    await expect(db.$transaction(async tx => {
      await tx.brokerEvidenceTerminal.create({ data });
      expect(await tx.brokerEvidenceGeneration.count({ where: { attemptId: compared.id } })).toBe(1);
      throw new Error('fixture rollback');
    })).rejects.toThrow('fixture rollback');
    expect(await db.brokerEvidenceTerminal.findUnique({ where: { attemptId: compared.id } })).toBeNull();
    expect(await db.brokerEvidenceGeneration.count({ where: { attemptId: compared.id } })).toBe(0);
    expect((await inspectQuantityEvidence(db, f))?.generation).toBe(current.generation);
    await db.brokerEvidenceTerminal.create({ data });
    await expect(publishQuantityDiagnostic(db, { ...f, attemptId: compared.id,
      expectedGeneration: current.generation, expectedSample: current.position.sample, expectedVersion: 0n }))
      .rejects.toThrow(/Stale quantity diagnostic version/);
    await publishQuantityDiagnostic(db, { ...f, attemptId: compared.id,
      expectedGeneration: current.generation + 1n, expectedSample: current.position.sample, expectedVersion: 0n });
    await expect(db.$executeRaw`INSERT INTO "PositionQuantityObservation"
      ("attemptId","positionId",version,generation,state,reason,sample,evidence)
      VALUES (${compared.id}::uuid,${f.positionId},2,${current.generation + 1n},
        'UNVERIFIED','PROVIDER_COMPLETENESS_UNPROVEN',${current.position.sample}::jsonb,'{"conflict":false}')`)
      .rejects.toThrow(/classification is database derived/);
  });

  it('fences a fact that waits behind the earlier empty comparison without backdating disappearance', async () => {
    const f = await fixture();
    const initial = await scan(f.accountId, [[]]);
    const current = (await inspectQuantityEvidence(db, f))!;
    await publishQuantityDiagnostic(db, { ...f, attemptId: initial.attemptId, expectedGeneration: current.generation,
      expectedSample: current.position.sample, expectedVersion: 0n });
    const createAttempt = () => db.brokerEvidenceAttempt.create({ data: { id: randomUUID(), accountId: f.accountId,
      brokerAccountId: f.symbol, environment: 'PAPER', namespace: 'ALPACA_TRADING',
      query: { ...query, endpoint: '/v2/account/activities', direction: 'asc', contract: 1 } } });
    const late = await createAttempt();
    const comparison = await createAttempt();
    await db.brokerEvidencePage.create({ data: { attemptId: comparison.id, sequence: 1,
      responseHash: '0'.repeat(64), factIds: [], requestedAt: new Date(), receivedAt: new Date() } });
    const comparer = new Client({ connectionString: disposable.url });
    const writer = new Client({ connectionString: disposable.url });
    await comparer.connect();
    await writer.connect();
    let writing: Promise<unknown> | undefined;
    try {
      const comparerPid = (await comparer.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number;
      const writerPid = (await writer.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number;
      await comparer.query('BEGIN');
      await comparer.query(`INSERT INTO "BrokerEvidenceTerminal" ("attemptId",outcome)
        VALUES ($1,'TRAVERSAL_EXHAUSTED')`, [comparison.id]);
      await writer.query('BEGIN');
      await writer.query('SELECT id FROM "TradingAccount" WHERE id=$1 FOR KEY SHARE', [f.accountId]);
      await writer.query('SELECT id FROM "BrokerEvidenceAttempt" WHERE id=$1 FOR UPDATE', [late.id]);
      await writer.query("SET statement_timeout = '8s'");
      writing = writer.query(`INSERT INTO "BrokerEvidenceFact"
        ("accountId","brokerAccountId",namespace,environment,"activityId",digest,facts)
        VALUES ($1,$2,'ALPACA_TRADING','PAPER','opaque-id','',$3)`,
      [f.accountId, f.symbol, { ...fill(f.symbol), created_at: '2026-01-01T13:00:00Z' }]).catch(error => error);
      let waiting = false;
      for (let tries = 0; !waiting && tries < 300; tries++) {
        const [row] = await db.$queryRaw<Array<{ blocked: boolean }>>`
          SELECT ${comparerPid} = ANY(pg_blocking_pids(${writerPid})) AS blocked`;
        waiting = row?.blocked === true;
        if (!waiting) await delay(10);
      }
      expect(waiting).toBe(true);
      await comparer.query('COMMIT');
      expect(await writing).toMatchObject({ rowCount: 1 });
      await writer.query('COMMIT');
      const fact = await db.brokerEvidenceFact.findFirstOrThrow({ where: { accountId: f.accountId } });
      await db.brokerEvidencePage.create({ data: { attemptId: late.id, sequence: 1, next: fact.activityId,
        responseHash: '0'.repeat(64), factIds: [fact.id], requestedAt: new Date(), receivedAt: new Date() } });
      await db.brokerEvidenceTerminal.create({ data: { attemptId: late.id, outcome: 'PAGE_CAP' } });
      expect(await db.brokerEvidenceGeneration.count({ where: { attemptId: comparison.id } })).toBe(0);
      expect(await inspectQuantityEvidence(db, { ...f, maxObservationAgeMs: 60_000 })).toMatchObject({
        stale: true, generation: current.generation + 2n,
      });
    } finally {
      await comparer.end();
      await writing;
      await writer.end();
    }
  });

  it.each(['exact', 'manual-growth', 'offsetting-manual', 'partial-close', 'unsupported-adjustment'] as const)(
    'diagnoses %s from order-ID-only fills without granting ownership', async variant => {
      const f = await fixture();
      const { position, intent, owned } = await openingOrder(f);
      const pages = [
        [{ ...fill(f.symbol, '4'), id: 'partial-a', order_id: 'owned-gtc', cum_qty: '4' }],
        [{ ...fill(f.symbol, '6'), id: 'partial-b', order_id: 'owned-gtc', cum_qty: '10' }],
      ];
      if (variant === 'manual-growth' || variant === 'offsetting-manual') {
        pages.push([{ ...fill(f.symbol, '5'), id: 'manual-buy', cum_qty: '5' }]);
      }
      if (variant === 'partial-close') {
        const sellClientId = randomUUID();
        const sell = await db.orderIntent.create({ data: {
          source: 'b1_evidence_fixture', symbol: f.symbol, side: 'sell', orderType: 'market', timeInForce: 'day',
          qty: 3, status: 'filled', clientOrderId: sellClientId, rawRequestJson: {},
          tradingAccountId: f.accountId, trackedPositionId: f.positionId,
        } });
        await db.brokerOrder.create({ data: {
          orderIntentId: sell.id, broker: 'alpaca', brokerOrderId: 'owned-sell', clientOrderId: sellClientId,
          symbol: f.symbol, side: 'sell', status: 'filled', rawBrokerJson: { filled_qty: '3' },
          securityId: position.securityId, tradingAccountId: f.accountId, trackedPositionId: f.positionId,
        } });
        pages.push([{ ...fill(f.symbol, '3'), id: 'verified-reduction', order_id: 'owned-sell', side: 'sell', cum_qty: '3' }]);
        await db.trackedPosition.update({ where: { id: f.positionId }, data: { qty: 7, rawPositionJson: { qty: '7' } } });
      }
      if (variant === 'offsetting-manual') pages.push([{ ...fill(f.symbol, '5'), id: 'manual-sell',
        order_id: 'independent-sell', side: 'sell', cum_qty: '5' }]);
      if (variant === 'manual-growth') await db.trackedPosition.update({
        where: { id: f.positionId }, data: { qty: 15, rawPositionJson: { qty: '15' } },
      });
      const responses: unknown[] = [...pages];
      if (variant === 'unsupported-adjustment') responses.push([{ id: 'unknown-split', activity_type: 'SPLIT' }]);
      const predecessor = await scan(f.accountId, [...responses, []]);
      const terminal = await scan(f.accountId, [...responses, []], responses.length + 1, predecessor.attemptId);
      const inspected = (await inspectQuantityEvidence(db, f))!;
      const result = await publishQuantityDiagnostic(db, { ...f, attemptId: terminal.attemptId,
        expectedGeneration: inspected.generation, expectedSample: inspected.position.sample, expectedVersion: 0n });
      const expectedNet = variant === 'exact' ? '10' : variant === 'partial-close' ? '7' : null;
      expect(result.state).toBe(expectedNet === null ? 'HELD' : 'UNVERIFIED');
      expect(result.attributable?.toString() ?? null).toBe(expectedNet);
      expect(await db.brokerActivity.count({ where: { tradingAccountId: f.accountId } })).toBe(0);
      expect(await db.orderIntent.findUnique({ where: { id: intent.id }, select: { status: true } })).toEqual({ status: 'filled' });
      if (variant === 'exact') {
        const display = { ...f, maxObservationAgeMs: 60_000 };
        expect((await inspectQuantityEvidence(db, display))?.stale).toBe(false);
        await db.brokerOrder.update({ where: { id: owned.id }, data: { trackedPositionId: null } });
        expect((await inspectQuantityEvidence(db, display))?.stale).toBe(true);
        await db.brokerOrder.update({ where: { id: owned.id }, data: { trackedPositionId: f.positionId } });
        expect((await inspectQuantityEvidence(db, display))?.stale).toBe(false);
        const capped = await scan(f.accountId, [pages[0]], 1);
        const current = (await inspectQuantityEvidence(db, display))!;
        const incomplete = await publishQuantityDiagnostic(db, { ...f, attemptId: capped.attemptId,
          expectedGeneration: current.generation, expectedVersion: 1n, expectedSample: current.position.sample });
        expect(incomplete).toMatchObject({
          state: 'UNVERIFIED', reason: 'INCOMPLETE_ACQUISITION', attributable: null, evidence: { incomplete: true },
        });
        await db.entryExposureClaim.update({
          where: { orderIntentId: intent.id },
          data: { status: 'RELEASED', releasedAt: new Date(), releaseReason: 'test-only linkage change' },
        });
        expect((await inspectQuantityEvidence(db, display))?.stale).toBe(true);
      }
    },
  );

  it('keeps closure terminal and a reopened episode independently unverified', async () => {
    const f = await fixture();
    await db.trackedPosition.update({ where: { id: f.positionId }, data: { status: 'closed', closedAt: new Date() } });
    const acquired = await scan(f.accountId, [[]]);
    const inspected = (await inspectQuantityEvidence(db, f))!;
    const input = { ...f, attemptId: acquired.attemptId, expectedGeneration: inspected.generation,
      expectedSample: inspected.position.sample, expectedVersion: 0n };
    const closed = await publishQuantityDiagnostic(db, input);
    expect(closed.state).toBe('CLOSED');
    const source = await db.trackedPosition.findUniqueOrThrow({ where: { id: f.positionId } });
    const reopened = await db.trackedPosition.create({ data: {
      broker: source.broker, symbol: source.symbol, side: source.side, qty: 10, avgEntryPrice: 20,
      currentPrice: 20, marketValue: 200, costBasis: 200, unrealizedPnL: 0, unrealizedPnLPct: 0,
      tradingAccountId: f.accountId, securityId: source.securityId, rawPositionJson: { qty: '10' },
    } });
    expect((await inspectQuantityEvidence(db, { ...f, positionId: reopened.id }))?.diagnostic).toBeNull();
    const next = await scan(f.accountId, [[fill(f.symbol)], []]);
    const latest = (await inspectQuantityEvidence(db, f))!;
    await expect(publishQuantityDiagnostic(db, { ...input, attemptId: next.attemptId,
      expectedGeneration: latest.generation, expectedVersion: 1n })).rejects.toThrow(/invalid B1 diagnostic/);
    expect((await inspectQuantityEvidence(db, f))?.diagnostic?.state).toBe('CLOSED');
  });

  it('denies cross-account evidence and rolls the fact and generation back together', async () => {
    const left = await fixture();
    const right = await fixture();
    const foreign = await scan(right.accountId, [[fill(right.symbol)], []]);
    const inspected = (await inspectQuantityEvidence(db, left))!;
    await expect(publishQuantityDiagnostic(db, { ...left, attemptId: foreign.attemptId,
      expectedGeneration: 0n, expectedVersion: 0n, expectedSample: inspected.position.sample })).rejects.toThrow();
    expect(await db.positionQuantityDiagnostic.findUnique({ where: { positionId: left.positionId } })).toBeNull();
    await expect(db.$transaction(async tx => {
      await tx.brokerEvidenceFact.create({ data: {
        accountId: left.accountId, brokerAccountId: left.symbol, environment: 'PAPER',
        namespace: 'ALPACA_TRADING', activityId: 'rollback', digest: 'injected', facts: { ...fill(left.symbol), id: 'rollback' },
      } });
      expect(await tx.brokerEvidenceGeneration.count({ where: { accountId: left.accountId } })).toBe(1);
      throw new Error('injected rollback');
    })).rejects.toThrow('injected rollback');
    expect(await db.brokerEvidenceFact.count({ where: { accountId: left.accountId } })).toBe(0);
    expect(await db.brokerEvidenceGeneration.count({ where: { accountId: left.accountId } })).toBe(0);
  });

  it.each(['older', 'fresh', 'filtered', 'irrelevant'] as const)(
    'does not conceal contradictory or incomplete evidence with a %s scan', async variant => {
      const f = await fixture();
      const first = await scan(f.accountId, [[fill(f.symbol)], []]);
      let selected;
      if (variant === 'older' || variant === 'fresh') {
        selected = await scan(f.accountId, [[]], 1);
        await scan(f.accountId, [[]], 1, first.attemptId);
        if (variant === 'fresh') selected = await scan(f.accountId, [[]]);
      } else {
        selected = await acquireBrokerEvidence(db, { async readPage() { return []; } }, {
          accountId: f.accountId, maxPages: 1,
          query: variant === 'filtered' ? { ...query, orderId: 'unrelated-order' } :
            { ...query, after: '2020-01-01T00:00:00Z', until: '2020-01-02T00:00:00Z' },
        });
      }
      const inspected = (await inspectQuantityEvidence(db, f))!;
      const observation = await publishQuantityDiagnostic(db, {
        ...f, attemptId: selected.attemptId, expectedGeneration: inspected.generation,
        expectedSample: inspected.position.sample, expectedVersion: 0n,
      });
      const disappearance = variant === 'older' || variant === 'fresh';
      expect(observation.state).toBe('HELD');
      expect(observation.evidence).toMatchObject({ disappearance, incomplete: true, applicable: disappearance });
      expect(observation.attributable).toBeNull();
      expect((await inspectQuantityEvidence(db, { ...f, maxObservationAgeMs: 60_000 }))?.outstandingConflict).toBe(true);
    },
  );

  it('keeps raw response identity separate from exact normalized facts', async () => {
    const f = await fixture();
    const original = { ...fill(f.symbol), cum_qty: '10.000', transaction_time: '2026-01-01T12:00:00.123456789Z' };
    const equivalent = { ...original, qty: '010.00', cum_qty: '10', side: 'BUY', activity_type: 'fill',
      transaction_time: '2026-01-01T07:00:00.123456789-05:00', unsupported_payload: 'omitted-secret' };
    const predecessor = await scan(f.accountId, [[original], []]);
    const retry = await scan(f.accountId, [[equivalent], []], 2, predecessor.attemptId);
    const pages = await db.brokerEvidencePage.findMany({ where: { sequence: 1, attemptId: { in: [predecessor.attemptId, retry.attemptId] } } });
    expect(new Set(pages.map(page => page.responseHash)).size).toBe(2);
    expect(pages[0]?.factIds).toEqual(pages[1]?.factIds);
    const facts = await db.brokerEvidenceFact.findMany({ where: { accountId: f.accountId } });
    expect(facts).toHaveLength(1);
    expect(facts[0]?.facts).toMatchObject({ qty: '10', cum_qty: '10', transaction_time: original.transaction_time,
      side: 'buy', activity_type: 'FILL' });
    expect(JSON.stringify(facts[0]?.facts)).not.toContain('omitted-secret');
    expect(await db.brokerEvidenceGeneration.count({ where: { accountId: f.accountId } })).toBe(1);
    await scan(f.accountId, [[{ ...original, order_id: 'different-order' }], []]);
    expect(await db.brokerEvidenceFact.count({ where: { accountId: f.accountId } })).toBe(2);
    const inspected = (await inspectQuantityEvidence(db, f))!;
    const proof = await publishQuantityDiagnostic(db, {
      ...f, attemptId: retry.attemptId, expectedGeneration: inspected.generation, expectedVersion: 0n,
      expectedSample: inspected.position.sample,
    });
    expect(proof.evidence).toMatchObject({ factContradiction: true });
    expect(proof.state).toBe('HELD');
  });

  it('blocks parent identity changes, preserves valid legacy cleanup, and detects rotation', async () => {
    const f = await fixture();
    const acquired = await scan(f.accountId, [[]]);
    const inspected = (await inspectQuantityEvidence(db, f))!;
    const input = { ...f, attemptId: acquired.attemptId, expectedGeneration: 0n, expectedVersion: 0n, expectedSample: inspected.position.sample };
    await publishQuantityDiagnostic(db, input);
    await expect(db.trackedPosition.delete({ where: { id: f.positionId } })).rejects.toThrow(/foreign key/i);
    await expect(db.trackedPosition.update({ where: { id: f.positionId }, data: { openedAt: new Date() } })).rejects.toThrow(/foreign key/i);
    await expect(db.tradingAccount.delete({ where: { id: f.accountId } })).rejects.toThrow(/foreign key/i);
    await expect(db.tradingAccount.update({ where: { id: f.accountId }, data: { id: f.accountId + 1000 } })).rejects.toThrow(/foreign key/i);
    await db.tradingAccount.update({ where: { id: f.accountId }, data: { brokerAccountId: randomUUID() } });
    expect((await inspectQuantityEvidence(db, { ...f, maxObservationAgeMs: 60000 }))?.stale).toBe(true);
    await expect(publishQuantityDiagnostic(db, { ...input, expectedVersion: 1n })).rejects.toThrow('Broker evidence scope changed');
    const unused = await fixture();
    await db.trackedPosition.delete({ where: { id: unused.positionId } });
    await db.tradingAccount.delete({ where: { id: unused.accountId } });
  });

  it('rejects query and page metadata and seals a page transaction failure', async () => {
    const f = await fixture();
    const scope = { accountId: f.accountId, brokerAccountId: f.symbol, environment: 'PAPER' as const, namespace: 'ALPACA_TRADING' };
    const contract = { ...query, endpoint: '/v2/account/activities', contract: 1, direction: 'asc' };
    for (const badQuery of [{ ...contract, after: '2026-01-01T00:00:00' }, { ...contract, apiKey: 'sensitive' }]) {
      await expect(db.brokerEvidenceAttempt.create({ data: { ...scope, id: randomUUID(), query: badQuery } }))
        .rejects.toThrow('Invalid B1 acquisition scope');
    }
    const attempt = await db.brokerEvidenceAttempt.create({ data: { ...scope, id: randomUUID(), query: contract } });
    await expect(db.$executeRaw`INSERT INTO "BrokerEvidencePage" ("attemptId", sequence, "responseHash", "requestedAt", "receivedAt")
      VALUES (${attempt.id}::uuid, 1, repeat('0', 64), now(), now())`).rejects.toThrow('Invalid B1 page lineage');
    await expect(db.brokerEvidencePage.create({ data: {
      attemptId: attempt.id, sequence: 1, factIds: [], requestedAt: new Date(), receivedAt: new Date(),
      responseHash: '0'.repeat(64), metadata: { token: 'sensitive' },
    } })).rejects.toThrow('Invalid B1 page lineage');
    const malformed = await scan(f.accountId, [{ authorization: 'sensitive' }]);
    expect(malformed).toMatchObject({ outcome: 'MALFORMED', responseHash: expect.stringMatching(/^[a-f0-9]{64}$/) });
    await expect(acquireBrokerEvidence(db, { async readPage() {
      await db.tradingAccount.update({ where: { id: f.accountId }, data: { brokerAccountId: randomUUID() } });
      return [fill(f.symbol)];
    } }, { accountId: f.accountId, query, maxPages: 1 })).rejects.toThrow(/scope|identity/);
    expect(await db.brokerEvidenceTerminal.findFirst({ where: { outcome: 'INTERRUPTED', attempt: { accountId: f.accountId } } }))
      .toMatchObject({ outcome: 'INTERRUPTED' });
    expect(await db.brokerEvidenceFact.count({ where: { accountId: f.accountId } })).toBe(0);
  });

  it('retains a newer discrepancy when an older overlapping acquisition completes later', async () => {
    const f = await fixture();
    await scan(f.accountId, [[{ id: 'unknown-split', activity_type: 'SPLIT', symbol: 'UNMAPPED', transaction_time: '2026-01-01T14:00:00Z' }], []]);
    let reached!: () => void;
    let resume!: () => void;
    const ready = new Promise<void>(resolve => { reached = resolve; });
    const release = new Promise<void>(resolve => { resume = resolve; });
    const older = acquireBrokerEvidence(db, { async readPage() {
      reached();
      await release;
      return [];
    } }, { accountId: f.accountId, query, maxPages: 1 });
    await ready;
    try {
      await acquireBrokerEvidence(db, { async readPage() { return []; } }, {
        accountId: f.accountId, maxPages: 1, query: { ...query, until: '2026-01-03T00:00:00Z' },
      });
    } finally {
      resume();
    }
    const selected = await older;
    const current = (await inspectQuantityEvidence(db, f))!;
    const proof = await publishQuantityDiagnostic(db, { ...f, attemptId: selected.attemptId,
      expectedGeneration: current.generation, expectedVersion: 0n, expectedSample: current.position.sample });
    expect(proof.evidence).toMatchObject({ historicalActivity: true, superseded: true, incomplete: true, disappearance: true });
    expect(proof.state).toBe('HELD');
  });

  it('rejects generation-to-exposure inversion while publication waits for concurrent invalidation', async () => {
    const f = await fixture();
    const acquired = await scan(f.accountId, [[]]);
    const position = await db.trackedPosition.findUniqueOrThrow({ where: { id: f.positionId } });
    await db.positionQuantityDiagnostic.create({ data: { positionId: f.positionId, accountId: f.accountId,
      securityId: position.securityId, openedAt: position.openedAt, namespace: 'ALPACA_TRADING', environment: 'PAPER' } });
    const sample = (await inspectQuantityEvidence(db, f))!.position.sample;
    const insert = `INSERT INTO "PositionQuantityObservation" ("attemptId","positionId",version,generation,state,reason,sample,evidence)
      VALUES ($1,$2,1,0,'UNVERIFIED','DERIVE',$3,'{}')`;
    const values = [acquired.attemptId, f.positionId, sample];
    const invalidator = new Client({ connectionString: disposable.url });
    const publisher = new Client({ connectionString: disposable.url });
    await invalidator.connect();
    await publisher.connect();
    const invalidatorPid = (await invalidator.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number;
    const publisherPid = (await publisher.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number;
    let publishing: Promise<unknown> | undefined;
    try {
      await invalidator.query('BEGIN');
      await invalidator.query(`INSERT INTO "BrokerEvidenceFact"
        ("accountId","brokerAccountId",namespace,environment,"activityId",digest,facts)
        VALUES ($1,$2,'ALPACA_TRADING','PAPER','opaque-id','',$3)`, [f.accountId, f.symbol, fill(f.symbol)]);
      await publisher.query("SET statement_timeout = '8s'");
      publishing = publisher.query(insert, values).catch(error => error);
      let waiting = false;
      for (let tries = 0; !waiting && tries < 300; tries++) {
        const [row] = await db.$queryRaw<Array<{ blocked: boolean }>>`
          SELECT ${invalidatorPid} = ANY(pg_blocking_pids(${publisherPid})) AS blocked`;
        waiting = row?.blocked === true;
        if (!waiting) await delay(10);
      }
      expect(waiting).toBe(true);
      await invalidator.query('SAVEPOINT inversion');
      await expect(invalidator.query(insert, values)).rejects.toThrow('cannot acquire exposure after generation');
      await invalidator.query('ROLLBACK TO SAVEPOINT inversion');
      await invalidator.query('COMMIT');
      expect(await publishing).toMatchObject({ message: expect.stringMatching(/Stale or invalid B1 diagnostic/) });
      expect(await db.positionQuantityObservation.count({ where: { positionId: f.positionId } })).toBe(0);
    } finally {
      await invalidator.end();
      await publishing;
      await publisher.end();
    }
  });
});
