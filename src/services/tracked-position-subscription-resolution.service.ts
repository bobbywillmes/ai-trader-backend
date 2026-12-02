import type { Prisma } from '@prisma/client';

import { prisma } from '../db/prisma.js';
import { attachEntryExposureClaimToPosition, lockPositionExposure } from './entry-exposure-claim.service.js';
import { parseSubscriptionKeyFromClientOrderId } from './client-order-id.service.js';
import {
  attributionEvidenceJson,
  resolveExactBrokerOrderAttribution,
  type AttributionBrokerLookupPolicy,
} from './attribution-evidence-resolver.service.js';

export type SubscriptionResolutionSource =
  | 'local_order_intent'
  | 'broker_client_order_id'
  | 'unique_observer_fallback'
  | 'unresolved'
  | 'ambiguous';

export type SubscriptionResolutionResult =
  | {
      status: 'resolved';
      source: Exclude<
        SubscriptionResolutionSource,
        'unresolved' | 'ambiguous'
      >;
      subscriptionId: number;
      subscriptionKey: string;
      tradingAccountSubscriptionId: number;
      reason: string;
      evidence: Prisma.InputJsonValue;
    }
  | {
      status: 'unresolved' | 'ambiguous';
      source: 'unresolved' | 'ambiguous';
      subscriptionId: null;
      subscriptionKey: null;
      tradingAccountSubscriptionId: null;
      reason: string;
      evidence: Prisma.InputJsonValue;
    };

const ENTRY_INTENT_LOOKBACK_MINUTES = 12 * 60;

function minutesBefore(date: Date, minutes: number) {
  return new Date(date.getTime() - minutes * 60_000);
}

function getOpenFillSide(positionSide: string): 'buy' | 'sell' {
  return positionSide.toLowerCase() === 'short' ? 'sell' : 'buy';
}

function normalizeSymbol(symbol: string) {
  return symbol.trim().toUpperCase();
}

function isCompatibleSubscription(subscription: {
  symbol: string;
  enabled: boolean;
  strategy?: { enabled: boolean } | null;
  exitProfile?: { enabled: boolean } | null;
}, args: {
  symbol: string;
}) {
  return (
    normalizeSymbol(subscription.symbol) === normalizeSymbol(args.symbol) &&
    subscription.enabled &&
    subscription.strategy?.enabled !== false &&
    subscription.exitProfile?.enabled !== false
  );
}

type LinkDb = Prisma.TransactionClient;

async function findLocalOpeningOrderIntent(db: LinkDb, args: {
  tradingAccountId: number;
  broker: string;
  symbol: string;
  side: string;
  openedAt: Date;
  persistedClientOrderId?: string;
}) {
  const entrySide = getOpenFillSide(args.side);

  const candidates = await db.orderIntent.findMany({
    where: {
      symbol: normalizeSymbol(args.symbol),
      tradingAccountId: args.tradingAccountId,
      side: entrySide,
      subscriptionId: { not: null },
      tradingAccountSubscriptionId: { not: null },
      tradingAccountSubscription: {
        is: {
          tradingAccountId: args.tradingAccountId,
          enabled: true,
        },
      },
      blockReason: null,
      ...(args.persistedClientOrderId === undefined
        ? { createdAt: { gte: minutesBefore(args.openedAt, ENTRY_INTENT_LOOKBACK_MINUTES), lte: args.openedAt } }
        : { clientOrderId: args.persistedClientOrderId, createdAt: { lte: args.openedAt } }),
      OR: [
        { trackedPositionId: null },
        { trackedPosition: { is: { status: { not: 'closed' } } } },
      ],
      brokerOrders: {
        some: {
          broker: args.broker,
          tradingAccountId: args.tradingAccountId,
          side: entrySide,
          OR: [
            { trackedPositionId: null },
            { trackedPosition: { is: { status: { not: 'closed' } } } },
          ],
        },
      },
    },
    include: {
      subscription: {
        include: {
          strategy: true,
          exitProfile: true,
        },
      },
      tradingAccountSubscription: true,
      brokerOrders: true,
    },
    orderBy: {
      createdAt: 'desc',
    },
    take: 2,
  });
  return candidates.length === 1 ? candidates[0]! : null;
}

