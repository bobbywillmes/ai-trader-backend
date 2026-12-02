import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  brokerActivityFindFirst: vi.fn(),
  brokerActivityFindMany: vi.fn(),
  brokerActivityUpdate: vi.fn(),
  brokerActivityUpdateMany: vi.fn(),
  brokerActivityCreate: vi.fn(),

  brokerOrderFindFirst: vi.fn(),
  brokerOrderUpdateMany: vi.fn(),
  orderIntentUpdateMany: vi.fn(),
  transaction: vi.fn(),
  positionExitStateFindFirst: vi.fn(),
  trackedPositionFindFirst: vi.fn(),
  settingFindMany: vi.fn(),

  getAlpacaAccountActivities: vi.fn(),
  createSystemEvent: vi.fn(),
  resolveDefaultTradingAccountId: vi.fn(),
  tradingAccountFindUniqueOrThrow: vi.fn(),
  withTradingAccountWorkflowLock: vi.fn(),
  transitionEntryExposureClaim: vi.fn(),
  lockEntryExposureForIntent: vi.fn(),
}));

vi.mock('../db/prisma.js', () => ({
  prisma: {
    brokerActivity: {
      findFirst: mocks.brokerActivityFindFirst,
      findMany: mocks.brokerActivityFindMany,
      update: mocks.brokerActivityUpdate,
      updateMany: mocks.brokerActivityUpdateMany,
      create: mocks.brokerActivityCreate,
    },
    brokerOrder: {
      findFirst: mocks.brokerOrderFindFirst,
      updateMany: mocks.brokerOrderUpdateMany,
    },
    orderIntent: {
      updateMany: mocks.orderIntentUpdateMany,
    },
    positionExitState: {
      findFirst: mocks.positionExitStateFindFirst,
    },
    trackedPosition: {
      findFirst: mocks.trackedPositionFindFirst,
    },
    setting: {
      findMany: mocks.settingFindMany,
    },
    tradingAccount: {
      findUniqueOrThrow: mocks.tradingAccountFindUniqueOrThrow,
    },
    $transaction: mocks.transaction,
  },
}));

vi.mock('../integrations/alpaca/activities.adapter.js', () => ({
  getAlpacaAccountActivities: mocks.getAlpacaAccountActivities,
}));

vi.mock('./system-event.service.js', () => ({
  createSystemEvent: mocks.createSystemEvent,
}));

