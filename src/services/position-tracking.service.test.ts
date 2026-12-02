import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getNormalizedPositions: vi.fn(),
  createSystemEvent: vi.fn(),
  recordAccountSnapshot: vi.fn(),
  attributeCloseFillsForTrackedPosition: vi.fn(),
  syncBrokerActivities: vi.fn(),
  ensurePositionExitState: vi.fn(),
  markPositionExitStateClosed: vi.fn(),
  resetPositionExitStateForOpenPosition: vi.fn(),
  captureTrackedPositionConfigSnapshot: vi.fn(),
  resolveTrackedPositionSubscription: vi.fn(),
  linkLocalEntryOwnership: vi.fn(),
  linkLocalEntryOwnershipInTransaction: vi.fn(),
  securityFindUnique: vi.fn(),
  trackedPositionFindFirst: vi.fn(),
  trackedPositionCreate: vi.fn(),
  subscriptionFindUnique: vi.fn(),
  positionExitStateCreate: vi.fn(),
  transaction: vi.fn(),
  trackedPositionUpdate: vi.fn(),
  trackedPositionUpdateMany: vi.fn(),
  trackedPositionFindUnique: vi.fn(),
  trackedPositionFindMany: vi.fn(),
  systemEventFindFirst: vi.fn(),
  adaptiveGetDecision: vi.fn(),
  adaptiveRecordAttempt: vi.fn(),
  adaptiveRecordSuccess: vi.fn(),
  adaptiveRecordFailure: vi.fn(),
  adaptiveRecordRateLimitDeferred: vi.fn(),
  resolveDefaultTradingAccountId: vi.fn(),
  enumerateLifecycleAccounts: vi.fn(),
  attachEntryExposureClaimToPosition: vi.fn(),
  releaseEntryExposureClaimForClosedPosition: vi.fn(),
}));

vi.mock('./positions.service.js', () => ({
  getNormalizedPositions: mocks.getNormalizedPositions,
}));

vi.mock('./entry-exposure-claim.service.js', () => ({
  attachEntryExposureClaimToPosition: mocks.attachEntryExposureClaimToPosition,
  lockPositionExposure: vi.fn(),
  releaseEntryExposureClaimForClosedPosition: mocks.releaseEntryExposureClaimForClosedPosition,
}));

// These unit tests exercise position persistence, not PostgreSQL advisory locks.
// Real lock contention is covered by the database integration suite.
vi.mock('./trading-account-workflow-lock.service.js', async importOriginal => ({
  ...await importOriginal<typeof import('./trading-account-workflow-lock.service.js')>(),
  withTradingAccountWorkflowLock: async ({ execute }: { execute: () => Promise<unknown> }) => ({
    outcome: 'ACQUIRED_AND_COMPLETED', value: await execute(), scope: 'position-unit-test',
  }),
}));

vi.mock('./system-event.service.js', () => ({
  createSystemEvent: mocks.createSystemEvent,
}));

vi.mock('./account-snapshot.service.js', () => ({
  recordAccountSnapshot: mocks.recordAccountSnapshot,
}));

vi.mock('./broker-activity.service.js', () => ({
  attributeCloseFillsForTrackedPosition:
    mocks.attributeCloseFillsForTrackedPosition,
  syncBrokerActivities: mocks.syncBrokerActivities,
}));

vi.mock('./position-exit-state.service.js', () => ({
  ensurePositionExitState: mocks.ensurePositionExitState,
  markPositionExitStateClosed: mocks.markPositionExitStateClosed,
  resetPositionExitStateForOpenPosition: mocks.resetPositionExitStateForOpenPosition,
}));

vi.mock('./trade-cycle-config-snapshot.service.js', () => ({
  captureTrackedPositionConfigSnapshot:
    mocks.captureTrackedPositionConfigSnapshot,
}));

vi.mock('./tracked-position-subscription-resolution.service.js', () => ({
  resolveTrackedPositionSubscription: mocks.resolveTrackedPositionSubscription,
  linkLocalEntryOwnership: mocks.linkLocalEntryOwnership,
  linkLocalEntryOwnershipInTransaction: mocks.linkLocalEntryOwnershipInTransaction,
}));

vi.mock('../db/prisma.js', () => ({
  prisma: {
    $transaction: mocks.transaction,
    security: {
      findUnique: mocks.securityFindUnique,
    },
    trackedPosition: {
      findFirst: mocks.trackedPositionFindFirst,
      create: mocks.trackedPositionCreate,
      update: mocks.trackedPositionUpdate,
      updateMany: mocks.trackedPositionUpdateMany,
      findUnique: mocks.trackedPositionFindUnique,
      findMany: mocks.trackedPositionFindMany,
    },
    systemEvent: {
      findFirst: mocks.systemEventFindFirst,
    },
  },
}));