function hasPositiveFilledQuantity(raw: Prisma.JsonValue) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const qty = raw.filled_qty;
  return (typeof qty === 'string' || typeof qty === 'number') && Number.isFinite(Number(qty)) && Number(qty) > 0;
}

function extractClientOrderIdFromRawBrokerJson(value: Prisma.JsonValue) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }

  const raw = value as Record<string, unknown>;
  const clientOrderId = raw.client_order_id ?? raw.clientOrderId;

  return typeof clientOrderId === 'string' ? clientOrderId : null;
}

function findOpeningFillActivities(db: LinkDb, args: {
  tradingAccountId: number;
  broker: string;
  symbol: string;
  side: string;
  openedAt: Date;
  mode: string;
}) {
  return db.brokerActivity.findMany({
    where: {
      broker: args.broker,
      tradingAccountId: args.tradingAccountId,
      mode: args.mode,
      activityType: 'FILL',
      symbol: normalizeSymbol(args.symbol),
      side: getOpenFillSide(args.side),
      transactionTime: {
        gte: minutesBefore(args.openedAt, ENTRY_INTENT_LOOKBACK_MINUTES),
      },
      AND: [
        { OR: [{ trackedPositionId: null }, { trackedPosition: { status: { not: 'closed' } } }] },
        { OR: [
          { brokerOrderRecordId: null },
          { brokerOrderRecord: { OR: [{ trackedPositionId: null }, { trackedPosition: { status: { not: 'closed' } } }] } },
        ] },
      ],
    },
    include: {
      brokerOrderRecord: true,
    },
    orderBy: {
      transactionTime: 'desc',
    },
  });
}

async function resolveFromBrokerClientOrderId(args: Parameters<typeof findOpeningFillActivities>[1]) {
  const activities = await findOpeningFillActivities(prisma, args);
  const subscriptionKeys = new Set<string>();
  const clientOrderIds: string[] = [];

  for (const activity of activities) {
    const rawClientOrderId = extractClientOrderIdFromRawBrokerJson(activity.rawBrokerJson);
    const clientOrderId = activity.brokerOrderRecord?.clientOrderId ?? rawClientOrderId;

    if (!clientOrderId) {
      continue;
    }

    clientOrderIds.push(clientOrderId);
    if (rawClientOrderId && rawClientOrderId !== clientOrderId) clientOrderIds.push(rawClientOrderId);
    const subscriptionKey = parseSubscriptionKeyFromClientOrderId(clientOrderId);

    if (subscriptionKey) {
      subscriptionKeys.add(subscriptionKey);
    }
  }

  const uniqueClientOrderIds = new Set(clientOrderIds);
  if (uniqueClientOrderIds.size === 1) {
    const [persistedClientOrderId] = uniqueClientOrderIds;
    if (persistedClientOrderId !== undefined) {
      const intent = await findLocalOpeningOrderIntent(prisma, { ...args, persistedClientOrderId });
      if (intent?.subscription && intent.tradingAccountSubscription &&
        intent.tradingAccountSubscription.subscriptionId === intent.subscription.id &&
        isCompatibleSubscription(intent.subscription, args) &&
        activities.some((activity) => activity.orderIntentId === intent.id &&
          activity.brokerOrderRecord?.orderIntentId === intent.id &&
          activity.orderId === activity.brokerOrderRecord.brokerOrderId &&
          activity.brokerOrderRecord.clientOrderId === persistedClientOrderId)) {
        return {
          status: 'resolved' as const,
          source: 'broker_client_order_id' as const,
          subscriptionId: intent.subscription.id,
          subscriptionKey: intent.subscription.key,
          tradingAccountSubscriptionId: intent.tradingAccountSubscription.id,
          reason: 'persisted_broker_client_order_id',
          evidence: { orderIntentId: intent.id, clientOrderIds },
        };
      }
    }
  }

  if (subscriptionKeys.size > 1 || uniqueClientOrderIds.size > 1) {
    return {
      status: 'ambiguous' as const,
      source: 'ambiguous' as const,
      subscriptionId: null,
      subscriptionKey: null,
      tradingAccountSubscriptionId: null,
      reason: subscriptionKeys.size > 1
        ? 'multiple_broker_client_order_subscription_keys'
        : 'multiple_broker_client_order_ids',
      evidence: {
        clientOrderIds,
        subscriptionKeys: Array.from(subscriptionKeys),
      } as Prisma.InputJsonValue,
    };
  }

  if (subscriptionKeys.size === 0) return null;

  const subscriptionKey = Array.from(subscriptionKeys)[0]!;
  const subscription = await prisma.subscription.findFirst({
    where: {
      key: subscriptionKey,
      accountSubscriptions: {
        some: {
          tradingAccountId: args.tradingAccountId,
          enabled: true,
        },
      },
    },
    include: {
      strategy: true,
      exitProfile: true,
      accountSubscriptions: {
        where: { tradingAccountId: args.tradingAccountId },
        select: { id: true },
      },
    },
  });

  if (
    !subscription ||
    !isCompatibleSubscription(subscription, {
      symbol: args.symbol,
    })
  ) {
    return {
      status: 'unresolved' as const,
      source: 'unresolved' as const,
      subscriptionId: null,
      subscriptionKey: null,
      tradingAccountSubscriptionId: null,
      reason: 'broker_client_order_subscription_key_not_eligible',
      evidence: {
        subscriptionKey,
        clientOrderIds,
      } as Prisma.InputJsonValue,
    };
  }

  return {
    status: 'resolved' as const,
    source: 'broker_client_order_id' as const,
    subscriptionId: subscription.id,
    subscriptionKey: subscription.key,
    tradingAccountSubscriptionId: subscription.accountSubscriptions[0]!.id,
    reason: 'broker_client_order_subscription_key',
    evidence: {
      subscriptionKey,
      clientOrderIds,
    } as Prisma.InputJsonValue,
  };
}

