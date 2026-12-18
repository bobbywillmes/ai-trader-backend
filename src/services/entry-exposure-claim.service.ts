import type { OrderIntent, Prisma, PrismaClient } from '@prisma/client';
import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { prisma } from '../db/prisma.js';
import { HttpError } from '../errors/http-error.js';
import type { AlpacaOrder } from '../integrations/alpaca/alpaca.types.js';
import { getAlpacaOrderByClientOrderId, getAlpacaOrderById, getCompleteOpenAlpacaBuyOrdersForSymbol } from '../integrations/alpaca/orders.adapter.js';
import { getAlpacaPositionBySymbol } from '../integrations/alpaca/positions.adapter.js';
import { isTerminalBrokerOrderStatus } from './broker-order-lifecycle-status.service.js';
import {
  blockReasonDeliveryClassification,
  evaluateNeverSubmittedRelease,
  loadDeliveryEvidenceEvents,
  RECOVERY_ATTEMPT_RESULT_EVENT_TYPES,
  summarizeDeliveryEvidence,
} from './entry-delivery-evidence.service.js';
import {
  BROKER_ACTIVE_ENTRY_STATUSES,
  UNRESOLVED_ORDER_INTENT_STATUSES,
  canTransitionEntryExposureClaim,
  isEntryExposureClaimStatus,
} from './entry-lifecycle-status.service.js';

type Db = Prisma.TransactionClient | PrismaClient;

const ACTIVE_POSITION_STATUSES = ['open', 'closing'] as const;

function conflict(code: string, message: string, details: Record<string, unknown>) {
  return new HttpError(409, message, { code, ...details } as Prisma.InputJsonValue);
}

function sameEvidence(left: unknown, right: unknown) {
  return isDeepStrictEqual(left ?? {}, right ?? {});
}

export async function previewEntryExposureClaimRemediation(claimId: number) {
  const claim = await prisma.entryExposureClaim.findUnique({
    where: { id: claimId },
    include: {
      security: { select: { id: true, symbol: true } },
      orderIntent: { select: { id: true, clientOrderId: true, blockReason: true } },
      trackedPosition: { select: { id: true, status: true } },
    },
  });
  if (!claim) throw new HttpError(404, `EntryExposureClaim ${claimId} was not found.`);
  const localOrder = claim.orderIntentId ? await prisma.brokerOrder.findFirst({
    where: { orderIntentId: claim.orderIntentId }, orderBy: { createdAt: 'desc' },
    select: { id: true, brokerOrderId: true, clientOrderId: true, status: true },
  }) : null;
  let brokerOrder = null;
  let brokerPosition = null;
  let openOrders: Awaited<ReturnType<typeof getCompleteOpenAlpacaBuyOrdersForSymbol>> = [];
  let lookupError: string | null = null;
  try {
    brokerOrder = localOrder
      ? await getAlpacaOrderById(claim.tradingAccountId, localOrder.brokerOrderId, 'manual_admin_action')
      : claim.orderIntent?.clientOrderId
        ? await getAlpacaOrderByClientOrderId(claim.tradingAccountId, claim.orderIntent.clientOrderId, 'manual_admin_action')
        : null;
    [brokerPosition, openOrders] = await Promise.all([
      getAlpacaPositionBySymbol(claim.tradingAccountId, claim.security.symbol, 'manual_admin_action'),
      getCompleteOpenAlpacaBuyOrdersForSymbol(claim.tradingAccountId, claim.security.symbol, 'manual_admin_action'),
    ]);
  } catch (error) {
    lookupError = error instanceof Error ? error.message : 'Broker lookup failed.';
  }
  const fills = claim.orderIntentId ? await prisma.brokerActivity.findMany({
    where: { orderIntentId: claim.orderIntentId, activityType: 'FILL', side: 'buy' },
    select: { id: true, activityId: true, qty: true }, orderBy: { id: 'asc' },
  }) : [];
  const brokerFilled = Number(brokerOrder?.filled_qty ?? 0);
  const locallyAccounted = fills.reduce((sum, fill) => sum + Number(fill.qty ?? 0), 0);
  const relevantOpenOrders = openOrders.filter((order) =>
    order.symbol.toUpperCase() === claim.security.symbol.toUpperCase() &&
    order.side.toLowerCase() === 'buy' && !isTerminalBrokerOrderStatus(order.status));
  const positionOnlyRecovery = !claim.orderIntentId && claim.trackedPosition?.status === 'closed';
  const brokerOrderIdentityConflict = brokerOrder !== null && (
    (claim.orderIntent?.clientOrderId != null && brokerOrder.client_order_id !== claim.orderIntent.clientOrderId) ||
    brokerOrder.symbol?.trim().toUpperCase() !== claim.security.symbol.trim().toUpperCase() ||
    brokerOrder.side?.trim().toLowerCase() !== 'buy');
  const blockers = [
    ...(claim.releasedAt ? ['CLAIM_ALREADY_RELEASED'] : []),
    ...(lookupError ? ['BROKER_LOOKUP_FAILED'] : []),
    ...(!brokerOrder && !positionOnlyRecovery ? ['BROKER_ORDER_NOT_ESTABLISHED'] : []),
    ...(brokerOrderIdentityConflict ? ['BROKER_ORDER_IDENTITY_CONFLICT'] : []),
    ...(brokerOrder && !isTerminalBrokerOrderStatus(brokerOrder.status) ? ['BROKER_ORDER_NONTERMINAL'] : []),
    ...(brokerPosition ? ['BROKER_POSITION_PRESENT'] : []),
    ...(relevantOpenOrders.length ? ['BROKER_BUY_ORDER_PRESENT'] : []),
    ...(!Number.isFinite(brokerFilled) || locallyAccounted + 1e-9 < brokerFilled ? ['BROKER_FILLS_UNACCOUNTED'] : []),
  ];
  const evidence = {
    claim: { id: claim.id, status: claim.status, tradingAccountId: claim.tradingAccountId, securityId: claim.securityId,
      symbol: claim.security.symbol, orderIntentId: claim.orderIntentId, trackedPositionId: claim.trackedPositionId,
      trackedPositionStatus: claim.trackedPosition?.status ?? null },
    localOrder,
    brokerOrder: brokerOrder ? { id: brokerOrder.id, clientOrderId: brokerOrder.client_order_id, symbol: brokerOrder.symbol ?? null,
      side: brokerOrder.side ?? null, status: brokerOrder.status, qty: brokerOrder.qty, filledQty: brokerOrder.filled_qty ?? null } : null,
    brokerPosition: brokerPosition ? { symbol: brokerPosition.symbol, side: brokerPosition.side, qty: brokerPosition.qty } : null,
    relevantOpenOrders: relevantOpenOrders.map((order) => ({ id: order.id, clientOrderId: order.client_order_id, status: order.status, qty: order.qty, filledQty: order.filled_qty ?? null })),
    fills,
    locallyAccountedQuantity: locallyAccounted,
    lookupError,
    blockers,
  };
  return {
    ...evidence,
    eligible: blockers.length === 0,
    confirmationFingerprint: crypto.createHash('sha256').update(JSON.stringify(evidence)).digest('hex'),
  };
}