vi.mock('./adaptive-polling.service.js', () => ({
  adaptivePollingCoordinator: {
    getDecision: mocks.adaptiveGetDecision,
    recordAttempt: mocks.adaptiveRecordAttempt,
    recordSuccess: mocks.adaptiveRecordSuccess,
    recordFailure: mocks.adaptiveRecordFailure,
    recordRateLimitDeferred: mocks.adaptiveRecordRateLimitDeferred,
  },
}));

vi.mock('./trading-account.service.js', () => ({
  resolveDefaultTradingAccountId: mocks.resolveDefaultTradingAccountId,
  TRADING_ACCOUNT_SUMMARY_SELECT: {
    id: true,
    displayName: true,
    broker: true,
    environment: true,
    status: true,
  },
}));

vi.mock('./lifecycle-account-eligibility.service.js', () => ({
  enumerateLifecycleAccounts: mocks.enumerateLifecycleAccounts,
}));

import {
  getOpenTrackedPositions,
  getOpenTrackedPositionsForTradingAccount,
  getTrackedPositions,
  syncTrackedPositions,
  syncTrackedPositionsAcrossAccounts,
  positionAttributionSeverity,
} from './position-tracking.service.js';

it('classifies position attribution from environment and authority', () => {
  expect(positionAttributionSeverity({ environment: 'PAPER', resolved: true, expectedCanonical: true })).toBe('INFO');
  expect(positionAttributionSeverity({ environment: 'PAPER', resolved: false, expectedCanonical: false })).toBe('ERROR');
  expect(positionAttributionSeverity({ environment: 'LIVE', resolved: false, expectedCanonical: false, authoritativeProductionExecutor: true })).toBe('CRITICAL');
  expect(positionAttributionSeverity({ environment: 'LIVE', resolved: false, expectedCanonical: false, authoritativeProductionExecutor: false })).toBe('WARNING');
});

function mockCreationTransaction() {
  mocks.transaction.mockImplementation(async (fn) => fn({
    trackedPosition: { findFirst: mocks.trackedPositionFindFirst, create: mocks.trackedPositionCreate },
    subscription: { findUnique: mocks.subscriptionFindUnique },
    positionExitState: { create: mocks.positionExitStateCreate },
  }));
}

const brokerPosition = {
  broker: 'alpaca',
  symbol: 'DIA',
  side: 'long',
  qty: 1,
  avgEntryPrice: 350,
  currentPrice: 351,
  marketValue: 351,
  costBasis: 350,
  unrealizedPnL: 1,
  unrealizedPnLPct: 0.0028,
};