async function resolveFromUniqueObserverFallback(args: {
  tradingAccountId: number;
  broker: string;
  symbol: string;
  mode: string;
}) {
  const candidates = await prisma.subscription.findMany({
    where: {
      symbol: normalizeSymbol(args.symbol),
      enabled: true,
      accountSubscriptions: {
        some: {
          tradingAccountId: args.tradingAccountId,
          enabled: true,
        },
      },
      strategy: {
        enabled: true,
      },
      exitProfile: {
        enabled: true,
      },
    },
    include: {
      strategy: true,
      exitProfile: true,
      accountSubscriptions: {
        where: { tradingAccountId: args.tradingAccountId },
        select: { id: true },
      },
    },
    orderBy: {
      id: 'asc',
    },
  });

  if (candidates.length === 0) {
    return {
      status: 'unresolved' as const,
      source: 'unresolved' as const,
      subscriptionId: null,
      subscriptionKey: null,
      tradingAccountSubscriptionId: null,
      reason: 'no_eligible_subscription_for_observed_position',
      evidence: {
        broker: args.broker,
        mode: args.mode,
        symbol: normalizeSymbol(args.symbol),
      } as Prisma.InputJsonValue,
    };
  }

  if (candidates.length > 1) {
    return {
      status: 'ambiguous' as const,
      source: 'ambiguous' as const,
      subscriptionId: null,
      subscriptionKey: null,
      tradingAccountSubscriptionId: null,
      reason: 'multiple_eligible_subscriptions_for_observed_position',
      evidence: {
        broker: args.broker,
        mode: args.mode,
        symbol: normalizeSymbol(args.symbol),
        candidateSubscriptionKeys: candidates.map((candidate) => candidate.key),
        candidateSubscriptionIds: candidates.map((candidate) => candidate.id),
      } as Prisma.InputJsonValue,
    };
  }

  const subscription = candidates[0]!;

  return {
    status: 'resolved' as const,
    source: 'unique_observer_fallback' as const,
    subscriptionId: subscription.id,
    subscriptionKey: subscription.key,
    tradingAccountSubscriptionId: subscription.accountSubscriptions[0]!.id,
    reason: 'single_eligible_subscription_for_observed_position',
    evidence: {
      broker: args.broker,
      mode: args.mode,
      symbol: normalizeSymbol(args.symbol),
    } as Prisma.InputJsonValue,
  };
}