export async function releaseClosedAdoptedPositionClaim(args: { claimId: number; actorUserId: number }) {
  const claim = await prisma.entryExposureClaim.findUnique({
    where: { id: args.claimId }, include: { security: { select: { symbol: true } }, trackedPosition: { select: { status: true } } },
  });
  if (!claim || claim.releasedAt) return claim;
  if (claim.orderIntentId || !claim.trackedPositionId || claim.trackedPosition?.status !== 'closed') {
    throw conflict('ENTRY_EXPOSURE_UNRESOLVED', 'Position-only remediation requires an adopted closed position with no attributed entry intent.', { claimId: args.claimId });
  }
  const [brokerPosition, openOrders] = await Promise.all([
    getAlpacaPositionBySymbol(claim.tradingAccountId, claim.security.symbol, 'manual_admin_action'),
    getCompleteOpenAlpacaBuyOrdersForSymbol(claim.tradingAccountId, claim.security.symbol, 'manual_admin_action'),
  ]);
  const relevantOpenOrders = openOrders.filter((order) =>
    order.symbol.toUpperCase() === claim.security.symbol.toUpperCase() && order.side.toLowerCase() === 'buy' && !isTerminalBrokerOrderStatus(order.status));
  if (brokerPosition || relevantOpenOrders.length) {
    await markClaimUnresolved(claim.id, 'OPERATOR_POSITION_ONLY_RELEASE_REFUSED', {
      actorUserId: args.actorUserId, brokerPositionQuantity: brokerPosition?.qty ?? null,
      openBrokerBuyOrderIds: relevantOpenOrders.map((order) => order.id),
    }, prisma);
    return null;
  }
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`entry-exposure:${claim.tradingAccountId}:${claim.securityId}`}, 0))::text`;
    const current = await tx.entryExposureClaim.findUnique({ where: { id: claim.id }, include: { trackedPosition: { select: { status: true } } } });
    if (!current || current.releasedAt) return current;
    const [activePosition, activeBuyOrder] = await Promise.all([
      tx.trackedPosition.count({ where: { tradingAccountId: claim.tradingAccountId, securityId: claim.securityId, status: { in: [...ACTIVE_POSITION_STATUSES] } } }),
      tx.brokerOrder.count({ where: { tradingAccountId: claim.tradingAccountId, securityId: claim.securityId, side: { equals: 'buy', mode: 'insensitive' }, status: { notIn: ['filled', 'canceled', 'cancelled', 'expired', 'rejected'] } } }),
    ]);
    if (current.trackedPosition?.status !== 'closed' || activePosition || activeBuyOrder) return null;
    const now = new Date();
    const released = await tx.entryExposureClaim.updateMany({
      where: { id: claim.id, status: current.status, releasedAt: null },
      data: { status: 'RELEASED', releasedAt: now, releaseReason: 'OPERATOR_VERIFIED_CLOSED_ADOPTED_POSITION_NO_BROKER_EXPOSURE' },
    });
    if (released.count !== 1) return tx.entryExposureClaim.findUnique({ where: { id: claim.id } });
    await tx.entryExposureClaimEvent.create({ data: { claimId: claim.id, eventType: 'RELEASED_OPERATOR_VERIFIED_POSITION_ONLY', evidenceJson: {
      actorUserId: args.actorUserId, trackedPositionId: claim.trackedPositionId,
      brokerPosition: null, openBrokerBuyOrders: [],
    } } });
    return tx.entryExposureClaim.findUnique({ where: { id: claim.id } });
  });
}

export async function acquireEntryExposureClaim(args: {
  tx: Prisma.TransactionClient;
  tradingAccountId: number;
  symbol: string;
  ownerKey: string;
  createIntent: () => Promise<OrderIntent>;
}): Promise<{ intent: OrderIntent; duplicate: boolean; claimId: number }> {
  const symbol = args.symbol.trim().toUpperCase();
  const security = await args.tx.security.findUnique({ where: { symbol }, select: { id: true, symbol: true } });
  if (!security) {
    throw conflict('SECURITY_NOT_FOUND', `Security ${symbol} is not registered.`, { symbol });
  }

  await args.tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`entry-exposure:${args.tradingAccountId}:${security.id}`}, 0))::text`;

  const priorOwner = await args.tx.entryExposureClaim.findUnique({
    where: { ownerKey: args.ownerKey },
    include: { orderIntent: true },
  });
  if (priorOwner?.orderIntent) {
    return { intent: priorOwner.orderIntent, duplicate: true, claimId: priorOwner.id };
  }

  const activeClaim = await args.tx.entryExposureClaim.findFirst({
    where: { tradingAccountId: args.tradingAccountId, securityId: security.id, releasedAt: null },
    include: { orderIntent: true, trackedPosition: true },
  });
  if (activeClaim) {
    if (activeClaim.ownerKey === args.ownerKey && activeClaim.orderIntent) {
      return { intent: activeClaim.orderIntent, duplicate: true, claimId: activeClaim.id };
    }
    const code = activeClaim.trackedPosition?.status === 'closing'
      ? 'POSITION_CLOSING'
      : activeClaim.trackedPosition
        ? 'ALREADY_IN_POSITION'
        : activeClaim.status === 'UNRESOLVED'
          ? 'ENTRY_EXPOSURE_UNRESOLVED'
          : 'ENTRY_ALREADY_PENDING';
    throw conflict(code, `Entry exposure for ${symbol} is already owned by another lifecycle.`, {
      tradingAccountId: args.tradingAccountId,
      symbol,
      claimId: activeClaim.id,
      claimStatus: activeClaim.status,
      orderIntentId: activeClaim.orderIntentId,
      trackedPositionId: activeClaim.trackedPositionId,
    });
  }

  const activePosition = await args.tx.trackedPosition.findFirst({
    where: { tradingAccountId: args.tradingAccountId, securityId: security.id, status: { in: [...ACTIVE_POSITION_STATUSES] } },
    select: { id: true, status: true },
  });
  if (activePosition) {
    throw conflict(activePosition.status === 'closing' ? 'POSITION_CLOSING' : 'ALREADY_IN_POSITION',
      `Entry blocked because ${symbol} already has an active tracked position.`, {
        tradingAccountId: args.tradingAccountId, symbol, trackedPositionId: activePosition.id,
        trackedPositionStatus: activePosition.status, legacyExposureWithoutClaim: true,
      });
  }

  const activeIntent = await args.tx.orderIntent.findFirst({
    where: {
      tradingAccountId: args.tradingAccountId,
      symbol,
      side: 'buy',
      OR: [
        { status: { in: [...UNRESOLVED_ORDER_INTENT_STATUSES] } },
        { status: 'filled', trackedPositionId: null },
      ],
      entryExposureClaim: null,
    },
    orderBy: { createdAt: 'asc' },
    select: { id: true, status: true, clientOrderId: true },
  });
  if (activeIntent) {
    throw conflict('ENTRY_EXPOSURE_UNRESOLVED',
      `Entry blocked because ${symbol} has unresolved pre-claim entry evidence.`, {
        tradingAccountId: args.tradingAccountId, symbol, orderIntentId: activeIntent.id,
        orderIntentStatus: activeIntent.status, legacyExposureWithoutClaim: true,
      });
  }

  const activeBrokerOrder = await args.tx.brokerOrder.findFirst({
    where: {
      tradingAccountId: args.tradingAccountId,
      securityId: security.id,
      side: { equals: 'buy', mode: 'insensitive' },
      status: { in: [...BROKER_ACTIVE_ENTRY_STATUSES] },
      orderIntent: { entryExposureClaim: null },
    },
    orderBy: { createdAt: 'asc' },
    select: { id: true, orderIntentId: true, brokerOrderId: true, status: true },
  });
  if (activeBrokerOrder) {
    throw conflict('ENTRY_EXPOSURE_UNRESOLVED',
      `Entry blocked because ${symbol} has an active pre-claim broker BUY.`, {
        tradingAccountId: args.tradingAccountId, symbol,
        brokerOrderRecordId: activeBrokerOrder.id,
        brokerOrderId: activeBrokerOrder.brokerOrderId,
        brokerOrderStatus: activeBrokerOrder.status,
        orderIntentId: activeBrokerOrder.orderIntentId,
        legacyExposureWithoutClaim: true,
      });
  }

  const intent = await args.createIntent();
  const claim = await args.tx.entryExposureClaim.create({
    data: {
      tradingAccountId: args.tradingAccountId,
      securityId: security.id,
      orderIntentId: intent.id,
      ownerKey: args.ownerKey,
      events: { create: { eventType: 'ACQUIRED', evidenceJson: { orderIntentId: intent.id, symbol } } },
    },
  });
  return { intent, duplicate: false, claimId: claim.id };
}