describe('position tracking subscription recovery', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getNormalizedPositions.mockResolvedValue([brokerPosition]);
    mocks.securityFindUnique.mockResolvedValue({ id: 11, symbol: 'DIA' });
    mocks.systemEventFindFirst.mockResolvedValue(null);
    mocks.createSystemEvent.mockResolvedValue({});
    mocks.captureTrackedPositionConfigSnapshot.mockResolvedValue({});
    mocks.ensurePositionExitState.mockResolvedValue({});
    mocks.trackedPositionFindMany.mockResolvedValue([]);
    mocks.resolveDefaultTradingAccountId.mockResolvedValue(1);
    mocks.linkLocalEntryOwnership.mockResolvedValue(false);
    mocks.linkLocalEntryOwnershipInTransaction.mockResolvedValue(false);
    mocks.positionExitStateCreate.mockImplementation(async ({ data }) => ({ id: 200, ...data }));
    mocks.trackedPositionCreate.mockImplementation(async ({ data }) => ({ id: 100, subscriptionId: null, configSnapshotJson: null, ...data }));
    mocks.adaptiveGetDecision.mockResolvedValue({
      due: true,
      mode: 'market_open_active',
      effectiveIntervalMs: 15_000,
      nextDueAt: null,
      reason: 'startup_due',
    });
  });

  it('retains observed exposure with backend ownership when initial attribution fails (unresolved)', async () => {
    mocks.trackedPositionFindFirst.mockResolvedValue(null);
    mocks.resolveTrackedPositionSubscription.mockRejectedValue(new Error('attribution unavailable'));
    mockCreationTransaction();
    expect((await syncTrackedPositions()).created).toBe(1);
    expect(mocks.positionExitStateCreate).toHaveBeenCalledWith({ data: { trackedPositionId: 100, exitManagementModeSnapshot: 'BACKEND_MANAGED' } });
    expect(mocks.linkLocalEntryOwnershipInTransaction).not.toHaveBeenCalled();
    expect(mocks.subscriptionFindUnique).not.toHaveBeenCalled();
    expect(mocks.createSystemEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'position.subscription_resolution_unresolved' }));
  });

  it('leaves ambiguous attribution BACKEND_MANAGED (D)', async () => {
    mocks.trackedPositionFindFirst.mockResolvedValue(null);
    mocks.resolveTrackedPositionSubscription.mockResolvedValue({ status: 'ambiguous', source: 'ambiguous',
      subscriptionId: null, subscriptionKey: null, tradingAccountSubscriptionId: null,
      reason: 'multiple_eligible_subscriptions_for_observed_position', evidence: {} });
    mockCreationTransaction();
    expect((await syncTrackedPositions()).created).toBe(1);
    expect(mocks.positionExitStateCreate).toHaveBeenCalledWith({ data: { trackedPositionId: 100, exitManagementModeSnapshot: 'BACKEND_MANAGED' } });
    expect(mocks.linkLocalEntryOwnershipInTransaction).not.toHaveBeenCalled();
  });

  it('never confers EXTERNAL_SIGNAL ownership from unique_observer_fallback regardless of Subscription mode (C)', async () => {
    mocks.trackedPositionFindFirst.mockResolvedValue(null);
    mocks.resolveTrackedPositionSubscription.mockResolvedValue({ status: 'resolved', source: 'unique_observer_fallback',
      subscriptionId: 22, subscriptionKey: 'dia', tradingAccountSubscriptionId: 44,
      reason: 'single_eligible_subscription_for_observed_position', evidence: {} });
    mockCreationTransaction();
    const result = await syncTrackedPositions();
    expect(result.symbolErrors).toEqual([]);
    expect(mocks.positionExitStateCreate).toHaveBeenCalledWith({ data: { trackedPositionId: 100, exitManagementModeSnapshot: 'BACKEND_MANAGED' } });
    expect(mocks.subscriptionFindUnique).not.toHaveBeenCalled();
    expect(mocks.linkLocalEntryOwnershipInTransaction).not.toHaveBeenCalled();
  });

  it('freezes EXTERNAL_SIGNAL ownership only once local entry linkage actually commits inside the creation transaction (A)', async () => {
    mocks.trackedPositionFindFirst.mockResolvedValue(null);
    mocks.subscriptionFindUnique.mockResolvedValue({ id: 22, strategyId: 5, exitManagementMode: 'EXTERNAL_SIGNAL' });
    mocks.resolveTrackedPositionSubscription.mockResolvedValue({ status: 'resolved', source: 'local_order_intent',
      subscriptionId: 22, tradingAccountSubscriptionId: 44, subscriptionKey: 'dia', evidence: { orderIntentId: 55 } });
    mocks.linkLocalEntryOwnershipInTransaction.mockResolvedValue(true);
    mockCreationTransaction();
    const result = await syncTrackedPositions();
    expect(result.symbolErrors).toEqual([]);
    expect(mocks.linkLocalEntryOwnershipInTransaction).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      trackedPositionId: 100, expectedSubscriptionId: 22, expectedTradingAccountSubscriptionId: 44,
    }));
    expect(mocks.positionExitStateCreate).toHaveBeenCalledWith({ data: { trackedPositionId: 100,
      exitManagementModeSnapshot: 'EXTERNAL_SIGNAL',
      exitOwnershipProvenance: { tradingAccountId: 1, tradingAccountSubscriptionId: 44,
        subscriptionId: 22, strategyId: 5, securityId: 11, source: 'local_order_intent' },
    } });
    expect(mocks.resolveTrackedPositionSubscription).toHaveBeenCalledOnce();
  });

  it('leaves a position BACKEND_MANAGED and never even reads the origin Subscription when local entry linkage fails to commit (B)', async () => {
    mocks.trackedPositionFindFirst.mockResolvedValue(null);
    mocks.subscriptionFindUnique.mockResolvedValue({ id: 22, strategyId: 5, exitManagementMode: 'EXTERNAL_SIGNAL' });
    mocks.resolveTrackedPositionSubscription.mockResolvedValue({ status: 'resolved', source: 'local_order_intent',
      subscriptionId: 22, tradingAccountSubscriptionId: 44, subscriptionKey: 'dia', evidence: { orderIntentId: 55 } });
    mocks.linkLocalEntryOwnershipInTransaction.mockResolvedValue(false);
    mocks.linkLocalEntryOwnership.mockResolvedValue(false);
    mockCreationTransaction();
    const result = await syncTrackedPositions();
    expect(result.symbolErrors).toEqual([]);
    expect(mocks.positionExitStateCreate).toHaveBeenCalledWith({ data: { trackedPositionId: 100, exitManagementModeSnapshot: 'BACKEND_MANAGED' } });
    expect(mocks.subscriptionFindUnique).not.toHaveBeenCalled();
    // The immediate post-creation recovery retry may still attempt to link subscriptionId for
    // reporting, but the exit-ownership snapshot above is already committed and can never change.
    expect(mocks.linkLocalEntryOwnership).toHaveBeenCalled();
  });

  it('never re-derives or rewrites exit ownership when recovering an already-open position, regardless of the Subscription\'s current mode (E/F)', async () => {
    const openedAt = new Date('2026-06-16T15:00:00.000Z');
    const existing = {
      id: 101, broker: 'alpaca', symbol: 'DIA', side: 'long', status: 'open', tradingAccountId: 1, securityId: 11, openedAt,
      subscriptionId: 22, tradingAccountSubscriptionId: 44, configSnapshotJson: {},
    };
    mocks.trackedPositionFindFirst.mockResolvedValue(existing);
    mocks.trackedPositionUpdate.mockResolvedValue({
      ...existing, qty: 1, avgEntryPrice: 350, currentPrice: 351, marketValue: 351, costBasis: 350,
      unrealizedPnL: 1, unrealizedPnLPct: 0.0028, rawPositionJson: brokerPosition,
    });
    // The Subscription now reports EXTERNAL_SIGNAL, but this already-open position's frozen
    // ownership must never be re-derived or rewritten by the recovery/update path.
    mocks.subscriptionFindUnique.mockResolvedValue({ id: 22, strategyId: 5, exitManagementMode: 'EXTERNAL_SIGNAL' });

    await syncTrackedPositions();

    expect(mocks.ensurePositionExitState).toHaveBeenCalledWith(101);
    expect(mocks.positionExitStateCreate).not.toHaveBeenCalled();
    expect(mocks.linkLocalEntryOwnershipInTransaction).not.toHaveBeenCalled();
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
  });

  it('records adaptive polling failure when a symbol cannot be processed', async () => {
    mocks.securityFindUnique.mockRejectedValue(new Error('Security lookup failed'));

    const result = await syncTrackedPositions();

    expect(result.symbolErrors).toEqual([
      { symbol: 'DIA', error: 'Security lookup failed' },
    ]);
    expect(mocks.adaptiveRecordFailure).toHaveBeenCalledWith(
      'tracked_position_sync',
      1,
      expect.any(Date)
    );
    expect(mocks.adaptiveRecordSuccess).not.toHaveBeenCalled();
  });

  it('marks the account failed while preserving symbol-level continuation results', async () => {
    mocks.enumerateLifecycleAccounts.mockResolvedValue([{
      tradingAccountId: 1,
      displayName: 'Paper',
      broker: 'ALPACA',
      environment: 'PAPER',
      status: 'ACTIVE',
      credentialStatus: 'ACTIVE',
      eligible: true,
      reason: 'usable_credentials_with_work',
      exposureSummary: {
        pendingIntents: 0,
        submittingIntents: 0,
        submittedIntents: 0,
        nonterminalOrders: 0,
        activePositions: 1,
        unresolvedActivities: 0,
        hasLifecycleWork: true,
      },
    }]);
    mocks.securityFindUnique.mockRejectedValue(new Error('Security lookup failed'));

    const result = await syncTrackedPositionsAcrossAccounts();

    expect(result.results[0]).toMatchObject({
      outcome: 'FAILED',
      result: {
        seen: 1,
        symbolErrors: [{ symbol: 'DIA', error: 'Security lookup failed' }],
      },
    });
  });

  it('recovers an existing open cycle with null subscriptionId on a later sync and captures its snapshot', async () => {
    const openedAt = new Date('2026-06-16T15:00:00.000Z');
    const existing = {
      id: 101,
      broker: 'alpaca',
      symbol: 'DIA',
      side: 'long',
      status: 'open',
      tradingAccountId: 1,
      securityId: 11,
      openedAt,
      subscriptionId: null,
      tradingAccountSubscriptionId: null,
      configSnapshotJson: null,
    };
    const updated = {
      ...existing,
      qty: 1,
      avgEntryPrice: 350,
      currentPrice: 351,
      marketValue: 351,
      costBasis: 350,
      unrealizedPnL: 1,
      unrealizedPnLPct: 0.0028,
      rawPositionJson: brokerPosition,
    };

    mocks.trackedPositionFindFirst.mockResolvedValue(existing);
    mocks.trackedPositionUpdate
      .mockResolvedValueOnce(updated)
      .mockResolvedValueOnce({ ...updated, subscriptionId: 22 });
    mocks.resolveTrackedPositionSubscription.mockResolvedValue({
      status: 'resolved',
      source: 'unique_observer_fallback',
      subscriptionId: 22,
      subscriptionKey: 'dia_dip_core',
      tradingAccountSubscriptionId: 44,
      reason: 'single_eligible_subscription_for_observed_position',
      evidence: { symbol: 'DIA' },
    });

    await syncTrackedPositions();

    expect(mocks.trackedPositionUpdate).toHaveBeenNthCalledWith(2, {
      where: { id: 101 },
      data: {
        subscriptionId: 22,
        tradingAccountSubscriptionId: 44,
      },
    });
    expect(mocks.captureTrackedPositionConfigSnapshot).toHaveBeenCalledWith({
      trackedPositionId: 101,
      source: 'subscription_recovered',
      subscriptionResolutionSource: 'unique_observer_fallback',
    });
    expect(mocks.createSystemEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'position.subscription_resolved',
        entityType: 'trackedPosition',
        entityId: 101,
        tradingAccountId: 1,
      })
    );
  });

  it('skips the Alpaca positions request when adaptive polling is not due', async () => {
    mocks.adaptiveGetDecision.mockResolvedValue({
      due: false,
      mode: 'market_closed_idle',
      effectiveIntervalMs: 300_000,
      nextDueAt: new Date('2026-06-22T14:05:00.000Z'),
      reason: 'adaptive_poll_not_due',
    });

    const result = await syncTrackedPositions();

    expect(result).toMatchObject({
      polled: false,
      skipped: true,
      skipReason: 'adaptive_poll_not_due',
      seen: 0,
    });
    expect(mocks.getNormalizedPositions).not.toHaveBeenCalled();
  });

  it('returns tracked positions with safe trading account summaries', async () => {
    const position = {
      id: 101,
      broker: 'alpaca',
      symbol: 'DIA',
      side: 'long',
      status: 'open',
      tradingAccountId: 1,
      tradingAccount: {
        id: 1,
        displayName: 'Bobby Paper',
        broker: 'ALPACA',
        environment: 'PAPER',
        status: 'ACTIVE',
      },
    };
    mocks.trackedPositionFindMany.mockResolvedValue([position]);

    await expect(getTrackedPositions()).resolves.toEqual([position]);

    expect(mocks.trackedPositionFindMany).toHaveBeenCalledWith({
      where: {
        tradingAccountId: 1,
      },
      orderBy: { symbol: 'asc' },
      include: expect.objectContaining({
        tradingAccount: {
          select: {
            id: true,
            displayName: true,
            broker: true,
            environment: true,
            status: true,
          },
        },
      }),
    });
  });

  it('returns open tracked positions with safe trading account summaries', async () => {
    mocks.trackedPositionFindMany.mockResolvedValue([]);

    await getOpenTrackedPositions();

    expect(mocks.trackedPositionFindMany).toHaveBeenCalledWith({
      where: {
        tradingAccountId: 1,
        status: {
          in: ['open', 'closing'],
        },
      },
      orderBy: { symbol: 'asc' },
      include: expect.objectContaining({
        tradingAccount: {
          select: {
            id: true,
            displayName: true,
            broker: true,
            environment: true,
            status: true,
          },
        },
      }),
    });
  });

  it('returns open tracked positions for an explicit trading account', async () => {
    mocks.trackedPositionFindMany.mockResolvedValue([]);

    await getOpenTrackedPositionsForTradingAccount(7);

    expect(mocks.resolveDefaultTradingAccountId).not.toHaveBeenCalled();
    expect(mocks.trackedPositionFindMany).toHaveBeenCalledWith({
      where: {
        tradingAccountId: 7,
        status: {
          in: ['open', 'closing'],
        },
      },
      orderBy: { symbol: 'asc' },
      include: expect.objectContaining({
        tradingAccount: {
          select: {
            id: true,
            displayName: true,
            broker: true,
            environment: true,
            status: true,
          },
        },
      }),
    });
  });
});
