import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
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
      tradingAccountId: account.id, qty: 10, avgEntryPrice: 20, currentPrice: 20,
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
    let requestArrived!: () => void;
    let releaseResponse!: (value: unknown) => void;
    const requested = new Promise<void>(resolve => { requestArrived = resolve; });
    const response = new Promise<unknown>(resolve => { releaseResponse = resolve; });
    const running = acquireBrokerEvidence(db, { async readPage(input) {
      if (!input.pageToken) return [fill(f.symbol)];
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
    expect((await scan(f.accountId, [[fill(f.symbol)], []], 2, attempt.id)).outcome).toBe('TRAVERSAL_EXHAUSTED');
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
      for (const table of ['BrokerEvidenceAttempt', 'BrokerEvidencePage', 'BrokerEvidenceTerminal']) {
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
          attemptId, sequence: 1, responseHash: 'empty-page', factIds: [], requestedAt: new Date(), receivedAt: new Date(),
        } });
        await tx.brokerEvidenceTerminal.create({ data: { attemptId, outcome: 'TRAVERSAL_EXHAUSTED' } });
      });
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

  it.each(['exact', 'manual-growth', 'offsetting-manual', 'partial-close', 'unsupported-adjustment'] as const)(
    'diagnoses %s from order-ID-only fills without granting ownership', async variant => {
      const f = await fixture();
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
      await db.brokerOrder.create({ data: {
        orderIntentId: intent.id, broker: 'alpaca', brokerOrderId: 'owned-gtc', clientOrderId,
        symbol: f.symbol, side: 'buy', status: 'filled', rawBrokerJson: { filled_qty: '10' },
        securityId: position.securityId, tradingAccountId: f.accountId, trackedPositionId: f.positionId,
      } });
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
      const terminal = await scan(f.accountId, [...responses, []]);
      const inspected = (await inspectQuantityEvidence(db, f))!;
      const result = await publishQuantityDiagnostic(db, { ...f, attemptId: terminal.attemptId,
        expectedGeneration: inspected.generation, expectedSample: inspected.position.sample, expectedVersion: 0n });
      const expectedNet = variant === 'exact' ? '10' : variant === 'partial-close' ? '7' : null;
      expect(result.state).toBe(expectedNet === null ? 'HELD' : 'UNVERIFIED');
      expect(result.attributable?.toString() ?? null).toBe(expectedNet);
      expect(await db.brokerActivity.count({ where: { tradingAccountId: f.accountId } })).toBe(0);
      expect(await db.orderIntent.findUnique({ where: { id: intent.id }, select: { status: true } })).toEqual({ status: 'filled' });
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
        namespace: 'ALPACA_TRADING', activityId: 'rollback', digest: 'injected', facts: {},
      } });
      expect(await tx.brokerEvidenceGeneration.count({ where: { accountId: left.accountId } })).toBe(1);
      throw new Error('injected rollback');
    })).rejects.toThrow('injected rollback');
    expect(await db.brokerEvidenceFact.count({ where: { accountId: left.accountId } })).toBe(0);
    expect(await db.brokerEvidenceGeneration.count({ where: { accountId: left.accountId } })).toBe(0);
  });
});