export async function requireEntryExposureClaim(
  orderIntentId: number,
  db: Db = prisma,
  options: { allowUnresolved?: boolean } = {},
) {
  const claim = await db.entryExposureClaim.findUnique({ where: { orderIntentId } });
  if (!claim || claim.releasedAt) {
    throw conflict('ENTRY_EXPOSURE_UNRESOLVED', 'Executable entry has no active exposure claim.', {
      orderIntentId, claimId: claim?.id ?? null, releasedAt: claim?.releasedAt?.toISOString() ?? null,
    });
  }
  if (claim.status === 'UNRESOLVED' && !options.allowUnresolved) {
    throw conflict('ENTRY_EXPOSURE_UNRESOLVED', 'Entry exposure ownership is unresolved and cannot cross the broker boundary.', {
      orderIntentId, claimId: claim.id, claimStatus: claim.status,
    });
  }
  return claim;
}

export async function requireExecutableEntryExposureClaim(args: {
  orderIntentId: number;
  tradingAccountId: number;
  symbol: string;
  clientOrderId: string;
  db?: Db;
}) {
  const db = args.db ?? prisma;
  const claim = await requireEntryExposureClaim(args.orderIntentId, db);
  const intent = await db.orderIntent.findUnique({
    where: { id: args.orderIntentId },
    include: { tradingAccount: { select: { environment: true } } },
  });
  const security = await db.security.findUnique({
    where: { symbol: args.symbol.trim().toUpperCase() }, select: { id: true },
  });
  const mismatches = {
    intentMissing: !intent,
    account: intent?.tradingAccountId !== args.tradingAccountId || claim.tradingAccountId !== args.tradingAccountId,
    security: !security || claim.securityId !== security.id,
    symbol: intent?.symbol.trim().toUpperCase() !== args.symbol.trim().toUpperCase(),
    side: intent?.side.trim().toLowerCase() !== 'buy',
    clientOrderId: intent?.clientOrderId !== args.clientOrderId,
    intentStatus: intent?.status !== 'submitting',
    claimStatus: claim.status !== 'ENTRY_SUBMITTING',
    environment: intent?.tradingAccount?.environment !== 'PAPER' && intent?.tradingAccount?.environment !== 'LIVE',
  };
  if (Object.values(mismatches).some(Boolean)) {
    throw conflict('ENTRY_EXPOSURE_IDENTITY_MISMATCH', 'Entry broker-boundary identity does not match its active claim.', {
      orderIntentId: args.orderIntentId, claimId: claim.id, mismatches,
      expectedTradingAccountId: args.tradingAccountId,
      expectedSymbol: args.symbol.trim().toUpperCase(), expectedClientOrderId: args.clientOrderId,
    });
  }
  return { claim, intent: intent! };
}