export async function resolveTrackedPositionSubscription(args: {
  tradingAccountId: number;
  broker: string;
  symbol: string;
  side: string;
  openedAt: Date;
  qty?: number;
  avgEntryPrice?: number;
  brokerLookupPolicy?: AttributionBrokerLookupPolicy;
}): Promise<SubscriptionResolutionResult> {
  const account = await prisma.tradingAccount.findUniqueOrThrow({
    where: { id: args.tradingAccountId },
    select: { environment: true },
  });
  const mode = account.environment.toLowerCase();

  const localIntent = await findLocalOpeningOrderIntent(prisma, {
    tradingAccountId: args.tradingAccountId,
    broker: args.broker,
    symbol: args.symbol,
    side: args.side,
    openedAt: args.openedAt,
  });

  if (
    localIntent?.subscriptionId &&
    localIntent.subscription &&
    localIntent.tradingAccountSubscription &&
    localIntent.tradingAccountSubscription.tradingAccountId ===
      args.tradingAccountId &&
    localIntent.tradingAccountSubscription.subscriptionId ===
      localIntent.subscriptionId &&
    isCompatibleSubscription(localIntent.subscription, {
      symbol: args.symbol,
    })
  ) {
    return {
      status: 'resolved',
      source: 'local_order_intent',
      subscriptionId: localIntent.subscriptionId,
      subscriptionKey: localIntent.subscription.key,
      tradingAccountSubscriptionId:
        localIntent.tradingAccountSubscription.id,
      reason: 'local_order_intent_with_broker_order',
      evidence: {
        orderIntentId: localIntent.id,
        clientOrderId: localIntent.clientOrderId,
        tradingAccountSubscriptionId:
          localIntent.tradingAccountSubscriptionId,
        brokerOrderIds: localIntent.brokerOrders.map((order) => order.id),
      } as Prisma.InputJsonValue,
    };
  }

  const brokerClientOrderResolution = await resolveFromBrokerClientOrderId({
    tradingAccountId: args.tradingAccountId,
    broker: args.broker,
    symbol: args.symbol,
    side: args.side,
    openedAt: args.openedAt,
    mode,
  });

  if (brokerClientOrderResolution) {
    return brokerClientOrderResolution;
  }

  if (args.qty !== undefined && args.avgEntryPrice !== undefined) {
    const exact = await resolveExactBrokerOrderAttribution({
      tradingAccountId: args.tradingAccountId,
      broker: args.broker,
      symbol: args.symbol,
      side: args.side,
      qty: args.qty,
      avgEntryPrice: args.avgEntryPrice,
      openedAt: args.openedAt,
      mode,
      policy: args.brokerLookupPolicy ?? 'LOCAL_ONLY',
    });
    if (exact) {
      if (exact.confidence === 'DETERMINISTIC' && exact.assignment) {
        return {
          status: 'resolved', source: 'broker_client_order_id',
          subscriptionId: exact.assignment.subscriptionId,
          subscriptionKey: exact.assignment.subscriptionKey,
          tradingAccountSubscriptionId: exact.assignment.id,
          reason: exact.reason,
          evidence: attributionEvidenceJson(exact),
        };
      }
      return {
        status: exact.confidence === 'AMBIGUOUS' ? 'ambiguous' : 'unresolved',
        source: exact.confidence === 'AMBIGUOUS' ? 'ambiguous' : 'unresolved',
        subscriptionId: null, subscriptionKey: null,
        tradingAccountSubscriptionId: null,
        reason: exact.reason,
        evidence: attributionEvidenceJson(exact),
      };
    }
  }

  return resolveFromUniqueObserverFallback({
    tradingAccountId: args.tradingAccountId,
    broker: args.broker,
    symbol: args.symbol,
    mode,
  });
}

