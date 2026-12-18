import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';
import type { Server } from 'node:http';
import express from 'express';
import { Prisma } from '@prisma/client';
import { Client, DatabaseError } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDisposablePostgresDatabase, type DisposablePostgresDatabase } from './disposable-postgres.js';
import { createTradingViewGraphFixture } from './tradingview-graph.fixture.js';

// Phase 4A.2C3B.2-1: the COMPLETE database consumption guard, the canonical lock prelude, the post-pair fence bump and the receipt clock,
// exercised against real Market Intelligence obligations and decisions (real admission, real worker claim, real decision preparation).
// The guard is INERT infrastructure: there is no production writer. Each pair below is written by raw SQL exactly as the future
// finalization transaction will write it. The broker transport is a failing spy; no test can reach a broker.

vi.mock('../../services/risk-gate.service.js', () => ({
  evaluateOrderRisk: vi.fn(async () => ({ allowed: true, statusCode: 200, reason: 'allowed', details: { rule: 'c3b2-1' } })),
  logRiskGateBlockedOrder: vi.fn(async () => undefined),
}));
vi.mock('../../services/assignment-entry-evaluation.service.js', () => ({
  evaluateAssignmentEntry: vi.fn(async ({ input }: { input: { tradingAccountSubscriptionId: number } }) => {
    const { prisma } = await import('../prisma.js');
    const assignment = await prisma.tradingAccountSubscription.findUniqueOrThrow({ where: { id: input.tradingAccountSubscriptionId }, include: { subscription: true } });
    return {
      input: { tradingAccountId: assignment.tradingAccountId, tradingAccountSubscriptionId: assignment.id, subscriptionId: assignment.subscriptionId,
        subscriptionKey: assignment.subscription.key, symbol: assignment.subscription.symbol, side: 'buy', orderType: 'market', timeInForce: 'day', extendedHours: false, signalType: 'entry', qty: 1 },
      sizing: { tradingAccountSubscriptionId: assignment.id, qty: 1, estimatedNotional: 100, snapshot: {} },
      risk: { allowed: true, statusCode: 200, reason: 'allowed', details: {} }, blockers: [], outcomeCode: 'ENTRY_ELIGIBLE',
    };
  }),
}));

const enabled = process.env.RUN_DATABASE_INTEGRITY_TESTS === '1' && process.env.DATABASE_URL;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const codeOf = (error: unknown) => (error as { code?: string } | null)?.code;

type Ready = { intentId: number; claimId: number; accountCycleId: number; obligationId: number; clientOrderId: string; signalId: number; workerClaimId: number; decisionId: number;
  target: { assignmentId: number; securityId: number; subscriptionId: number; symbol: string; authorizationId: number }; mi: { generationId: number; authorizationId: number } };
type Pair = { ok: true; before: number; afterMi: number; after: number; consumedFence: number } | { ok: false; error: unknown };