export async function transitionEntryExposureClaim(args: {
  orderIntentId: number;
  status: string;
  eventType: string;
  evidence?: Prisma.InputJsonValue;
  db?: Db;
  /** Legacy broker observers can arrive after a position already proved the fill. */
  ignoreAlreadyAttached?: true;
}) {
  const db = args.db ?? prisma;
  const claim = await requireEntryExposureClaim(args.orderIntentId, db, { allowUnresolved: true });
  const isAheadOfBrokerObservation = (row: typeof claim) =>
    args.ignoreAlreadyAttached && row.trackedPositionId !== null &&
    ['POSITION_OPEN', 'POSITION_CLOSING'].includes(row.status) &&
    ['BROKER_ORDER_ACTIVE', 'PARTIALLY_FILLED', 'FILLED_AWAITING_POSITION'].includes(args.status);
  if (isAheadOfBrokerObservation(claim)) return claim;
  if (!isEntryExposureClaimStatus(args.status)) {
    throw conflict('INVALID_ENTRY_EXPOSURE_TRANSITION', 'Unknown entry exposure claim status.', {
      claimId: claim.id, currentStatus: claim.status, requestedStatus: args.status,
    });
  }
  if (claim.status === args.status) {
    const evidence = args.evidence ?? {};
    const prior = await db.entryExposureClaimEvent.findFirst({
      where: { claimId: claim.id, eventType: args.eventType },
      orderBy: { createdAt: 'desc' }, select: { evidenceJson: true },
    });
    if (prior && sameEvidence(prior.evidenceJson, evidence)) return claim;
    return db.entryExposureClaim.update({
      where: { id: claim.id },
      data: { events: { create: { eventType: args.eventType, evidenceJson: evidence } } },
    });
  }
  if (!canTransitionEntryExposureClaim(claim.status, args.status)) {
    throw conflict('INVALID_ENTRY_EXPOSURE_TRANSITION', 'Entry exposure claim transition is not permitted.', {
      claimId: claim.id, currentStatus: claim.status, requestedStatus: args.status,
      recoveryRequired: claim.status === 'UNRESOLVED',
    });
  }
  const changed = await db.entryExposureClaim.updateMany({
    where: { id: claim.id, status: claim.status, releasedAt: null },
    data: { status: args.status },
  });
  if (changed.count !== 1) {
    const current = await db.entryExposureClaim.findUnique({ where: { id: claim.id } });
    if (!current || current.releasedAt || current.status === 'UNRESOLVED' || isAheadOfBrokerObservation(current)) return current;
    throw conflict('ENTRY_EXPOSURE_STALE_TRANSITION', 'Entry exposure changed before this observation could be applied.', {
      claimId: claim.id, observedStatus: claim.status, currentStatus: current.status, requestedStatus: args.status,
    });
  }
  await db.entryExposureClaimEvent.create({
    data: { claimId: claim.id, eventType: args.eventType, evidenceJson: args.evidence ?? {} },
  });
  return db.entryExposureClaim.findUnique({ where: { id: claim.id } });
}

export async function recordMissingLocalBrokerOrderDiagnostic(args: {
  orderIntentId: number;
  clientOrderId: string | null;
  intentStatus: string;
  db?: Db;
}) {
  const db = args.db ?? prisma;
  const claim = await db.entryExposureClaim.findUnique({ where: { orderIntentId: args.orderIntentId } });
  if (!claim || claim.releasedAt) return claim;
  return appendClaimDiagnostic(claim.id, 'SUBMITTED_ORDER_LOCAL_BROKER_ORDER_MISSING', {
    orderIntentId: args.orderIntentId,
    clientOrderId: args.clientOrderId,
    intentStatus: args.intentStatus,
    reconciliationRequired: true,
    executionAuthority: 'NONE',
  }, db);
}

/**
 * The shared never-submitted release. Every caller (admission, worker, stale recovery, terminal
 * sweep, deactivation and disarm) goes through it, so the account/Security exclusivity invariant and
 * the delivery-evidence invariant live here: the decision and its compare-and-set run under the
 * entry-exposure advisory lock, and an ENTRY_SUBMITTING claim is released only with recorded
 * structured not-sent evidence (never because a dispatch record is missing).
 */
export async function releaseUnsubmittedEntryExposureClaim(args: {
  orderIntentId: number;
  reason: string;
  db?: Db;
}) {
  const db = args.db ?? prisma;
  if ('$transaction' in db) {
    return db.$transaction((tx) => releaseUnsubmittedEntryExposureClaimLocked({ ...args, db: tx }));
  }
  return releaseUnsubmittedEntryExposureClaimLocked({ ...args, db });
}