type LocalEntryOwnershipArgs = {
  trackedPositionId: number;
  tradingAccountId: number;
  broker: string;
  symbol: string;
  side: string;
  openedAt: Date;
  securityId?: number;
  expectedOrderIntentId?: number;
  expectedSubscriptionId?: number;
  expectedTradingAccountSubscriptionId?: number;
  persistedClientOrderId?: string;
};

// Reads the candidate under whatever client the caller supplies (locked or
// unlocked) so a transaction-scoped caller can resolve it without a race
// window between lookup and the write it gates.
async function resolveLinkableOrderIntent(db: LinkDb, args: LocalEntryOwnershipArgs) {
  const intent = await findLocalOpeningOrderIntent(db, args);
  if (!intent || (args.expectedOrderIntentId !== undefined && intent.id !== args.expectedOrderIntentId)) return null;

  if (
    args.expectedSubscriptionId !== undefined &&
    intent.subscriptionId !== args.expectedSubscriptionId
  ) return null;
  if (
    args.expectedTradingAccountSubscriptionId !== undefined &&
    intent.tradingAccountSubscriptionId !== args.expectedTradingAccountSubscriptionId
  ) return null;

  return intent;
}

async function commitLocalEntryOwnershipLinkage(
  tx: LinkDb,
  intent: NonNullable<Awaited<ReturnType<typeof resolveLinkableOrderIntent>>>,
  args: LocalEntryOwnershipArgs,
) {
  if (args.securityId !== undefined) {
    // Keep a different active episode out of this linkage before taking an
    // intent row lock. The observation path can diagnose its own claim.
    const activeClaim = await tx.entryExposureClaim.findFirst({
      where: { tradingAccountId: args.tradingAccountId, securityId: args.securityId, releasedAt: null },
      select: { orderIntentId: true, trackedPositionId: true },
    });
    if (args.persistedClientOrderId !== undefined && activeClaim?.orderIntentId !== intent.id) return false;
    if (activeClaim && (
      (activeClaim.orderIntentId !== null && activeClaim.orderIntentId !== intent.id) ||
      (activeClaim.trackedPositionId !== null && activeClaim.trackedPositionId !== args.trackedPositionId)
    )) return false;
  }
  const linkedAt = new Date();
  await tx.$queryRaw`SELECT id FROM "TrackedPosition" WHERE id = ${args.trackedPositionId} FOR NO KEY UPDATE`;
  await tx.$queryRaw`SELECT id FROM "OrderIntent" WHERE id = ${intent.id} FOR NO KEY UPDATE`;
  const rechecked = await resolveLinkableOrderIntent(tx, { ...args, expectedOrderIntentId: intent.id });
  if (!rechecked || rechecked.externalSignalAccountCycleId != null ||
    rechecked.subscriptionId !== intent.subscriptionId ||
    rechecked.tradingAccountSubscriptionId !== intent.tradingAccountSubscriptionId) return false;
  let verifiedBrokerOrderId: number | undefined;
  if (args.securityId !== undefined) {
    if (rechecked.subscription?.securityId !== args.securityId ||
      rechecked.tradingAccountSubscription?.subscriptionId !== rechecked.subscriptionId ||
      !isCompatibleSubscription(rechecked.subscription, args)) return false;
    const side = getOpenFillSide(args.side);
    const exactOrders = rechecked.brokerOrders.filter((order) =>
      order.securityId === args.securityId && order.tradingAccountId === args.tradingAccountId &&
      order.broker === args.broker && order.symbol === args.symbol && order.side === side &&
      rechecked.clientOrderId !== null && order.clientOrderId === rechecked.clientOrderId);
    if (exactOrders.length === 0) return false;
    const filledOrder = exactOrders.find((order) =>
      ['filled', 'partially_filled'].includes(order.status) || hasPositiveFilledQuantity(order.rawBrokerJson));
    verifiedBrokerOrderId = filledOrder?.id;
    if (!filledOrder || args.persistedClientOrderId !== undefined) {
      const account = await tx.tradingAccount.findUniqueOrThrow({
        where: { id: args.tradingAccountId }, select: { environment: true },
      });
      const mode = account.environment.toLowerCase();
      if (args.persistedClientOrderId !== undefined) {
        const fills = await findOpeningFillActivities(tx, { ...args, mode });
        if (fills.some((fill) => {
          const raw = extractClientOrderIdFromRawBrokerJson(fill.rawBrokerJson);
          const linked = fill.brokerOrderRecord?.clientOrderId;
          return (raw !== null && raw !== args.persistedClientOrderId) ||
            (linked !== undefined && linked !== args.persistedClientOrderId);
        })) return false;
      }
      const activity = await tx.brokerActivity.findFirst({
        where: {
          orderIntentId: rechecked.id, tradingAccountId: args.tradingAccountId,
          broker: args.broker, mode, symbol: args.symbol,
          side, activityType: 'FILL', qty: { gt: 0 },
          ...(args.persistedClientOrderId !== undefined && {
            transactionTime: { gte: minutesBefore(args.openedAt, ENTRY_INTENT_LOOKBACK_MINUTES) },
          }),
          OR: exactOrders.map((order) => ({ brokerOrderRecordId: order.id, orderId: order.brokerOrderId })),
        },
        select: { brokerOrderRecordId: true },
      });
      if (!activity) return false;
      verifiedBrokerOrderId = activity.brokerOrderRecordId ?? undefined;
    }
  }
  intent = rechecked;
  const position = await tx.trackedPosition.findFirst({ where: { id: args.trackedPositionId, tradingAccountId: args.tradingAccountId } });
  if (!position || (args.securityId !== undefined &&
    (position.securityId !== args.securityId || position.symbol !== args.symbol || position.broker !== args.broker ||
      !['open', 'closing'].includes(position.status))) || (position.subscriptionId !== null && position.subscriptionId !== intent.subscriptionId) ||
    (position.tradingAccountSubscriptionId !== null && position.tradingAccountSubscriptionId !== intent.tradingAccountSubscriptionId)) return false;
  const conflicts = await Promise.all([
    tx.orderIntent.count({ where: { id: intent.id, trackedPositionId: { not: null }, NOT: { trackedPositionId: args.trackedPositionId } } }),
    tx.brokerOrder.count({ where: { orderIntentId: intent.id, tradingAccountId: args.tradingAccountId, trackedPositionId: { not: null }, NOT: { trackedPositionId: args.trackedPositionId } } }),
    tx.brokerActivity.count({ where: { orderIntentId: intent.id, tradingAccountId: args.tradingAccountId, activityType: 'FILL', trackedPositionId: { not: null }, NOT: { trackedPositionId: args.trackedPositionId } } }),
    tx.entryDecision.count({ where: { orderIntentId: intent.id, trackedPositionId: { not: null }, NOT: { trackedPositionId: args.trackedPositionId } } }),
  ]);
  if (conflicts.some(Boolean)) return false;
  if (args.securityId !== undefined && getOpenFillSide(args.side) === 'buy') {
    const claim = await attachEntryExposureClaimToPosition({
      tx, tradingAccountId: args.tradingAccountId, securityId: args.securityId,
      trackedPositionId: args.trackedPositionId, symbol: args.symbol,
      expectedOrderIntentId: intent.id, verifiedBrokerOrderId,
    });
    if (claim?.status !== 'POSITION_OPEN' || claim.trackedPositionId !== args.trackedPositionId) return false;
  }
  const positionUpdate = await tx.trackedPosition.updateMany({
    where: {
      id: args.trackedPositionId,
      tradingAccountId: args.tradingAccountId,
      AND: [
        { OR: [{ subscriptionId: null }, { subscriptionId: intent.subscriptionId }] },
        { OR: [{ tradingAccountSubscriptionId: null }, { tradingAccountSubscriptionId: intent.tradingAccountSubscriptionId }] },
      ],
    },
    data: {
      subscriptionId: intent.subscriptionId,
      ...(intent.tradingAccountSubscriptionId !== null && {
        tradingAccountSubscriptionId: intent.tradingAccountSubscriptionId,
      }),
    },
  });
  if (positionUpdate.count !== 1) throw new Error('TrackedPosition ownership assignment changed during propagation.');
  const intentUpdate = await tx.orderIntent.updateMany({
    where: {
      id: intent.id,
      tradingAccountId: args.tradingAccountId,
      OR: [{ trackedPositionId: null }, { trackedPositionId: args.trackedPositionId }],
    },
    data: {
      trackedPositionId: args.trackedPositionId,
    },
  });
  if (intentUpdate.count !== 1) throw new Error('OrderIntent ownership propagation did not affect exactly one row.');
  const expectedOrderCount = await tx.brokerOrder.count({ where: { orderIntentId: intent.id, tradingAccountId: args.tradingAccountId } });
  const orderUpdate = await tx.brokerOrder.updateMany({
    where: {
      orderIntentId: intent.id,
      tradingAccountId: args.tradingAccountId,
      OR: [{ trackedPositionId: null }, { trackedPositionId: args.trackedPositionId }],
    },
    data: {
      trackedPositionId: args.trackedPositionId,
    },
  });
  if (expectedOrderCount === 0 || orderUpdate.count !== expectedOrderCount) throw new Error('BrokerOrder ownership propagation affected an unexpected row count.');

  const eligibleActivityWhere = {
    orderIntentId: intent.id,
    tradingAccountId: args.tradingAccountId,
    activityType: 'FILL',
    brokerOrderRecordId: { in: intent.brokerOrders.map((order) => order.id) },
  } satisfies Prisma.BrokerActivityWhereInput;
  const expectedActivityCount = await tx.brokerActivity.count({ where: eligibleActivityWhere });
  const activityUpdate = await tx.brokerActivity.updateMany({
    where: {
      ...eligibleActivityWhere,
      OR: [{ trackedPositionId: null }, { trackedPositionId: args.trackedPositionId }],
    },
    data: {
      trackedPositionId: args.trackedPositionId,
      trackedPositionLinkSource: 'broker_order',
      trackedPositionLinkedAt: linkedAt,
    },
  });
  if (activityUpdate.count !== expectedActivityCount) throw new Error('BrokerActivity ownership propagation affected an unexpected row count.');
  const expectedDecisionCount = await tx.entryDecision.count({ where: { orderIntentId: intent.id } });
  const decisionUpdate = await tx.entryDecision.updateMany({
    where: { orderIntentId: intent.id, OR: [{ trackedPositionId: null }, { trackedPositionId: args.trackedPositionId }] },
    data: { trackedPositionId: args.trackedPositionId, tradingAccountId: intent.tradingAccountId, tradingAccountSubscriptionId: intent.tradingAccountSubscriptionId },
  });
  if (decisionUpdate.count !== expectedDecisionCount) throw new Error('EntryDecision ownership propagation affected an unexpected row count.');
  return true;
}