(enabled ? describe : describe.skip)('TradingView C3B.2-1 complete consumption guard with real Market Intelligence (PostgreSQL)', () => {
  const fetchSpy = vi.fn(async () => { throw new Error('C3B.2-1 tests forbid broker network access'); });
  let reportDeadlocks: (() => Promise<void>) | undefined;
  let disposable: DisposablePostgresDatabase;
  let db: Client, observer: Client;
  let fx: Awaited<ReturnType<typeof createTradingViewGraphFixture>>;
  let paperId: number, ownerId: number;
  const localFetch = globalThis.fetch;
  let recoveryServer: Server;
  let recoveryUrl: string;
  let attentionUrl: string;
  const adminKey = randomUUID();

  async function insertMissingOrderDiagnostic(client: Client, claimId: number, intentId: number, malformed = false) {
    const result = await client.query<{ eventId: number; createdAt: string }>(`
      INSERT INTO "EntryExposureClaimEvent" ("claimId", "eventType", "evidenceJson")
      SELECT $1, 'SUBMITTED_ORDER_LOCAL_BROKER_ORDER_MISSING', CASE WHEN $3::boolean THEN '{}'::jsonb
        ELSE jsonb_build_object('orderIntentId', i.id, 'clientOrderId', i."clientOrderId",
          'intentStatus', 'submitted', 'reconciliationRequired', true, 'executionAuthority', 'NONE') END
      FROM "OrderIntent" i WHERE i.id = $2
      RETURNING id AS "eventId", to_char("createdAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt"
    `, [claimId, intentId, malformed]);
    return result.rows[0]!;
  }

  function readRecovery(accountId: number | string, intentId: number, headers: Record<string, string> = { 'ai-trader-api-key': adminKey }) {
    return localFetch(`${recoveryUrl}/${accountId}/${intentId}/tradingview-recovery?tradingAccountId=2147483647`, { headers });
  }

  async function expectRecoveryProjection(intentId: number, accountId: number, result: Awaited<ReturnType<typeof import('../../services/external-signal-entry-recovery-classification.service.js').classifyTradingViewEntryRecovery>>) {
    const response = await readRecovery(accountId, intentId);
    expect(response.headers.get('cache-control')).toBe('no-store');
    if (!result) {
      expect(response.status).toBe(404);
      return;
    }
    expect(response.status).toBe(200);
    const {
      tradingAccountId, orderIntentId, classification, reasonCode, observedAt,
      effectiveDeadlineAt, resolutionOutcome, withdrawalSignals, missingLocalBrokerOrder, ...evidence
    } = result;
    const body = await response.json() as { observedAt: string };
    expect(body).toEqual({
      tradingAccountId, orderIntentId, classification, reasonCode,
      observedAt: expect.any(String), effectiveDeadlineAt: effectiveDeadlineAt?.toISOString() ?? null,
      resolutionOutcome, withdrawalSignals, missingLocalBrokerOrder, evidence, authority: 'OBSERVATION_ONLY',
    });
    expect(Date.parse(body.observedAt)).toBeGreaterThanOrEqual(observedAt.getTime());
  }
  let svc: {
    authority: typeof import('../../services/external-signal-execution-authority.service.js');
    enforcement: typeof import('../../services/assignment-market-policy-enforcement-authorization.service.js');
    enrollment: typeof import('../../services/assignment-market-policy-enrollment.service.js');
    worker: typeof import('../../services/external-signal-broker-worker.service.js');
    admission: typeof import('../../services/external-signal-entry-admission.service.js');
    dispatch: typeof import('../../services/market-policy-broker-dispatch.service.js');
    ingestion: typeof import('../../services/external-signal-ingestion.service.js');
    policy: typeof import('../../services/strategy-market-policy.service.js');
    prisma: (typeof import('../prisma.js'))['prisma'];
  };
  const open: Client[] = [];
  const connect = async () => { const client = new Client({ connectionString: disposable.url }); await client.connect(); open.push(client); return client; };

  async function waiters() { return (await observer.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'`)).rows[0].n as number; }
  async function untilWaiters(count: number, label: string) {
    for (let i = 0; i < 800; i += 1) { if (await waiters() >= count) return; await sleep(10); }
    throw new Error(`interleaving not reached (${label}): expected ${count} lock waiters, saw ${await waiters()}`);
  }
  let lastDeadlocks = 0;
  async function newDeadlocks() {
    await sleep(1700);
    const total = (await observer.query(`SELECT deadlocks::int AS n FROM pg_stat_database WHERE datname=current_database()`)).rows[0].n as number;
    const delta = total - lastDeadlocks; lastDeadlocks = total; return delta;
  }

  // ---- fixtures -------------------------------------------------------------------------------------------
  const miEnroll = async (assignmentId: number) => {
    const prepared = await svc.enrollment.prepareAssignmentMarketPolicyEnrollment(paperId, assignmentId, ownerId);
    return svc.enrollment.activateAssignmentMarketPolicyEnrollment(paperId, assignmentId, prepared.id, ownerId, prepared.configurationFingerprint);
  };
  const miGrant = (assignmentId: number, generation: { id: number; configurationFingerprint: string; policyRevisionId: number }) =>
    svc.enforcement.grantAssignmentMarketPolicyEnforcementAuthorization(paperId, assignmentId, { generationId: generation.id, expectedConfigurationFingerprint: generation.configurationFingerprint, expectedPolicyRevisionId: generation.policyRevisionId, reason: 'C3B.2-1 guard' }, ownerId);
  const cleanProspectives = () => db.query(`UPDATE "ExternalSignalTradeCycleAccount" SET status='BLOCKED' WHERE status='ENTRY_EXECUTION_PROSPECTIVE'`);
  const restoreAccount = () => db.query(`UPDATE "TradingAccount" SET status='ACTIVE',"tradingEnabled"=true,"killSwitchEnabled"=false,"tradingBlocked"=false WHERE id=$1`, [paperId]);

  async function admitted(
    rawLabel: string,
    options: { siblingAccountId?: number; prior?: Pick<Ready, 'target' | 'mi'> } = {},
  ) {
    const label = rawLabel.replace(/[^a-z0-9-]+/gi, '-');
    await cleanProspectives();
    const target = options.prior?.target ?? await fx.createTarget();
    let mi = options.prior?.mi;
    if (!mi) {
      const generation = await miEnroll(target.assignmentId);
      mi = { generationId: generation.id, authorizationId: (await miGrant(target.assignmentId, generation)).id };
    }
    const graph = await fx.prospective(label, target, options.siblingAccountId == null ? undefined : { tradingAccountId: options.siblingAccountId });
    await svc.admission.processProspectiveTradingViewEntries({ db: svc.prisma, limit: 50 });
    const cycle = (await db.query(`SELECT status::text, "entryOrderIntentId" FROM "ExternalSignalTradeCycleAccount" WHERE id=$1`, [graph.accountCycleId])).rows[0];
    expect(cycle.status, `${label}: real admission must create the marked intent`).toBe('ENTRY_INTENT_CREATED');
    const intentId = cycle.entryOrderIntentId as number;
    const claimId = (await db.query(`SELECT id FROM "EntryExposureClaim" WHERE "orderIntentId"=$1`, [intentId])).rows[0].id as number;
    const obligation = (await db.query(`SELECT id, "clientOrderId" FROM "ExternalSignalEntryExecutionObligation" WHERE "orderIntentId"=$1`, [intentId])).rows[0];
    expect((await db.query(`SELECT count(*)::int n FROM "OrderIntentMarketPolicyEnforcementObligation" WHERE "orderIntentId"=$1`, [intentId])).rows[0].n, 'a frozen Market Intelligence obligation').toBe(1);
    return { ...graph, intentId, claimId, obligationId: obligation.id as number, clientOrderId: obligation.clientOrderId as string, target, mi };
  }

  /** A real, MI-obligated marked intent stranded after the worker claim, optionally with a real MI decision. */
  async function ready(rawLabel: string, options: { decision?: boolean; siblingAccountId?: number } = {}): Promise<Ready> {
    const base = await admitted(rawLabel, options);
    const workerClaimId = await fx.workerClaim(base);
    const result: Ready = { ...base, workerClaimId, decisionId: 0 };
    if (options.decision !== false) await decide(result);
    return result;
  }
  async function decide(g: Ready) {
    const obligation = await svc.prisma.orderIntentMarketPolicyEnforcementObligation.findUniqueOrThrow({ where: { orderIntentId: g.intentId } });
    const prepared = await svc.dispatch.prepareObligatedBrokerDecision(svc.prisma, { orderIntentId: g.intentId, tradingAccountId: paperId, symbol: g.target.symbol, clientOrderId: g.clientOrderId }, obligation.id);
    g.decisionId = prepared.decisionId;
    return g.decisionId;
  }

  async function observePosition(g: Pick<Ready, 'target'>) {
    const positions = await import('../../services/positions.service.js');
    const polling = await import('../../services/adaptive-polling.service.js');
    const { syncTrackedPositionsForAccountUnlocked } = await import('../../services/position-tracking.service.js');
    // A position response is account-wide. Keep existing fixture positions
    // visible so polling this target cannot trigger their broker close reads.
    const existing = await svc.prisma.trackedPosition.findMany({
      where: { tradingAccountId: paperId, status: { in: ['open', 'closing'] } },
      select: { symbol: true },
    });
    const symbols = new Set([g.target.symbol, ...existing.map((position) => position.symbol)]);
    const positionSpy = vi.spyOn(positions, 'getNormalizedPositions').mockResolvedValue([...symbols].map(symbol => ({
      broker: 'alpaca', assetId: 'fixture', symbol, side: 'long', qty: 1,
      avgEntryPrice: 100, currentPrice: 100, marketValue: 100, costBasis: 100, unrealizedPnL: 0, unrealizedPnLPct: 0,
    })));
    const evaluatedAt = new Date();
    const pollingSpy = vi.spyOn(polling.adaptivePollingCoordinator, 'getDecision').mockResolvedValue({
      workerKey: 'tracked_position_sync', due: true, forced: false, forceReason: null,
      reason: 'startup_due', mode: 'market_open_active', marketState: 'open',
      localActivity: {
        submittedOrderCount: 0, submittingOrderCount: 0, nonterminalBrokerOrderCount: 0,
        openPositionCount: existing.length, closingPositionCount: 0, activeExitCount: 0,
        activeProtectiveOrderCount: 0, evaluatedAt,
      },
      effectiveIntervalMs: 15_000, evaluatedAt, lastAttemptAt: null, lastSuccessAt: null,
      nextDueAt: null, marketSessionDegraded: false, marketSessionError: null, marketSessionSnapshot: null,
    });
    try {
      return await syncTrackedPositionsForAccountUnlocked(paperId, 'PAPER');
    } finally {
      pollingSpy.mockRestore();
      positionSpy.mockRestore();
    }
  }

  async function lockPositionExposureGate(g: Pick<Ready, 'target'>) {
    const gate = await connect();
    await gate.query('BEGIN');
    await gate.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`entry-exposure:${paperId}:${g.target.securityId}`]);
    return gate;
  }

  it('serializes marked C2 acquisition with observed position creation', async () => {
    const g = await admitted('cp1-c2-position');
    await db.query(`UPDATE "OrderIntent" SET status='pending' WHERE id=$1`, [g.intentId]);
    const gate = await lockPositionExposureGate(g);
    let position: ReturnType<typeof observePosition> | undefined;
    try {
      const base = await waiters();
      position = observePosition(g);
      await untilWaiters(base + 1, 'position waits before creation');
      const worker = Promise.allSettled([svc.worker.processTradingViewOrderIntentForC2(g.intentId)]);
      await untilWaiters(base + 2, 'C2 queues behind the position observation');
      await gate.query('COMMIT');
      expect(await position).toMatchObject({ created: 1, symbolErrors: [] });
      const [outcome] = await worker;
      expect(outcome).toMatchObject({ status: 'fulfilled' });
      expect(await svc.prisma.orderIntent.findUnique({ where: { id: g.intentId } })).toMatchObject({ trackedPositionId: null });
      expect(await svc.prisma.entryExposureClaim.findUnique({ where: { id: g.claimId } })).toMatchObject({ trackedPositionId: null });
      expect(await svc.prisma.brokerOrder.count({ where: { orderIntentId: g.intentId } })).toBe(0);
      expect(await newDeadlocks()).toBe(0);
    } finally {
      await gate.query('ROLLBACK').catch(() => undefined);
      await Promise.allSettled([position]);
    }
  }, 30_000);

  const consumedSql = `INSERT INTO "ExternalSignalBrokerSendResolution"
    (id,"orderIntentId","permissionId","tradingViewDispatchConsumptionId","marketPolicyDispatchConsumptionId",outcome,"evidenceJson")
    VALUES ($1,$2,$3,$4,$5,'CONSUMED','{}') RETURNING *`;
  const markerSql = `INSERT INTO "EntryExposureClaimEvent"
    ("claimId","eventType","evidenceJson","externalSignalBrokerProtocol","externalSignalBrokerSendResolutionId",
     "externalSignalBrokerSendPermissionId","externalSignalOrderIntentId","externalSignalTradingAccountId","externalSignalClientOrderId")
    VALUES ($1,'ADAPTER_INVOCATION_STARTED',$2,'TRADINGVIEW_C3C_ADAPTER_INVOCATION_STARTED_V1',$3,$4,$5,$6,$7) RETURNING *`;
  const nextResolutionId = async (client: Client) => Number((await client.query(`SELECT nextval(pg_get_serial_sequence('"ExternalSignalBrokerSendResolution"','id')) AS id`)).rows[0].id);
  type ExtraFenceStage = 'before-first' | 'between' | 'after-pair';
  const transactionA = async (g: Ready, order: 'resolution-first' | 'marker-first', options: { client?: Client; commit?: boolean; extraFence?: boolean; extraFenceStage?: ExtraFenceStage } = {}) => {
    const client = options.client ?? await connect();
    await client.query('BEGIN');
    try {
      const permission = (await client.query(`SELECT * FROM "ExternalSignalBrokerSendPermission" WHERE "orderIntentId"=$1`, [g.intentId])).rows[0];
      const resolutionId = await nextResolutionId(client);
      const resolution = () => client.query(consumedSql, [resolutionId, g.intentId, permission.id, permission.tradingViewDispatchConsumptionId, permission.marketPolicyDispatchConsumptionId]);
      const marker = () => client.query(markerSql, [g.claimId, JSON.stringify({ protocol: 'TRADINGVIEW_C3C_ADAPTER_INVOCATION_STARTED_V1' }), resolutionId, permission.id, g.intentId, paperId, g.clientOrderId]);
      const diagnostic = () => client.query(`INSERT INTO "EntryExposureClaimEvent" ("claimId","eventType","evidenceJson") VALUES ($1,'C3C_TEST_DIAGNOSTIC','{}')`, [g.claimId]);
      const extraFenceStage = options.extraFenceStage ?? (options.extraFence ? 'after-pair' : undefined);
      if (extraFenceStage === 'before-first') await diagnostic();
      if (order === 'resolution-first') {
        await resolution();
        if (extraFenceStage === 'between') await diagnostic();
        await marker();
      } else {
        await marker();
        if (extraFenceStage === 'between') await diagnostic();
        await resolution();
      }
      if (extraFenceStage === 'after-pair') await diagnostic();
      if (options.commit === false) return { client, resolutionId };
      await client.query('COMMIT');
      if (!options.client) await client.end();
      return { client, resolutionId };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      if (!options.client) await client.end().catch(() => undefined);
      throw error;
    }
  };

  // Check virgin-account controls before other cases add deliberately unattributed history.
  it('qualifies C6 attribution of persisted TradingView and market-policy dispatch history', async () => {
    const g = await ready('virgin-account-dispatch-history', { decision: false });
    const unrelatedOwner = await svc.prisma.user.create({ data: { email: `${randomUUID()}@test.invalid` } });
    const unrelated = await svc.prisma.tradingAccount.create({ data: {
      accountHolderUserId: unrelatedOwner.id, displayName: 'Unrelated C6 control',
    } });
    const virgin = async () => (await db.query(`
      SELECT public.b2_virgin_account($1) AS used, public.b2_virgin_account($2) AS unrelated`,
    [paperId, unrelated.id])).rows[0];
    const controls = { used: false, unrelated: true };
    expect(await virgin()).toEqual(controls);
    await svc.worker.finalizeTradingViewDispatch(g.intentId);
    expect(await virgin()).toEqual(controls);
    await insertSendPermission(g.intentId, await fenceNow(g.intentId));
    expect(await virgin()).toEqual(controls);
    await transactionA(g, 'resolution-first');
    expect(await virgin()).toEqual(controls);
    const { rows } = await db.query(`
      SELECT p.id AS permission, tv.id AS tv, mi.id AS mi, mi."decisionId" AS decision, r.id AS resolution
      FROM "ExternalSignalBrokerSendPermission" p
      JOIN "ExternalSignalBrokerDispatchConsumption" tv ON tv.id = p."tradingViewDispatchConsumptionId"
      JOIN "MarketPolicyBrokerDispatchConsumption" mi ON mi.id = p."marketPolicyDispatchConsumptionId"
      JOIN "ExternalSignalBrokerSendResolution" r ON r."permissionId" = p.id
      WHERE p."orderIntentId" = $1`, [g.intentId]);
    expect(rows).toEqual([expect.objectContaining({ permission: expect.any(Number), tv: expect.any(Number),
      mi: expect.any(Number), decision: expect.any(Number), resolution: expect.any(Number) })]);
    const bystanderOwner = await svc.prisma.user.create({ data: { email: `${randomUUID()}@test.invalid` } });
    const bystander = await svc.prisma.tradingAccount.create({ data: {
      accountHolderUserId: bystanderOwner.id, displayName: 'Bystander C6 control',
    } });
    const bystanderVirgin = async () => (await db.query(
      'SELECT public.b2_virgin_account($1) AS virgin', [bystander.id],
    )).rows[0].virgin;
    expect(await bystanderVirgin()).toBe(true);
    // Exercise fail-closed attribution on deliberately contradictory legacy evidence.
    // The owner-only corruption remains inside a rollback on the disposable database.
    for (const [table, id] of [
      ['ExternalSignalBrokerSendPermission', rows[0].permission],
      ['MarketPolicyBrokerDispatchDecision', rows[0].decision],
    ] as const) {
      await db.query('BEGIN');
      try {
        await db.query("SET LOCAL session_replication_role = 'replica'");
        expect((await db.query(`UPDATE public."${table}" SET "tradingAccountId" = $1 WHERE id = $2`,
          [unrelated.id, id])).rowCount).toBe(1);
        expect(await virgin()).toEqual({ used: false, unrelated: false });
        expect(await bystanderVirgin()).toBe(false);
      } finally {
        await db.query('ROLLBACK');
      }
      expect(await virgin()).toEqual(controls);
      expect(await bystanderVirgin()).toBe(true);
    }
    const unrelatedIntent = await svc.prisma.orderIntent.create({ data: {
      tradingAccountId: unrelated.id, source: 'fixture', symbol: 'TVX', side: 'buy',
      status: 'filled', orderType: 'limit', timeInForce: 'gtc', rawRequestJson: {},
    } });
    expect(await bystanderVirgin()).toBe(true);
    for (const [table, id] of [
      ['ExternalSignalBrokerDispatchConsumption', rows[0].tv],
      ['ExternalSignalBrokerSendResolution', rows[0].resolution],
      ['MarketPolicyBrokerDispatchConsumption', rows[0].mi],
    ] as const) {
      await db.query('BEGIN');
      try {
        await db.query("SET LOCAL session_replication_role = 'replica'");
        expect((await db.query(`UPDATE public."${table}" SET "orderIntentId" = $1 WHERE id = $2`,
          [unrelatedIntent.id, id])).rowCount).toBe(1);
        expect(await bystanderVirgin()).toBe(false);
      } finally {
        await db.query('ROLLBACK');
      }
      expect(await bystanderVirgin()).toBe(true);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  }, 120_000);

  describe('C2 pre-pair recovery classification', () => {
    const classify = async (intentId: number, accountId = paperId) => {
      const { classifyTradingViewEntryRecovery } = await import('../../services/external-signal-entry-recovery-classification.service.js');
      const result = await classifyTradingViewEntryRecovery(accountId, intentId);
      await expectRecoveryProjection(intentId, accountId, result);
      return result;
    };
    const terminal = {
      classification: 'TERMINAL_PRE_PAIR_NO_BROKER_EXPOSURE',
      reasonCode: 'MATCHING_C2_NOT_SENT_AND_RELEASE_EVIDENCE',
    };
    const pending = { classification: 'UNRESOLVED', reasonCode: 'AUTHORIZATION_PAIR_NOT_ESTABLISHED' };
    const recovered = (reasonCode: string) => ({ classification: 'TERMINAL_PRE_PAIR_RECOVERY_RELEASED', reasonCode });

    async function interruptAudit(claimId: number, run: () => Promise<void>) {
      await db.query(`CREATE FUNCTION f1_interrupt_release_audit() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'F1 simulated audit failure'; END $$;
        CREATE TRIGGER f1_interrupt_release_audit BEFORE INSERT ON "EntryExposureClaimEvent"
        FOR EACH ROW WHEN (NEW."claimId" = ${claimId} AND NEW."eventType" = 'RELEASED_NO_BROKER_EXPOSURE')
        EXECUTE FUNCTION f1_interrupt_release_audit()`);
      try {
        await run();
      } finally {
        await db.query(`DROP TRIGGER f1_interrupt_release_audit ON "EntryExposureClaimEvent";
          DROP FUNCTION f1_interrupt_release_audit()`);
      }
    }

    async function corruptEvidence(statement: string, id: number) {
      await db.query('BEGIN');
      try {
        await db.query("SET LOCAL session_replication_role='replica'");
        await db.query(statement, [id]);
        await db.query('COMMIT');
      } catch (error) {
        await db.query('ROLLBACK');
        throw error;
      }
    }

    it.each([false, true])('classifies a real terminal sweep after an interrupted C2 refusal (preclaim=%s)', async preclaim => {
      const g = await admitted('f1-sweep');
      const diagnostic = await insertMissingOrderDiagnostic(db, g.claimId, g.intentId);
      if (preclaim) await db.query(`UPDATE "TradingAccount" SET "tradingEnabled"=false,"killSwitchEnabled"=true WHERE id=$1`, [paperId]);
      try {
        await interruptAudit(g.claimId, async () => {
          expect(await svc.worker.processTradingViewOrderIntentForC2(g.intentId)).toEqual({ outcome: 'C2_DISPATCH_REFUSED' });
          expect(await classify(g.intentId)).toMatchObject({ classification: 'UNRESOLVED', reasonCode: 'C2_EXPOSURE_RELEASE_PENDING' });
        });
      } finally {
        await restoreAccount();
      }
      await db.query(`UPDATE "EntryExposureClaim" SET "lastDiagnosedAt"=NULL WHERE id=$1`, [g.claimId]);
      const { recoverTerminalEntryClaimsForAccount } = await import('../../services/entry-dispatch-recovery.service.js');
      expect(await recoverTerminalEntryClaimsForAccount(paperId)).toMatchObject({ attempted: expect.arrayContaining([g.claimId]) });
      expect(await classify(g.intentId)).toMatchObject({
        ...recovered('C2_TERMINAL_SWEEP_RELEASE'), workerClaimId: preclaim ? null : expect.any(Number),
        missingLocalBrokerOrder: { state: 'DIAGNOSTIC_OBSERVED', events: [diagnostic], unattributedEvents: [] },
      });
      if (preclaim) {
        const newer = await admitted('f1-newer-same-symbol', { prior: g });
        expect(await classify(newer.intentId)).toMatchObject(pending);
        expect(await classify(g.intentId)).toMatchObject({ ...recovered('C2_TERMINAL_SWEEP_RELEASE'), accountCycleId: g.accountCycleId });
        expect(await classify(g.intentId, paperId + 1)).toBeNull();
      } else {
        await corruptEvidence(`INSERT INTO "EntryExposureClaimEvent" ("claimId","eventType","evidenceJson")
          SELECT "claimId","eventType","evidenceJson" || '{"producer":"TRADINGVIEW_C2_PRE_DISPATCH_RECOVERY"}'
          FROM "EntryExposureClaimEvent" WHERE "claimId"=$1 AND "eventType"='NOT_SENT_EVIDENCE_RECORDED'`, g.claimId);
        expect(await classify(g.intentId)).toMatchObject({ classification: 'INCONSISTENT_EVIDENCE' });
      }
    });

    it.each([false, true])('classifies stale admission after the real release or sweep retry (interrupt=%s)', async interrupt => {
      const g = await admitted('f1-stale');
      // Recreate the already-committed admission snapshot before its risk result, then age it.
      await corruptEvidence(`UPDATE "OrderIntent" SET status='received', "updatedAt"=now()-interval '20 minutes' WHERE id=$1`, g.intentId);
      await corruptEvidence(`UPDATE "EntryExposureClaim" SET "acquiredAt"=now()-interval '20 minutes' WHERE id=$1`, g.claimId);
      const recovery = await import('../../services/entry-dispatch-recovery.service.js');
      const recover = async () => {
        expect(await recovery.recoverStaleAdmissionClaimsForAccount(paperId)).toMatchObject({ attempted: expect.arrayContaining([g.claimId]) });
      };
      if (interrupt) {
        await interruptAudit(g.claimId, recover);
        expect(await classify(g.intentId)).toMatchObject({ classification: 'UNRESOLVED', reasonCode: 'STALE_ADMISSION_EXPOSURE_RELEASE_PENDING' });
        await db.query(`UPDATE "EntryExposureClaim" SET "lastDiagnosedAt"=NULL WHERE id=$1`, [g.claimId]);
        await recovery.recoverTerminalEntryClaimsForAccount(paperId);
      } else {
        await recover();
      }
      expect(await classify(g.intentId)).toMatchObject(recovered(interrupt
        ? 'STALE_ADMISSION_TERMINAL_SWEEP_RELEASE' : 'STALE_ADMISSION_RECOVERY_RELEASE'));
      await corruptEvidence(`UPDATE "EntryExposureClaimEvent" SET "evidenceJson"=jsonb_set("evidenceJson", '{proof,basis}', '"WRONG"')
        WHERE "claimId"=$1 AND "eventType"='NOT_SENT_EVIDENCE_RECORDED'`, g.claimId);
      expect(await classify(g.intentId)).toMatchObject({ classification: 'INCONSISTENT_EVIDENCE' });
    });

    it.each([
      ['wrong basis', `UPDATE "EntryExposureClaimEvent" SET "evidenceJson"="evidenceJson" || '{"notSentBasis":"RECORDED_NOT_SENT_EVIDENCE"}'
        WHERE "claimId"=$1 AND "eventType"='RELEASED_NO_BROKER_EXPOSURE'`],
      ['wrong audit producer', `UPDATE "EntryExposureClaimEvent" SET "evidenceJson"="evidenceJson" || '{"reason":"TERMINAL_INTENT_VERIFIED_NEVER_SUBMITTED"}'
        WHERE "claimId"=$1 AND "eventType"='RELEASED_NO_BROKER_EXPOSURE'`],
      ['missing audit', `DELETE FROM "EntryExposureClaimEvent" WHERE "claimId"=$1 AND "eventType"='RELEASED_NO_BROKER_EXPOSURE'`],
      ['duplicate audit', `INSERT INTO "EntryExposureClaimEvent" ("claimId","eventType","evidenceJson")
        SELECT "claimId","eventType","evidenceJson" FROM "EntryExposureClaimEvent" WHERE "claimId"=$1 AND "eventType"='RELEASED_NO_BROKER_EXPOSURE'`],
      ['wrong mutable release reason', `UPDATE "EntryExposureClaim" SET "releaseReason"='wrong' WHERE id=$1`],
      ['mismatched claim identity', `UPDATE "EntryExposureClaim" SET "securityId"=-1 WHERE id=$1`],
      ['mismatched source cycle', `UPDATE "ExternalSignalEntryExecutionObligation" SET "sourceCycleId"=-1
        WHERE "orderIntentId"=(SELECT "orderIntentId" FROM "EntryExposureClaim" WHERE id=$1)`],
      ['adapter marker', `INSERT INTO "EntryExposureClaimEvent" ("claimId","eventType","evidenceJson") VALUES ($1,'ADAPTER_INVOCATION_STARTED','{}')`],
    ])('rejects deactivation evidence with %s after verifying the real atomic producer', async (_label, corrupt) => {
      const g = await admitted('f1-deactivation');
      const { deactivateTradingAccountForAdmin } = await import('../../services/trading-account.service.js');
      const deactivate = () => deactivateTradingAccountForAdmin(paperId, { reason: 'F1 fixture pause' }, ownerId);
      try {
        await interruptAudit(g.claimId, async () => {
          await expect(deactivate()).rejects.toThrow(/F1 simulated audit failure/);
          expect(await classify(g.intentId)).toMatchObject(pending);
        });
        await deactivate();
        expect(await classify(g.intentId)).toMatchObject({ ...recovered('ACCOUNT_DEACTIVATION_RELEASE'), workerClaimId: null });
      } finally {
        await restoreAccount();
      }
      await corruptEvidence(corrupt, g.claimId);
      expect(await classify(g.intentId)).toMatchObject({ classification: 'INCONSISTENT_EVIDENCE' });
    });

    it('reads pre-claim kill-switch refusal by exact account and cycle even with a newer attempt for the symbol', async () => {
      const g = await admitted('r2-kill-switch');
      expect(await classify(g.intentId)).toMatchObject(pending);
      await db.query(`UPDATE "TradingAccount" SET "tradingEnabled"=false,"killSwitchEnabled"=true WHERE id=$1`, [paperId]);
      expect(await svc.worker.processTradingViewOrderIntentForC2(g.intentId)).toEqual({ outcome: 'C2_DISPATCH_REFUSED' });
      await restoreAccount();
      const newer = await admitted('r2-newer-same-symbol', { prior: g });
      const newerEvent = await insertMissingOrderDiagnostic(db, newer.claimId, newer.intentId);
      const snapshot = async () => (await db.query(`SELECT to_jsonb(i) AS intent, to_jsonb(c) AS claim, to_jsonb(ac) AS cycle, f.version,
        (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.id) FROM "EntryExposureClaimEvent" e WHERE e."claimId"=c.id) AS events
        FROM "OrderIntent" i JOIN "EntryExposureClaim" c ON c."orderIntentId"=i.id
        JOIN "ExternalSignalTradeCycleAccount" ac ON ac.id=i."externalSignalAccountCycleId"
        JOIN "ExternalSignalDispatchFence" f ON f."orderIntentId"=i.id WHERE i.id=$1`, [g.intentId])).rows;
      const before = await snapshot();
      expect(await classify(g.intentId)).toMatchObject({ ...terminal, workerClaimId: null, accountCycleId: g.accountCycleId,
        missingLocalBrokerOrder: { state: 'NO_DIAGNOSTIC_OBSERVED', events: [], unattributedEvents: [] } });
      expect(await snapshot()).toEqual(before);
      const malformed = await insertMissingOrderDiagnostic(db, g.claimId, g.intentId, true);
      const wrongIntent = await insertMissingOrderDiagnostic(db, g.claimId, newer.intentId);
      expect(await classify(g.intentId)).toMatchObject({ ...terminal,
        missingLocalBrokerOrder: { state: 'UNKNOWN', events: [], unattributedEvents: [malformed, wrongIntent] } });
      const first = await insertMissingOrderDiagnostic(db, g.claimId, g.intentId);
      const second = await insertMissingOrderDiagnostic(db, g.claimId, g.intentId);
      expect(await classify(g.intentId)).toMatchObject({ ...terminal,
        missingLocalBrokerOrder: { state: 'DIAGNOSTIC_OBSERVED', events: [first, second], unattributedEvents: [malformed, wrongIntent] } });
      expect(await classify(newer.intentId)).toMatchObject({ ...pending, accountCycleId: newer.accountCycleId,
        missingLocalBrokerOrder: { state: 'DIAGNOSTIC_OBSERVED', events: [newerEvent], unattributedEvents: [] } });
      expect(await classify(g.intentId, paperId + 1)).toBeNull();
      const withDiagnostics = await snapshot();
      await classify(g.intentId);
      expect(await snapshot()).toEqual(withDiagnostics);
    });

    it('reads claimed dispatch-unavailable refusal and stale claim recovery from the C2 services', async () => {
      const refused = await admitted('r2-claimed-refusal');
      expect(await svc.worker.processTradingViewOrderIntentForC2(refused.intentId)).toEqual({ outcome: 'C2_DISPATCH_REFUSED' });
      expect(await classify(refused.intentId)).toMatchObject({ ...terminal, workerClaimId: expect.any(Number) });

      const stale = await ready('r2-stale', { decision: false });
      expect(await classify(stale.intentId)).toMatchObject(pending);
      expect(await svc.worker.recoverTradingViewC2Claim(stale.intentId)).toEqual({ outcome: 'DEFINITE_NOT_SENT' });
      expect(await classify(stale.intentId)).toMatchObject({ ...terminal, workerClaimId: stale.workerClaimId });
    });

    it('keeps an atomic C2 refusal pending when a crash interrupts the later exposure release', async () => {
      const g = await ready('r2-interrupted', { decision: false });
      const reason = 'TRADINGVIEW_C2_BROKER_DISPATCH_UNAVAILABLE';
      const { appendNotSentEvidence } = await import('../../services/entry-delivery-evidence.service.js');
      await svc.prisma.$transaction(async tx => {
        await appendNotSentEvidence(tx, { claimId: g.claimId, orderIntentId: g.intentId, workerClaimId: g.workerClaimId,
          classification: 'NOT_SENT_PRE_DISPATCH', producer: 'TRADINGVIEW_C2_DISPATCH_UNAVAILABLE', source: 'WORKER', reason });
        await tx.orderIntent.update({ where: { id: g.intentId }, data: { status: 'blocked', blockReason: reason } });
      });
      expect(await classify(g.intentId)).toMatchObject({ classification: 'UNRESOLVED', reasonCode: 'C2_EXPOSURE_RELEASE_PENDING' });
      const { releaseUnsubmittedEntryExposureClaim } = await import('../../services/entry-exposure-claim.service.js');
      await releaseUnsubmittedEntryExposureClaim({ orderIntentId: g.intentId, reason });
      expect(await classify(g.intentId)).toMatchObject(terminal);
    });

    it.each([
      ['missing not-sent event', `DELETE FROM "EntryExposureClaimEvent" WHERE "claimId"=$1 AND "eventType"='NOT_SENT_EVIDENCE_RECORDED'`],
      ['duplicate contradictory producer', `INSERT INTO "EntryExposureClaimEvent" ("claimId","eventType","evidenceJson")
        SELECT "claimId","eventType","evidenceJson" || '{"producer":"TRADINGVIEW_C2_PRE_DISPATCH_RECOVERY"}'
        FROM "EntryExposureClaimEvent" WHERE "claimId"=$1 AND "eventType"='NOT_SENT_EVIDENCE_RECORDED'`],
      ['reordered events', `UPDATE "EntryExposureClaimEvent" SET id=DEFAULT WHERE "claimId"=$1 AND "eventType"='NOT_SENT_EVIDENCE_RECORDED'`],
      ['worker claim event after refusal', `UPDATE "EntryExposureClaimEvent" SET id=DEFAULT
        WHERE "claimId"=$1 AND "eventType"='WORKER_CLAIMED_FOR_SUBMISSION'`],
      ['mismatched producer', `UPDATE "EntryExposureClaimEvent" SET "evidenceJson"="evidenceJson" || '{"producer":"TRADINGVIEW_C2_PRE_DISPATCH_RECOVERY"}'
        WHERE "claimId"=$1 AND "eventType"='NOT_SENT_EVIDENCE_RECORDED'`],
      ['mismatched worker claim', `UPDATE "EntryExposureClaimEvent" SET "evidenceJson"="evidenceJson" || '{"workerClaimId":-1}'
        WHERE "claimId"=$1 AND "eventType"='NOT_SENT_EVIDENCE_RECORDED'`],
      ['mismatched intent', `UPDATE "EntryExposureClaimEvent" SET "evidenceJson"="evidenceJson" || '{"orderIntentId":-1}'
        WHERE "claimId"=$1 AND "eventType"='NOT_SENT_EVIDENCE_RECORDED'`],
      ['mismatched release reason', `UPDATE "EntryExposureClaim" SET "releaseReason"='different' WHERE id=$1`],
      ['submitting with released claim', `UPDATE "OrderIntent" SET status='submitting'
        WHERE id=(SELECT "orderIntentId" FROM "EntryExposureClaim" WHERE id=$1)`],
      ['uncertain delivery', `INSERT INTO "EntryExposureClaimEvent" ("claimId","eventType","evidenceJson")
        VALUES ($1,'BROKER_DELIVERY_UNCERTAIN','{}')`],
    ])('rejects released evidence with %s', async (_label, corrupt) => {
      const g = await admitted('r2-corrupt');
      expect(await svc.worker.processTradingViewOrderIntentForC2(g.intentId)).toEqual({ outcome: 'C2_DISPATCH_REFUSED' });
      await db.query('BEGIN');
      try {
        // Only the disposable database owner can create these contradictory historical fixtures.
        await db.query("SET LOCAL session_replication_role='replica'");
        await db.query(corrupt, [g.claimId]);
        await db.query('COMMIT');
      } catch (error) { await db.query('ROLLBACK'); throw error; }
      expect(await classify(g.intentId)).toMatchObject({ classification: 'INCONSISTENT_EVIDENCE' });
    });

    it('ignores another account’s broker client ID until attributable broker evidence appears', async () => {
      const g = await admitted('r2-broker-attribution');
      expect(await svc.worker.processTradingViewOrderIntentForC2(g.intentId)).toEqual({ outcome: 'C2_DISPATCH_REFUSED' });
      const siblingHolder = (await db.query(`INSERT INTO "User" (email,enabled,"createdAt","updatedAt")
        VALUES ($1,true,now(),now()) RETURNING id`, [`r2-${randomUUID()}@test`])).rows[0].id;
      const siblingId = (await db.query(`INSERT INTO "TradingAccount" ("accountHolderUserId","displayName",environment,
        status,"tradingEnabled","killSwitchEnabled","createdAt","updatedAt")
        VALUES ($1,'R2 sibling','PAPER','PAUSED',false,true,now(),now()) RETURNING id`, [siblingHolder])).rows[0].id;
      const siblingIntent = (await db.query(`INSERT INTO "OrderIntent"
        (source,symbol,side,"orderType","timeInForce",status,"clientOrderId","rawRequestJson","tradingAccountId","createdAt","updatedAt")
        VALUES ('manual',$1,'buy','market','day','received',$2,'{}',$3,now(),now()) RETURNING id`,
      [g.target.symbol, `r2-sibling-${randomUUID()}`, siblingId])).rows[0].id;
      await db.query(`INSERT INTO "BrokerOrder" ("orderIntentId","tradingAccountId",broker,"brokerOrderId","clientOrderId",
        symbol,side,status,"rawBrokerJson","updatedAt","securityId") VALUES ($1,$2,'alpaca',$3,$4,$5,'buy','accepted','{}',now(),$6)`,
      [siblingIntent, siblingId, randomUUID(), g.clientOrderId, g.target.symbol, g.target.securityId]);
      expect(await classify(g.intentId, siblingId)).toBeNull();
      expect(await classify(g.intentId)).toMatchObject(terminal);
      await db.query('BEGIN');
      try {
        await db.query("SET LOCAL session_replication_role='replica'");
        await brokerOrderFor(db, g.intentId, g.clientOrderId, g.target.securityId);
        await db.query('COMMIT');
      } catch (error) { await db.query('ROLLBACK'); throw error; }
      expect(await classify(g.intentId)).toMatchObject({
        classification: 'INCONSISTENT_EVIDENCE', reasonCode: 'UNEXPECTED_BROKER_ATTRIBUTION',
      });
    });
  });

  const tvInsertSql = (extraColumns: string[], extraValues: string[]) => `INSERT INTO "ExternalSignalBrokerDispatchConsumption" ("orderIntentId","executionObligationId","workerClaimId","marketPolicyDispatchConsumptionId","rolloutGenerationId","executionAuthorizationId","dispatchStateVersion","clientOrderId","fenceVersion","evidenceJson"${extraColumns.map(c => `,"${c}"`).join('')})
    SELECT o."orderIntentId", o.id, wc.id, $2, o."rolloutGenerationId", o."authorizationId", wc."dispatchStateVersion", o."clientOrderId", $3, '{}'${extraValues.map(v => `,${v}`).join('')}
    FROM "ExternalSignalEntryExecutionObligation" o JOIN "ExternalSignalBrokerWorkerClaim" wc ON wc."orderIntentId"=o."orderIntentId" WHERE o."orderIntentId"=$1`;

  /** The finalization protocol in raw SQL: MI consumption, fence read under lock, TradingView consumption with the validated version. */
  async function attemptPair(g: Ready, options: { isolation?: 'READ COMMITTED' | 'SERIALIZABLE'; fenceVersion?: 'current' | number | null; client?: Client; decisionId?: number;
    supplied?: Array<[column: string, sql: string]>; zone?: string; commit?: boolean; between?: (c: Client) => Promise<void> } = {}): Promise<Pair> {
    const client = options.client ?? await connect();
    try {
      if (options.zone) await client.query(`SET TIME ZONE '${options.zone}'`);
      await client.query(`BEGIN ISOLATION LEVEL ${options.isolation ?? 'READ COMMITTED'}`);
      if (options.isolation === 'SERIALIZABLE') await client.query(`SELECT 1 FROM "OrderIntent" WHERE id=$1`, [g.intentId]); // take the snapshot now
      const mi = (await client.query(`INSERT INTO "MarketPolicyBrokerDispatchConsumption" ("decisionId","orderIntentId","clientOrderId","evidenceJson") VALUES ($1,$2,$3,'{}') RETURNING id`, [options.decisionId ?? g.decisionId, g.intentId, g.clientOrderId])).rows[0].id as number;
      if (options.between) await options.between(client);
      const fence = async () => Number((await client.query(`SELECT version FROM "ExternalSignalDispatchFence" WHERE "orderIntentId"=$1 FOR UPDATE`, [g.intentId])).rows[0].version);
      const before = await fence();
      const afterMi = await fence();
      const supplied = options.fenceVersion === undefined || options.fenceVersion === 'current' ? before : options.fenceVersion;
      await client.query(tvInsertSql((options.supplied ?? []).map(([c]) => c), (options.supplied ?? []).map(([, v]) => v)), [g.intentId, mi, supplied]);
      const consumedFence = Number((await client.query(`SELECT "fenceVersion" FROM "ExternalSignalBrokerDispatchConsumption" WHERE "orderIntentId"=$1`, [g.intentId])).rows[0].fenceVersion);
      const after = await fence();
      if (options.commit === false) { await client.query('ROLLBACK'); return { ok: true, before, afterMi, after, consumedFence }; }
      await client.query('COMMIT');
      return { ok: true, before, afterMi, after, consumedFence };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      return { ok: false, error };
    } finally {
      if (options.zone) await client.query(`SET TIME ZONE 'UTC'`).catch(() => undefined);
      if (!options.client) await client.query('ROLLBACK').catch(() => undefined);
    }
  }
  const counts = async (intentId: number) => (await db.query(`SELECT (SELECT count(*)::int FROM "ExternalSignalBrokerDispatchConsumption" WHERE "orderIntentId"=$1) AS tv, (SELECT count(*)::int FROM "MarketPolicyBrokerDispatchConsumption" WHERE "orderIntentId"=$1) AS mi`, [intentId])).rows[0] as { tv: number; mi: number };
  const fenceNow = async (intentId: number) => Number((await db.query(`SELECT version FROM "ExternalSignalDispatchFence" WHERE "orderIntentId"=$1`, [intentId])).rows[0].version);
  const insertSendPermissionWith = (client: Client, intentId: number, expectedFence: number) => client.query(`
    INSERT INTO "ExternalSignalBrokerSendPermission"
      ("orderIntentId","tradingViewDispatchConsumptionId","marketPolicyDispatchConsumptionId","marketPolicyDispatchDecisionId",
       "executionObligationId","workerClaimId","entryExposureClaimId","tradingAccountId","securityId","clientOrderId",
       "executionAuthorizationId","prePermissionFenceVersion","evidenceJson")
    SELECT i.id,tv.id,mi.id,d.id,o.id,wc.id,c.id,i."tradingAccountId",ac."securityId",o."clientOrderId",o."authorizationId",$2,'{}'
    FROM "OrderIntent" i
    JOIN "ExternalSignalEntryExecutionObligation" o ON o."orderIntentId"=i.id
    JOIN "ExternalSignalBrokerWorkerClaim" wc ON wc."orderIntentId"=i.id
    JOIN "EntryExposureClaim" c ON c."orderIntentId"=i.id
    JOIN "ExternalSignalTradeCycleAccount" ac ON ac.id=o."accountCycleId"
    JOIN "ExternalSignalBrokerDispatchConsumption" tv ON tv."orderIntentId"=i.id
    JOIN "MarketPolicyBrokerDispatchConsumption" mi ON mi.id=tv."marketPolicyDispatchConsumptionId"
    JOIN "MarketPolicyBrokerDispatchDecision" d ON d.id=mi."decisionId"
    WHERE i.id=$1 RETURNING *`, [intentId, expectedFence]);
  const insertSendPermission = (intentId: number, expectedFence: number) => insertSendPermissionWith(db, intentId, expectedFence);
  const refused = async (g: Ready, pair: Pair, pattern: RegExp) => {
    expect(pair.ok, `${g.intentId}: the pair must be refused`).toBe(false);
    if (!pair.ok) expect(message(pair.error)).toMatch(pattern);
    expect(await counts(g.intentId)).toEqual({ tv: 0, mi: 0 });
  };
  const quarantineOff = async <T>(body: () => Promise<T>) => {
    await db.query(`ALTER TABLE "BrokerOrder" DISABLE TRIGGER "BrokerOrder_external_signal_quarantine"`);
    await db.query(`ALTER TABLE "BrokerActivity" DISABLE TRIGGER "BrokerActivity_external_signal_quarantine"`);
    try { return await body(); } finally {
      await db.query(`ALTER TABLE "BrokerOrder" ENABLE TRIGGER "BrokerOrder_external_signal_quarantine"`);
      await db.query(`ALTER TABLE "BrokerActivity" ENABLE TRIGGER "BrokerActivity_external_signal_quarantine"`);
    }
  };
  const brokerOrderFor = (c: Client, intentId: number, clientOrderId: string, securityId: number, brokerOrderId = `BO-${randomUUID()}`) =>
    c.query(`INSERT INTO "BrokerOrder" ("orderIntentId","tradingAccountId",broker,"brokerOrderId","clientOrderId",symbol,side,status,"rawBrokerJson","updatedAt","securityId") VALUES ($1,$2,'alpaca',$3,$4,'TVX','buy','accepted','{}',now(),$5) RETURNING id`, [intentId, paperId, brokerOrderId, clientOrderId, securityId]);

  beforeAll(async () => {
    vi.stubGlobal('fetch', fetchSpy);
    disposable = await createDisposablePostgresDatabase(process.env.DATABASE_URL!, 'c3b21g');
    await disposable.migrate();
    const deadlocksBefore = await disposable.deadlockCount();
    reportDeadlocks = async () => {
      const deadlocksAfter = await disposable.deadlockCount();
      console.info(`[deadlocks] external-signal-c3b2-1-consumption-guard: ${deadlocksBefore} -> ${deadlocksAfter} (delta ${deadlocksAfter - deadlocksBefore})`);
    };
    process.env.DATABASE_URL = disposable.url;
    db = await connect(); observer = await connect();
    fx = await createTradingViewGraphFixture(db);
    ({ paperId, ownerId } = fx);
    vi.stubEnv('AI_TRADER_ADMIN_API_KEY', adminKey);
    const app = express();
    app.use('/api/operational-attention', (await import('../../routes/operational-attention.routes.js')).default);
    app.use('/api/order-intents', (await import('../../routes/order-intents.routes.js')).default);
    app.use((await import('../../middleware/error-handler.js')).errorHandler);
    recoveryServer = app.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => recoveryServer.once('listening', resolve));
    const address = recoveryServer.address();
    if (!address || typeof address === 'string') throw new Error('Recovery API has no TCP address');
    recoveryUrl = `http://127.0.0.1:${address.port}/api/order-intents/trading-accounts`;
    attentionUrl = `http://127.0.0.1:${address.port}/api/operational-attention/trading-accounts`;
    svc = {
      authority: await import('../../services/external-signal-execution-authority.service.js'),
      enforcement: await import('../../services/assignment-market-policy-enforcement-authorization.service.js'),
      enrollment: await import('../../services/assignment-market-policy-enrollment.service.js'),
      worker: await import('../../services/external-signal-broker-worker.service.js'),
      admission: await import('../../services/external-signal-entry-admission.service.js'),
      dispatch: await import('../../services/market-policy-broker-dispatch.service.js'),
      ingestion: await import('../../services/external-signal-ingestion.service.js'),
      policy: await import('../../services/strategy-market-policy.service.js'),
      prisma: (await import('../prisma.js')).prisma,
    };
    // Market Intelligence: an ACTIVE policy for the fixture strategy, the runtime rollout and a fresh regime composition.
    const policy = await import('../../services/strategy-market-policy.service.js');
    const created = await policy.createStrategyMarketPolicy(fx.strategyId, ownerId, 'C3B.2-1 policy');
    const draft = created.revisions[0]!;
    const saved = await policy.saveStrategyMarketPolicyRevision(fx.strategyId, draft.id, {
      expectedConfigurationFingerprint: draft.configurationFingerprint,
      rules: draft.dimensionRules.map(rule => ({ dimension: rule.dimension, algorithmVersion: rule.algorithmVersion, requirement: rule.dimension === 'TREND' ? 'REQUIRED' as const : 'IGNORED' as const, allowedStates: rule.dimension === 'TREND' ? ['UP'] : [] })),
    }, ownerId);
    await policy.activateStrategyMarketPolicyRevision(fx.strategyId, saved.id, saved.configurationFingerprint, ownerId);
    await (await import('../../services/market-policy-enforcement-rollout.service.js')).setMarketPolicyEnforcementRuntimeRollout(true, { expectedVersion: 0, reason: 'C3B.2-1 acceptance' }, ownerId);
    const observedAt = new Date(); const validUntil = new Date(observedAt.getTime() + 6 * 3_600_000);
    const dimensions = [['TREND', 'TREND_V1', 'UP'], ['VOLATILITY', 'VOLATILITY_V1', 'NORMAL'], ['BREADTH', 'BREADTH_V1', 'MIXED'], ['PARTICIPATION', 'PARTICIPATION_V1', 'NORMAL'], ['INTRADAY_STRESS', 'INTRADAY_STRESS_V1', 'NORMAL']] as const;
    const sources: Array<{ dimension: string; version: string; state: string; id: number }> = [];
    for (const [dimension, version, state] of dimensions) {
      const row = await db.query(`INSERT INTO "MarketRegimeDimensionAssessment" (dimension,"algorithmVersion","evidenceSchemaVersion","targetAt","sessionDate",attempt,status,"rawState","effectiveState","dataThroughAt","validUntil","startedAt","completedAt","evidenceJson") VALUES ($1,$2,1,$3,DATE '2026-10-28',1,'VALID',$4,$4,$3,$5,$3,$3,'{}') RETURNING id`, [dimension, version, observedAt, state, validUntil]);
      sources.push({ dimension, version, state, id: row.rows[0].id });
    }
    await db.query('BEGIN');
    const compositionId = (await db.query(`INSERT INTO "MarketRegimeAssessment" ("compositionVersion","evidenceSchemaVersion","targetAt","observedAt","dataThroughAt","validUntil","publicationStatus","evidenceHealth","sourceSetFingerprint","startedAt","completedAt","evidenceJson") VALUES ('MARKET_REGIME_COMPOSITION_V1',1,$1,$1,$1,$2,'SUCCEEDED','COMPLETE',$3,$1,$1,'{}') RETURNING id`, [observedAt, validUntil, randomUUID().replaceAll('-', '').repeat(2)])).rows[0].id;
    for (const [ordinal, source] of sources.entries()) await db.query(`INSERT INTO "MarketRegimeAssessmentSource" ("marketRegimeAssessmentId",dimension,"requiredAlgorithmVersion","expectedTargetAt","sourceAssessmentId","sourceEvidenceSchemaVersion","sourceAttempt","sourceStatus","sourceTargetAt","sourceCompletedAt","sourceDataThroughAt","sourceValidUntil","sourceRawState","sourceEffectiveState",health,"reasonCode",ordinal,"evidenceJson") VALUES ($1,$2,$3,$4,$5,1,1,'VALID',$4,$4,$4,$6,$7,$7,'AVAILABLE',NULL,$8,'{}')`, [compositionId, source.dimension, source.version, observedAt, source.id, validUntil, source.state, ordinal + 1]);
    await db.query('COMMIT');
    await newDeadlocks();
  }, 300_000);

  afterEach(async () => { await restoreAccount(); });

  afterAll(async () => {
    if (recoveryServer) {
      recoveryServer.closeAllConnections();
      await new Promise<void>((resolve, reject) => recoveryServer.close(error => error ? reject(error) : resolve()));
    }
    vi.unstubAllEnvs();
    for (const client of open) await client.query('ROLLBACK').catch(() => undefined);
    await (await import('../../services/trading-account-workflow-lock.service.js')).closeTradingAccountWorkflowLockPool().catch(() => undefined);
    await svc?.prisma.$disconnect();
    for (const client of open) await client.end().catch(() => undefined);
    try {
      await reportDeadlocks?.();
    } finally {
      await disposable?.drop();
    }
    vi.unstubAllGlobals();
  });

  // =============================================================================================================
  it('authorizes the exact path account without writing bearer session or lifecycle state', async () => {
    const g = await ready('recovery-api-member', { decision: false });
    const user = await svc.prisma.user.create({ data: { email: `${randomUUID()}@test`, platformRole: 'ACCOUNT_USER' } });
    const token = randomUUID();
    const session = await svc.prisma.userSession.create({ data: {
      userId: user.id, tokenHash: createHash('sha256').update(token).digest('hex'),
      expiresAt: new Date(Date.now() + 60_000),
    } });
    const bearer = { authorization: `Bearer ${token}` };
    expect((await readRecovery(paperId, g.intentId, {})).status).toBe(401);
    expect((await readRecovery(paperId, g.intentId, bearer)).status).toBe(403);
    expect((await readRecovery(`${paperId}junk`, g.intentId, bearer)).status).toBe(400);
    await svc.prisma.tradingAccountMembership.create({ data: { tradingAccountId: paperId, userId: user.id } });
    expect((await readRecovery(paperId, 2_147_483_647, bearer)).status).toBe(404);
    const diagnostic = await insertMissingOrderDiagnostic(db, g.claimId, g.intentId);
    const attentionSnapshot = async () => (await db.query(`
      SELECT (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.id) FROM "OperationalAttention" a) AS attention,
        (SELECT jsonb_agg(to_jsonb(e) ORDER BY e."operationalAttentionId", e."systemEventId")
          FROM "OperationalAttentionSystemEvent" e) AS links
    `)).rows;
    const attentionBefore = await attentionSnapshot();
    const fence = await fenceNow(g.intentId);
    const response = await readRecovery(paperId, g.intentId, bearer);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toMatchObject({ tradingAccountId: paperId, orderIntentId: g.intentId,
      classification: 'UNRESOLVED', authority: 'OBSERVATION_ONLY',
      missingLocalBrokerOrder: { state: 'DIAGNOSTIC_OBSERVED', events: [diagnostic], unattributedEvents: [] } });
    expect(await attentionSnapshot()).toEqual(attentionBefore);
    expect(await svc.prisma.userSession.findUnique({ where: { id: session.id } })).toEqual(session);
    expect(await fenceNow(g.intentId)).toBe(fence);
    expect(fetchSpy).not.toHaveBeenCalled();
    await db.query('BEGIN');
    try {
      await db.query("SET LOCAL session_replication_role='replica'");
      await db.query(`UPDATE "TradingAccount" SET environment='LIVE' WHERE id=$1`, [paperId]);
      await db.query('COMMIT');
      expect((await readRecovery(paperId, g.intentId, bearer)).status).toBe(404);
    } finally {
      await db.query('ROLLBACK');
      await db.query('BEGIN');
      await db.query("SET LOCAL session_replication_role='replica'");
      await db.query(`UPDATE "TradingAccount" SET environment='PAPER' WHERE id=$1`, [paperId]);
      await db.query('COMMIT');
    }
  });

  it.each([
    new Error('private classifier diagnostics'),
    new Prisma.PrismaClientInitializationError('private connection diagnostics', 'test', 'P1001'),
    new Prisma.PrismaClientKnownRequestError('private transaction expiry diagnostics', { code: 'P2028', clientVersion: 'test' }),
  ])('fails closed for classifier errors ($name)', async failure => {
    const transaction = vi.spyOn(svc.prisma, '$transaction').mockRejectedValueOnce(failure);
    try {
      const response = await readRecovery(paperId, 1);
      expect(response.status).toBe(500);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({
        error: 'HttpError', message: 'TradingView recovery classification is unavailable.', details: null,
      });
      expect(transaction).toHaveBeenCalledTimes(1);
    } finally {
      transaction.mockRestore();
    }
  });

  describe('the legitimate pair', () => {
    it('uses the real test-only finalizer to commit one atomic pair and recover duplicates or a lost commit acknowledgement', async () => {
      const g = await ready('service-finalizer', { decision: false });
      const before = await fenceNow(g.intentId);
      const first = await svc.worker.finalizeTradingViewDispatch(g.intentId, {
        db: svc.prisma,
        afterCommit: async () => { throw new Error('SIMULATED_LOST_COMMIT_ACKNOWLEDGEMENT'); },
      });
      expect(first).toMatchObject({ outcome: 'ALREADY_AUTHORIZED', orderIntentId: g.intentId });
      expect(await counts(g.intentId)).toEqual({ tv: 1, mi: 1 });
      // D persists a new decision (+1) and F's TradingView consumption performs the one post-pair bump (+1).
      expect(await fenceNow(g.intentId)).toBe(before + 2);
      const duplicate = await svc.worker.finalizeTradingViewDispatch(g.intentId);
      expect(duplicate).toMatchObject({ outcome: 'ALREADY_AUTHORIZED', tradingViewConsumptionId: first.tradingViewConsumptionId, marketPolicyConsumptionId: first.marketPolicyConsumptionId });
      expect(duplicate.authorizationDeadlineAt).toEqual(first.authorizationDeadlineAt);
      expect(await counts(g.intentId)).toEqual({ tv: 1, mi: 1 });
      expect(fetchSpy).not.toHaveBeenCalled();
    }, 180_000);

    it('rejects the standalone Market Intelligence entry point for a marked TradingView intent before preparing a decision', async () => {
      const g = await ready('standalone-refused', { decision: false });
      await expect(svc.dispatch.prepareEntryBrokerDispatch({ orderIntentId: g.intentId, tradingAccountId: paperId, symbol: g.target.symbol, clientOrderId: g.clientOrderId }))
        .rejects.toMatchObject({ reasonCode: 'TECHNICAL_FAILURE_TRADINGVIEW_REQUIRES_PAIRED_CONSUMPTION', deliveryClassification: 'DEFINITELY_NOT_SENT' });
      expect((await db.query(`SELECT count(*)::int n FROM "MarketPolicyBrokerDispatchDecision" WHERE "orderIntentId"=$1`, [g.intentId])).rows[0].n).toBe(1);
      expect(await counts(g.intentId)).toEqual({ tv: 0, mi: 0 });
    }, 180_000);

    it('lets exactly one of three competing finalizers commit without false technical-failure evidence or post-pair fence movement', async () => {
      const g = await ready('service-competing', { decision: false });
      const settled = await Promise.allSettled([
        svc.worker.finalizeTradingViewDispatch(g.intentId),
        svc.worker.finalizeTradingViewDispatch(g.intentId),
        svc.worker.finalizeTradingViewDispatch(g.intentId),
      ]);
      expect(settled.every(result => result.status === 'fulfilled'), settled.map(result => result.status === 'rejected' ? message(result.reason) : result.value.outcome).join(', ')).toBe(true);
      const values = settled.filter((result): result is PromiseFulfilledResult<Awaited<ReturnType<typeof svc.worker.finalizeTradingViewDispatch>>> => result.status === 'fulfilled').map(result => result.value);
      expect(new Set(values.map(value => value.tradingViewConsumptionId)).size).toBe(1);
      expect(await counts(g.intentId)).toEqual({ tv: 1, mi: 1 });
      expect((await db.query(`SELECT count(*)::int n FROM "MarketPolicyBrokerDispatchDecision" WHERE "orderIntentId"=$1 AND (outcome='TECHNICAL_FAILURE' OR "dispatchDisposition"='NOT_SENT_TECHNICAL_FAILURE')`, [g.intentId])).rows[0].n).toBe(0);
      expect((await db.query(`SELECT count(*)::int n FROM "SystemEvent" WHERE "entityType"='orderIntent' AND "entityId"=$1 AND type='MARKET_POLICY_BROKER_DISPATCH_TECHNICAL_FAILURE'`, [g.intentId])).rows[0].n).toBe(0);
      const fence = await fenceNow(g.intentId);
      await Promise.all([svc.worker.finalizeTradingViewDispatch(g.intentId), svc.worker.finalizeTradingViewDispatch(g.intentId)]);
      expect(await fenceNow(g.intentId)).toBe(fence);
      expect(fetchSpy).not.toHaveBeenCalled();
    }, 180_000);

    it('blocks a duplicate reread behind an uncommitted pair and returns that pair after commit', async () => {
      const g = await ready('service-uncommitted-pair', { decision: false });
      let release!: () => void;
      let entered!: () => void;
      const inside = new Promise<void>(resolve => { entered = resolve; });
      const gate = new Promise<void>(resolve => { release = resolve; });
      const first = svc.worker.finalizeTradingViewDispatch(g.intentId, { beforeCommit: async () => { entered(); await gate; } });
      await inside;
      const base = await waiters();
      const second = svc.worker.finalizeTradingViewDispatch(g.intentId);
      await untilWaiters(base + 1, 'duplicate reread queued at the rollout synchronization boundary');
      release();
      const [a, b] = await Promise.all([first, second]);
      expect(a.tradingViewConsumptionId).toBe(b.tradingViewConsumptionId);
      expect(await counts(g.intentId)).toEqual({ tv: 1, mi: 1 });
      expect(fetchSpy).not.toHaveBeenCalled();
    }, 180_000);

    it('keeps a committed pair readable after account and execution authorization changes and uses authorization-only MI semantics', async () => {
      const g = await ready('service-pair-lifecycle', { decision: false });
      const first = await svc.worker.finalizeTradingViewDispatch(g.intentId);
      await svc.authority.revokeExternalSignalEntryExecutionAuthorization(paperId, g.target.assignmentId, g.target.authorizationId, 'post-pair idempotency proof', ownerId);
      await db.query(`UPDATE "TradingAccount" SET status='PAUSED',"tradingEnabled"=false,"killSwitchEnabled"=true WHERE id=$1`, [paperId]);
      const again = await svc.worker.finalizeTradingViewDispatch(g.intentId);
      expect(again).toMatchObject({ outcome: 'ALREADY_AUTHORIZED', tradingViewConsumptionId: first.tradingViewConsumptionId, marketPolicyConsumptionId: first.marketPolicyConsumptionId });
      const evidence = (await db.query(`SELECT "evidenceJson" FROM "MarketPolicyBrokerDispatchConsumption" WHERE id=$1`, [first.marketPolicyConsumptionId])).rows[0].evidenceJson;
      expect(evidence.semantics).toBe('PAIRED_TRADINGVIEW_AUTHORIZATION_ONLY; NO_BROKER_REQUEST; C3C_SEND_PERMIT_REQUIRED');
      expect(fetchSpy).not.toHaveBeenCalled();
    }, 180_000);

    it('refuses a current account pause in F and rolls back both consumptions', async () => {
      const g = await ready('service-paused', { decision: false });
      await db.query(`UPDATE "TradingAccount" SET status='PAUSED',"tradingEnabled"=false,"killSwitchEnabled"=true WHERE id=$1`, [paperId]);
      await expect(svc.worker.finalizeTradingViewDispatch(g.intentId)).rejects.toMatchObject({ reasonCode: 'TRADINGVIEW_ACCOUNT_NOT_ELIGIBLE' });
      expect(await counts(g.intentId)).toEqual({ tv: 0, mi: 0 });
      expect(fetchSpy).not.toHaveBeenCalled();
    }, 180_000);

    it.each(['READ COMMITTED', 'SERIALIZABLE'] as const)('commits under %s with no caller pre-locks; fenceVersion is the validated pre-consumption version and the fence moves once, after the pair', async isolation => {
      const g = await ready(`pair-${isolation}`);
      const result = await attemptPair(g, { isolation });
      expect(result.ok, result.ok ? '' : message(result.error)).toBe(true);
      if (!result.ok) return;
      // The Market Intelligence consumption is deliberately not fenced: the version F read is unchanged by it.
      expect(result.afterMi).toBe(result.before);
      expect(result.consumedFence).toBe(result.before);
      expect(result.after).toBe(result.before + 1);
      expect(await fenceNow(g.intentId)).toBe(result.before + 1);
      expect(await counts(g.intentId)).toEqual({ tv: 1, mi: 1 });
      const row = (await db.query(`SELECT c."authorizedAt", c."authorizationDeadlineAt", s."receivedAt", c."consumedAt" FROM "ExternalSignalBrokerDispatchConsumption" c JOIN "ExternalSignalEntryExecutionObligation" o ON o.id=c."executionObligationId" JOIN "Signal" s ON s.id=o."entrySignalId" WHERE c."orderIntentId"=$1`, [g.intentId])).rows[0];
      expect(row.authorizationDeadlineAt.getTime()).toBeLessThanOrEqual(row.authorizedAt.getTime() + 30_000);
      expect(row.authorizationDeadlineAt.getTime()).toBeLessThanOrEqual(row.receivedAt.getTime() + 120_000);
      expect(row.authorizationDeadlineAt.getTime()).toBeGreaterThan(row.authorizedAt.getTime());
    }, 120_000);

    it('leaves the fence at v and no row anywhere when the pair is rolled back, and a retry then succeeds at v+1', async () => {
      const g = await ready('pair-rollback');
      const v = await fenceNow(g.intentId);
      const first = await attemptPair(g, { commit: false });
      expect(first.ok).toBe(true);
      expect(await fenceNow(g.intentId)).toBe(v);
      expect(await counts(g.intentId)).toEqual({ tv: 0, mi: 0 });
      const retry = await attemptPair(g);
      expect(retry.ok, retry.ok ? '' : message(retry.error)).toBe(true);
      expect(await fenceNow(g.intentId)).toBe(v + 1);
    }, 120_000);

    it('rejects a stale, advanced or NULL fenceVersion, and caller-supplied authorizedAt / authorizationDeadlineAt', async () => {
      const g = await ready('pair-fence-values');
      const v = await fenceNow(g.intentId);
      for (const wrong of [v - 1, v + 1, null]) await refused(g, await attemptPair(g, { fenceVersion: wrong }), /fence version is stale or missing/);
      await refused(g, await attemptPair(g, { supplied: [['authorizedAt', 'now()']] }), /database-stamped and cannot be supplied/);
      await refused(g, await attemptPair(g, { supplied: [['authorizationDeadlineAt', `now() + interval '1 hour'`]] }), /database-stamped and cannot be supplied/);
      expect(await fenceNow(g.intentId)).toBe(v);
      const ok = await attemptPair(g);
      expect(ok.ok, ok.ok ? '' : message(ok.error)).toBe(true);
    }, 120_000);

    it('rejects a second pair for the same intent and makes the stored pair immutable', async () => {
      const g = await ready('pair-once');
      expect((await attemptPair(g)).ok).toBe(true);
      const again = await attemptPair(g);
      expect(again.ok).toBe(false);
      for (const sql of [`UPDATE "ExternalSignalBrokerDispatchConsumption" SET "fenceVersion"=1 WHERE "orderIntentId"=$1`, `UPDATE "ExternalSignalBrokerDispatchConsumption" SET "authorizationDeadlineAt"=now() + interval '1 day' WHERE "orderIntentId"=$1`, `DELETE FROM "ExternalSignalBrokerDispatchConsumption" WHERE "orderIntentId"=$1`]) {
        await expect(db.query(sql, [g.intentId])).rejects.toThrow(/immutable/);
      }
    }, 120_000);

    it('produces no broker call, BrokerOrder or BrokerActivity', async () => {
      const g = await ready('pair-no-broker');
      expect((await attemptPair(g)).ok).toBe(true);
      expect((await db.query(`SELECT (SELECT count(*)::int FROM "BrokerOrder" WHERE "orderIntentId"=$1) o, (SELECT count(*)::int FROM "BrokerActivity" WHERE "orderIntentId"=$1) a`, [g.intentId])).rows[0]).toEqual({ o: 0, a: 0 });
      expect(fetchSpy).not.toHaveBeenCalled();
    }, 120_000);

    it('does not bump the fence for a standalone Market Intelligence consumption of a marked intent (the deferred pair check refuses it at commit)', async () => {
      const g = await ready('mi-only');
      const v = await fenceNow(g.intentId);
      const client = await connect();
      await client.query('BEGIN');
      try {
        await client.query(`INSERT INTO "MarketPolicyBrokerDispatchConsumption" ("decisionId","orderIntentId","clientOrderId","evidenceJson") VALUES ($1,$2,$3,'{}')`, [g.decisionId, g.intentId, g.clientOrderId]);
        expect(Number((await client.query(`SELECT version FROM "ExternalSignalDispatchFence" WHERE "orderIntentId"=$1`, [g.intentId])).rows[0].version)).toBe(v);
        await expect(client.query('COMMIT')).rejects.toThrow(/requires paired final-dispatch consumptions/);
      } finally { await client.query('ROLLBACK').catch(() => undefined); await client.end().catch(() => undefined); }
      expect(await fenceNow(g.intentId)).toBe(v);
    }, 120_000);
  });

  describe('C3C.1B.1 broker-inert atomic send-consumption foundation', () => {
    it('pins the actual BEFORE INSERT trigger order with the relational C3C prelude ahead of C2 writes', async () => {
      const rows = (await db.query(`SELECT t.tgname
        FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname=current_schema() AND c.relname='EntryExposureClaimEvent' AND NOT t.tgisinternal
          AND (t.tgtype & 1)=1 AND (t.tgtype & 2)=2 AND (t.tgtype & 4)=4
        ORDER BY t.tgname`)).rows.map(row => row.tgname as string);
      expect(rows.slice(0, 3)).toEqual([
        'EntryExposureClaimEvent_external_signal_c1_c3c_graph_lock',
        'EntryExposureClaimEvent_external_signal_c2_delivery_fence',
        'EntryExposureClaimEvent_external_signal_c2_not_sent_guard',
      ]);
    });


    describe('C3C.1B.2A atomic never-sent withdrawal', () => {
      const classify = async (g: Ready, accountId = paperId) => {
        const { classifyTradingViewEntryRecovery } = await import('../../services/external-signal-entry-recovery-classification.service.js');
        const result = await classifyTradingViewEntryRecovery(accountId, g.intentId);
        if (accountId > 0) await expectRecoveryProjection(g.intentId, accountId, result);
        return result;
      };
      const reason = 'TRADINGVIEW_C3C_WITHDRAWAL';
      const setup = async (label: string, permissioned = false) => {
        const g = await ready(`withdrawal-${label}`, { decision: false });
        await svc.worker.finalizeTradingViewDispatch(g.intentId);
        if (permissioned) await insertSendPermission(g.intentId, await fenceNow(g.intentId));
        return g;
      };
      const revoke = (g: Ready) => svc.authority.revokeExternalSignalEntryExecutionAuthorization(
        paperId, g.target.assignmentId, g.target.authorizationId, 'withdrawal fixture', ownerId);
      const acceptExit = async (c: Client, g: Ready) => {
        const exit = await c.query(`INSERT INTO "Signal" ("signalSourceId","strategySignalBindingId","strategyId","securityId","schemaVersion",
          "externalEventId","externalTradeCycleRef","eventFingerprint","strategyRevision","strategySignalRevisionId","externalSignalTradeCycleId",
          event,symbol,timeframe,"signalTime","canonicalPayloadHash")
          SELECT "signalSourceId","strategySignalBindingId","strategyId","securityId",2,$2,"externalTradeCycleRef",$3,"strategyRevision",
          "strategySignalRevisionId","externalSignalTradeCycleId",'EXIT_LONG',symbol,timeframe,now(),repeat('e',64) FROM "Signal" WHERE id=$1 RETURNING id`,
        [g.signalId,`exit:${randomUUID()}`,randomUUID()]);
        await c.query(`INSERT INTO "ExternalSignalCorrelationWork" ("signalId",status,"attemptCount","nextAttemptAt","createdAt","updatedAt")
          VALUES ($1,'PENDING',0,now(),now(),now())`, [exit.rows[0].id]);
      };
      const resolveWithdrawal = (c: Client, g: Ready) => c.query(`
        INSERT INTO public."ExternalSignalBrokerSendResolution"
          ("orderIntentId","permissionId","tradingViewDispatchConsumptionId","marketPolicyDispatchConsumptionId",outcome,"evidenceJson")
        SELECT tv."orderIntentId",p.id,tv.id,tv."marketPolicyDispatchConsumptionId",'WITHDRAWN_NEVER_SENT','{"reason":"caller cannot classify"}'
        FROM "ExternalSignalBrokerDispatchConsumption" tv LEFT JOIN "ExternalSignalBrokerSendPermission" p
          ON p."orderIntentId"=tv."orderIntentId" WHERE tv."orderIntentId"=$1 RETURNING *`, [g.intentId]);
      const append = (c: Client, g: Ready, event: string) => c.query(`
        INSERT INTO "EntryExposureClaimEvent" ("claimId","eventType","evidenceJson")
          VALUES ($1,$2,jsonb_build_object('producer',$3::text))`, [g.claimId,event,reason]);
      const diagnostic = (c: Client, g: Ready) => c.query(`
        INSERT INTO "EntryExposureClaimEvent" ("claimId","eventType","evidenceJson") VALUES ($1,'WITHDRAWAL_TEST_DIAGNOSTIC','{}')`, [g.claimId]);
      const localFence = async (c: Client, g: Ready) =>
        Number((await c.query(`SELECT version FROM "ExternalSignalDispatchFence" WHERE "orderIntentId"=$1`, [g.intentId])).rows[0].version);
      const withdraw = async (c: Client, g: Ready, stopAt = 5, extra = false) => {
        await c.query('BEGIN ISOLATION LEVEL READ COMMITTED');
        try {
          const r = (await resolveWithdrawal(c,g)).rows[0];
          const start = Number(r.preResolutionFenceVersion);
          expect(await localFence(c,g)).toBe(start);
          expect((await c.query('SELECT pg_current_xact_id()::text AS xid')).rows[0].xid).toBe(r.resolutionTransactionId);
          if (stopAt >= 2) {
            await append(c,g,'NOT_SENT_EVIDENCE_RECORDED');
            expect(await localFence(c,g)).toBe(start + 2);
          }
          if (stopAt >= 3) {
            await c.query(`UPDATE "OrderIntent" SET status='blocked',"blockReason"=$2 WHERE id=$1`, [g.intentId,reason]);
            expect(await localFence(c,g)).toBe(start + 3);
          }
          if (stopAt >= 4) {
            await c.query(`UPDATE "EntryExposureClaim" SET status='RELEASED',"releasedAt"=clock_timestamp() AT TIME ZONE 'UTC',"releaseReason"=$2 WHERE id=$1`, [g.claimId,reason]);
            expect(await localFence(c,g)).toBe(start + 4);
          }
          if (stopAt >= 5) {
            await append(c,g,'RELEASED_NO_BROKER_EXPOSURE');
            expect(await localFence(c,g)).toBe(start + 5);
          }
          if (extra) {
            await c.query('SET CONSTRAINTS ALL IMMEDIATE');
            await diagnostic(c,g);
          }
          await c.query('COMMIT');
          return r;
        } catch (error) {
          await c.query('ROLLBACK');
          throw error;
        }
      };
      const snapshot = async (g: Ready) => (await db.query(`
        SELECT i.status AS intent,c.status AS claim,f.version,
          (SELECT count(*)::int FROM "ExternalSignalBrokerSendResolution" WHERE "orderIntentId"=i.id) AS resolutions,
          (SELECT count(*)::int FROM "EntryExposureClaimEvent" WHERE "claimId"=c.id) AS events
        FROM "OrderIntent" i JOIN "EntryExposureClaim" c ON c."orderIntentId"=i.id
        JOIN "ExternalSignalDispatchFence" f ON f."orderIntentId"=i.id WHERE i.id=$1`, [g.intentId])).rows[0];

      it.each([false,true])('classifies durable revocation and commits all writes with permission=%s', async permissioned => {
        const g = await setup(`revoked-${permissioned}`,permissioned);
        const initial = await snapshot(g);
        expect(await classify(g)).toMatchObject({
          classification: 'ACTIVE_AUTHORIZATION', reasonCode: permissioned ? 'UNEXPIRED_PERMISSION' : 'UNEXPIRED_PAIR',
          accountCycleId: g.accountCycleId, exposureClaimId: g.claimId,
        });
        expect(await classify(g, -1)).toBeNull();
        expect(await snapshot(g)).toEqual(initial);
        await revoke(g);
        expect(await classify(g)).toMatchObject({
          classification: 'UNRESOLVED', withdrawalSignals: { authorizationRevoked: true },
        });
        const before = await snapshot(g);
        const r = await withdraw(db,g);
        expect(r.evidenceJson.reason).toBe('EXECUTION_AUTHORIZATION_REVOKED');
        expect(r.permissionId !== null).toBe(permissioned);
        expect(await snapshot(g)).toEqual({ intent: 'blocked', claim: 'RELEASED', version: String(Number(before.version)+5), resolutions: 1, events: before.events+2 });
        await append(db, g, 'SUBMITTED_ORDER_LOCAL_BROKER_ORDER_MISSING');
        expect(await classify(g)).toMatchObject({ classification: 'DEFINITIVELY_WITHDRAWN', resolutionId: r.id });
        await expect(resolveWithdrawal(db,g)).rejects.toThrow(/TRADINGVIEW_WITHDRAWAL/);
        expect(fetchSpy).not.toHaveBeenCalled();
      });

      it.each([false, true])('distinguishes expiry and contradictory pair evidence with permission=%s', async permissioned => {
        const g = await setup(`classify-expiry-${permissioned}`, permissioned);
        // Age the entire historical authorization consistently in this disposable fixture.
        await db.query('BEGIN');
        await db.query("SET LOCAL session_replication_role='replica'");
        await db.query(`UPDATE "ExternalSignalBrokerDispatchConsumption"
          SET "authorizedAt"=statement_timestamp()-interval '2 seconds',
              "authorizationDeadlineAt"=statement_timestamp()-interval '1 second'
          WHERE "orderIntentId"=$1`, [g.intentId]);
        if (permissioned) await db.query(`UPDATE "ExternalSignalBrokerSendPermission" p
          SET "effectiveDeadlineAt"=tv."authorizationDeadlineAt",
            "permittedAt"=tv."authorizedAt"+interval '100 milliseconds'
          FROM "ExternalSignalBrokerDispatchConsumption" tv WHERE p."orderIntentId"=$1 AND tv."orderIntentId"=$1`, [g.intentId]);
        await db.query('COMMIT');
        expect(await classify(g)).toMatchObject({
          classification: permissioned ? 'EXPIRED_PERMISSION_WITHOUT_RESOLUTION' : 'EXPIRED_PAIR_WITHOUT_PERMISSION',
          withdrawalSignals: { deadlineExpired: true },
        });
        await db.query('BEGIN');
        await db.query("SET LOCAL session_replication_role='replica'");
        await db.query(`UPDATE "MarketPolicyBrokerDispatchConsumption" SET "clientOrderId"='wrong' WHERE "orderIntentId"=$1`, [g.intentId]);
        await db.query('COMMIT');
        expect(await classify(g)).toMatchObject({
          classification: 'INCONSISTENT_EVIDENCE', reasonCode: 'AUTHORIZATION_PAIR_MISMATCH',
        });
      });

      it('keeps a sibling account, legacy intent and foreign broker attribution outside the attempt', async () => {
        const foreignHolder = (await db.query(`INSERT INTO "User" (email,"platformRole",enabled,"createdAt","updatedAt")
          VALUES ($1,'SYSTEM_OWNER',true,now(),now()) RETURNING id`, [`classification-${randomUUID()}@test`])).rows[0].id;
        const foreign = (await db.query(`INSERT INTO "TradingAccount"
          ("accountHolderUserId","displayName",environment,status,"tradingEnabled","killSwitchEnabled","tradingBlocked","createdAt","updatedAt")
          VALUES ($1,'Classification sibling','PAPER','ACTIVE',true,false,false,now(),now()) RETURNING id`, [foreignHolder])).rows[0].id;
        const g = await ready('account-scope', { decision: false, siblingAccountId: foreign });
        await svc.worker.finalizeTradingViewDispatch(g.intentId);
        const legacy = (await db.query(`INSERT INTO "OrderIntent"
          (source,symbol,side,"orderType","timeInForce",status,"clientOrderId","rawRequestJson","tradingAccountId","createdAt","updatedAt")
          VALUES ('manual',$1,'buy','market','day','received',$2,'{}',$3,now(),now()) RETURNING id`,
        [g.target.symbol, `legacy-${randomUUID()}`, foreign])).rows[0].id;
        const foreignClaim = await svc.prisma.entryExposureClaim.create({ data: {
          tradingAccountId: foreign, securityId: g.target.securityId, orderIntentId: legacy,
          ownerKey: `order-intent:${legacy}`,
        } });
        await insertMissingOrderDiagnostic(db, foreignClaim.id, g.intentId);
        expect(await classify({ ...g, intentId: legacy }, foreign)).toBeNull();
        expect(await classify(g, foreign)).toBeNull();
        await db.query(`INSERT INTO "BrokerOrder" ("orderIntentId","tradingAccountId",broker,"brokerOrderId","clientOrderId",
          symbol,side,status,"rawBrokerJson","updatedAt","securityId")
          VALUES ($1,$2,'alpaca',$3,$4,$5,'buy','accepted','{}',now(),$6)`,
        [legacy, foreign, randomUUID(), g.clientOrderId, g.target.symbol, g.target.securityId]);
        expect(await classify(g)).toMatchObject({ classification: 'ACTIVE_AUTHORIZATION',
          missingLocalBrokerOrder: { state: 'NO_DIAGNOSTIC_OBSERVED', events: [], unattributedEvents: [] } });
        await quarantineOff(() => db.query(`INSERT INTO "BrokerActivity"
          ("tradingAccountId","orderIntentId",broker,mode,"activityId","activityType","rawBrokerJson","updatedAt")
          VALUES ($1,$2,'alpaca','paper',$3,'FILL','{}',now())`, [foreign, g.intentId, randomUUID()]));
        expect(await classify(g)).toMatchObject({
          classification: 'INCONSISTENT_EVIDENCE', reasonCode: 'UNEXPECTED_BROKER_ATTRIBUTION',
        });
      });

      it('distinguishes a claimed intent before authorization from an incomplete pair', async () => {
        const g = await ready('classifier-missing-pair', { decision: false });
        expect(await classify(g)).toMatchObject({ classification: 'UNRESOLVED', reasonCode: 'AUTHORIZATION_PAIR_NOT_ESTABLISHED' });
        await svc.worker.finalizeTradingViewDispatch(g.intentId);
        await db.query('BEGIN');
        await db.query("SET LOCAL session_replication_role='replica'");
        await db.query(`DELETE FROM "MarketPolicyBrokerDispatchConsumption" WHERE "orderIntentId"=$1`, [g.intentId]);
        await db.query('COMMIT');
        expect(await classify(g)).toMatchObject({ classification: 'INCONSISTENT_EVIDENCE', reasonCode: 'AUTHORIZATION_PAIR_MISMATCH' });
      });

      it('reports an accepted EXIT on a correlated cycle before a withdrawal commits', async () => {
        const g = await setup('classifier-exit');
        await db.query('BEGIN');
        await acceptExit(db, g);
        await db.query(`UPDATE "ExternalSignalTradeCycleAccount" SET status='EXIT_PENDING',"pendingExitAcceptedAt"=now() WHERE id=$1`, [g.accountCycleId]);
        await db.query('COMMIT');
        const before = await snapshot(g);
        expect(await classify(g)).toMatchObject({
          classification: 'UNRESOLVED', resolutionId: null, withdrawalSignals: { exitAccepted: true },
        });
        expect(await snapshot(g)).toEqual(before);
      });

      it('samples expiry after acquiring the graph and refuses forged early evidence', async () => {
        const g = await setup('expiry');
        const before = await snapshot(g);
        await expect(resolveWithdrawal(db,g)).rejects.toThrow(/NO_DEFINITIVE_REASON/);
        await expect(append(db,g,'NOT_SENT_EVIDENCE_RECORDED')).rejects.toThrow(/NOT_SENT_PHASE_INVALID/);
        await expect(append(db,g,'RELEASED_NO_BROKER_EXPOSURE')).rejects.toThrow(/WITHOUT_RESOLUTION/);
        expect(await snapshot(g)).toEqual(before);
        // Shorten only the immutable deadline fixture, keeping it strictly after the authorization stamp.
        await db.query('BEGIN');
        await db.query("SET LOCAL session_replication_role='replica'");
        await db.query(`UPDATE "ExternalSignalBrokerDispatchConsumption"
          SET "authorizationDeadlineAt"=greatest("authorizedAt",clock_timestamp())+interval '2 seconds' WHERE "orderIntentId"=$1`, [g.intentId]);
        await db.query('COMMIT');
        const holder = await connect();
        await holder.query('BEGIN');
        await holder.query(`SELECT id FROM "OrderIntent" WHERE id=$1 FOR UPDATE`, [g.intentId]);
        const contender = await connect();
        await contender.query('BEGIN ISOLATION LEVEL READ COMMITTED');
        await contender.query("SET LOCAL lock_timeout='50ms'");
        await expect(resolveWithdrawal(contender,g)).rejects.toMatchObject({ code: '55P03' });
        await contender.query('ROLLBACK');
        expect(await snapshot(g)).toEqual(before);
        const base = await waiters();
        const pending = withdraw(contender,g);
        await untilWaiters(base+1,'withdrawal waits for intent before sampling deadline');
        await sleep(2100);
        await holder.query('COMMIT');
        expect((await pending).evidenceJson.reason).toBe('DEADLINE_EXPIRED');
      }, 30_000);

      it('rejects partial writes, wrong ordering, high isolation and additional fence movement', async () => {
        const g = await setup('atomicity',true);
        await revoke(g);
        const before = await snapshot(g);
        for (const stopAt of [1,2,3,4]) {
          await expect(withdraw(db,g,stopAt)).rejects.toThrow(/INCOMPLETE_OR_INEXACT_FENCE/);
          expect(await snapshot(g)).toEqual(before);
        }
        await expect(withdraw(db,g,5,true)).rejects.toThrow(/INCOMPLETE_OR_INEXACT_FENCE/);
        expect(await snapshot(g)).toEqual(before);
        await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
        await expect(resolveWithdrawal(db,g)).rejects.toThrow(/REQUIRES_READ_COMMITTED/);
        await db.query('ROLLBACK');
        await db.query('BEGIN');
        await resolveWithdrawal(db,g);
        await expect(db.query(`UPDATE "OrderIntent" SET status='blocked',"blockReason"=$2 WHERE id=$1`, [g.intentId,reason])).rejects.toThrow(/quarantined/);
        await db.query('ROLLBACK');
        expect(await snapshot(g)).toEqual(before);
      });

      it('keeps marked claim attachment inert while withdrawal queues behind position sync', async () => {
        const g = await setup('cp1-withdrawal-position');
        await revoke(g);
        const before = await snapshot(g);
        const gate = await lockPositionExposureGate(g);
        const contender = await connect();
        const base = await waiters();
        const position = observePosition(g);
        let pending: Promise<PromiseSettledResult<Awaited<ReturnType<typeof withdraw>>>[]> | undefined;
        try {
          await untilWaiters(base + 1, 'position parks ahead of withdrawal');
          pending = Promise.allSettled([withdraw(contender, g)]);
          await untilWaiters(base + 2, 'withdrawal queues on exposure');
          await gate.query('COMMIT');
          expect(await position).toMatchObject({ created: 1, symbolErrors: [] });
          expect(await pending).toEqual([expect.objectContaining({ status: 'fulfilled' })]);
          expect(await snapshot(g)).toEqual({
            intent: 'blocked', claim: 'RELEASED', version: String(Number(before.version) + 5),
            resolutions: 1, events: before.events + 2,
          });
          expect(await svc.prisma.entryExposureClaim.findUnique({ where: { id: g.claimId } })).toMatchObject({ trackedPositionId: null });
          expect(await newDeadlocks()).toBe(0);
        } finally {
          await gate.query('ROLLBACK').catch(() => undefined);
          await Promise.allSettled([position, pending]);
        }
      }, 30_000);

      it('serializes two withdrawal attempts and allows later diagnostic fence movement', async () => {
        const g = await setup('duplicate-race',true);
        await revoke(g);
        const before = await localFence(db,g);
        const holder = await connect();
        await holder.query('BEGIN');
        await holder.query(`SELECT id FROM "ExternalSignalBrokerDispatchState" WHERE id=1 FOR UPDATE`);
        const base = await waiters();
        const left = await connect();
        const right = await connect();
        const pending = Promise.allSettled([withdraw(left,g),withdraw(right,g)]);
        await untilWaiters(base+2,'both withdrawals overlap');
        await holder.query('COMMIT');
        const results = await pending;
        expect(results.filter(r => r.status==='fulfilled')).toHaveLength(1);
        const loser = results.find(r => r.status==='rejected');
        expect(loser?.reason.message).toMatch(/TRADINGVIEW_WITHDRAWAL/);
        expect(await localFence(db,g)).toBe(before+5);
        await diagnostic(db,g);
        expect(await localFence(db,g)).toBe(before+6);
      });

      it('rechecks the presence of P after waiting for the graph', async () => {
        const g = await setup('p-race');
        const before = await localFence(db,g);
        const holder = await connect();
        await holder.query('BEGIN');
        await insertSendPermissionWith(holder,g.intentId,before);
        const contender = await connect();
        const base = await waiters();
        const pending = withdraw(contender,g).catch(error => error);
        await untilWaiters(base+1,'withdrawal saw permissionless snapshot while P was pending');
        await holder.query('COMMIT');
        expect((await pending).message).toMatch(/PERMISSION_MISMATCH/);
        expect(await localFence(db,g)).toBe(before+1);
        await revoke(g);
        await withdraw(db,g);
      });

      it.each(['resolution-first','marker-first'] as const)('refuses withdrawal after concurrent %s A commits', async order => {
        const g = await setup(`a-race-${order}`,true);
        const before = await localFence(db,g);
        const armed = await transactionA(g,order,{ commit: false });
        const contender = await connect();
        const base = await waiters();
        const pending = withdraw(contender,g).catch(error => error);
        await untilWaiters(base+1,'withdrawal waits behind A');
        await armed.client.query('COMMIT');
        expect((await pending).message).toMatch(/PRIOR_RESOLUTION_OR_DELIVERY_EVIDENCE/);
        expect(await localFence(db,g)).toBe(before+2);
        expect((await snapshot(g)).claim).toBe('ENTRY_SUBMITTING');
      });

      it('observes accepted EXIT committed while waiting and records the durable reason', async () => {
        const g = await setup('exit');
        const holder = await connect();
        await holder.query('BEGIN');
        await holder.query(`SELECT id FROM "ExternalSignalTradeCycle" WHERE id=
          (SELECT "externalSignalTradeCycleId" FROM "Signal" WHERE id=$1) FOR UPDATE`, [g.signalId]);
        const contender = await connect();
        const base = await waiters();
        const pending = withdraw(contender,g);
        await untilWaiters(base+1,'withdrawal waits behind accepted EXIT');
        await acceptExit(holder, g);
        await holder.query('COMMIT');
        expect((await pending).evidenceJson.reason).toBe('EXIT_ACCEPTED');
        expect(await classify(g)).toMatchObject({ classification: 'DEFINITIVELY_WITHDRAWN', withdrawalSignals: { exitAccepted: true } });
      });


      it('uses the committed revocation when both transactions queue on the rollout lock', async () => {
        const g = await setup('revoke-race', true);
        const holder = await connect();
        await holder.query('BEGIN');
        await holder.query("SELECT pg_advisory_xact_lock(hashtext('external-signal-execution-rollout')::bigint)");
        const base = await waiters();
        const revoking = revoke(g);
        await untilWaiters(base+1,'revocation queued on rollout');
        const contender = await connect();
        const pending = withdraw(contender,g);
        await untilWaiters(base+2,'withdrawal queued after revocation');
        await holder.query('COMMIT');
        await revoking;
        expect((await pending).evidenceJson.reason).toBe('EXECUTION_AUTHORIZATION_REVOKED');
      });

      it('starts at the locked fence after prior intent, claim and event diagnostics', async () => {
        const g = await setup('diagnostic-race', true);
        await revoke(g);
        const before = await localFence(db,g);
        const holder = await connect();
        await holder.query('BEGIN');
        await holder.query(`UPDATE "OrderIntent" SET "updatedAt"=clock_timestamp() WHERE id=$1`, [g.intentId]);
        await holder.query(`UPDATE "EntryExposureClaim" SET "lastDiagnosedAt"=clock_timestamp() WHERE id=$1`, [g.claimId]);
        await diagnostic(holder,g);
        const contender = await connect();
        const base = await waiters();
        const pending = withdraw(contender,g);
        await untilWaiters(base+1,'withdrawal waits for diagnostic edits');
        await holder.query('COMMIT');
        expect(Number((await pending).preResolutionFenceVersion)).toBe(before+3);
        expect(await localFence(db,g)).toBe(before+8);
      });

      it('enforces the same evidence guards for a restricted role with DML grants and a temp shadow', async () => {
        const g = await setup('restricted');
        const role = `withdrawal_${randomUUID().replaceAll('-','')}`;
        const before = await snapshot(g);
        await db.query('BEGIN');
        try {
          await db.query(`CREATE ROLE ${role} NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS`);
          await db.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
          await db.query(`GRANT SELECT,INSERT,UPDATE ON ALL TABLES IN SCHEMA public TO ${role}`);
          await db.query(`GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO ${role}`);
          await db.query(`SET LOCAL ROLE ${role}`);
          await db.query(`CREATE TEMP TABLE "ExternalSignalBrokerSendResolution" (id int,"orderIntentId" int)`);
          await db.query('SET LOCAL search_path=pg_temp, public');
          await db.query('SAVEPOINT rejected');
          await expect(resolveWithdrawal(db,g)).rejects.toThrow(/NO_DEFINITIVE_REASON/);
          await db.query('ROLLBACK TO SAVEPOINT rejected');
          await expect(append(db,g,'NOT_SENT_EVIDENCE_RECORDED')).rejects.toThrow(/NOT_SENT_PHASE_INVALID/);
          await db.query('ROLLBACK TO SAVEPOINT rejected');
          await expect(db.query(`ALTER TABLE public."ExternalSignalBrokerSendResolution" DISABLE TRIGGER ALL`)).rejects.toThrow(/must be owner/);
        } finally {
          await db.query('ROLLBACK');
        }
        expect(await snapshot(g)).toEqual(before);
      });
      it('rejects existing broker and possible-delivery evidence even after revocation', async () => {
        const g = await setup('conflict',true);
        await revoke(g);
        const before = await snapshot(g);
        // Bypass only quarantine in this disposable fixture to exercise an evidence writer
        // already holding the intent and fence. The normal broker quarantine remains tested below.
        await quarantineOff(async () => {
          const writer = await connect();
          await writer.query('BEGIN');
          await brokerOrderFor(writer,g.intentId,g.clientOrderId,g.target.securityId,`conflict-${randomUUID()}`);
          const contender = await connect();
          const base = await waiters();
          const pending = withdraw(contender,g).catch(error => error);
          await untilWaiters(base+1,'withdrawal waits for broker evidence fence owner');
          await writer.query('COMMIT');
          expect((await pending).message).toMatch(/PRIOR_RESOLUTION_OR_DELIVERY_EVIDENCE/);
        });
        expect(await snapshot(g)).toEqual({ ...before, version: String(Number(before.version)+1) });
        const uncertain = await setup('uncertain');
        await revoke(uncertain);
        await db.query(`INSERT INTO "EntryExposureClaimEvent" ("claimId","eventType","evidenceJson") VALUES ($1,'BROKER_DELIVERY_UNCERTAIN','{}')`, [uncertain.claimId]);
        await expect(resolveWithdrawal(db,uncertain)).rejects.toThrow(/PRIOR_RESOLUTION_OR_DELIVERY_EVIDENCE/);
      });
    });
    it.each(['F', 'P'] as const)('makes %s see a position committed by the first exposure-lock waiter', async (phase) => {
      const g = await ready(`cp1-${phase}-position`, { decision: false });
      if (phase === 'P') await svc.worker.finalizeTradingViewDispatch(g.intentId);
      const before = await fenceNow(g.intentId);
      const gate = await lockPositionExposureGate(g);
      const base = await waiters();
      const position = observePosition(g);
      let protocol: Promise<PromiseSettledResult<unknown>[]> | undefined;
      try {
        await untilWaiters(base + 1, 'position parks before the protocol');
        protocol = Promise.allSettled<unknown>([phase === 'F'
          ? svc.worker.finalizeTradingViewDispatch(g.intentId)
          : insertSendPermission(g.intentId, before)]);
        await untilWaiters(base + 2, `${phase} queues behind the position transaction`);
        await gate.query('COMMIT');
        expect(await position).toMatchObject({ created: 1, symbolErrors: [] });
        const [result] = await protocol;
        if (phase === 'P') {
          expect(result).toMatchObject({ status: 'rejected', reason: expect.objectContaining({ message: expect.stringMatching(/TRADINGVIEW_OPEN_POSITION_EXISTS/) }) });
          expect(await fenceNow(g.intentId)).toBe(before);
        } else {
          expect(await svc.prisma.externalSignalBrokerDispatchConsumption.count({ where: { orderIntentId: g.intentId } })).toBe(0);
        }
        expect(await svc.prisma.entryExposureClaim.findUnique({ where: { id: g.claimId } })).toMatchObject({ trackedPositionId: null });
        expect(await newDeadlocks()).toBe(0);
      } finally {
        await gate.query('ROLLBACK').catch(() => undefined);
        await Promise.allSettled([position, protocol]);
      }
    }, 30_000);

    it('derives the exact effective deadline and advances the fence exactly once', async () => {
      const g = await ready('c3c-permission', { decision: false });
      await svc.worker.finalizeTradingViewDispatch(g.intentId);
      const before = await fenceNow(g.intentId);
      const permission = (await insertSendPermission(g.intentId, before)).rows[0];
      expect(await fenceNow(g.intentId)).toBe(before + 1);
      const pair = (await db.query(`SELECT least(tv."authorizationDeadlineAt",d."dispatchExpiresAt") AS deadline
        FROM "ExternalSignalBrokerDispatchConsumption" tv JOIN "MarketPolicyBrokerDispatchConsumption" mi ON mi.id=tv."marketPolicyDispatchConsumptionId"
        JOIN "MarketPolicyBrokerDispatchDecision" d ON d.id=mi."decisionId" WHERE tv."orderIntentId"=$1`, [g.intentId])).rows[0];
      expect(permission.effectiveDeadlineAt).toEqual(pair.deadline);
      expect(permission.permittedAt).toBeInstanceOf(Date);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('rejects stale fences, caller clocks, duplicate identity, prior evidence, and rolls back every failed increment', async () => {
      const g = await ready('c3c-invalid', { decision: false });
      await svc.worker.finalizeTradingViewDispatch(g.intentId);
      const before = await fenceNow(g.intentId);
      await expect(insertSendPermission(g.intentId, before - 1)).rejects.toThrow(/fence version is stale/);
      expect(await fenceNow(g.intentId)).toBe(before);
      await expect(db.query(`INSERT INTO "ExternalSignalBrokerSendPermission"
        ("orderIntentId","tradingViewDispatchConsumptionId","marketPolicyDispatchConsumptionId","marketPolicyDispatchDecisionId","executionObligationId","workerClaimId","entryExposureClaimId","tradingAccountId","securityId","clientOrderId","executionAuthorizationId","effectiveDeadlineAt","permittedAt","prePermissionFenceVersion","evidenceJson")
        SELECT $1,tv.id,mi.id,d.id,o.id,wc.id,c.id,i."tradingAccountId",ac."securityId",o."clientOrderId",o."authorizationId",now()+interval '1 hour',now(),$2,'{}'
        FROM "OrderIntent" i JOIN "ExternalSignalEntryExecutionObligation" o ON o."orderIntentId"=i.id JOIN "ExternalSignalBrokerWorkerClaim" wc ON wc."orderIntentId"=i.id JOIN "EntryExposureClaim" c ON c."orderIntentId"=i.id JOIN "ExternalSignalTradeCycleAccount" ac ON ac.id=o."accountCycleId" JOIN "ExternalSignalBrokerDispatchConsumption" tv ON tv."orderIntentId"=i.id JOIN "MarketPolicyBrokerDispatchConsumption" mi ON mi.id=tv."marketPolicyDispatchConsumptionId" JOIN "MarketPolicyBrokerDispatchDecision" d ON d.id=mi."decisionId" WHERE i.id=$1`, [g.intentId, before])).rejects.toThrow(/database-stamped/);
      expect(await fenceNow(g.intentId)).toBe(before);
      await insertSendPermission(g.intentId, before);
      const after = await fenceNow(g.intentId);
      await expect(insertSendPermission(g.intentId, after)).rejects.toThrow(/duplicate key/);
      expect(await fenceNow(g.intentId)).toBe(after);
    });

    it('requires READ COMMITTED so a stale higher-isolation snapshot cannot hide a newly committed open position', async () => {
      const g = await ready('c3c-read-committed-only', { decision: false });
      await svc.worker.finalizeTradingViewDispatch(g.intentId);
      const before = await fenceNow(g.intentId);
      const client = await connect();
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      try {
        await expect(client.query(`
          INSERT INTO "ExternalSignalBrokerSendPermission"
            ("orderIntentId","tradingViewDispatchConsumptionId","marketPolicyDispatchConsumptionId","marketPolicyDispatchDecisionId",
             "executionObligationId","workerClaimId","entryExposureClaimId","tradingAccountId","securityId","clientOrderId",
             "executionAuthorizationId","prePermissionFenceVersion","evidenceJson")
          SELECT i.id,tv.id,mi.id,d.id,o.id,wc.id,c.id,i."tradingAccountId",ac."securityId",o."clientOrderId",o."authorizationId",$2,'{}'
          FROM "OrderIntent" i JOIN "ExternalSignalEntryExecutionObligation" o ON o."orderIntentId"=i.id
          JOIN "ExternalSignalBrokerWorkerClaim" wc ON wc."orderIntentId"=i.id JOIN "EntryExposureClaim" c ON c."orderIntentId"=i.id
          JOIN "ExternalSignalTradeCycleAccount" ac ON ac.id=o."accountCycleId" JOIN "ExternalSignalBrokerDispatchConsumption" tv ON tv."orderIntentId"=i.id
          JOIN "MarketPolicyBrokerDispatchConsumption" mi ON mi.id=tv."marketPolicyDispatchConsumptionId" JOIN "MarketPolicyBrokerDispatchDecision" d ON d.id=mi."decisionId"
          WHERE i.id=$1`, [g.intentId, before])).rejects.toThrow(/TRADINGVIEW_PERMISSION_REQUIRES_READ_COMMITTED/);
      } finally { await client.query('ROLLBACK').catch(() => undefined); await client.end().catch(() => undefined); }
      expect(await fenceNow(g.intentId)).toBe(before);
      expect((await db.query(`SELECT count(*)::int n FROM "ExternalSignalBrokerSendPermission" WHERE "orderIntentId"=$1`, [g.intentId])).rows[0].n).toBe(0);
    });

    it('samples the P deadline after authority locks and refuses when the wait consumes the five-second margin', async () => {
      const g = await ready('c3c-p-deadline-after-lock', { decision: false });
      await svc.worker.finalizeTradingViewDispatch(g.intentId);
      const before = await fenceNow(g.intentId);
      await db.query('BEGIN');
      await db.query(`SET LOCAL session_replication_role='replica'`);
      await db.query(`UPDATE "MarketPolicyBrokerDispatchDecision" SET "dispatchExpiresAt"=clock_timestamp()+interval '6 seconds', "validUntil"=clock_timestamp()+interval '6 seconds' WHERE id=(SELECT mi."decisionId" FROM "ExternalSignalBrokerDispatchConsumption" tv JOIN "MarketPolicyBrokerDispatchConsumption" mi ON mi.id=tv."marketPolicyDispatchConsumptionId" WHERE tv."orderIntentId"=$1)`, [g.intentId]);
      await db.query('COMMIT');
      const holder = await connect();
      await holder.query('BEGIN');
      await holder.query(`SELECT id FROM "ExternalSignalBrokerWorkerClaim" WHERE id=$1 FOR NO KEY UPDATE`, [g.workerClaimId]);
      const contender = await connect();
      const base = await waiters();
      const permission = insertSendPermissionWith(contender, g.intentId, before);
      await untilWaiters(base + 1, 'P queued behind its authority graph');
      await sleep(2200);
      await holder.query('ROLLBACK');
      await expect(permission).rejects.toThrow(/TRADINGVIEW_DECISION_NOT_AUTHORIZED|TRADINGVIEW_PERMISSION_DEADLINE_INSUFFICIENT/);
      expect(await fenceNow(g.intentId)).toBe(before);
      expect((await db.query(`SELECT count(*)::int n FROM "ExternalSignalBrokerSendPermission" WHERE "orderIntentId"=$1`, [g.intentId])).rows[0].n).toBe(0);
    }, 120_000);

    it('observes a position after waiting for in-flight A without advancing its fence', async () => {
      const g = await ready('cp1-a-position', { decision: false });
      await svc.worker.finalizeTradingViewDispatch(g.intentId);
      await insertSendPermission(g.intentId, await fenceNow(g.intentId));
      const before = await fenceNow(g.intentId);
      const writer = await transactionA(g, 'resolution-first', { commit: false });
      const base = await waiters();
      const position = observePosition(g);
      try {
        await untilWaiters(base + 1, 'position waits for A graph locks');
        await writer.client.query('COMMIT');
        expect(await position).toMatchObject({ created: 1, symbolErrors: [] });
        expect(await fenceNow(g.intentId)).toBe(before + 2);
        expect(await svc.prisma.entryExposureClaim.findUnique({ where: { id: g.claimId } })).toMatchObject({ trackedPositionId: null });
        expect(await svc.prisma.brokerActivity.count({ where: { orderIntentId: g.intentId } })).toBe(0);
        expect(await newDeadlocks()).toBe(0);
      } finally {
        await writer.client.query('ROLLBACK').catch(() => undefined);
        await Promise.allSettled([position]);
      }
    }, 30_000);

    it.each(['RepeatableRead', 'Serializable'] as const)('reads committed A evidence while native and Prisma %s snapshots remain stale', async isolationLevel => {
      const { classifyTradingViewEntryRecovery } = await import('../../services/external-signal-entry-recovery-classification.service.js');
      const g = await ready(`snapshot-${isolationLevel}`, { decision: false });
      await svc.worker.finalizeTradingViewDispatch(g.intentId);
      await insertSendPermission(g.intentId, await fenceNow(g.intentId));
      const before = await classifyTradingViewEntryRecovery(paperId, g.intentId);
      expect(before).toMatchObject({ classification: 'ACTIVE_AUTHORIZATION', resolutionId: null });

      const native = await connect();
      const sessionIsolation = isolationLevel === 'RepeatableRead' ? 'REPEATABLE READ' : 'SERIALIZABLE';
      await native.query(`SET SESSION CHARACTERISTICS AS TRANSACTION ISOLATION LEVEL ${sessionIsolation}`);
      await native.query('BEGIN READ ONLY');
      const nativeResolution = () => native.query(`SELECT id FROM "ExternalSignalBrokerSendResolution" WHERE "orderIntentId"=$1`, [g.intentId]);
      try {
        expect((await nativeResolution()).rows).toEqual([]);
        await svc.prisma.$transaction(async tx => {
          const prismaResolution = () => tx.$queryRaw`SELECT id FROM "ExternalSignalBrokerSendResolution" WHERE "orderIntentId"=${g.intentId}`;
          expect(await prismaResolution()).toEqual([]);

          const writer = await transactionA(g, 'resolution-first', { commit: false });
          try {
            const uncommitted = await classifyTradingViewEntryRecovery(paperId, g.intentId);
            expect(uncommitted).toMatchObject({
              classification: 'ACTIVE_AUTHORIZATION', resolutionId: null,
            });
            await expectRecoveryProjection(g.intentId, paperId, uncommitted);
            await writer.client.query('COMMIT');
          } finally {
            await writer.client.end();
          }
          const lower = (await db.query('SELECT clock_timestamp() AS now')).rows[0].now as Date;
          expect((await nativeResolution()).rows).toEqual([]);
          expect(await prismaResolution()).toEqual([]);

          // Exercise legacy JS call sites passing a stale client despite the narrowed TS signature.
          const nativeClient = {
            $queryRaw: async (sql: import('@prisma/client').Prisma.Sql) => (await native.query(sql.text, sql.values)).rows,
          };
          for (const oldClient of [nativeClient, tx]) {
            const after = await Reflect.apply(classifyTradingViewEntryRecovery, undefined, [paperId, g.intentId, oldClient]);
            expect.soft(after, oldClient === tx ? 'Prisma interactive transaction' : 'native PostgreSQL transaction').toMatchObject({
              classification: 'ARMED_POTENTIAL_DELIVERY', reasonCode: 'MATCHING_CONSUMPTION_AND_ADAPTER_MARKER',
              resolutionId: writer.resolutionId,
            });
            const upper = (await db.query('SELECT clock_timestamp() AS now')).rows[0].now as Date;
            expect(after!.observedAt.getTime()).toBeGreaterThanOrEqual(lower.getTime());
            expect(after!.observedAt.getTime()).toBeLessThanOrEqual(upper.getTime());
          }
          const committed = await classifyTradingViewEntryRecovery(paperId, g.intentId);
          await expectRecoveryProjection(g.intentId, paperId, committed);
        }, { isolationLevel });
      } finally {
        await native.end();
      }
      expect(fetchSpy).not.toHaveBeenCalled();
    }, 120_000);

    it('observes an armed intent diagnostic only after the diagnostic commits', async () => {
      const { classifyTradingViewEntryRecovery } = await import('../../services/external-signal-entry-recovery-classification.service.js');
      const g = await ready('armed-diagnostic-snapshot', { decision: false });
      await svc.worker.finalizeTradingViewDispatch(g.intentId);
      await insertSendPermission(g.intentId, await fenceNow(g.intentId));
      const armed = await transactionA(g, 'resolution-first');
      const writer = await connect();
      try {
        await writer.query('BEGIN');
        const diagnostic = await insertMissingOrderDiagnostic(writer, g.claimId, g.intentId);
        const before = await classifyTradingViewEntryRecovery(paperId, g.intentId);
        expect(before).toMatchObject({
          classification: 'ARMED_POTENTIAL_DELIVERY', reasonCode: 'MATCHING_CONSUMPTION_AND_ADAPTER_MARKER',
          resolutionId: armed.resolutionId,
          missingLocalBrokerOrder: { state: 'NO_DIAGNOSTIC_OBSERVED', events: [], unattributedEvents: [] },
        });
        await writer.query('COMMIT');
        const after = await classifyTradingViewEntryRecovery(paperId, g.intentId);
        expect(after).toEqual({
          ...before, observedAt: expect.any(Date),
          missingLocalBrokerOrder: { state: 'DIAGNOSTIC_OBSERVED', events: [diagnostic], unattributedEvents: [] },
        });
        await expectRecoveryProjection(g.intentId, paperId, after);
      } finally {
        await writer.query('ROLLBACK').catch(() => undefined);
        await writer.end();
      }
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('classifies committed evidence when new database sessions default to SERIALIZABLE', async () => {
      const { classifyTradingViewEntryRecovery } = await import('../../services/external-signal-entry-recovery-classification.service.js');
      const g = await ready('snapshot-session-default', { decision: false });
      await svc.worker.finalizeTradingViewDispatch(g.intentId);
      await insertSendPermission(g.intentId, await fenceNow(g.intentId));
      await svc.prisma.$disconnect();
      await db.query(`ALTER DATABASE "${disposable.database}" SET default_transaction_isolation TO 'serializable'`);
      try {
        expect(await svc.prisma.$queryRaw`SHOW default_transaction_isolation`).toEqual([
          { default_transaction_isolation: 'serializable' },
        ]);
        expect(await classifyTradingViewEntryRecovery(paperId, g.intentId)).toMatchObject({ classification: 'ACTIVE_AUTHORIZATION' });
        const writer = await transactionA(g, 'resolution-first', { client: db });
        expect(await classifyTradingViewEntryRecovery(paperId, g.intentId)).toMatchObject({
          classification: 'ARMED_POTENTIAL_DELIVERY', resolutionId: writer.resolutionId,
        });
      } finally {
        await svc.prisma.$disconnect();
        await db.query(`ALTER DATABASE "${disposable.database}" RESET default_transaction_isolation`);
      }
      expect(fetchSpy).not.toHaveBeenCalled();
    }, 120_000);

    it.each(['resolution-first', 'marker-first'] as const)('commits atomic A %s with the exact +2 fence delta and no broker evidence', async order => {
      const g = await ready(`c3c-a-${order}`, { decision: false });
      await svc.worker.finalizeTradingViewDispatch(g.intentId);
      await insertSendPermission(g.intentId, await fenceNow(g.intentId));
      const before = await fenceNow(g.intentId);
      await transactionA(g, order);
      const { classifyTradingViewEntryRecovery } = await import('../../services/external-signal-entry-recovery-classification.service.js');
      const armed = await classifyTradingViewEntryRecovery(paperId, g.intentId);
      expect(armed).toMatchObject({
        classification: 'ARMED_POTENTIAL_DELIVERY', reasonCode: 'MATCHING_CONSUMPTION_AND_ADAPTER_MARKER',
      });
      await expectRecoveryProjection(g.intentId, paperId, armed);
      expect(await fenceNow(g.intentId)).toBe(before + 2);
      expect((await db.query(`SELECT count(*)::int r,(SELECT count(*)::int FROM "EntryExposureClaimEvent" WHERE "externalSignalOrderIntentId"=$1) e FROM "ExternalSignalBrokerSendResolution" WHERE "orderIntentId"=$1`, [g.intentId])).rows[0]).toEqual({ r: 1, e: 1 });
      expect((await db.query(`SELECT (SELECT count(*)::int FROM "BrokerOrder" WHERE "orderIntentId"=$1) o,(SELECT count(*)::int FROM "BrokerActivity" WHERE "orderIntentId"=$1) a`, [g.intentId])).rows[0]).toEqual({ o: 0, a: 0 });
      await db.query('BEGIN');
      await db.query("SET LOCAL session_replication_role='replica'");
      await db.query(`DELETE FROM "EntryExposureClaimEvent" WHERE "externalSignalOrderIntentId"=$1`, [g.intentId]);
      await db.query('COMMIT');
      expect(await classifyTradingViewEntryRecovery(paperId, g.intentId)).toMatchObject({
        classification: 'INCONSISTENT_EVIDENCE', reasonCode: 'CONSUMED_PROTOCOL_INCOMPLETE_OR_CONTRADICTORY',
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    }, 120_000);

    it.each([
      ['diagnostic event', (g: Ready) => db.query(`INSERT INTO "EntryExposureClaimEvent" ("claimId","eventType","evidenceJson") VALUES ($1,'C3C_TEST_BETWEEN_P_AND_A','{}')`, [g.claimId])],
      ['OrderIntent touch', (g: Ready) => db.query(`UPDATE "OrderIntent" SET "updatedAt"="updatedAt" WHERE id=$1`, [g.intentId])],
      ['EntryExposureClaim touch', (g: Ready) => db.query(`UPDATE "EntryExposureClaim" SET "lastDiagnosedAt"="lastDiagnosedAt" WHERE id=$1`, [g.claimId])],
    ] as const)('anchors A to immutable P and refuses a committed %s between P and either insertion order', async (_label, mutate) => {
      for (const order of ['resolution-first', 'marker-first'] as const) {
        const g = await ready(`c3c-anchor-${_label}-${order}`, { decision: false });
        await svc.worker.finalizeTradingViewDispatch(g.intentId);
        const permission = (await insertSendPermission(g.intentId, await fenceNow(g.intentId))).rows[0];
        const permittedFence = Number(permission.prePermissionFenceVersion) + 1;
        expect(await fenceNow(g.intentId)).toBe(permittedFence);
        await mutate(g);
        const movedFence = await fenceNow(g.intentId);
        expect(movedFence).toBeGreaterThan(permittedFence);
        await expect(transactionA(g, order)).rejects.toThrow(/TRADINGVIEW_C3C_PERMISSION_FENCE_MISMATCH|TRADINGVIEW_C3C_STARTING_FENCE_MISMATCH/);
        await expect(transactionA(g, order)).rejects.toThrow(/TRADINGVIEW_C3C_PERMISSION_FENCE_MISMATCH|TRADINGVIEW_C3C_STARTING_FENCE_MISMATCH/);
        expect(await fenceNow(g.intentId)).toBe(movedFence);
        expect((await db.query(`SELECT (SELECT count(*)::int FROM "ExternalSignalBrokerSendResolution" WHERE "orderIntentId"=$1) r,
          (SELECT count(*)::int FROM "EntryExposureClaimEvent" WHERE "externalSignalOrderIntentId"=$1) e`, [g.intentId])).rows[0]).toEqual({ r: 0, e: 0 });
      }
    }, 240_000);

    it.each(['resolution-first', 'marker-first'] as const)('rolls back extra fenced writes before, between, or after %s A evidence', async order => {
      for (const stage of ['before-first', 'between', 'after-pair'] as const) {
        const g = await ready(`c3c-extra-${order}-${stage}`, { decision: false });
        await svc.worker.finalizeTradingViewDispatch(g.intentId);
        await insertSendPermission(g.intentId, await fenceNow(g.intentId));
        const before = await fenceNow(g.intentId);
        await expect(transactionA(g, order, { extraFenceStage: stage })).rejects.toThrow(/FENCE_MISMATCH|advance exactly twice/);
        expect(await fenceNow(g.intentId)).toBe(before);
        expect((await db.query(`SELECT (SELECT count(*)::int FROM "ExternalSignalBrokerSendResolution" WHERE "orderIntentId"=$1) r,
          (SELECT count(*)::int FROM "EntryExposureClaimEvent" WHERE "claimId"=$2 AND "eventType" IN ('ADAPTER_INVOCATION_STARTED','C3C_TEST_DIAGNOSTIC')) e`, [g.intentId, g.claimId])).rows[0]).toEqual({ r: 0, e: 0 });
      }
    }, 240_000);

    type SubtransactionVariant = 'released-savepoint' | 'active-savepoint' | 'nested-savepoints' | 'plpgsql-exception-block';
    const subtransactionA = async (g: Ready, order: 'resolution-first' | 'marker-first', variant: SubtransactionVariant,
      mutate: 'diagnostic' | 'intent' | 'claim' | 'diagnostic-and-intent' | null, leaveConstraintsImmediate = false) => {
      const client = await connect();
      await client.query('BEGIN');
      try {
        const permission = (await client.query(`SELECT * FROM "ExternalSignalBrokerSendPermission" WHERE "orderIntentId"=$1`, [g.intentId])).rows[0];
        const resolutionId = await nextResolutionId(client);
        const resolutionParams = [resolutionId, g.intentId, permission.id, permission.tradingViewDispatchConsumptionId, permission.marketPolicyDispatchConsumptionId];
        const resolution = () => client.query(consumedSql, resolutionParams);
        const marker = () => client.query(markerSql, [g.claimId, JSON.stringify({ protocol: 'TRADINGVIEW_C3C_ADAPTER_INVOCATION_STARTED_V1' }), resolutionId, permission.id, g.intentId, paperId, g.clientOrderId]);
        const resolutionInSubtransaction = async () => {
          if (variant === 'plpgsql-exception-block') {
            await client.query(`DO $c3c$ BEGIN BEGIN
              INSERT INTO "ExternalSignalBrokerSendResolution"
                (id,"orderIntentId","permissionId","tradingViewDispatchConsumptionId","marketPolicyDispatchConsumptionId",outcome,"evidenceJson")
              VALUES (${resolutionParams[0]},${resolutionParams[1]},${resolutionParams[2]},${resolutionParams[3]},${resolutionParams[4]},'CONSUMED','{}');
            EXCEPTION WHEN OTHERS THEN RAISE; END; END $c3c$`);
            return;
          }
          await client.query('SAVEPOINT c3c_outer');
          if (variant === 'nested-savepoints') {
            await client.query('SAVEPOINT c3c_inner');
            await resolution();
            await client.query('ROLLBACK TO SAVEPOINT c3c_inner');
          }
          await resolution();
          if (variant === 'nested-savepoints') await client.query('RELEASE SAVEPOINT c3c_inner');
          if (variant !== 'active-savepoint') await client.query('RELEASE SAVEPOINT c3c_outer');
        };
        if (order === 'marker-first') await marker();
        await resolutionInSubtransaction();
        if (order === 'resolution-first') await marker();
        await client.query('SET CONSTRAINTS ALL IMMEDIATE');
        if (!leaveConstraintsImmediate) await client.query('SET CONSTRAINTS ALL DEFERRED');
        if (mutate === 'diagnostic' || mutate === 'diagnostic-and-intent') {
          await client.query(`INSERT INTO "EntryExposureClaimEvent" ("claimId","eventType","evidenceJson") VALUES ($1,'C3C_SUBXACT_DIAGNOSTIC','{}')`, [g.claimId]);
        }
        if (mutate === 'intent' || mutate === 'diagnostic-and-intent') await client.query(`UPDATE "OrderIntent" SET "updatedAt"="updatedAt" WHERE id=$1`, [g.intentId]);
        if (mutate === 'claim') await client.query(`UPDATE "EntryExposureClaim" SET "lastDiagnosedAt"="lastDiagnosedAt" WHERE id=$1`, [g.claimId]);
        await client.query('COMMIT');
        if (mutate === null) {
          const committedFence = await fenceNow(g.intentId);
          expect(committedFence).toBe(Number(permission.prePermissionFenceVersion) + 3);
          await client.query('UPDATE "OrderIntent" SET "updatedAt"="updatedAt" WHERE id=$1', [g.intentId]);
          expect(await fenceNow(g.intentId)).toBe(committedFence + 1);
        }
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally { await client.end().catch(() => undefined); }
    };

    it.each([
      'released-savepoint', 'active-savepoint', 'nested-savepoints', 'plpgsql-exception-block',
    ] as const)('rejects the Hermes %s subtransaction bypass at V+4 for both insertion orders', async variant => {
      for (const order of ['resolution-first', 'marker-first'] as const) {
        const g = await ready(`c3c-subxact-${variant}-${order}`, { decision: false });
        await svc.worker.finalizeTradingViewDispatch(g.intentId);
        await insertSendPermission(g.intentId, await fenceNow(g.intentId));
        const before = await fenceNow(g.intentId);
        await expect(subtransactionA(g, order, variant, 'diagnostic')).rejects.toThrow(/advance exactly twice/);
        expect(await fenceNow(g.intentId)).toBe(before);
        expect((await db.query(`SELECT (SELECT count(*)::int FROM "ExternalSignalBrokerSendResolution" WHERE "orderIntentId"=$1) r,
          (SELECT count(*)::int FROM "EntryExposureClaimEvent" WHERE "externalSignalOrderIntentId"=$1 OR ("claimId"=$2 AND "eventType"='C3C_SUBXACT_DIAGNOSTIC')) e`, [g.intentId, g.claimId])).rows[0]).toEqual({ r: 0, e: 0 });
      }
    }, 300_000);

    it.each(['intent', 'claim', 'diagnostic-and-intent'] as const)('rejects subtransaction A with extra %s fence movement at V+4 or V+5', async mutation => {
      const g = await ready(`c3c-subxact-mutation-${mutation}`, { decision: false });
      await svc.worker.finalizeTradingViewDispatch(g.intentId);
      await insertSendPermission(g.intentId, await fenceNow(g.intentId));
      const before = await fenceNow(g.intentId);
      await expect(subtransactionA(g, 'resolution-first', 'released-savepoint', mutation, mutation === 'intent')).rejects.toThrow(/advance exactly twice/);
      expect(await fenceNow(g.intentId)).toBe(before);
    }, 180_000);

    it.each([
      ['resolution-first', 'nested-savepoints'],
      ['marker-first', 'active-savepoint'],
      ['resolution-first', 'plpgsql-exception-block'],
    ] as const)('allows valid %s A with %s at V+3 and a later independent fence advance', async (order, variant) => {
      const g = await ready(`c3c-subxact-positive-${order}`, { decision: false });
      await svc.worker.finalizeTradingViewDispatch(g.intentId);
      await insertSendPermission(g.intentId, await fenceNow(g.intentId));
      const before = await fenceNow(g.intentId);
      await subtransactionA(g, order, variant, null);
      expect(await fenceNow(g.intentId)).toBe(before + 3);
    }, 180_000);

    it('refuses either half alone, forged JSON protocol, withdrawal, and an unexpected extra fence mutation', async () => {
      const g = await ready('c3c-a-refusal', { decision: false });
      await svc.worker.finalizeTradingViewDispatch(g.intentId);
      const permission = (await insertSendPermission(g.intentId, await fenceNow(g.intentId))).rows[0];
      const before = await fenceNow(g.intentId);
      const resolutionId = await nextResolutionId(db);
      await expect(db.query(`INSERT INTO "ExternalSignalBrokerSendResolution"
        ("orderIntentId","permissionId","tradingViewDispatchConsumptionId","marketPolicyDispatchConsumptionId",outcome,"evidenceJson","resolutionTransactionId")
        VALUES ($1,$2,$3,$4,'CONSUMED','{}','3'::xid8)`,
        [g.intentId, permission.id, permission.tradingViewDispatchConsumptionId, permission.marketPolicyDispatchConsumptionId],
      )).rejects.toThrow(/RESOLUTION_TRANSACTION_ID_DATABASE_STAMPED/);
      await expect(db.query(consumedSql, [resolutionId, g.intentId, permission.id, permission.tradingViewDispatchConsumptionId, permission.marketPolicyDispatchConsumptionId])).rejects.toThrow(/INCOMPLETE_CONSUMED_GRAPH/);
      await expect(db.query(markerSql, [g.claimId, JSON.stringify({ protocol: 'TRADINGVIEW_C3C_ADAPTER_INVOCATION_STARTED_V1' }), resolutionId + 1, permission.id, g.intentId, paperId, g.clientOrderId])).rejects.toThrow(/REQUIRES_CONSUMED_RESOLUTION|foreign key/i);
      await expect(db.query(`INSERT INTO "EntryExposureClaimEvent" ("claimId","eventType","evidenceJson") VALUES ($1,'ADAPTER_INVOCATION_STARTED',$2)`, [g.claimId, JSON.stringify({ protocol: 'TRADINGVIEW_C3C_ADAPTER_INVOCATION_STARTED_V1' })])).rejects.toThrow(/FORGED_JSON_PROTOCOL/);
      await expect(db.query(markerSql, [g.claimId, JSON.stringify({ protocol: 'TRADINGVIEW_C3C_ADAPTER_INVOCATION_STARTED_V1' }), resolutionId + 2, permission.id, g.intentId, paperId, `${g.clientOrderId}-forged`])).rejects.toThrow(/MARKER_IDENTITY_MISMATCH/);
      await expect(db.query(`INSERT INTO "ExternalSignalBrokerSendResolution" ("orderIntentId","permissionId","tradingViewDispatchConsumptionId","marketPolicyDispatchConsumptionId",outcome,"evidenceJson") VALUES ($1,$2,$3,$4,'WITHDRAWN_NEVER_SENT','{}')`, [g.intentId, permission.id, permission.tradingViewDispatchConsumptionId, permission.marketPolicyDispatchConsumptionId])).rejects.toThrow(/NO_DEFINITIVE_REASON/);
      await expect(transactionA(g, 'resolution-first', { extraFence: true })).rejects.toThrow(/advance exactly twice/);
      expect(await fenceNow(g.intentId)).toBe(before);
    }, 120_000);

    it('refuses cross-account relational marker forgery against a legitimate second holder account', async () => {
      const g = await ready('c3c-cross-account', { decision: false });
      await svc.worker.finalizeTradingViewDispatch(g.intentId);
      const permission = (await insertSendPermission(g.intentId, await fenceNow(g.intentId))).rows[0];
      const secondHolderId = (await db.query(`INSERT INTO "User" (email,"platformRole",enabled,"createdAt","updatedAt")
        VALUES ($1,'SYSTEM_OWNER',true,now(),now()) RETURNING id`, [`c3c-second-${randomUUID()}@test`])).rows[0].id as number;
      const secondAccountId = (await db.query(`INSERT INTO "TradingAccount"
        ("accountHolderUserId","displayName",environment,status,"tradingEnabled","killSwitchEnabled","tradingBlocked","createdAt","updatedAt")
        VALUES ($1,'C3C second holder','PAPER','ACTIVE',true,false,false,now(),now()) RETURNING id`, [secondHolderId])).rows[0].id as number;
      const client = await connect();
      await client.query('BEGIN');
      try {
        const resolutionId = await nextResolutionId(client);
        await client.query(consumedSql, [resolutionId, g.intentId, permission.id, permission.tradingViewDispatchConsumptionId, permission.marketPolicyDispatchConsumptionId]);
        await expect(client.query(markerSql, [g.claimId, JSON.stringify({ protocol: 'TRADINGVIEW_C3C_ADAPTER_INVOCATION_STARTED_V1' }), resolutionId, permission.id, g.intentId, secondAccountId, g.clientOrderId])).rejects.toThrow(/MARKER_IDENTITY_MISMATCH/);
      } finally { await client.query('ROLLBACK').catch(() => undefined); await client.end().catch(() => undefined); }
      expect((await db.query(`SELECT (SELECT count(*)::int FROM "ExternalSignalBrokerSendResolution" WHERE "orderIntentId"=$1) r,
        (SELECT count(*)::int FROM "EntryExposureClaimEvent" WHERE "externalSignalOrderIntentId"=$1) e`, [g.intentId])).rows[0]).toEqual({ r: 0, e: 0 });
    }, 120_000);

    it('SET CONSTRAINTS IMMEDIATE cannot admit an incomplete graph', async () => {
      const g = await ready('c3c-a-immediate', { decision: false });
      await svc.worker.finalizeTradingViewDispatch(g.intentId);
      const permission = (await insertSendPermission(g.intentId, await fenceNow(g.intentId))).rows[0];
      const client = await connect(); await client.query('BEGIN');
      try {
        const resolutionId = await nextResolutionId(client);
        await client.query(consumedSql, [resolutionId, g.intentId, permission.id, permission.tradingViewDispatchConsumptionId, permission.marketPolicyDispatchConsumptionId]);
        await expect(client.query('SET CONSTRAINTS ALL IMMEDIATE')).rejects.toThrow(/INCOMPLETE_CONSUMED_GRAPH/);
      } finally { await client.query('ROLLBACK').catch(() => undefined); await client.end().catch(() => undefined); }
    }, 120_000);

    it.each(['C3C_POST_A_DIAGNOSTIC', 'DISPATCH_OUTCOME_RECORDED', 'BROKER_DELIVERY_UNCERTAIN'] as const)('does not perpetually impose A exact-delta on a later %s transaction', async eventType => {
      const g = await ready(`c3c-post-a-${eventType}`, { decision: false });
      await svc.worker.finalizeTradingViewDispatch(g.intentId);
      await insertSendPermission(g.intentId, await fenceNow(g.intentId));
      await transactionA(g, 'resolution-first');
      const before = await fenceNow(g.intentId);
      await expect(db.query(`INSERT INTO "EntryExposureClaimEvent" ("claimId","eventType","evidenceJson") VALUES ($1,$2,'{}')`, [g.claimId, eventType])).resolves.toBeDefined();
      expect(await fenceNow(g.intentId)).toBeGreaterThan(before);
    }, 120_000);

    it.each([
      ['marker-first', 'resolution-first'],
      ['marker-first', 'marker-first'],
      ['resolution-first', 'resolution-first'],
    ] as const)('serializes controlled overlapping %s versus %s A attempts without deadlock', async (leftOrder, rightOrder) => {
      await newDeadlocks();
      const g = await ready(`c3c-a-racing-${leftOrder}-${rightOrder}`, { decision: false });
      await svc.worker.finalizeTradingViewDispatch(g.intentId);
      await insertSendPermission(g.intentId, await fenceNow(g.intentId));
      const before = await fenceNow(g.intentId);
      const holder = await connect();
      await holder.query('BEGIN');
      await holder.query(`SELECT id FROM "ExternalSignalBrokerDispatchState" WHERE id=1 FOR UPDATE`);
      const base = await waiters();
      const left = transactionA(g, leftOrder);
      const right = transactionA(g, rightOrder);
      await untilWaiters(base + 2, 'both A attempts overlap behind the canonical dispatch graph');
      await holder.query('ROLLBACK');
      await holder.end();
      const results = await Promise.allSettled([left, right]);
      expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
      const rejected = results.find(result => result.status === 'rejected');
      if (rejected?.status === 'rejected') expect(codeOf(rejected.reason)).not.toBe('40P01');
      expect(await fenceNow(g.intentId)).toBe(before + 2);
      expect((await db.query(`SELECT count(*)::int n FROM "ExternalSignalBrokerSendResolution" WHERE "orderIntentId"=$1`, [g.intentId])).rows[0].n).toBe(1);
      expect(await newDeadlocks()).toBe(0);
    }, 120_000);

    it.each(['resolution-first', 'marker-first'] as const)('holds current authority locks through %s A commit, then permits revocation without deadlock', async order => {
      await newDeadlocks(); // establish this test's cluster-local baseline when it is run in isolation
      const g = await ready(`c3c-a-racing-revoke-${order}`, { decision: false });
      await svc.worker.finalizeTradingViewDispatch(g.intentId);
      await insertSendPermission(g.intentId, await fenceNow(g.intentId));
      const before = await fenceNow(g.intentId);
      const pending = await transactionA(g, order, { commit: false });
      const base = await waiters();
      const revocation = svc.authority.revokeExternalSignalEntryExecutionAuthorization(paperId, g.target.assignmentId, g.target.authorizationId, 'C3C A controlled race', ownerId);
      await untilWaiters(base + 1, 'authorization revocation queued behind A');
      await pending.client.query('COMMIT');
      await pending.client.end();
      await expect(revocation).resolves.toBeDefined();
      expect(await fenceNow(g.intentId)).toBe(before + 2);
      expect((await db.query(`SELECT count(*)::int r,(SELECT count(*)::int FROM "EntryExposureClaimEvent" WHERE "externalSignalOrderIntentId"=$1) e FROM "ExternalSignalBrokerSendResolution" WHERE "orderIntentId"=$1`, [g.intentId])).rows[0]).toEqual({ r: 1, e: 1 });
      expect(await newDeadlocks()).toBe(0);
    }, 180_000);

    const staleAuthorityCases: Array<[string, (g: Ready) => Promise<(() => Promise<void>) | void>, RegExp]> = [
      ['account tradingBlocked', async () => { await db.query(`UPDATE "TradingAccount" SET "tradingBlocked"=true WHERE id=$1`, [paperId]); }, /TRADINGVIEW_ACCOUNT_NOT_ELIGIBLE/],
      ['account kill switch', async () => { await db.query(`UPDATE "TradingAccount" SET "tradingEnabled"=false,"killSwitchEnabled"=true WHERE id=$1`, [paperId]); }, /TRADINGVIEW_ACCOUNT_NOT_ELIGIBLE/],
      ['paused account', async () => { await db.query(`UPDATE "TradingAccount" SET status='PAUSED',"tradingEnabled"=false,"killSwitchEnabled"=true,"pausedReason"='C3C audit' WHERE id=$1`, [paperId]); }, /TRADINGVIEW_ACCOUNT_NOT_ELIGIBLE/],
      ['disabled assignment', async g => { await db.query(`UPDATE "TradingAccountSubscription" SET enabled=false WHERE id=$1`, [g.target.assignmentId]); }, /TRADINGVIEW_ASSIGNMENT_NOT_ELIGIBLE/],
      ['entry-disabled assignment', async g => { await db.query(`UPDATE "TradingAccountSubscription" SET "entriesEnabled"=false WHERE id=$1`, [g.target.assignmentId]); }, /TRADINGVIEW_ASSIGNMENT_NOT_ELIGIBLE/],
      ['disabled subscription', async g => { await db.query(`UPDATE "Subscription" SET enabled=false WHERE id=$1`, [g.target.subscriptionId]); }, /TRADINGVIEW_SUBSCRIPTION_DISABLED/],
      ['disabled strategy', async g => {
        const id = (await db.query(`SELECT "strategyId" AS id FROM "Subscription" WHERE id=$1`, [g.target.subscriptionId])).rows[0].id as number;
        await db.query(`UPDATE "Strategy" SET enabled=false WHERE id=$1`, [id]);
        return () => db.query(`UPDATE "Strategy" SET enabled=true WHERE id=$1`, [id]).then(() => undefined);
      }, /TRADINGVIEW_STRATEGY_DISABLED|TRADINGVIEW_MI_AUTHORIZATION_NOT_CURRENT/],
      ['disabled security', async g => { await db.query(`UPDATE "Security" SET enabled=false WHERE id=$1`, [g.target.securityId]); }, /TRADINGVIEW_SECURITY_DISABLED|TRADINGVIEW_MI_AUTHORIZATION_NOT_CURRENT/],
      ['disabled exit profile', async g => {
        const id = (await db.query(`SELECT "exitProfileId" AS id FROM "Subscription" WHERE id=$1`, [g.target.subscriptionId])).rows[0].id as number;
        await db.query(`UPDATE "ExitProfile" SET enabled=false WHERE id=$1`, [id]);
        return () => db.query(`UPDATE "ExitProfile" SET enabled=true WHERE id=$1`, [id]).then(() => undefined);
      }, /TRADINGVIEW_EXIT_PROFILE_DISABLED/],
      ['disabled allocation', async g => {
        const id = (await db.query(`SELECT "allocationId" AS id FROM "TradingAccountSubscription" WHERE id=$1`, [g.target.assignmentId])).rows[0].id as number;
        await db.query(`UPDATE "TradingAccountAllocation" SET enabled=false WHERE id=$1`, [id]);
        return () => db.query(`UPDATE "TradingAccountAllocation" SET enabled=true WHERE id=$1`, [id]).then(() => undefined);
      }, /TRADINGVIEW_ALLOCATION_NOT_ELIGIBLE/],
      ['revoked execution authorization', async g => { await svc.authority.revokeExternalSignalEntryExecutionAuthorization(paperId, g.target.assignmentId, g.target.authorizationId, 'C3C P stale authority', ownerId); }, /TRADINGVIEW_AUTHORIZATION_NOT_EFFECTIVE/],
      ['revoked market-policy authorization', async g => { await svc.enforcement.revokeAssignmentMarketPolicyEnforcementAuthorization(paperId, g.target.assignmentId, { authorizationId: g.mi.authorizationId, reason: 'C3C P stale MI authority' }, ownerId); }, /TRADINGVIEW_MI_AUTHORIZATION_NOT_CURRENT/],
      ['disabled market-policy enrollment', async g => { await svc.enrollment.disableAssignmentMarketPolicyEnrollment(paperId, g.target.assignmentId, g.mi.generationId, ownerId, 'C3C P stale enrollment'); }, /TRADINGVIEW_MI_ENROLLMENT_INACTIVE|TRADINGVIEW_MI_AUTHORIZATION_NOT_CURRENT/],
      ['disabled market-policy runtime', async () => {
        const rollout = await import('../../services/market-policy-enforcement-rollout.service.js');
        const current = (await db.query(`SELECT version FROM "MarketPolicyEnforcementRuntimeRollout" WHERE id=1`)).rows[0].version as number;
        await rollout.setMarketPolicyEnforcementRuntimeRollout(false, { expectedVersion: current, reason: 'C3C P stale runtime' }, ownerId);
        return async () => { const version = (await db.query(`SELECT version FROM "MarketPolicyEnforcementRuntimeRollout" WHERE id=1`)).rows[0].version as number; await rollout.setMarketPolicyEnforcementRuntimeRollout(true, { expectedVersion: version, reason: 'restore after C3C P test' }, ownerId); };
      }, /TRADINGVIEW_MI_RUNTIME_INACTIVE/],
      ['dispatch rollout deactivated', async g => {
        const generationId = (await db.query(`SELECT "rolloutGenerationId" AS id FROM "ExternalSignalEntryExecutionObligation" WHERE id=$1`, [g.obligationId])).rows[0].id as number;
        const prior = (await db.query(`SELECT * FROM "ExternalSignalBrokerDispatchState" WHERE id=1`)).rows[0];
        await svc.authority.changeExternalSignalBrokerDispatchState(generationId, 'DEACTIVATE', 'C3C P stale dispatch rollout', ownerId);
        return async () => {
          await db.query('BEGIN');
          try {
            await db.query(`SET LOCAL session_replication_role='replica'`);
            await db.query(`UPDATE "ExternalSignalBrokerDispatchState" SET version=$2,"activeRolloutGenerationId"=$3,"activatedAt"=$4,"updatedAt"=$5 WHERE id=$1`, [prior.id, prior.version, prior.activeRolloutGenerationId, prior.activatedAt, prior.updatedAt]);
            await db.query('COMMIT');
          } catch (error) { await db.query('ROLLBACK'); throw error; }
        };
      }, /TRADINGVIEW_DISPATCH_STATE_CHANGED/],
      ['execution rollout deactivated', async g => {
        const prior = (await db.query(`SELECT * FROM "ExternalSignalExecutionRolloutState" WHERE id=1`)).rows[0];
        await db.query('BEGIN');
        try {
          await db.query(`SET LOCAL session_replication_role='replica'`);
          await db.query(`UPDATE "ExternalSignalExecutionRolloutState" SET version=version+1,"activeRolloutGenerationId"=NULL,"activatedAt"=NULL,"updatedAt"=clock_timestamp() WHERE id=1`);
          await db.query('COMMIT');
        } catch (error) { await db.query('ROLLBACK'); throw error; }
        return async () => {
          await db.query('BEGIN');
          try {
            await db.query(`SET LOCAL session_replication_role='replica'`);
            await db.query(`UPDATE "ExternalSignalExecutionRolloutState" SET version=$2,"activeRolloutGenerationId"=$3,"activatedAt"=$4,"updatedAt"=$5 WHERE id=$1`, [prior.id, prior.version, prior.activeRolloutGenerationId, prior.activatedAt, prior.updatedAt]);
            await db.query('COMMIT');
          } catch (error) { await db.query('ROLLBACK'); throw error; }
        };
      }, /TRADINGVIEW_EXECUTION_ROLLOUT_NOT_CURRENT/],
      ['cycle has accepted EXIT state', async g => { await db.query(`UPDATE "ExternalSignalTradeCycleAccount" SET "pendingExitAcceptedAt"=clock_timestamp() WHERE id=$1`, [g.accountCycleId]); }, /TRADINGVIEW_EXIT_ACCEPTED/],
      ['a conflicting open position exists', async g => { await db.query(`INSERT INTO "TrackedPosition" (broker,symbol,side,qty,"avgEntryPrice","currentPrice","marketValue","costBasis","unrealizedPnL","unrealizedPnLPct",status,"rawPositionJson","securityId","tradingAccountId","tradingAccountSubscriptionId","updatedAt") VALUES ('alpaca',$1,'long',1,100,100,100,100,0,0,'open','{}',$2,$3,$4,now())`, [g.target.symbol, g.target.securityId, paperId, g.target.assignmentId]); }, /TRADINGVIEW_OPEN_POSITION_EXISTS/],
    ];

    it.each(staleAuthorityCases)('refuses P after F when %s, without changing permission or fence evidence', async (_label, mutate, pattern) => {
      const g = await ready(`c3c-stale-${_label}`, { decision: false });
      await svc.worker.finalizeTradingViewDispatch(g.intentId);
      const fence = await fenceNow(g.intentId);
      const cleanup = await mutate(g);
      try {
        await expect(insertSendPermission(g.intentId, fence)).rejects.toThrow(pattern);
        expect(await fenceNow(g.intentId)).toBe(fence);
        expect((await db.query(`SELECT count(*)::int n FROM "ExternalSignalBrokerSendPermission" WHERE "orderIntentId"=$1`, [g.intentId])).rows[0].n).toBe(0);
      } finally { if (cleanup) await cleanup(); }
    }, 120_000);

    async function prepareNextPolicy(label: string) {
      return svc.policy.prepareStrategyMarketPolicyRevision(fx.strategyId, ownerId, label);
    }

    it('P may commit first and a subsequent policy activation proceeds without 40P01', async () => {
      const g = await ready('c3c-policy-p-first', { decision: false });
      await svc.worker.finalizeTradingViewDispatch(g.intentId);
      const next = await prepareNextPolicy('C3C P-first activation');
      await insertSendPermission(g.intentId, await fenceNow(g.intentId));
      await expect(svc.policy.activateStrategyMarketPolicyRevision(fx.strategyId, next.id, next.configurationFingerprint, ownerId)).resolves.toMatchObject({ id: next.id, status: 'ACTIVE' });
      expect((await db.query(`SELECT count(*)::int n FROM "ExternalSignalBrokerSendPermission" WHERE "orderIntentId"=$1`, [g.intentId])).rows[0].n).toBe(1);
      expect(await newDeadlocks()).toBe(0);
    }, 180_000);

    it('policy activation may commit first and P then refuses the retired revision without a row or fence advancement', async () => {
      const g = await ready('c3c-policy-activation-first', { decision: false });
      await svc.worker.finalizeTradingViewDispatch(g.intentId);
      const fence = await fenceNow(g.intentId);
      const next = await prepareNextPolicy('C3C activation-first');
      await svc.policy.activateStrategyMarketPolicyRevision(fx.strategyId, next.id, next.configurationFingerprint, ownerId);
      await expect(insertSendPermission(g.intentId, fence)).rejects.toThrow(/TRADINGVIEW_MI_AUTHORIZATION_NOT_CURRENT|TRADINGVIEW_MI_ENROLLMENT_INACTIVE|TRADINGVIEW_MI_POLICY_REVISION_INACTIVE/);
      expect(await fenceNow(g.intentId)).toBe(fence);
      expect((await db.query(`SELECT count(*)::int n FROM "ExternalSignalBrokerSendPermission" WHERE "orderIntentId"=$1`, [g.intentId])).rows[0].n).toBe(0);
      expect(await newDeadlocks()).toBe(0);
    }, 180_000);

    it('concurrent P and policy activation serialize without 40P01 and never permit stale authority after activation wins', async () => {
      const g = await ready('c3c-policy-concurrent', { decision: false });
      await svc.worker.finalizeTradingViewDispatch(g.intentId);
      const fence = await fenceNow(g.intentId);
      const next = await prepareNextPolicy('C3C concurrent activation');
      const [permission, activation] = await Promise.allSettled([
        insertSendPermission(g.intentId, fence),
        svc.policy.activateStrategyMarketPolicyRevision(fx.strategyId, next.id, next.configurationFingerprint, ownerId),
      ]);
      expect(activation.status, activation.status === 'rejected' ? message(activation.reason) : '').toBe('fulfilled');
      if (permission.status === 'rejected') {
        expect(codeOf(permission.reason)).not.toBe('40P01');
        expect(message(permission.reason)).toMatch(/TRADINGVIEW_MI_AUTHORIZATION_NOT_CURRENT|TRADINGVIEW_MI_ENROLLMENT_INACTIVE|TRADINGVIEW_MI_POLICY_REVISION_INACTIVE/);
        expect(await fenceNow(g.intentId)).toBe(fence);
        expect((await db.query(`SELECT count(*)::int n FROM "ExternalSignalBrokerSendPermission" WHERE "orderIntentId"=$1`, [g.intentId])).rows[0].n).toBe(0);
      } else {
        expect(await fenceNow(g.intentId)).toBe(fence + 1);
        expect((await db.query(`SELECT count(*)::int n FROM "ExternalSignalBrokerSendPermission" WHERE "orderIntentId"=$1`, [g.intentId])).rows[0].n).toBe(1);
      }
      expect(await newDeadlocks()).toBe(0);
    }, 180_000);

    it('reports a structurally clean historical pair audit without rewriting either consumption', async () => {
      const g = await ready('c3c-audit', { decision: false });
      await svc.worker.finalizeTradingViewDispatch(g.intentId);
      const before = (await db.query(`SELECT tv.*,mi."decisionId" FROM "ExternalSignalBrokerDispatchConsumption" tv JOIN "MarketPolicyBrokerDispatchConsumption" mi ON mi.id=tv."marketPolicyDispatchConsumptionId" WHERE tv."orderIntentId"=$1`, [g.intentId])).rows[0];
      const audit = (await db.query(`SELECT * FROM "ExternalSignalBrokerDispatchPairDeadlineAudit" WHERE "orderIntentId"=$1`, [g.intentId])).rows[0];
      expect(audit.findings).not.toContain('MISSING_MI_CONSUMPTION');
      expect(audit.findings).not.toContain('DECISION_NOT_ALLOWED');
      const after = (await db.query(`SELECT tv.*,mi."decisionId" FROM "ExternalSignalBrokerDispatchConsumption" tv JOIN "MarketPolicyBrokerDispatchConsumption" mi ON mi.id=tv."marketPolicyDispatchConsumptionId" WHERE tv."orderIntentId"=$1`, [g.intentId])).rows[0];
      expect(after).toEqual(before);
    });
  });

  // =============================================================================================================
  describe('existing evidence is refused by the guard itself, under both isolation levels (the fence alone is necessary but not sufficient)', () => {
    type Evidence = [label: string, make: (g: Ready) => Promise<unknown>];
    const evidence: Evidence[] = [
      ['a BrokerOrder for the intent id', g => quarantineOff(() => brokerOrderFor(db, g.intentId, `other-${randomUUID()}`, g.target.securityId))],
      ['a BrokerOrder under another intent that carries the frozen clientOrderId (same account)', async g => {
        const other = (await db.query(`INSERT INTO "OrderIntent" (source,symbol,side,"orderType","timeInForce",status,"clientOrderId","rawRequestJson","tradingAccountId","createdAt","updatedAt") VALUES ('manual','OTH','sell','market','day','received',$2,'{}',$1,now(),now()) RETURNING id`, [paperId, `oth-${randomUUID()}`])).rows[0].id as number;
        return quarantineOff(() => brokerOrderFor(db, other, g.clientOrderId, g.target.securityId));
      }],
      ['a BrokerActivity for the intent id', g => quarantineOff(() => db.query(`INSERT INTO "BrokerActivity" ("tradingAccountId","orderIntentId",broker,mode,"activityId","activityType","rawBrokerJson","updatedAt") VALUES ($1,$2,'alpaca','paper',$3,'FILL','{}',now())`, [paperId, g.intentId, `a-${randomUUID()}`]))],
      ['an ADAPTER_INVOCATION_STARTED claim event', g => db.query(`INSERT INTO "EntryExposureClaimEvent" ("claimId","eventType","evidenceJson") VALUES ($1,'ADAPTER_INVOCATION_STARTED','{}')`, [g.claimId])],
      ['a DISPATCH_OUTCOME_RECORDED claim event', g => db.query(`INSERT INTO "EntryExposureClaimEvent" ("claimId","eventType","evidenceJson") VALUES ($1,'DISPATCH_OUTCOME_RECORDED','{}')`, [g.claimId])],
      ['a BROKER_DELIVERY_UNCERTAIN claim event', g => db.query(`INSERT INTO "EntryExposureClaimEvent" ("claimId","eventType","evidenceJson") VALUES ($1,'BROKER_DELIVERY_UNCERTAIN','{}')`, [g.claimId])],
    ];
    it.each(evidence.flatMap(([label, make]) => (['READ COMMITTED', 'SERIALIZABLE'] as const).map(isolation => [label, isolation, make] as const)))('refuses %s under %s with zero consumption rows, supplying the CURRENT fence version', async (_label, isolation, make) => {
      const g = await ready('evidence');
      await make(g);
      await refused(g, await attemptPair(g, { isolation }), /TRADINGVIEW_BROKER_EVIDENCE_EXISTS|TRADINGVIEW_CONTRADICTORY_EVIDENCE/);
    }, 120_000);
  });

  // =============================================================================================================
  describe('world state that changed before the locks (rejected by the guard or the Market Intelligence trigger, never committed)', () => {
    const control = async (statement: string, params: unknown[] = []) => {
      // Aged or removed receipts model history. The immutability guard is bypassed deliberately, as the table owner, for this one statement.
      await db.query('BEGIN');
      await db.query(`SET LOCAL session_replication_role='replica'`);
      await db.query(statement, params);
      await db.query('COMMIT');
    };
    const cases: Array<[string, (g: Ready) => Promise<void>, RegExp]> = [
      ['the kill switch is on', async () => { await db.query(`UPDATE "TradingAccount" SET "tradingEnabled"=false,"killSwitchEnabled"=true WHERE id=$1`, [paperId]); }, /TRADINGVIEW_ACCOUNT_NOT_ELIGIBLE|BROKER_DISPATCH|not executable|kill/i],
      ['the account is paused', async () => { await db.query(`UPDATE "TradingAccount" SET status='PAUSED',"tradingEnabled"=false,"killSwitchEnabled"=true WHERE id=$1`, [paperId]); }, /TRADINGVIEW_ACCOUNT_NOT_ELIGIBLE|BROKER_DISPATCH|not executable|pause/i],
      ['trading is blocked on the account', async () => { await db.query(`UPDATE "TradingAccount" SET "tradingBlocked"=true WHERE id=$1`, [paperId]); }, /TRADINGVIEW_ACCOUNT_NOT_ELIGIBLE|BROKER_DISPATCH|not executable|blocked/i],
      ['entries are disabled on the assignment', async g => { await db.query(`UPDATE "TradingAccountSubscription" SET "entriesEnabled"=false WHERE id=$1`, [g.target.assignmentId]); }, /TRADINGVIEW_ASSIGNMENT_NOT_ELIGIBLE|BROKER_DISPATCH|not executable/i],
      ['the signal receipt is 200 seconds old', g => control(`UPDATE "Signal" SET "receivedAt" = clock_timestamp() - interval '200 seconds' WHERE id=$1`, [g.signalId]), /TRADINGVIEW_ENTRY_SIGNAL_EXPIRED/],
      ['the signal has no receipt (a historical signal)', g => control(`UPDATE "Signal" SET "receivedAt" = NULL WHERE id=$1`, [g.signalId]), /TRADINGVIEW_ENTRY_SIGNAL_EXPIRED/],
      ['the receipt has under five seconds left', g => control(`UPDATE "Signal" SET "receivedAt" = clock_timestamp() - interval '117 seconds' WHERE id=$1`, [g.signalId]), /TRADINGVIEW_ENTRY_SIGNAL_EXPIRED/],
      ['the receipt predates the dispatch activation epoch', g => control(`UPDATE "Signal" SET "receivedAt" = (SELECT "activatedAt" - interval '1 second' FROM "ExternalSignalBrokerDispatchState" WHERE id=1) WHERE id=$1`, [g.signalId]), /TRADINGVIEW_ENTRY_SIGNAL_EXPIRED|TRADINGVIEW_BEFORE_ACTIVATION_EPOCH/],
      ['the TradingView authorization was revoked', async g => { await svc.authority.revokeExternalSignalEntryExecutionAuthorization(paperId, g.target.assignmentId, g.target.authorizationId, 'C3B.2-1 revoke before consumption', ownerId); }, /TRADINGVIEW_AUTHORIZATION_NOT_EFFECTIVE|BROKER_DISPATCH|final dispatch evidence/i],
    ];
    it.each(cases)('refuses the pair when %s', async (_label, mutate, pattern) => {
      const g = await ready('world');
      await mutate(g);
      await refused(g, await attemptPair(g), pattern);
      await restoreAccount();
    }, 120_000);

    it('refuses the pair once an EXIT is accepted for the cycle', async () => {
      const g = await ready('world-exit');
      const entry = (await db.query(`SELECT * FROM "Signal" WHERE id=$1`, [g.signalId])).rows[0];
      await db.query('BEGIN');
      const exitId = (await db.query(`INSERT INTO "Signal" ("signalSourceId","strategySignalBindingId","strategyId","securityId","schemaVersion","externalEventId","externalTradeCycleRef","eventFingerprint","strategyRevision","strategySignalRevisionId","externalSignalTradeCycleId",event,symbol,timeframe,"signalTime","canonicalPayloadHash") VALUES ($1,$2,$3,$4,2,$5,$6,$7,1,$8,$9,'EXIT_LONG',$10,'15m',now(),$11) RETURNING id`,
        [entry.signalSourceId, entry.strategySignalBindingId, entry.strategyId, entry.securityId, `exit:${randomUUID()}`, entry.externalTradeCycleRef, randomUUID(), entry.strategySignalRevisionId, entry.externalSignalTradeCycleId, entry.symbol, 'e'.repeat(64)])).rows[0].id;
      await db.query(`INSERT INTO "ExternalSignalCorrelationWork" ("signalId",status,"attemptCount","nextAttemptAt","createdAt","updatedAt") VALUES ($1,'PENDING',0,now(),now(),now())`, [exitId]);
      await db.query('COMMIT');
      await refused(g, await attemptPair(g), /TRADINGVIEW_EXIT_ACCEPTED|BROKER_DISPATCH|not executable/i);
    }, 120_000);

    it('refuses a pair built on a superseded decision', async () => {
      const g = await ready('decision-superseded');
      const stale = g.decisionId;
      await decide(g); // a newer decision supersedes the first
      expect(g.decisionId).not.toBe(stale);
      await refused(g, await attemptPair(g, { decisionId: stale }), /TRADINGVIEW_DECISION_SUPERSEDED|BROKER_DISPATCH|decision/i);
    }, 120_000);

    it.each(['America/New_York', 'Pacific/Kiritimati', 'Asia/Kolkata'])('is independent of the session TimeZone %s: a fresh pair commits and an aged receipt is refused', async zone => {
      const fresh = await ready(`zone-${zone}-fresh`);
      const done = await attemptPair(fresh, { zone });
      expect(done.ok, done.ok ? '' : message(done.error)).toBe(true);
      const aged = await ready(`zone-${zone}-aged`);
      await control(`UPDATE "Signal" SET "receivedAt" = clock_timestamp() - interval '200 seconds' WHERE id=$1`, [aged.signalId]);
      await refused(aged, await attemptPair(aged, { zone }), /TRADINGVIEW_ENTRY_SIGNAL_EXPIRED/);
    }, 180_000);
  });

  // =============================================================================================================
  describe('fence ordering under READ COMMITTED and SERIALIZABLE', () => {
    it.each(['READ COMMITTED', 'SERIALIZABLE'] as const)('a lock-only evidence writer that commits after the finalizer starts is detected (%s): 40001 under SERIALIZABLE, the guard under READ COMMITTED', async isolation => {
      // The writer commits evidence AFTER the finalizer's snapshot and BEFORE its first lock.
      const race = await ready(`order-race-${isolation}`);
      const writer = await connect();
      await quarantineOff(async () => {
        const client = await connect();
        await client.query(`BEGIN ISOLATION LEVEL ${isolation}`);
        await client.query(`SELECT 1 FROM "OrderIntent" WHERE id=$1`, [race.intentId]); // the finalizer's snapshot
        await brokerOrderFor(writer, race.intentId, race.clientOrderId, race.target.securityId); // committed evidence, after the snapshot
        let failure: unknown = null;
        try {
          await client.query(`INSERT INTO "MarketPolicyBrokerDispatchConsumption" ("decisionId","orderIntentId","clientOrderId","evidenceJson") VALUES ($1,$2,$3,'{}')`, [race.decisionId, race.intentId, race.clientOrderId]);
          const v = Number((await client.query(`SELECT version FROM "ExternalSignalDispatchFence" WHERE "orderIntentId"=$1 FOR UPDATE`, [race.intentId])).rows[0].version);
          await client.query(tvInsertSql([], []), [race.intentId, (await client.query(`SELECT id FROM "MarketPolicyBrokerDispatchConsumption" WHERE "orderIntentId"=$1`, [race.intentId])).rows[0].id, v]);
          await client.query('COMMIT');
        } catch (error) { failure = error; await client.query('ROLLBACK').catch(() => undefined); }
        expect(failure, 'the pair must not commit next to committed broker evidence').not.toBeNull();
        if (isolation === 'SERIALIZABLE') expect(codeOf(failure) === '40001' || /could not serialize|TRADINGVIEW_BROKER_EVIDENCE_EXISTS/.test(message(failure))).toBe(true);
        else expect(message(failure)).toMatch(/TRADINGVIEW_BROKER_EVIDENCE_EXISTS|fence version is stale/);
      });
      expect(await counts(race.intentId)).toEqual({ tv: 0, mi: 0 });
    }, 180_000);

    it('a finalizer that commits first makes a stale SERIALIZABLE evidence writer fail (40001) and lets a READ COMMITTED writer record post-pair evidence at a later version', async () => {
      for (const writerIsolation of ['SERIALIZABLE', 'READ COMMITTED'] as const) {
        const g = await ready(`order-finalizer-first-${writerIsolation}`);
        const writer = await connect();
        await writer.query(`BEGIN ISOLATION LEVEL ${writerIsolation}`);
        await writer.query(`SELECT 1 FROM "ExternalSignalDispatchFence" WHERE "orderIntentId"=$1`, [g.intentId]); // the writer's snapshot predates the pair
        const done = await attemptPair(g);
        expect(done.ok, done.ok ? '' : message(done.error)).toBe(true);
        const at = await fenceNow(g.intentId);
        await quarantineOff(async () => {
          let failure: unknown = null;
          try { await brokerOrderFor(writer, g.intentId, g.clientOrderId, g.target.securityId); await writer.query('COMMIT'); } catch (error) { failure = error; await writer.query('ROLLBACK').catch(() => undefined); }
          if (writerIsolation === 'SERIALIZABLE') { expect(failure).not.toBeNull(); expect(codeOf(failure) === '40001' || /could not serialize/.test(message(failure))).toBe(true); expect(await fenceNow(g.intentId)).toBe(at); }
          else { expect(failure, failure ? message(failure) : '').toBeNull(); expect(await fenceNow(g.intentId)).toBeGreaterThan(at); }
        });
        expect(await counts(g.intentId)).toEqual({ tv: 1, mi: 1 });
      }
    }, 240_000);

    it.each([['the writer commits', true], ['the writer rolls back', false]])('evidence in flight when the finalizer starts: it waits at the canonical prelude; %s', async (_label, writerCommits) => {
      const g = await ready(`order-inflight-${writerCommits}`);
      const writer = await connect();
      let outcome: Pair | null = null;
      await quarantineOff(async () => {
        await writer.query('BEGIN');
        await brokerOrderFor(writer, g.intentId, g.clientOrderId, g.target.securityId); // uncommitted; its foreign key holds KEY SHARE on the intent
        const base = await waiters();
        const finalizer = attemptPair(g);
        await untilWaiters(base + 1, 'finalizer queued behind the in-flight evidence');
        await writer.query(writerCommits ? 'COMMIT' : 'ROLLBACK');
        outcome = await finalizer;
      });
      const settled = outcome as Pair | null;
      if (writerCommits) { expect(settled!.ok).toBe(false); expect(await counts(g.intentId)).toEqual({ tv: 0, mi: 0 }); }
      else { expect(settled!.ok, settled!.ok ? '' : message((settled as { error: unknown }).error)).toBe(true); expect(await counts(g.intentId)).toEqual({ tv: 1, mi: 1 }); }
    }, 180_000);
  });

  // =============================================================================================================
  describe('the authorization clock is read after the locks of the guard (Hermes LOW)', () => {
    // A concurrent holder blocks the guard at a protected row (the worker claim, row 25) AFTER the guard was entered. The receipt is set so the
    // signal is still valid when the trigger starts and has less than the five-second margin left when the lock is finally granted.
    async function waitedPair(label: string, receiptAgeSeconds: number | null, holdMs: number) {
      const g = await ready(label);
      if (receiptAgeSeconds !== null) {
        await db.query('BEGIN');
        await db.query(`SET LOCAL session_replication_role='replica'`); // history: the receipt is aged deliberately, as the table owner
        await db.query(`SET LOCAL TIME ZONE 'UTC'`);
        await db.query(`UPDATE "Signal" SET "receivedAt" = clock_timestamp() - make_interval(secs => $2) WHERE id=$1`, [g.signalId, receiptAgeSeconds]);
        // The activation epochs must still precede the (now older) receipt, so that only the freshness window can refuse the pair.
        await db.query(`UPDATE "ExternalSignalBrokerDispatchState" SET "activatedAt" = least("activatedAt", clock_timestamp() - interval '600 seconds') WHERE id=1`);
        await db.query(`UPDATE "ExternalSignalEntryExecutionAuthorization" SET "authorizedAt" = least("authorizedAt", clock_timestamp() - interval '600 seconds') WHERE id=(SELECT "authorizationId" FROM "ExternalSignalEntryExecutionObligation" WHERE id=$1)`, [g.obligationId]);
        await db.query(`UPDATE "ExternalSignalTradeCycleAccount" SET "createdAt" = least("createdAt", clock_timestamp() - interval '600 seconds') WHERE id=$1`, [g.accountCycleId]);
        await db.query('COMMIT');
      }
      const holder = await connect();
      await holder.query('BEGIN');
      await holder.query(`SELECT id FROM "ExternalSignalBrokerWorkerClaim" WHERE id=$1 FOR NO KEY UPDATE`, [g.workerClaimId]);
      const finalizer = await connect();
      const before = await waiters();
      const entered = (await observer.query(`SELECT clock_timestamp() AS now`)).rows[0].now as Date;
      const pair = attemptPair(g, { client: finalizer });
      await untilWaiters(before + 1, 'the guard waits for the worker claim row');
      await sleep(holdMs);
      const released = (await observer.query(`SELECT clock_timestamp() AS now`)).rows[0].now as Date;
      await holder.query('ROLLBACK');
      return { g, result: await pair, entered, released };
    }

    it('refuses a signal that expired while the guard waited for a lock, although it was valid when the trigger started', async () => {
      // 112 s old on entry: 8 s remain (> 5 s margin). After a 4.5 s wait 3.5 s remain, inside the margin.
      const { g, result } = await waitedPair('clock-expired-in-wait', 112, 4500);
      await refused(g, result, /TRADINGVIEW_ENTRY_SIGNAL_EXPIRED/);
    }, 120_000);

    it('stamps authorizedAt after the wait and keeps the accepted deadline contract for a signal that is still fresh', async () => {
      const { g, result, entered, released } = await waitedPair('clock-fresh-after-wait', null, 1500);
      expect(result.ok, result.ok ? '' : message(result.error)).toBe(true);
      const row = (await db.query(`SELECT c."authorizedAt", c."authorizationDeadlineAt", s."receivedAt", d."dispatchExpiresAt" FROM "ExternalSignalBrokerDispatchConsumption" c JOIN "ExternalSignalEntryExecutionObligation" o ON o.id=c."executionObligationId" JOIN "Signal" s ON s.id=o."entrySignalId" JOIN "MarketPolicyBrokerDispatchConsumption" mi ON mi.id=c."marketPolicyDispatchConsumptionId" JOIN "MarketPolicyBrokerDispatchDecision" d ON d.id=mi."decisionId" WHERE c."orderIntentId"=$1`, [g.intentId])).rows[0];
      expect(row.authorizedAt.getTime()).toBeGreaterThanOrEqual(released.getTime()); // later than the lock grant, not the trigger entry
      expect(row.authorizedAt.getTime()).toBeGreaterThan(entered.getTime() + 1000);
      expect(row.authorizationDeadlineAt.getTime()).toBe(Math.min(row.receivedAt.getTime() + 120_000, row.authorizedAt.getTime() + 30_000, row.dispatchExpiresAt.getTime()));
    }, 120_000);
  });

  describe('the database lock prelude versus the real Market Intelligence revoke', () => {
    async function revokeRace(options: { preludeInstalled: boolean }) {
      const g = await ready(`prelude-${options.preludeInstalled}`);
      if (!options.preludeInstalled) await db.query(`ALTER TABLE "MarketPolicyBrokerDispatchConsumption" DISABLE TRIGGER "BrokerDispatchConsumption_a_lock_prelude"`);
      try {
        const finalizer = await connect();
        let revoke: Promise<unknown> | null = null;
        // The finalizer inserts the MI consumption first (taking the MI authorization lock) and holds the transaction open; the revoke starts.
        const pair = attemptPair(g, { client: finalizer, between: async () => {
          const base = await waiters();
          revoke = svc.enforcement.revokeAssignmentMarketPolicyEnforcementAuthorization(paperId, g.target.assignmentId, { authorizationId: g.mi.authorizationId, reason: 'C3B.2-1 prelude race' }, ownerId).then(() => null, error => error);
          await untilWaiters(base + 1, 'revoke queued behind the finalizer').catch(() => undefined);
        } });
        const finalized = await pair;
        const revoked = (await (revoke as Promise<unknown> | null)) ?? null;
        return { g, finalized, revoked: revoked as unknown };
      } finally {
        if (!options.preludeInstalled) await db.query(`ALTER TABLE "MarketPolicyBrokerDispatchConsumption" ENABLE TRIGGER "BrokerDispatchConsumption_a_lock_prelude"`);
      }
    }

    it('with the prelude installed the pair commits, the revoke applies after it, and the server detects no deadlock', async () => {
      await newDeadlocks();
      const { g, finalized, revoked } = await revokeRace({ preludeInstalled: true });
      expect(finalized.ok, finalized.ok ? '' : message(finalized.error)).toBe(true);
      expect(revoked, revoked ? message(revoked) : '').toBeNull();
      expect(await counts(g.intentId)).toEqual({ tv: 1, mi: 1 });
      expect((await db.query(`SELECT status::text FROM "AssignmentMarketPolicyEnforcementAuthorization" WHERE id=$1`, [g.mi.authorizationId])).rows[0].status).toBe('REVOKED');
      expect(await newDeadlocks()).toBe(0);
    }, 180_000);

    it('negative control: without the prelude the same interleaving deadlocks (40P01), which is why the prelude lives in the database', async () => {
      await newDeadlocks();
      const { finalized, revoked } = await revokeRace({ preludeInstalled: false });
      const sawDeadlock = (!finalized.ok && codeOf(finalized.error) === '40P01') || (revoked !== null && codeOf(revoked) === '40P01') || (await newDeadlocks()) > 0;
      expect(sawDeadlock).toBe(true);
    }, 180_000);
  });

  // =============================================================================================================
  describe('receipt clock through the real services under a skewed application clock', () => {
    afterEach(() => { vi.useRealTimers(); });

    it('admits a fresh signal whatever the application clock says (+1 hour and -1 hour), because the age is the database receipt age', async () => {
      for (const skew of [3_600_000, -3_600_000]) {
        await cleanProspectives();
        const target = await fx.createTarget();
        const generation = await miEnroll(target.assignmentId); await miGrant(target.assignmentId, generation);
        const graph = await fx.prospective(`skew-${skew}`, target);
        vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(Date.now() + skew));
        try { await svc.admission.processProspectiveTradingViewEntries({ db: svc.prisma, limit: 50 }); } finally { vi.useRealTimers(); }
        expect((await db.query(`SELECT status::text FROM "ExternalSignalTradeCycleAccount" WHERE id=$1`, [graph.accountCycleId])).rows[0].status, `application clock skew ${skew} ms`).toBe('ENTRY_INTENT_CREATED');
      }
    }, 240_000);

    it('refuses an aged or historical (NULL) receipt at admission, with the same result under any session TimeZone', async () => {
      for (const mode of ['aged', 'null'] as const) {
        await cleanProspectives();
        const target = await fx.createTarget();
        const generation = await miEnroll(target.assignmentId); await miGrant(target.assignmentId, generation);
        const graph = await fx.prospective(`stale-${mode}`, target);
        await db.query('BEGIN');
        await db.query(`SET LOCAL session_replication_role='replica'`);
        await db.query(mode === 'aged' ? `UPDATE "Signal" SET "receivedAt"=clock_timestamp() - interval '200 seconds' WHERE id=$1` : `UPDATE "Signal" SET "receivedAt"=NULL WHERE id=$1`, [graph.signalId]);
        await db.query('COMMIT');
        await svc.admission.processProspectiveTradingViewEntries({ db: svc.prisma, limit: 50 });
        expect((await db.query(`SELECT status::text, "entryOrderIntentId" FROM "ExternalSignalTradeCycleAccount" WHERE id=$1`, [graph.accountCycleId])).rows[0], mode).toEqual({ status: 'BLOCKED', entryOrderIntentId: null });
      }
    }, 240_000);

    it('refuses the C2 worker claim for an aged or NULL receipt through the service and directly in SQL, and claims a fresh one', async () => {
      for (const mode of ['aged', 'null'] as const) {
        const g = await fx.admit(`claim-${mode}`);
        await db.query('BEGIN');
        await db.query(`SET LOCAL session_replication_role='replica'`);
        await db.query(mode === 'aged' ? `UPDATE "Signal" SET "receivedAt"=clock_timestamp() - interval '200 seconds' WHERE id=$1` : `UPDATE "Signal" SET "receivedAt"=NULL WHERE id=$1`, [g.signalId]);
        await db.query('COMMIT');
        await db.query(`UPDATE "OrderIntent" SET status='pending' WHERE id=$1`, [g.intentId]);
        await expect(db.query(`INSERT INTO "ExternalSignalBrokerWorkerClaim" ("orderIntentId","executionObligationId","accountCycleId","rolloutGenerationId","dispatchStateVersion","clientOrderId","claimFingerprint") SELECT $1,$2,$3,$4,(SELECT version FROM "ExternalSignalBrokerDispatchState" WHERE id=1),$5,$6`,
          [g.intentId, g.obligationId, g.accountCycleId, fx.executeGenerationId, g.clientOrderId, createHash('sha256').update(`${mode}${g.intentId}`).digest('hex')])).rejects.toThrow(/post-activation authority/);
        const outcome = await svc.worker.processTradingViewOrderIntentForC2(g.intentId, { db: svc.prisma });
        expect(outcome.outcome, mode).toBe('C2_DISPATCH_REFUSED');
        expect((await db.query(`SELECT count(*)::int n FROM "ExternalSignalBrokerWorkerClaim" WHERE "orderIntentId"=$1`, [g.intentId])).rows[0].n).toBe(0);
      }
    }, 240_000);

    it('stamps a real ingested signal from the database clock while the application clock is an hour behind', async () => {
      const webhook = await (await import('../../services/external-signal-config.service.js')).getExternalSignalWebhook(fx.sourceId, ownerId, svc.prisma);
      const source = await svc.prisma.externalSignalSource.findUniqueOrThrow({ where: { id: fx.sourceId } });
      const target = await fx.createTarget({ grant: false });
      const cycleRef = `skew-ingest-${randomUUID()}`;
      const body = Buffer.from(JSON.stringify({ schemaVersion: 2, externalEventId: `skew-${randomUUID()}`, externalTradeCycleRef: cycleRef, externalStrategyKey: 'tv-graph', strategyRevision: 1, event: 'ENTRY_LONG', symbol: target.symbol, timeframe: '15m', signalTime: new Date(Date.now() - 3_600_000 - 5_000).toISOString() }));
      vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(Date.now() - 3_600_000));
      let result: unknown;
      try {
        result = await svc.ingestion.ingestExternalSignal(source, webhook.webhookKey, { requestId: randomUUID(), receivedAt: new Date(), contentType: 'application/json', bodySizeBytes: body.length, body, rawPayloadHash: createHash('sha256').update(body).digest('hex'), tooLarge: false, validContentType: true }, svc.prisma);
      } finally { vi.useRealTimers(); }
      expect((result as { signalId?: number | null }).signalId, JSON.stringify(result)).toEqual(expect.any(Number));
      const row = (await db.query(`SELECT s."receivedAt", s."createdAt", now() AS db_now FROM "Signal" s WHERE s."externalTradeCycleRef"=$1`, [cycleRef])).rows[0];
      expect(Math.abs(row.db_now.getTime() - row.receivedAt.getTime())).toBeLessThan(60_000);
    }, 120_000);
  });

  // =============================================================================================================
  // C3B.2-2: a finalizer attempt reports what THIS attempt did. It never claims an intent-level non-send, because
  // another finalizer that completed decision phase D may still commit. Real services through the PrismaPg adapter.
  describe('attempt-scoped finalizer outcomes (Hermes N1e)', () => {
    const gate = () => { let open!: () => void; const reached = new Promise<void>(resolve => { open = resolve; }); let go!: () => void; const wait = new Promise<void>(resolve => { go = resolve; }); return { reached, open, wait, go }; };
    const claimReleased = async (claimId: number) => (await db.query(`SELECT "releasedAt" IS NOT NULL AS released FROM "EntryExposureClaim" WHERE id=$1`, [claimId])).rows[0].released as boolean;
    const noNotSentSignals = async (intentId: number) => {
      expect((await db.query(`SELECT count(*)::int n FROM "SystemEvent" WHERE "entityType"='orderIntent' AND "entityId"=$1 AND type='MARKET_POLICY_BROKER_DISPATCH_TECHNICAL_FAILURE'`, [intentId])).rows[0].n).toBe(0);
      expect((await db.query(`SELECT count(*)::int n FROM "EntryExposureClaimEvent" e JOIN "EntryExposureClaim" c ON c.id=e."claimId" WHERE c."orderIntentId"=$1 AND e."eventType"='NOT_SENT_EVIDENCE_RECORDED' AND e."evidenceJson"->>'producer' <> 'WORKER_PRE_BOUNDARY_FAILURE'`, [intentId])).rows[0].n).toBe(0);
    };
    const expectAttemptScoped = (error: unknown, outcome: 'NOT_AUTHORIZED_BY_THIS_ATTEMPT' | 'AMBIGUOUS') => {
      expect(error).toMatchObject({ attemptOutcome: outcome, intentLevelNotSentProof: false });
      expect(error).not.toHaveProperty('deliveryClassification');
    };

    it('N1e: a superseded F1 reports NOT_AUTHORIZED_BY_THIS_ATTEMPT while F2 still commits the one pair and nothing is released', async () => {
      const g = await ready('n1e-superseded', { decision: false });
      const d1 = gate(), d2 = gate();
      const f1 = svc.worker.finalizeTradingViewDispatch(g.intentId, { afterDecision: async () => { d1.open(); await d1.wait; } }).then(value => ({ value }), error => ({ error }));
      await d1.reached;
      const f2 = svc.worker.finalizeTradingViewDispatch(g.intentId, { afterDecision: async () => { d2.open(); await d2.wait; } });
      await d2.reached; // F2's decision is newer: F1's is now superseded, and F2 has not reached F.
      d1.go();
      const first = await f1;
      expect('error' in first, 'F1 must not authorize on a superseded decision').toBe(true);
      expectAttemptScoped((first as { error: unknown }).error, 'NOT_AUTHORIZED_BY_THIS_ATTEMPT');
      expect(await counts(g.intentId)).toEqual({ tv: 0, mi: 0 });
      expect(await claimReleased(g.claimId)).toBe(false);
      // The gap between D and F is allowed; between the failed F1 and the pending F2 the database guards still refuse any release.
      await expect(db.query(`UPDATE "EntryExposureClaim" SET status='RELEASED',"releasedAt"=now(),"releaseReason"='attempt result is not release evidence' WHERE id=$1`, [g.claimId])).rejects.toThrow(/release|released/i);
      expect(await claimReleased(g.claimId)).toBe(false);
      d2.go();
      const authorized = await f2;
      expect(authorized.outcome).toBe('AUTHORIZED');
      expect(await counts(g.intentId)).toEqual({ tv: 1, mi: 1 });
      expect(await claimReleased(g.claimId)).toBe(false);
      await noNotSentSignals(g.intentId);
      expect(fetchSpy).not.toHaveBeenCalled();
    }, 180_000);

    it('D-phase failure: a failed attempt makes no intent-level claim and the other eligible attempt still commits', async () => {
      const g = await ready('d-phase-failure', { decision: false });
      const d2 = gate();
      const failing = (() => { throw Object.assign(new Error('simulated D-phase lock timeout'), { code: '55P03' }); }) as never;
      const f2 = svc.worker.finalizeTradingViewDispatch(g.intentId, { afterDecision: async () => { d2.open(); await d2.wait; } });
      await d2.reached;
      const failed = await svc.worker.finalizeTradingViewDispatch(g.intentId, { evaluator: failing }).then(value => ({ value }), error => ({ error }));
      expect('error' in failed, 'the D-phase failure must not authorize').toBe(true);
      const error = (failed as { error: unknown }).error;
      expect(error).toMatchObject({ intentLevelNotSentProof: false });
      expect(error).not.toHaveProperty('deliveryClassification');
      expect(['NOT_AUTHORIZED_BY_THIS_ATTEMPT', 'AMBIGUOUS']).toContain((error as { attemptOutcome?: string }).attemptOutcome);
      expect(await claimReleased(g.claimId)).toBe(false);
      d2.go();
      expect((await f2).outcome).toBe('AUTHORIZED');
      expect(await counts(g.intentId)).toEqual({ tv: 1, mi: 1 });
      expect(await claimReleased(g.claimId)).toBe(false);
      expect(fetchSpy).not.toHaveBeenCalled();
    }, 180_000);

    it('afterDecision hook failure: a plain Error is attempt-scoped NOT_AUTHORIZED_BY_THIS_ATTEMPT with no pair and no release', async () => {
      const g = await ready('hook-plain-error', { decision: false });
      const failed = await svc.worker.finalizeTradingViewDispatch(g.intentId, { afterDecision: async () => { throw new Error('simulated hook failure'); } }).then(value => ({ value }), error => ({ error }));
      expect('error' in failed, 'a failed hook must not authorize').toBe(true);
      expectAttemptScoped((failed as { error: unknown }).error, 'NOT_AUTHORIZED_BY_THIS_ATTEMPT');
      expect(await counts(g.intentId)).toEqual({ tv: 0, mi: 0 });
      expect(await claimReleased(g.claimId)).toBe(false);
      await noNotSentSignals(g.intentId);
      expect(fetchSpy).not.toHaveBeenCalled();
    }, 180_000);

    it('afterDecision hook failure: a genuine pg DatabaseError 08006 is AMBIGUOUS with no release', async () => {
      const g = await ready('hook-08006', { decision: false });
      const connectionError = Object.assign(new DatabaseError('connection failure', 0, 'error'), { code: '08006' });
      const failed = await svc.worker.finalizeTradingViewDispatch(g.intentId, { afterDecision: async () => { throw connectionError; } }).then(value => ({ value }), error => ({ error }));
      expect('error' in failed, 'a connection-class hook failure must not authorize').toBe(true);
      expectAttemptScoped((failed as { error: unknown }).error, 'AMBIGUOUS');
      expect(await counts(g.intentId)).toEqual({ tv: 0, mi: 0 });
      expect(await claimReleased(g.claimId)).toBe(false);
      await noNotSentSignals(g.intentId);
      expect(fetchSpy).not.toHaveBeenCalled();
    }, 180_000);

    it('afterDecision hook failure after another finalizer committed the pair returns ALREADY_AUTHORIZED without duplicate consumption', async () => {
      const g = await ready('hook-already-authorized', { decision: false });
      const result = await svc.worker.finalizeTradingViewDispatch(g.intentId, {
        afterDecision: async () => {
          expect((await svc.worker.finalizeTradingViewDispatch(g.intentId)).outcome).toBe('AUTHORIZED');
          throw new Error('simulated hook failure after sibling commit');
        },
      });
      expect(result.outcome).toBe('ALREADY_AUTHORIZED');
      expect(await counts(g.intentId)).toEqual({ tv: 1, mi: 1 });
      expect(await claimReleased(g.claimId)).toBe(false);
      expect(fetchSpy).not.toHaveBeenCalled();
    }, 180_000);

    it('in-flight F: a reread that times out behind a held rollout lock is AMBIGUOUS, and F1 then commits safely', async () => {
      const g = await ready('in-flight-f', { decision: false });
      const inside = gate(); const hold = gate();
      const f1 = svc.worker.finalizeTradingViewDispatch(g.intentId, { beforeCommit: async () => { inside.open(); await hold.wait; } });
      await inside.reached;
      const f2 = await svc.worker.finalizeTradingViewDispatch(g.intentId).then(value => ({ value }), error => ({ error }));
      expect('error' in f2, 'F2 must not claim an outcome it cannot read').toBe(true);
      expectAttemptScoped((f2 as { error: unknown }).error, 'AMBIGUOUS');
      expect(await claimReleased(g.claimId)).toBe(false);
      hold.go();
      expect((await f1).outcome).toBe('AUTHORIZED');
      expect(await counts(g.intentId)).toEqual({ tv: 1, mi: 1 });
      expect(await claimReleased(g.claimId)).toBe(false);
    }, 180_000);

    it('in-flight F that rolls back leaves no pair, and the ambiguous reader still holds no release authority', async () => {
      const g = await ready('in-flight-rollback', { decision: false });
      const inside = gate(); const hold = gate();
      const f1 = svc.worker.finalizeTradingViewDispatch(g.intentId, { beforeCommit: async () => { inside.open(); await hold.wait; throw new Error('SIMULATED_F1_ROLLBACK'); } }).then(value => ({ value }), error => ({ error }));
      await inside.reached;
      const f2 = await svc.worker.finalizeTradingViewDispatch(g.intentId).then(value => ({ value }), error => ({ error }));
      expectAttemptScoped((f2 as { error: unknown }).error, 'AMBIGUOUS');
      hold.go();
      const rolledBack = await f1;
      expect('error' in rolledBack).toBe(true);
      expect(await counts(g.intentId)).toEqual({ tv: 0, mi: 0 });
      expect(await claimReleased(g.claimId)).toBe(false);
    }, 180_000);

    it('two concurrent finalizers produce exactly one pair, no false technical-failure evidence and no fence movement after authorization', async () => {
      const g = await ready('two-finalizers', { decision: false });
      const settled = await Promise.allSettled([svc.worker.finalizeTradingViewDispatch(g.intentId), svc.worker.finalizeTradingViewDispatch(g.intentId)]);
      expect(settled.every(result => result.status === 'fulfilled'), settled.map(result => result.status === 'rejected' ? message(result.reason) : result.value.outcome).join(', ')).toBe(true);
      expect(await counts(g.intentId)).toEqual({ tv: 1, mi: 1 });
      await noNotSentSignals(g.intentId);
      const fence = await fenceNow(g.intentId);
      await svc.worker.finalizeTradingViewDispatch(g.intentId);
      expect(await fenceNow(g.intentId)).toBe(fence);
      expect(await claimReleased(g.claimId)).toBe(false);
    }, 180_000);

    it('keeps a committed pair readable after Market Intelligence authorization revoke', async () => {
      const g = await ready('pair-after-mi-revoke', { decision: false });
      const first = await svc.worker.finalizeTradingViewDispatch(g.intentId);
      await svc.enforcement.revokeAssignmentMarketPolicyEnforcementAuthorization(paperId, g.target.assignmentId, { authorizationId: g.mi.authorizationId, reason: 'post-pair MI revoke' }, ownerId);
      const again = await svc.worker.finalizeTradingViewDispatch(g.intentId);
      expect(again).toMatchObject({ outcome: 'ALREADY_AUTHORIZED', tradingViewConsumptionId: first.tradingViewConsumptionId });
      expect(await counts(g.intentId)).toEqual({ tv: 1, mi: 1 });
    }, 180_000);

    it('normalizes a precheck failure to an attempt-scoped refusal that carries no delivery classification', async () => {
      const g = await ready('precheck-refusal', { decision: false });
      await db.query(`UPDATE "TradingAccount" SET status='PAUSED',"tradingEnabled"=false,"killSwitchEnabled"=true WHERE id=$1`, [paperId]);
      const error = await svc.worker.finalizeTradingViewDispatch(g.intentId).catch(caught => caught);
      expectAttemptScoped(error, 'NOT_AUTHORIZED_BY_THIS_ATTEMPT');
      expect(error).toBeInstanceOf(svc.worker.TradingViewFinalizationRefusedError);
      expect(await claimReleased(g.claimId)).toBe(false);
    }, 180_000);
  });

  function readRelatedAttention(account: number, intent: number, query = '', headers: Record<string, string> = { 'ai-trader-api-key': adminKey }) {
    return localFetch(`${attentionUrl}/${account}/order-intents/${intent}/related${query}`, { headers });
  }

  async function relatedAttentionFixture(g: Pick<Ready, 'intentId' | 'claimId'>, variant: 'delivery' | 'claim' | 'intent' | 'context') {
    const variants = {
      delivery: ['TRADINGVIEW_C2_WORKER_RECOVERY_REQUIRED', 'WORKER', `TRADINGVIEW_C2_WORKER_RECOVERY:${g.intentId}`,
        { claimId: g.claimId, orderIntentId: g.intentId }],
      claim: ['LIFECYCLE_REVIEW_REQUIRED', 'RECONCILIATION', `account:${paperId}|reconciliation:entry_exposure_claim_unresolved|entryExposureClaim:${g.claimId}`,
        { findingCode: 'entry_exposure_claim_unresolved', orderIntentId: g.intentId }],
      intent: ['LIFECYCLE_REVIEW_REQUIRED', 'RECONCILIATION', `account:${paperId}|reconciliation:entry_exposure_claim_missing|orderIntent:${g.intentId}`,
        { findingCode: 'entry_exposure_claim_missing' }],
      context: ['LIFECYCLE_REVIEW_REQUIRED', 'RECONCILIATION', `account:${paperId}|reconciliation:position_attribution_missing|trackedPosition:1`,
        { findingCode: 'position_attribution_missing', orderIntentId: g.intentId }],
    } as const;
    const [code, source, fingerprint, detailsJson] = variants[variant];
    return svc.prisma.operationalAttention.create({ data: {
      tradingAccountId: paperId, orderIntentId: g.intentId, code, source, fingerprint, activeKey: fingerprint, detailsJson,
      title: variant, message: variant, severity: 'ERROR', resolutionPolicy: 'AUTHORITATIVE_ONLY',
    } });
  }

  it('requires both permissions and path membership using read-only bearer authentication', async () => {
    const g = await ready('related-attention-auth', { decision: false });
    const episode = await relatedAttentionFixture(g, 'delivery');
    async function bearerFor(platformRole: 'SYSTEM_OWNER' | 'OPERATOR' | 'ACCOUNT_USER', member: boolean) {
      const user = await svc.prisma.user.create({ data: { email: `${randomUUID()}@test`, platformRole } });
      if (member) await svc.prisma.tradingAccountMembership.create({ data: { tradingAccountId: paperId, userId: user.id } });
      const token = randomUUID();
      const session = await svc.prisma.userSession.create({ data: {
        userId: user.id, tokenHash: createHash('sha256').update(token).digest('hex'), expiresAt: new Date(Date.now() + 60_000),
      } });
      return { headers: { authorization: `Bearer ${token}` }, session };
    }

    for (const headers of [{}, { authorization: 'Bearer invalid' }]) {
      expect((await readRelatedAttention(paperId, g.intentId, '', headers)).status).toBe(401);
    }
    for (const [role, member] of [['OPERATOR', false], ['ACCOUNT_USER', true]] as const) {
      expect((await readRelatedAttention(paperId, g.intentId, '', (await bearerFor(role, member)).headers)).status).toBe(403);
    }
    const before = await fenceNow(g.intentId);
    for (const [role, member] of [['OPERATOR', true], ['SYSTEM_OWNER', false]] as const) {
      const { headers, session } = await bearerFor(role, member);
      const response = await readRelatedAttention(paperId, g.intentId, '', headers);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toMatchObject({
        tradingAccountId: paperId, orderIntentId: g.intentId, authority: 'OBSERVATION_ONLY',
        episodes: [{ id: episode.id, matchBasis: 'TRADINGVIEW_DELIVERY_INTENT' }],
      });
      expect(await svc.prisma.userSession.findUnique({ where: { id: session.id } })).toEqual(session);
    }
    expect((await readRelatedAttention(2_147_483_647, g.intentId)).status).toBe(404);
    expect((await readRelatedAttention(paperId, 2_147_483_647)).status).toBe(404);
    const legacy = await svc.prisma.orderIntent.create({ data: {
      tradingAccountId: paperId, source: 'legacy', symbol: g.target.symbol, side: 'sell',
      orderType: 'market', timeInForce: 'day', rawRequestJson: {},
    } });
    expect((await readRelatedAttention(paperId, legacy.id)).status).toBe(404);
    const operator = await bearerFor('OPERATOR', true);
    for (const delegate of [svc.prisma.userSession, svc.prisma.tradingAccountMembership]) {
      const unavailable = vi.spyOn(delegate, 'findUnique').mockRejectedValueOnce(new Error('private database details'));
      try {
        const failure = await readRelatedAttention(paperId, g.intentId, '', operator.headers);
        expect(failure.status).toBe(500);
        expect(await failure.json()).toMatchObject({ message: 'Related Operational Attention is unavailable.' });
        expect(unavailable).toHaveBeenCalledTimes(1);
      } finally {
        unavailable.mockRestore();
      }
    }
    expect(await fenceNow(g.intentId)).toBe(before);
    expect(await svc.prisma.operationalAttention.findUnique({ where: { id: episode.id } })).toEqual(episode);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('pages exact episodes across status changes and excludes contextual and cross-claim evidence', async () => {
    const { acknowledgeOperationalAttention, openOrObserveOperationalAttention, resolveOperationalAttentionAuthoritatively } =
      await import('../../services/operational-attention.service.js');
    const earlier = await admitted('related-earlier');
    await db.query(`UPDATE "TradingAccount" SET "tradingEnabled"=false,"killSwitchEnabled"=true WHERE id=$1`, [paperId]);
    expect(await svc.worker.processTradingViewOrderIntentForC2(earlier.intentId)).toEqual({ outcome: 'C2_DISPATCH_REFUSED' });
    await restoreAccount();
    const g = await admitted('related-pages', { prior: earlier });
    await fx.workerClaim(g);
    await insertMissingOrderDiagnostic(db, earlier.claimId, g.intentId);
    await relatedAttentionFixture(earlier, 'delivery');
    await relatedAttentionFixture(g, 'context');
    const legacy = await relatedAttentionFixture(g, 'delivery');
    const claimedIdentity = { orderIntentId: g.intentId, claimId: g.claimId };
    await resolveOperationalAttentionAuthoritatively({
      id: legacy.id, expectedRevision: legacy.revision, reason: 'Legacy resolution', evidence: claimedIdentity,
    });
    const { attention: conflict } = await openOrObserveOperationalAttention({
      tradingAccountId: paperId, orderIntentId: g.intentId, code: 'TRADINGVIEW_C2_WORKER_RECOVERY_REQUIRED',
      source: 'WORKER', fingerprint: legacy.fingerprint, resolutionPolicy: 'AUTHORITATIVE_ONLY',
      title: 'Conflicting delivery evidence', message: 'Conflicting delivery evidence', severity: 'ERROR',
      details: { orderIntentId: g.intentId, claimId: earlier.claimId },
    });
    await resolveOperationalAttentionAuthoritatively({
      id: conflict.id, expectedRevision: conflict.revision, reason: 'Conflicting evidence resolved', evidence: claimedIdentity,
    });
    const empty = await readRelatedAttention(paperId, g.intentId);
    expect(empty.status).toBe(200);
    expect(await empty.json()).toMatchObject({ episodes: [], associationScope: 'VERIFIED_PRODUCERS_ONLY' });

    await svc.prisma.operationalAttention.createMany({ data: Array.from({ length: 105 }, () => ({
      tradingAccountId: paperId, orderIntentId: g.intentId, code: 'UNSUPPORTED', source: 'WORKER',
      fingerprint: randomUUID(), detailsJson: {}, title: 'history', message: 'history',
      severity: 'ERROR', resolutionPolicy: 'AUTHORITATIVE_ONLY', status: 'RESOLVED', resolvedAt: new Date(), resolutionMethod: 'AUTHORITATIVE', resolutionReason: 'fixture',
    })) });
    const { projectReconciliationOperationalAttention } = await import('../../services/reconciliation-operational-attention.service.js');
    const { observeTradingViewDeliveryUncertaintyForIntent } = await import('../../services/external-signal-delivery-attention.service.js');
    const project = (findings: Parameters<typeof projectReconciliationOperationalAttention>[0]['findings']) =>
      projectReconciliationOperationalAttention({ tradingAccountId: paperId, environment: 'PAPER',
        findings, eventIds: new Map(), runIdentifier: randomUUID() });
    const finding = { tradingAccountId: paperId, symbol: g.target.symbol, severity: 'warn' as const, message: 'Exposure review' };
    await project([
      { ...finding, code: 'entry_exposure_claim_unresolved', entityType: 'entryExposureClaim', entityId: String(g.claimId),
        details: { orderIntentId: g.intentId } },
      { ...finding, code: 'entry_exposure_claim_missing', entityType: 'orderIntent', entityId: String(g.intentId) },
    ]);
    const claim = await svc.prisma.operationalAttention.findUniqueOrThrow({
      where: { activeKey: `account:${paperId}|reconciliation:entry_exposure_claim_unresolved|entryExposureClaim:${g.claimId}` },
    });
    const intent = await svc.prisma.operationalAttention.findUniqueOrThrow({
      where: { activeKey: `account:${paperId}|reconciliation:entry_exposure_claim_missing|orderIntent:${g.intentId}` },
    });
    await db.query(`INSERT INTO "EntryExposureClaimEvent" ("claimId","eventType","evidenceJson") VALUES ($1,'DISPATCH_OUTCOME_RECORDED','{}')`, [g.claimId]);
    const observeDelivery = async () => {
      expect(await observeTradingViewDeliveryUncertaintyForIntent(g.intentId)).toBe(true);
      return svc.prisma.operationalAttention.findUniqueOrThrow({
        where: { activeKey: `TRADINGVIEW_C2_WORKER_RECOVERY:${g.intentId}` },
      });
    };
    const delivery = await observeDelivery();
    const active = await readRelatedAttention(paperId, g.intentId);
    expect(await active.json()).toMatchObject({ episodes: [
      { id: delivery.id, status: 'OPEN' }, { id: intent.id, status: 'OPEN' }, { id: claim.id, status: 'OPEN' },
    ] });
    const response = await readRelatedAttention(paperId, g.intentId, '?pageSize=1');
    expect(response.status).toBe(200);
    const page = await response.json() as { observedAt: string; episodes: unknown[]; pagination: { nextBeforeId: number } };
    expect(page.episodes).toEqual([{
      id: delivery.id, code: delivery.code, source: delivery.source, severity: delivery.severity,
      status: delivery.status, revision: delivery.revision, lastObservedAt: delivery.lastObservedAt.toISOString(),
      matchBasis: 'TRADINGVIEW_DELIVERY_INTENT',
    }]);
    expect(page.pagination.nextBeforeId).toBe(delivery.id);
    const acknowledged = await acknowledgeOperationalAttention({ id: delivery.id, expectedRevision: delivery.revision, actorUserId: ownerId });
    const acknowledgedPage = await readRelatedAttention(paperId, g.intentId, '?pageSize=1');
    expect(await acknowledgedPage.json()).toMatchObject({ episodes: [{ id: delivery.id, status: 'ACKNOWLEDGED' }] });
    const resolved = await resolveOperationalAttentionAuthoritatively({
      id: delivery.id, expectedRevision: acknowledged.revision, reason: 'Authoritative test resolution',
      evidence: { reconciled: true },
    });
    expect(resolved.detailsJson).toEqual({ reconciled: true });
    await project([]);
    expect((await svc.prisma.operationalAttention.findUniqueOrThrow({ where: { id: claim.id } })).detailsJson)
      .toMatchObject({ conditionAbsent: true });
    const reopened = await observeDelivery();
    const mixed = await readRelatedAttention(paperId, g.intentId, '?pageSize=2');
    expect(await mixed.json()).toMatchObject({
      episodes: [{ id: reopened.id, status: 'OPEN' }, { id: delivery.id, status: 'RESOLVED', revision: resolved.revision }],
      pagination: { nextBeforeId: delivery.id },
    });
    const next = await readRelatedAttention(paperId, g.intentId, `?beforeId=${page.pagination.nextBeforeId}`);
    expect(next.status).toBe(200);
    expect(await next.json()).toMatchObject({
      episodes: [
        { id: intent.id, matchBasis: 'RECONCILIATION_INTENT', status: 'RESOLVED' },
        { id: claim.id, matchBasis: 'RECONCILIATION_EXPOSURE_CLAIM', status: 'RESOLVED', revision: 2 },
      ],
      pagination: { pageSize: 25, nextBeforeId: null },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    for (const query of ['?pageSize=101', '?pageSize=0', '?beforeId=bad', '?pageSize=1&pageSize=2']) {
      expect((await readRelatedAttention(paperId, g.intentId, query)).status).toBe(400);
    }
  });

  it('requires a broker order on the exact account and entry and rejects conflicting graph identity', async () => {
    const g = await ready('related-broker', { decision: false });
    const other = await ready('related-broker-other', { decision: false });
    await db.query('BEGIN');
    try {
      // Simulate legacy or malformed evidence in this disposable database without changing quarantine.
      await db.query("SET LOCAL session_replication_role='replica'");
      const order = await db.query(`INSERT INTO "BrokerOrder" ("orderIntentId","broker","brokerOrderId",
        "clientOrderId","symbol","side","status","rawBrokerJson","securityId","tradingAccountId","updatedAt")
        VALUES ($1,'alpaca',$2,$3,$4,'buy','filled','{}',$5,$6,now()) RETURNING id`,
        [g.intentId, randomUUID(), g.clientOrderId, g.target.symbol, g.target.securityId, paperId]);
      const brokerOrderId = order.rows[0].id;
      await db.query('COMMIT');
      const { projectReconciliationOperationalAttention } = await import('../../services/reconciliation-operational-attention.service.js');
      const project = (findings: Parameters<typeof projectReconciliationOperationalAttention>[0]['findings']) =>
        projectReconciliationOperationalAttention({ tradingAccountId: paperId, environment: 'PAPER',
          findings, eventIds: new Map(), runIdentifier: randomUUID() });
      await project([{
        tradingAccountId: paperId, code: 'historical_filled_entry_position_link_missing',
        attentionCode: 'HISTORICAL_ENTRY_LIFECYCLE_INCOMPLETE', entityType: 'brokerOrder', entityId: String(brokerOrderId),
        symbol: g.target.symbol, severity: 'warn', message: 'Historical entry lifecycle review',
        details: { brokerOrderRecordId: brokerOrderId, orderIntentId: g.intentId },
      }]);
      const episode = await svc.prisma.operationalAttention.findUniqueOrThrow({
        where: { activeKey: `account:${paperId}|historical-entry-lifecycle:brokerOrder:${brokerOrderId}` },
      });
      const response = await readRelatedAttention(paperId, g.intentId);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        episodes: [{ id: episode.id, matchBasis: 'RECONCILIATION_BROKER_ORDER' }],
      });
      await project([]);
      const resolved = await readRelatedAttention(paperId, g.intentId);
      expect(resolved.status).toBe(200);
      expect(await resolved.json()).toMatchObject({
        episodes: [{ id: episode.id, matchBasis: 'RECONCILIATION_BROKER_ORDER', status: 'RESOLVED' }],
      });

      await db.query('BEGIN');
      await db.query("SET LOCAL session_replication_role='replica'");
      await db.query(`UPDATE "BrokerOrder" SET "tradingAccountId"=2147483647 WHERE id=$1`, [brokerOrderId]);
      await db.query('COMMIT');
      const foreign = await readRelatedAttention(paperId, g.intentId);
      expect(foreign.status).toBe(200);
      expect(await foreign.json()).toMatchObject({ episodes: [] });

      await db.query('BEGIN');
      await db.query("SET LOCAL session_replication_role='replica'");
      await db.query(`UPDATE "EntryExposureClaim" SET "tradingAccountId"=2147483647 WHERE id=$1`, [g.claimId]);
      await db.query(`UPDATE "ExternalSignalBrokerWorkerClaim" SET "accountCycleId"=$1 WHERE id=$2`, [g.accountCycleId + 1_000_000, other.workerClaimId]);
      await db.query('COMMIT');
      expect((await readRelatedAttention(paperId, g.intentId)).status).toBe(404);
      expect((await readRelatedAttention(paperId, other.intentId)).status).toBe(404);
    } finally {
      await db.query('ROLLBACK');
      await db.query('BEGIN');
      await db.query("SET LOCAL session_replication_role='replica'");
      await db.query(`DELETE FROM "OperationalAttentionSystemEvent" WHERE "operationalAttentionId" IN
        (SELECT id FROM "OperationalAttention" WHERE "orderIntentId"=$1)`, [g.intentId]);
      await db.query(`DELETE FROM "OperationalAttention" WHERE "orderIntentId"=$1`, [g.intentId]);
      await db.query(`DELETE FROM "BrokerOrder" WHERE "orderIntentId"=$1`, [g.intentId]);
      await db.query(`UPDATE "EntryExposureClaim" SET "tradingAccountId"=$1 WHERE id=$2`, [paperId, g.claimId]);
      await db.query(`UPDATE "ExternalSignalBrokerWorkerClaim" SET "accountCycleId"=$1 WHERE id=$2`, [other.accountCycleId, other.workerClaimId]);
      await db.query('COMMIT');
    }
  });

  it('returns a sanitized failure when Operational Attention is locked', async () => {
    const g = await ready('related-lock-timeout', { decision: false });
    await db.query('BEGIN');
    try {
      await db.query('LOCK TABLE "OperationalAttention" IN ACCESS EXCLUSIVE MODE');
      const response = await readRelatedAttention(paperId, g.intentId);
      expect(response.status).toBe(500);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toMatchObject({ message: 'Related Operational Attention is unavailable.' });
    } finally {
      await db.query('ROLLBACK');
    }
    expect((await readRelatedAttention(paperId, g.intentId)).status).toBe(200);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

});