async function releaseUnsubmittedEntryExposureClaimLocked(args: { orderIntentId: number; reason: string; db: Db }) {
  const db = args.db;
  if (!await lockEntryExposureForIntent(db, args.orderIntentId)) return null;
  const claim = await db.entryExposureClaim.findUnique({
    where: { orderIntentId: args.orderIntentId },
    include: { orderIntent: { select: { blockReason: true } } },
  });
  if (!claim || claim.releasedAt) return claim;
  if (!['ENTRY_PENDING', 'ENTRY_SUBMITTING', 'ADMISSION_BLOCKED'].includes(claim.status)) {
    throw conflict('ENTRY_EXPOSURE_UNRESOLVED', 'A broker-exposed claim cannot be released by the admission path.', {
      orderIntentId: args.orderIntentId, claimId: claim.id, claimStatus: claim.status,
    });
  }
  const [brokerOrders, brokerActivities, brokerDispatchEvidence, dispatchConsumptions, unenforcedDispatches, liveArmingConsumptions, position, deliveryEvents] = await Promise.all([
    db.brokerOrder.count({ where: { orderIntentId: args.orderIntentId } }),
    db.brokerActivity.count({ where: { orderIntentId: args.orderIntentId } }),
    db.orderIntentBrokerOpportunityEvent.count({
      where: {
        orderIntentId: args.orderIntentId,
        eventType: { in: ['ADAPTER_DISPATCH_REACHED', 'BROKER_RESPONSE_CONFIRMED', 'BROKER_REJECTED', 'DELIVERY_UNCERTAIN', 'RECOVERY_FOUND'] },
      },
    }),
    // A consumed broker-time authorization or a final un-enforced dispatch authorization means the
    // adapter may have been invoked. Such a claim is released only by evidence-based recovery
    // (entry-dispatch-recovery.service), never as unsubmitted.
    db.marketPolicyBrokerDispatchConsumption.count({ where: { orderIntentId: args.orderIntentId } }),
    db.marketPolicyBrokerUnenforcedDispatch.count({ where: { orderIntentId: args.orderIntentId } }),
    // A consumed one-shot LIVE arming means the adapter passed its last gate before fetch.
    db.liveEntryArmingTermination.count({ where: { orderIntentId: args.orderIntentId, type: 'CONSUMED' } }),
    claim.trackedPositionId
      ? db.trackedPosition.findUnique({ where: { id: claim.trackedPositionId }, select: { status: true } })
      : null,
    loadDeliveryEvidenceEvents(claim.id, db),
  ]);
  const summary = summarizeDeliveryEvidence(deliveryEvents);
  const evidence = evaluateNeverSubmittedRelease({ claimStatus: claim.status, summary, blockReason: claim.orderIntent?.blockReason });
  if (brokerOrders > 0 || brokerActivities > 0 || brokerDispatchEvidence > 0 || dispatchConsumptions > 0 || unenforcedDispatches > 0 || liveArmingConsumptions > 0 || !evidence.proven || (position && position.status !== 'closed')) {
    throw conflict('ENTRY_EXPOSURE_UNRESOLVED', 'Claim has broker, position or uncertain delivery evidence, or lacks recorded not-sent evidence, and cannot be released as unsubmitted.', {
      orderIntentId: args.orderIntentId, claimId: claim.id, claimStatus: claim.status, brokerOrders, brokerActivities, brokerDispatchEvidence, dispatchConsumptions, unenforcedDispatches,
      liveArmingConsumptions, trackedPositionStatus: position?.status ?? null,
      blockReasonClassification: blockReasonDeliveryClassification(claim.orderIntent?.blockReason),
      recordedClassifications: summary.outcomes.map((outcome) => outcome.classification),
      notSentEvidenceBlocker: evidence.blocker,
    });
  }
  const now = new Date();
  const released = await db.entryExposureClaim.updateMany({
    where: { id: claim.id, status: claim.status, releasedAt: null },
    data: { status: 'RELEASED', releasedAt: now, releaseReason: args.reason },
  });
  if (released.count !== 1) return db.entryExposureClaim.findUnique({ where: { id: claim.id } });
  await db.entryExposureClaimEvent.create({
    data: { claimId: claim.id, eventType: 'RELEASED_NO_BROKER_EXPOSURE', evidenceJson: { reason: args.reason, notSentBasis: evidence.basis } },
  });
  return db.entryExposureClaim.findUnique({ where: { id: claim.id } });
}

/** Acquire before changing the intent when cleanup and release share a transaction. */
export async function lockEntryExposureForIntent(db: Prisma.TransactionClient, orderIntentId: number) {
  const identity = await db.entryExposureClaim.findUnique({
    where: { orderIntentId }, select: { tradingAccountId: true, securityId: true },
  });
  if (!identity) return false;
  await db.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`entry-exposure:${identity.tradingAccountId}:${identity.securityId}`}, 0))::text`;
  return true;
}

/** Whether a never-submitted release call actually committed the release it asked for. */
export function releasedByThisCall(claim: { releasedAt: Date | null; releaseReason: string | null } | null | undefined, reason: string) {
  return Boolean(claim?.releasedAt) && claim?.releaseReason === reason;
}

// Position writers enter before taking position or intent row locks. Acquire
// the catalog FK locks up front, in the same relative order as dispatch.
export async function lockPositionExposure(
  tx: Prisma.TransactionClient,
  args: { tradingAccountId: number; securityId: number; symbol: string;
    subscriptionId?: number; tradingAccountSubscriptionId?: number },
) {
  const account = await tx.$queryRaw<Array<{ id: number }>>`SELECT id FROM "TradingAccount" WHERE id = ${args.tradingAccountId} FOR KEY SHARE`;
  if (!account.length) throw new Error('Position trading account no longer exists.');
  if (args.tradingAccountSubscriptionId !== undefined) {
    await tx.$queryRaw`SELECT id FROM "TradingAccountSubscription" WHERE id = ${args.tradingAccountSubscriptionId} FOR KEY SHARE`;
  }
  if (args.subscriptionId !== undefined) {
    await tx.$queryRaw`SELECT id FROM "Subscription" WHERE id = ${args.subscriptionId} FOR KEY SHARE`;
  }
  const security = await tx.$queryRaw<Array<{ id: number }>>`
    SELECT id FROM "Security" WHERE id = ${args.securityId} AND symbol = ${args.symbol} FOR KEY SHARE`;
  if (!security.length) throw new Error('Position security identity changed.');
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`entry-exposure:${args.tradingAccountId}:${args.securityId}`}, 0))::text`;
}