// Standalone entry point: resolves the candidate outside a transaction (cheap
// fail-fast) then commits the write inside one. Used by recovery/reconciliation
// callers that are not already inside a shared transaction.
export async function linkLocalEntryOwnership(args: LocalEntryOwnershipArgs) {
  const intent = await resolveLinkableOrderIntent(prisma, args);
  if (!intent) return false;
  return prisma.$transaction(async (tx) => {
    if (args.securityId !== undefined) {
      await lockPositionExposure(tx, {
        tradingAccountId: args.tradingAccountId, securityId: args.securityId, symbol: args.symbol,
        ...(intent.subscriptionId !== null && { subscriptionId: intent.subscriptionId }),
        ...(intent.tradingAccountSubscriptionId !== null && { tradingAccountSubscriptionId: intent.tradingAccountSubscriptionId }),
      });
    }
    return commitLocalEntryOwnershipLinkage(tx, intent, args);
  }, { isolationLevel: 'ReadCommitted' });
}

// Transaction-scoped entry point: resolves and commits inside the caller's own
// transaction so a position's exit-ownership snapshot can only be frozen to
// EXTERNAL_SIGNAL after this linkage has actually committed, atomically.
export async function linkLocalEntryOwnershipInTransaction(tx: LinkDb, args: LocalEntryOwnershipArgs) {
  const intent = await resolveLinkableOrderIntent(tx, args);
  if (!intent) return false;
  return commitLocalEntryOwnershipLinkage(tx, intent, args);
}