vi.mock('./entry-exposure-claim.service.js', () => ({
  transitionEntryExposureClaim: mocks.transitionEntryExposureClaim,
  lockEntryExposureForIntent: mocks.lockEntryExposureForIntent,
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

vi.mock('./trading-account-workflow-lock.service.js', () => ({
  ACCOUNT_WORKFLOW_LOCK_FAMILIES: {
    LIFECYCLE_MUTATION: 'lifecycle-mutation',
  },
  withTradingAccountWorkflowLock: mocks.withTradingAccountWorkflowLock,
}));

import {
  attributeCloseFillsForTrackedPosition,
  isAuthoritativeFullFill,
  syncBrokerActivities,
  syncBrokerActivitiesForAccount,
} from './broker-activity.service.js';

describe('broker activity full-fill evidence', () => {
  it('terminalizes only cumulative fills with zero leaves', () => {
    expect(
      isAuthoritativeFullFill({
        activityType: 'FILL',
        cumulativeQty: '1',
        leavesQty: '0',
        orderQty: 1,
      })
    ).toBe(true);
    expect(
      isAuthoritativeFullFill({
        activityType: 'FILL',
        cumulativeQty: '0.5',
        leavesQty: '0.5',
        orderQty: 1,
      })
    ).toBe(false);
  });
});

describe('broker activity tracked-position attribution', () => {
  beforeEach(() => {
    vi.resetAllMocks();

    mocks.withTradingAccountWorkflowLock.mockImplementation(async (args) => ({
      outcome: 'ACQUIRED_AND_COMPLETED',
      value: await args.execute(),
      scope: `ai-trader:${args.workflowKey}:${args.tradingAccountId}`,
    }));

    mocks.brokerActivityFindFirst.mockResolvedValue(null);
    mocks.brokerActivityFindFirst.mockResolvedValue(null);
    mocks.brokerOrderFindFirst.mockResolvedValue(null);
    mocks.positionExitStateFindFirst.mockResolvedValue(null);
    mocks.trackedPositionFindFirst.mockResolvedValue(null);
    mocks.settingFindMany.mockResolvedValue([{ key: 'paperMode', value: 'true' }]);
    mocks.createSystemEvent.mockResolvedValue({});
    mocks.resolveDefaultTradingAccountId.mockResolvedValue(1);
    mocks.tradingAccountFindUniqueOrThrow.mockResolvedValue({
      environment: 'PAPER',
    });
    mocks.transaction.mockImplementation((callback) =>
      callback({
        $queryRaw: vi.fn(),
        brokerOrder: { updateMany: mocks.brokerOrderUpdateMany },
        orderIntent: { updateMany: mocks.orderIntentUpdateMany },
        brokerActivity: { updateMany: mocks.brokerActivityUpdateMany },
      })
    );
  });

  it('reports lifecycle contention when the public sync lock is not acquired', async () => {
    mocks.withTradingAccountWorkflowLock.mockResolvedValue({
      outcome: 'NOT_ACQUIRED',
      scope: 'ai-trader:lifecycle-mutation:1',
    });

    await expect(syncBrokerActivitiesForAccount(1)).rejects.toMatchObject({
      statusCode: 409,
      message: 'Lifecycle mutation is already in progress.',
    });
    expect(mocks.withTradingAccountWorkflowLock).toHaveBeenCalledWith(
      expect.objectContaining({
        tradingAccountId: 1,
        workflowKey: 'lifecycle-mutation',
        execute: expect.any(Function),
      }),
    );
    expect(mocks.getAlpacaAccountActivities).not.toHaveBeenCalled();
  });

  it('links observer-discovered close fills when one local cycle is eligible', async () => {
    const candidate = {
      id: 501,
      qty: 3,
      price: 101.25,
      orderId: 'external-close-order',
      transactionTime: new Date('2026-06-12T18:00:00.000Z'),
    };
    const linked = {
      ...candidate,
      trackedPositionId: 101,
      trackedPositionLinkSource: 'reconciliation_discovered_close',
    };

    mocks.brokerActivityFindMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([candidate])
      .mockResolvedValueOnce([linked]);
    mocks.brokerActivityUpdateMany.mockResolvedValue({ count: 1 });

    const result = await attributeCloseFillsForTrackedPosition({
      trackedPositionId: 101,
      tradingAccountId: 1,
      broker: 'alpaca',
      symbol: 'SPY',
      closeSide: 'sell',
      openedAt: new Date('2026-06-12T14:30:00.000Z'),
      qty: 3,
    });

    expect(result).toEqual({
      status: 'linked',
      source: 'reconciliation_discovered_close',
      activities: [linked],
    });

    expect(mocks.trackedPositionFindFirst).toHaveBeenCalledWith({
      where: {
        id: {
          not: 101,
        },
        broker: 'alpaca',
        tradingAccountId: 1,
        symbol: 'SPY',
        status: {
          in: ['open', 'closing'],
        },
      },
      orderBy: {
        openedAt: 'desc',
      },
    });

    expect(mocks.brokerActivityUpdateMany).toHaveBeenCalledWith({
      where: {
        id: {
          in: [501],
        },
        trackedPositionId: null,
        tradingAccountId: 1,
      },
      data: {
        trackedPositionId: 101,
        trackedPositionLinkSource: 'reconciliation_discovered_close',
        trackedPositionLinkedAt: expect.any(Date),
      },
    });
  });

  it('does not observer-link close fills when a newer active same-symbol cycle exists', async () => {
    mocks.brokerActivityFindMany.mockResolvedValueOnce([]);
    mocks.trackedPositionFindFirst.mockResolvedValue({
      id: 202,
      symbol: 'SPY',
      status: 'open',
    });

    const result = await attributeCloseFillsForTrackedPosition({
      trackedPositionId: 101,
      tradingAccountId: 1,
      broker: 'alpaca',
      symbol: 'SPY',
      closeSide: 'sell',
      openedAt: new Date('2026-06-12T14:30:00.000Z'),
      qty: 3,
    });

    expect(result).toEqual({
      status: 'ambiguous',
      source: null,
      activities: [],
      reason: 'active_same_symbol_cycle_exists',
    });
    expect(mocks.brokerActivityUpdateMany).not.toHaveBeenCalled();
  });

  it('leaves observer close fills ambiguous when candidate quantity is inconsistent', async () => {
    const candidate = {
      id: 502,
      qty: 10,
      price: 101.25,
      orderId: 'external-close-order',
      transactionTime: new Date('2026-06-12T18:00:00.000Z'),
    };

    mocks.brokerActivityFindMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([candidate]);

    const result = await attributeCloseFillsForTrackedPosition({
      trackedPositionId: 101,
      tradingAccountId: 1,
      broker: 'alpaca',
      symbol: 'SPY',
      closeSide: 'sell',
      openedAt: new Date('2026-06-12T14:30:00.000Z'),
      qty: 3,
    });

    expect(result).toEqual({
      status: 'ambiguous',
      source: null,
      activities: [candidate],
      reason: 'candidate_fill_quantity_inconsistent',
    });
    expect(mocks.brokerActivityUpdateMany).not.toHaveBeenCalled();
  });

  it('preserves tracked-position links during duplicate broker activity ingestion', async () => {
    mocks.brokerActivityFindFirst.mockResolvedValue({
      id: 501,
      activityId: 'fill-501',
      trackedPositionId: 101,
      trackedPositionLinkSource: 'reconciliation_discovered_close',
      trackedPositionLinkedAt: new Date('2026-06-12T18:00:05.000Z'),
    });
    mocks.getAlpacaAccountActivities
      .mockResolvedValueOnce([
        {
          id: 'fill-501',
          activity_type: 'FILL',
          type: 'fill',
          symbol: 'SPY',
          side: 'sell',
          qty: '3',
          price: '101.25',
          order_id: 'external-close-order',
          transaction_time: '2026-06-12T18:00:00.000Z',
        },
      ])
      .mockResolvedValueOnce([]);

    await syncBrokerActivities({
      activityType: 'FILL',
      after: new Date('2026-06-12T17:55:00.000Z'),
      pageSize: 100,
      maxPages: 1,
    });

    expect(mocks.brokerActivityUpdate).toHaveBeenCalledWith({
      where: {
        id: 501,
      },
      data: expect.objectContaining({
        trackedPositionId: 101,
        tradingAccountId: 1,
        trackedPositionLinkSource: 'reconciliation_discovered_close',
        trackedPositionLinkedAt: new Date('2026-06-12T18:00:05.000Z'),
      }),
    });
  });

  it('links production close fills through local close-order ownership', async () => {
    mocks.brokerOrderFindFirst.mockResolvedValue({
      id: 301,
      orderIntentId: 201,
      trackedPositionId: 101,
      orderIntent: {
        id: 201,
        source: 'close-position',
        trackedPositionId: 101,
      },
    });
    mocks.getAlpacaAccountActivities
      .mockResolvedValueOnce([
        {
          id: 'fill-601',
          activity_type: 'FILL',
          type: 'fill',
          symbol: 'SPY',
          side: 'sell',
          qty: '3',
          price: '101.25',
          order_id: 'alpaca-close-order-123',
          transaction_time: '2026-06-12T18:00:00.000Z',
        },
      ])
      .mockResolvedValueOnce([]);

    await syncBrokerActivities({
      activityType: 'FILL',
      after: new Date('2026-06-12T17:55:00.000Z'),
      pageSize: 100,
      maxPages: 1,
    });

    expect(mocks.brokerActivityCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        activityId: 'fill-601',
        tradingAccountId: 1,
        orderId: 'alpaca-close-order-123',
        brokerOrderRecordId: 301,
        orderIntentId: 201,
        trackedPositionId: 101,
        trackedPositionLinkSource: 'close_order_submission',
        trackedPositionLinkedAt: expect.any(Date),
      }),
    });
  });

  it('terminalizes a future full fill and links all lifecycle records', async () => {
    mocks.brokerOrderFindFirst.mockResolvedValue({
      id: 301,
      orderIntentId: 201,
      trackedPositionId: 101,
      orderIntent: {
        id: 201,
        source: 'signal',
        qty: 3,
        trackedPositionId: 101,
      },
    });
    mocks.getAlpacaAccountActivities
      .mockResolvedValueOnce([
        {
          id: 'fill-701',
          activity_type: 'FILL',
          type: 'fill',
          symbol: 'SPY',
          side: 'buy',
          qty: '3',
          cum_qty: '3',
          leaves_qty: '0',
          price: '101.25',
          order_id: 'alpaca-entry-order-123',
          transaction_time: '2026-06-12T18:00:00.000Z',
        },
      ])
      .mockResolvedValueOnce([]);

    await syncBrokerActivitiesForAccount(1, {
      activityType: 'FILL',
      after: new Date('2026-06-12T17:55:00.000Z'),
      maxPages: 1,
    });

    expect(mocks.transaction).toHaveBeenCalledOnce();
    expect(mocks.brokerOrderUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 301, tradingAccountId: 1 }),
        data: { status: 'filled', trackedPositionId: 101 },
      })
    );
    expect(mocks.orderIntentUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 201, tradingAccountId: 1 }),
        data: { status: 'filled', trackedPositionId: 101 },
      })
    );
    expect(mocks.brokerActivityUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          brokerOrderRecordId: 301,
          tradingAccountId: 1,
        }),
        data: expect.objectContaining({
          trackedPositionId: 101,
          trackedPositionLinkSource: 'broker_order',
        }),
      })
    );
  });

  it('scopes trailing broker-order attribution through the activity account', async () => {
    mocks.positionExitStateFindFirst.mockResolvedValue({
      trackedPositionId: 202,
    });
    mocks.getAlpacaAccountActivities
      .mockResolvedValueOnce([
        {
          id: 'fill-live-1',
          activity_type: 'FILL',
          type: 'fill',
          symbol: 'SPY',
          side: 'sell',
          qty: '3',
          order_id: 'shared-trailing-order',
          transaction_time: '2026-06-12T18:00:00.000Z',
        },
      ])
      .mockResolvedValueOnce([]);
    mocks.tradingAccountFindUniqueOrThrow.mockResolvedValue({
      environment: 'LIVE',
    });

    await syncBrokerActivitiesForAccount(2, {
      activityType: 'FILL',
      after: new Date('2026-06-12T17:55:00.000Z'),
      pageSize: 100,
      maxPages: 1,
    });

    expect(mocks.positionExitStateFindFirst).toHaveBeenCalledWith({
      where: {
        trailBrokerOrderId: 'shared-trailing-order',
        trackedPosition: {
          tradingAccountId: 2,
        },
      },
    });
    expect(mocks.brokerActivityCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        tradingAccountId: 2,
        mode: 'live',
        trackedPositionId: 202,
        trackedPositionLinkSource: 'exit_state_trailing_order',
      }),
    });
  });
});