/** Caller already holds the position exposure lock. */
export async function attachEntryExposureClaimToPosition(args: {
  tx: Prisma.TransactionClient;
  tradingAccountId: number;
  securityId: number;
  trackedPositionId: number;
  symbol: string;
  expectedOrderIntentId?: number | null | undefined;
  /** Exact persisted BUY fill evidence validated under the intent lock by the ownership linker. */
  verifiedBrokerOrderId?: number | undefined;
}) {
  const position = await args.tx.trackedPosition.findFirst({
    where: {
      id: args.trackedPositionId, tradingAccountId: args.tradingAccountId,
      securityId: args.securityId, symbol: args.symbol, status: { in: [...ACTIVE_POSITION_STATUSES] },
    },
    select: { id: true },
  });
  if (!position) throw new Error('Active position does not match the exposure identity.');
  let active = await args.tx.entryExposureClaim.findFirst({
    where: { tradingAccountId: args.tradingAccountId, securityId: args.securityId, releasedAt: null },
  });
  if (active) {
    let hasVerifiedOrigin = false;
    const conflictsWithOrigin = args.expectedOrderIntentId != null && active.orderIntentId !== null &&
      active.orderIntentId !== args.expectedOrderIntentId;
    if (active.orderIntentId != null) {
      await args.tx.$queryRaw`SELECT id FROM "OrderIntent" WHERE id = ${active.orderIntentId} FOR NO KEY UPDATE`;
      const intent = await args.tx.orderIntent.findUnique({
        where: { id: active.orderIntentId },
        select: {
          tradingAccountId: true, symbol: true, side: true, trackedPositionId: true,
          externalSignalAccountCycleId: true, subscription: { select: { securityId: true } },
        },
      });
      // Marked intents belong to their fenced lifecycle. Position observation
      // cannot advance that lifecycle or append events to its claim.
      if (!intent || intent.externalSignalAccountCycleId !== null) return active;
      if (intent.tradingAccountId !== args.tradingAccountId || intent.symbol !== args.symbol || intent.side !== 'buy' ||
        (intent.subscription && intent.subscription.securityId !== args.securityId)) return active;
      hasVerifiedOrigin = intent.trackedPositionId === args.trackedPositionId ||
        (intent.trackedPositionId === null && args.expectedOrderIntentId === active.orderIntentId &&
          args.verifiedBrokerOrderId !== undefined);
    }
    await args.tx.$queryRaw`SELECT id FROM "EntryExposureClaim" WHERE id = ${active.id} FOR UPDATE`;
    const current = await args.tx.entryExposureClaim.findUnique({ where: { id: active.id } });
    if (!current || current.releasedAt ||
      current.trackedPositionId !== active.trackedPositionId) return current;
    active = current;
    if (conflictsWithOrigin) {
      return markClaimUnresolved(active.id, 'POSITION_ATTACHMENT_ORDER_INTENT_CONFLICT', {
        claimedOrderIntentId: active.orderIntentId,
        observedOrderIntentId: args.expectedOrderIntentId ?? null,
        observedTrackedPositionId: args.trackedPositionId,
        tradingAccountId: args.tradingAccountId, securityId: args.securityId, symbol: args.symbol,
      }, args.tx);
    }
    if (active.trackedPositionId === null && !hasVerifiedOrigin) {
      // Observed exposure must prevent an unverified, still-dispatchable entry
      // from progressing. Filled orders can await later exact attribution.
      if (['ENTRY_PENDING', 'ENTRY_SUBMITTING', 'ADMISSION_BLOCKED'].includes(active.status)) {
        return markClaimUnresolved(active.id, 'POSITION_ATTACHMENT_ORIGIN_UNVERIFIED', {
          trackedPositionId: args.trackedPositionId, orderIntentId: active.orderIntentId,
        }, args.tx);
      }
      return active;
    }
    if (active.status === 'UNRESOLVED') {
      if (active.trackedPositionId === null || active.trackedPositionId === args.trackedPositionId) {
        return active;
      }
      const evidence = {
        claimedTrackedPositionId: active.trackedPositionId,
        observedTrackedPositionId: args.trackedPositionId,
        tradingAccountId: args.tradingAccountId,
        securityId: args.securityId,
        symbol: args.symbol,
      };
      const prior = await args.tx.entryExposureClaimEvent.findFirst({
        where: { claimId: active.id, eventType: 'POSITION_ATTACHMENT_CONFLICT' },
        orderBy: { createdAt: 'desc' }, select: { evidenceJson: true },
      });
      if (!prior || !sameEvidence(prior.evidenceJson, evidence)) {
        return args.tx.entryExposureClaim.update({
          where: { id: active.id },
          data: { lastDiagnosedAt: new Date(), events: { create: { eventType: 'POSITION_ATTACHMENT_CONFLICT', evidenceJson: evidence } } },
        });
      }
      return active;
    }
    if (active.trackedPositionId === args.trackedPositionId && active.status === 'POSITION_OPEN') {
      return active;
    }
    if (active.trackedPositionId !== null && active.trackedPositionId !== args.trackedPositionId) {
      return args.tx.entryExposureClaim.update({
        where: { id: active.id },
        data: {
          status: 'UNRESOLVED', lastDiagnosedAt: new Date(),
          events: { create: {
            eventType: 'POSITION_ATTACHMENT_CONFLICT',
            evidenceJson: {
              claimedTrackedPositionId: active.trackedPositionId,
              observedTrackedPositionId: args.trackedPositionId,
              tradingAccountId: args.tradingAccountId,
              securityId: args.securityId,
              symbol: args.symbol,
            },
          } },
        },
      });
    }
    if (!hasVerifiedOrigin) return active;
    if (active.status === 'ENTRY_SUBMITTING' && args.verifiedBrokerOrderId !== undefined &&
      active.orderIntentId !== null) {
      // The persisted fill already proves broker acceptance, even if the worker
      // has yet to record it. Use the normal transition before attaching.
      const accepted = await transitionEntryExposureClaim({
        orderIntentId: active.orderIntentId, status: 'BROKER_ORDER_ACTIVE',
        eventType: 'BROKER_ORDER_STATUS_OBSERVED',
        evidence: { brokerOrderRecordId: args.verifiedBrokerOrderId, source: 'position_sync_verified_fill' },
        db: args.tx,
      });
      if (!accepted) return active;
      active = accepted;
    }
    if (!canTransitionEntryExposureClaim(active.status, 'POSITION_OPEN')) {
      return markClaimUnresolved(active.id, 'POSITION_ATTACHMENT_INVALID_CLAIM_STATE', {
        trackedPositionId: args.trackedPositionId, claimStatus: active.status,
      }, args.tx);
    }
    const attached = await args.tx.entryExposureClaim.updateMany({
      where: { id: active.id, status: active.status, trackedPositionId: active.trackedPositionId, releasedAt: null },
      data: {
        trackedPositionId: args.trackedPositionId, status: 'POSITION_OPEN',
      },
    });
    if (attached.count !== 1) {
      throw conflict('ENTRY_EXPOSURE_STALE_TRANSITION', 'Entry exposure changed before position attachment completed.', {
        claimId: active.id, observedStatus: active.status, observedTrackedPositionId: active.trackedPositionId,
      });
    }
    await args.tx.entryExposureClaimEvent.create({
      data: { claimId: active.id, eventType: 'POSITION_ATTACHED', evidenceJson: { trackedPositionId: args.trackedPositionId } },
    });
    return args.tx.entryExposureClaim.findUnique({ where: { id: active.id } });
  }
  return args.tx.entryExposureClaim.create({
    data: {
      tradingAccountId: args.tradingAccountId, securityId: args.securityId,
      trackedPositionId: args.trackedPositionId,
      ownerKey: `broker-position:${args.tradingAccountId}:${args.trackedPositionId}`,
      status: 'UNRESOLVED', lastDiagnosedAt: new Date(),
      events: { create: { eventType: 'OBSERVED_UNATTRIBUTED_BROKER_POSITION', evidenceJson: { trackedPositionId: args.trackedPositionId, symbol: args.symbol } } },
    },
  });
}

export async function releaseConfirmedTerminalEntryClaim(args: {
  orderIntentId: number;
  brokerStatus: string;
  allowUnresolved?: boolean;
  db?: Db;
}) {
  const db = args.db ?? prisma;
  const normalized = args.brokerStatus.toLowerCase() === 'cancelled' ? 'canceled' : args.brokerStatus.toLowerCase();
  if (!isTerminalBrokerOrderStatus(normalized)) return null;
  const claim = await db.entryExposureClaim.findUnique({
    where: { orderIntentId: args.orderIntentId },
    include: {
      security: { select: { symbol: true } },
      orderIntent: { select: { clientOrderId: true, blockReason: true } },
      trackedPosition: { select: { status: true } },
    },
  });
  if (!claim || claim.releasedAt) return claim;
  if (claim.status === 'UNRESOLVED' && !args.allowUnresolved) return claim;
  if (normalized === 'filled' && !claim.trackedPositionId && !args.allowUnresolved) {
    if (claim.status === 'UNRESOLVED') return claim;
    return transitionEntryExposureClaim({
      orderIntentId: args.orderIntentId,
      status: 'FILLED_AWAITING_POSITION',
      eventType: 'BROKER_ORDER_FILLED_AWAITING_POSITION',
      evidence: { brokerStatus: normalized },
      db,
    });
  }
  if (claim.trackedPosition?.status === 'open' || claim.trackedPosition?.status === 'closing') {
    return claim;
  }
  const localOrder = await db.brokerOrder.findFirst({
    where: { orderIntentId: args.orderIntentId }, orderBy: { createdAt: 'desc' },
  });
  let brokerOrder;
  let brokerPosition;
  let openOrders;
  const orderChain: AlpacaOrder[] = [];
  try {
    brokerOrder = localOrder
      ? await getAlpacaOrderById(claim.tradingAccountId, localOrder.brokerOrderId, 'reconciliation_check')
      : claim.orderIntent?.clientOrderId
        ? await getAlpacaOrderByClientOrderId(claim.tradingAccountId, claim.orderIntent.clientOrderId, 'pending_order_idempotency_check')
        : null;
    if (brokerOrder) {
      orderChain.push(brokerOrder);
      for (let depth = 0; brokerOrder.replaced_by && depth < 10; depth += 1) {
        const replacement = await getAlpacaOrderById(claim.tradingAccountId, brokerOrder.replaced_by, 'reconciliation_check');
        if (!replacement || orderChain.some((order) => order.id === replacement.id)) {
          throw new Error('Replacement order chain is incomplete or cyclic.');
        }
        orderChain.push(replacement);
        brokerOrder = replacement;
      }
      if (brokerOrder.replaced_by) throw new Error('Replacement order chain exceeded its bounded depth.');
    }
    [brokerPosition, openOrders] = await Promise.all([
      getAlpacaPositionBySymbol(claim.tradingAccountId, claim.security.symbol, 'reconciliation_check'),
      getCompleteOpenAlpacaBuyOrdersForSymbol(claim.tradingAccountId, claim.security.symbol, 'reconciliation_check'),
    ]);
  } catch (error) {
    await appendClaimDiagnostic(claim.id, 'AUTHORITATIVE_RELEASE_RETRYABLE', {
      brokerStatus: normalized,
      error: error instanceof Error ? error.message : 'Broker evidence acquisition failed.',
    }, db);
    return null;
  }
  const identityConflict = orderChain.some((order) =>
    order.symbol.trim().toUpperCase() !== claim.security.symbol.trim().toUpperCase() ||
    order.side.toLowerCase() !== 'buy');
  if (identityConflict) {
    await markClaimUnresolved(claim.id, 'AUTHORITATIVE_RELEASE_IDENTITY_CONFLICT', {
      orderIds: orderChain.map((order) => order.id), symbol: claim.security.symbol,
    }, db);
    return null;
  }
  const finalStatus = brokerOrder?.status.trim().toLowerCase();
  const conclusivelyNonExecutable = finalStatus != null && ['filled', 'canceled', 'cancelled', 'expired', 'rejected'].includes(finalStatus);
  if (!brokerOrder || !conclusivelyNonExecutable || brokerPosition || openOrders.length > 0) {
    await appendClaimDiagnostic(claim.id, 'AUTHORITATIVE_RELEASE_BLOCKED', {
      observedBrokerOrderStatus: finalStatus ?? null,
      brokerPositionQuantity: brokerPosition?.qty ?? null,
      executableBrokerBuyOrderIds: openOrders.map((order) => order.id),
    }, db);
    return null;
  }
  const brokerFilled = orderChain.reduce((sum, order) => sum + Number(order.filled_qty ?? 0), 0);
  const activities = await db.brokerActivity.findMany({
    where: { orderIntentId: args.orderIntentId, activityType: 'FILL', side: 'buy' },
    select: { qty: true },
  });
  const locallyAccounted = activities.reduce((sum, activity) => sum + Number(activity.qty ?? 0), 0);
  if (!Number.isFinite(brokerFilled) || brokerFilled < 0 || locallyAccounted + 1e-9 < brokerFilled) {
    await appendClaimDiagnostic(claim.id, 'AUTHORITATIVE_RELEASE_FILLS_INCOMPLETE', {
      brokerOrderId: brokerOrder.id, brokerOrderStatus: brokerOrder.status,
      brokerFilledQuantity: brokerOrder.filled_qty ?? null, locallyAccountedQuantity: locallyAccounted,
    }, db);
    return null;
  }
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`entry-exposure:${claim.tradingAccountId}:${claim.securityId}`}, 0))::text`;
    const current = await tx.entryExposureClaim.findUnique({ where: { id: claim.id } });
    if (!current || current.releasedAt) return current;
    const [activePosition, nonterminalOrder, currentActivities] = await Promise.all([
      tx.trackedPosition.count({ where: { tradingAccountId: claim.tradingAccountId, securityId: claim.securityId, status: { in: [...ACTIVE_POSITION_STATUSES] } } }),
      tx.brokerOrder.count({ where: {
        tradingAccountId: claim.tradingAccountId,
        securityId: claim.securityId,
        side: { equals: 'buy', mode: 'insensitive' },
        brokerOrderId: { notIn: orderChain.map((order) => order.id) },
        status: { notIn: ['filled', 'canceled', 'cancelled', 'expired', 'rejected'] },
      } }),
      tx.brokerActivity.findMany({ where: { orderIntentId: args.orderIntentId, activityType: 'FILL', side: 'buy' }, select: { qty: true } }),
    ]);
    const currentAccounted = currentActivities.reduce((sum, activity) => sum + Number(activity.qty ?? 0), 0);
    if (activePosition || nonterminalOrder || currentAccounted + 1e-9 < brokerFilled) {
      await appendClaimDiagnostic(claim.id, 'AUTHORITATIVE_RELEASE_REVALIDATION_BLOCKED', { activePosition, nonterminalOrder, currentAccounted, brokerFilled }, tx);
      return null;
    }
    const now = new Date();
    const released = await tx.entryExposureClaim.updateMany({
      where: { id: claim.id, status: current.status, releasedAt: null },
      data: {
        status: 'RELEASED', releasedAt: now, releaseReason: `BROKER_${String(brokerOrder.status).toUpperCase()}_NO_EXPOSURE`,
      },
    });
    if (released.count !== 1) return tx.entryExposureClaim.findUnique({ where: { id: claim.id } });
    await tx.entryExposureClaimEvent.create({ data: { claimId: claim.id, eventType: 'RELEASED_AUTHORITATIVE_NO_EXPOSURE', evidenceJson: {
      brokerOrderIds: orderChain.map((order) => order.id), brokerOrderStatus: brokerOrder.status,
      brokerFilledQuantity: brokerFilled, locallyAccountedQuantity: locallyAccounted,
      brokerPosition: null, executableBrokerBuyOrders: [],
    } } });
    return tx.entryExposureClaim.findUnique({ where: { id: claim.id } });
  });
}

/** Appends a diagnostic only when its evidence changed, and always marks the claim as diagnosed. */
export async function appendEntryExposureClaimDiagnostic(claimId: number, eventType: string, evidence: Prisma.InputJsonValue, db: Db = prisma) {
  return appendClaimDiagnostic(claimId, eventType, evidence, db);
}

async function appendClaimDiagnostic(claimId: number, eventType: string, evidence: Prisma.InputJsonValue, db: Db) {
  const current = await db.entryExposureClaim.findUnique({ where: { id: claimId } });
  if (!current || current.releasedAt) return current;
  // A recovery-attempt result is compared with the newest attempt result of any type, so a repeated
  // result separated by a different one is recorded again; other diagnostics dedupe per type.
  const attemptResult = (RECOVERY_ATTEMPT_RESULT_EVENT_TYPES as readonly string[]).includes(eventType);
  const duplicate = await db.entryExposureClaimEvent.findFirst({
    where: { claimId, eventType: attemptResult ? { in: [...RECOVERY_ATTEMPT_RESULT_EVENT_TYPES] } : eventType },
    orderBy: { id: 'desc' }, select: { eventType: true, evidenceJson: true },
  });
  if (!duplicate || duplicate.eventType !== eventType || !sameEvidence(duplicate.evidenceJson, evidence)) {
    await db.entryExposureClaimEvent.create({ data: { claimId, eventType, evidenceJson: evidence } });
  }
  await db.entryExposureClaim.updateMany({
    where: { id: claimId, status: current.status, releasedAt: null },
    data: { lastDiagnosedAt: new Date() },
  });
  return current;
}

async function markClaimUnresolved(
  claimId: number,
  eventType: string,
  evidence: Prisma.InputJsonValue,
  db: Db,
) {
  const current = await db.entryExposureClaim.findUnique({ where: { id: claimId } });
  if (!current || current.releasedAt) return current;
  const duplicate = await db.entryExposureClaimEvent.findFirst({
    where: { claimId, eventType }, orderBy: { createdAt: 'desc' }, select: { evidenceJson: true },
  });
  const changed = await db.entryExposureClaim.updateMany({
    where: { id: claimId, status: current.status, releasedAt: null },
    data: { status: 'UNRESOLVED', lastDiagnosedAt: new Date() },
  });
  if (changed.count !== 1) return db.entryExposureClaim.findUnique({ where: { id: claimId } });
  if (!duplicate || !sameEvidence(duplicate.evidenceJson, evidence)) {
    await db.entryExposureClaimEvent.create({ data: { claimId, eventType, evidenceJson: evidence } });
  }
  return db.entryExposureClaim.findUnique({ where: { id: claimId } });
}

export async function releaseEntryExposureClaimForClosedPosition(args: {
  trackedPositionId: number;
  db?: Db;
}) {
  const db = args.db ?? prisma;
  const claim = await db.entryExposureClaim.findUnique({ where: { trackedPositionId: args.trackedPositionId } });
  if (!claim || claim.releasedAt) return claim;
  const position = await db.trackedPosition.findUnique({ where: { id: args.trackedPositionId }, select: { status: true } });
  if (position?.status !== 'closed') {
    throw conflict('ENTRY_EXPOSURE_UNRESOLVED', 'Position claim cannot be released before confirmed closure.', {
      trackedPositionId: args.trackedPositionId, claimId: claim.id, positionStatus: position?.status ?? null,
    });
  }
  if (!claim.orderIntentId) {
    await markClaimUnresolved(claim.id, 'CLOSED_POSITION_REQUIRES_OPERATOR_REVIEW', {
      trackedPositionId: args.trackedPositionId,
      reason: 'No originating entry intent is available for exact broker-order verification.',
    }, db);
    return null;
  }
  return releaseConfirmedTerminalEntryClaim({
    orderIntentId: claim.orderIntentId,
    brokerStatus: 'filled',
    db,
  });
}
