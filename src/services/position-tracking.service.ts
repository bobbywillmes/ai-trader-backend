import { OperationalAttentionResolutionPolicy, SystemEventSeverity, type ExitManagementMode, type Prisma } from "@prisma/client";
import { logger } from "../config/logger.js";
import { env } from "../config/env.js";

import { prisma } from "../db/prisma.js";
import { AlpacaRateLimitDeferredError } from "../errors/alpaca-rate-limit-deferred-error.js";
import { getNormalizedPositions } from "./positions.service.js";
import { createSystemEvent } from "./system-event.service.js";
import { recordAccountSnapshot } from "./account-snapshot.service.js";
import {
  attributeCloseFillsForTrackedPosition,
  syncBrokerActivitiesForAccountUnlocked,
} from "./broker-activity.service.js";
import {
  ensurePositionExitState,
  markPositionExitStateClosed,
  resetPositionExitStateForOpenPosition,
} from "./position-exit-state.service.js";
import { captureTrackedPositionConfigSnapshot } from "./trade-cycle-config-snapshot.service.js";
import {
  linkLocalEntryOwnership,
  linkLocalEntryOwnershipInTransaction,
  resolveTrackedPositionSubscription,
  type SubscriptionResolutionResult,
} from "./tracked-position-subscription-resolution.service.js";
import {
  adaptivePollingCoordinator,
  type AdaptivePollingDecision,
} from "./adaptive-polling.service.js";
import {
  resolveDefaultTradingAccountId,
  TRADING_ACCOUNT_SUMMARY_SELECT,
} from "./trading-account.service.js";
import { runTradingAccountWorkflow } from "./trading-account-workflow-runner.service.js";
import { ACCOUNT_WORKFLOW_LOCK_FAMILIES, withTradingAccountWorkflowLock } from "./trading-account-workflow-lock.service.js";
import { HttpError } from "../errors/http-error.js";
import { enumerateLifecycleAccounts } from "./lifecycle-account-eligibility.service.js";
import { observeUnexpectedShortExposure } from "./unexpected-short-exposure.service.js";
import { reconcileRemainingExposureCloseAfterPositionClosure } from "./remaining-exposure-close.service.js";
import {
  attachEntryExposureClaimToPosition,
  lockPositionExposure,
  releaseEntryExposureClaimForClosedPosition,
} from "./entry-exposure-claim.service.js";
import { openOrObserveOperationalAttention } from './operational-attention.service.js';

export type TrackedPositionSyncResult = {
  polled: boolean;
  skipped: boolean;
  skipReason: "adaptive_poll_not_due" | "rate_limited" | null;
  deferred: boolean;
  backoffUntil?: string | null;
  seen: number;
  created: number;
  updated: number;
  closed: number;
  symbolErrors: Array<{ symbol: string; error: string }>;
  mode?: AdaptivePollingDecision["mode"];
  effectiveIntervalMs?: number | null;
  nextDueAt?: string | null;
};

export function positionAttributionSeverity(args: {
  environment: "PAPER" | "LIVE";
  resolved: boolean;
  expectedCanonical: boolean;
  authoritativeProductionExecutor?: boolean;
}) {
  if (args.resolved && args.expectedCanonical) return SystemEventSeverity.INFO;
  if (args.environment === "PAPER") return SystemEventSeverity.ERROR;
  const authoritative =
    args.authoritativeProductionExecutor ??
    (env.NODE_ENV === "production" &&
      env.LIVE_WRITE_DEPLOYMENT_ROLE === "PRODUCTION_EXECUTOR");
  return authoritative
    ? SystemEventSeverity.CRITICAL
    : SystemEventSeverity.WARNING;
}

function getCloseFillSide(positionSide: string): "buy" | "sell" {
  return positionSide.toLowerCase() === "short" ? "buy" : "sell";
}

function summarizeCloseFills(
  fills: Array<{
    id: number;
    qty: number | null;
    price: number | null;
    orderId: string | null;
    transactionTime: Date | null;
  }>,
) {
  const closeQty = fills.reduce(
    (total, fill) => total + Math.abs(fill.qty ?? 0),
    0,
  );
  const notional = fills.reduce(
    (total, fill) => total + Math.abs(fill.qty ?? 0) * (fill.price ?? 0),
    0,
  );
  const closePrice = closeQty > 0 ? notional / closeQty : null;
  const orderedTimes = fills
    .map((fill) => fill.transactionTime)
    .filter((time): time is Date => time !== null)
    .sort((a, b) => a.getTime() - b.getTime());

  return {
    closeQty: closeQty > 0 ? closeQty : null,
    closePrice,
    firstCloseFillTime: orderedTimes[0]?.toISOString() ?? null,
    lastCloseFillTime: orderedTimes.at(-1)?.toISOString() ?? null,
    brokerActivityIds: fills.map((fill) => fill.id),
    closeOrderIds: Array.from(
      new Set(fills.map((fill) => fill.orderId).filter(Boolean)),
    ),
  };
}

const ACTIVE_POSITION_STATUSES = ["open", "closing"] as const;

async function findActiveTrackedPosition(args: {
  broker: string;
  symbol: string;
  tradingAccountId: number;
}) {
  return prisma.trackedPosition.findFirst({
    where: {
      broker: args.broker,
      symbol: args.symbol,
      tradingAccountId: args.tradingAccountId,
      status: {
        in: [...ACTIVE_POSITION_STATUSES],
      },
    },
    orderBy: {
      openedAt: "desc",
    },
  });
}

async function hasRecentSubscriptionResolutionEvent(args: {
  trackedPositionId: number;
  tradingAccountId: number;
  type: string;
}) {
  const since = new Date(Date.now() - 60 * 60_000);

  const existing = await prisma.systemEvent.findFirst({
    where: {
      type: args.type,
      entityType: "trackedPosition",
      entityId: String(args.trackedPositionId),
      tradingAccountId: args.tradingAccountId,
      createdAt: {
        gte: since,
      },
    },
  });

  return Boolean(existing);
}

async function createSubscriptionResolutionEvent(args: {
  trackedPositionId: number;
  tradingAccountId: number;
  symbol: string;
  result: SubscriptionResolutionResult;
  environment: "PAPER" | "LIVE";
}) {
  const eventType =
    args.result.status === "resolved"
      ? "position.subscription_resolved"
      : args.result.status === "ambiguous"
        ? "position.subscription_resolution_ambiguous"
        : "position.subscription_resolution_unresolved";

  if (
    args.result.status !== "resolved" &&
    (await hasRecentSubscriptionResolutionEvent({
      trackedPositionId: args.trackedPositionId,
      tradingAccountId: args.tradingAccountId,
      type: eventType,
    }))
  ) {
    return;
  }

  await createSystemEvent({
    type: eventType,
    entityType: "trackedPosition",
    entityId: args.trackedPositionId,
    tradingAccountId: args.tradingAccountId,
    severity: positionAttributionSeverity({
      environment: args.environment,
      resolved: args.result.status === "resolved",
      expectedCanonical:
        args.result.status === "resolved" &&
        args.result.source !== "unique_observer_fallback",
    }),
    message:
      args.result.status === "resolved"
        ? `${args.symbol} subscription resolved via ${args.result.source}.`
        : `${args.symbol} subscription resolution ${args.result.status}: ${args.result.reason}.`,
    payloadJson: {
      symbol: args.symbol,
      trackedPositionId: args.trackedPositionId,
      status: args.result.status,
      source: args.result.source,
      subscriptionId: args.result.subscriptionId,
      subscriptionKey: args.result.subscriptionKey,
      tradingAccountSubscriptionId: args.result.tradingAccountSubscriptionId,
      reason: args.result.reason,
      evidence: args.result.evidence,
      environment: args.environment,
      deploymentRole: env.LIVE_WRITE_DEPLOYMENT_ROLE,
      authoritativeProductionExecutor:
        env.NODE_ENV === "production" &&
        env.LIVE_WRITE_DEPLOYMENT_ROLE === "PRODUCTION_EXECUTOR",
    } as Prisma.InputJsonValue,
  });
}

function resolvedLocalOrderIntentId(resolution: SubscriptionResolutionResult): number | undefined {
  if (resolution.source !== "local_order_intent" && resolution.reason !== "persisted_broker_client_order_id") return undefined;
  const evidence = resolution.evidence;
  if (typeof evidence !== "object" || evidence === null || Array.isArray(evidence)) return undefined;
  const id = (evidence as Record<string, unknown>).orderIntentId;
  return typeof id === "number" ? id : undefined;
}

function resolvedPersistedClientOrderId(resolution: SubscriptionResolutionResult): string | undefined {
  if (resolution.source !== "broker_client_order_id" || resolution.reason !== "persisted_broker_client_order_id") return;
  const evidence = resolution.evidence;
  if (typeof evidence !== "object" || evidence === null || Array.isArray(evidence)) return;
  const ids = (evidence as Record<string, unknown>).clientOrderIds;
  if (Array.isArray(ids) && typeof ids[0] === "string" && ids.every((id) => id === ids[0])) return ids[0];
}

async function applySubscriptionResolution(args: {
  trackedPositionId: number;
  tradingAccountId: number;
  broker: string;
  symbol: string;
  side: string;
  openedAt: Date;
  currentSubscriptionId: number | null;
  securityId: number | null;
  configSnapshotJson: Prisma.JsonValue | null;
  initialObservation: boolean;
  initialResolution?: SubscriptionResolutionResult;
  qty: number;
  avgEntryPrice: number;
  environment: "PAPER" | "LIVE";
}) {
  if (args.currentSubscriptionId !== null) {
    await linkLocalEntryOwnership({
      trackedPositionId: args.trackedPositionId,
      tradingAccountId: args.tradingAccountId,
      broker: args.broker,
      symbol: args.symbol,
      side: args.side,
      openedAt: args.openedAt,
      ...(args.securityId !== null && { securityId: args.securityId }),
      expectedSubscriptionId: args.currentSubscriptionId,
    });
    if (args.configSnapshotJson === null) {
      await captureTrackedPositionConfigSnapshot({
        trackedPositionId: args.trackedPositionId,
        source: "position_opened",
        subscriptionResolutionSource: "local_order_intent",
      });
    }

    return null;
  }

  const resolution = args.initialResolution ?? await resolveTrackedPositionSubscription({
    tradingAccountId: args.tradingAccountId,
    broker: args.broker,
    symbol: args.symbol,
    side: args.side,
    openedAt: args.openedAt,
    qty: args.qty,
    avgEntryPrice: args.avgEntryPrice,
    brokerLookupPolicy: args.initialObservation
      ? "ALLOW_EXACT_ORDER_ID_READ"
      : "LOCAL_ONLY",
  });

  if (resolution.status !== "resolved") {
    await createSubscriptionResolutionEvent({
      trackedPositionId: args.trackedPositionId,
      tradingAccountId: args.tradingAccountId,
      symbol: args.symbol,
      result: resolution,
      environment: args.environment,
    });

    return resolution;
  }

  const persistedClientOrderId = resolvedPersistedClientOrderId(resolution);
  if (resolution.source === "local_order_intent" || persistedClientOrderId !== undefined) {
    const expectedOrderIntentId = resolvedLocalOrderIntentId(resolution);
    const linked = (expectedOrderIntentId !== undefined || persistedClientOrderId !== undefined) && await linkLocalEntryOwnership({
      ...(expectedOrderIntentId !== undefined && { expectedOrderIntentId }),
      ...(persistedClientOrderId !== undefined && { persistedClientOrderId }),
      trackedPositionId: args.trackedPositionId,
      tradingAccountId: args.tradingAccountId,
      broker: args.broker,
      symbol: args.symbol,
      side: args.side,
      openedAt: args.openedAt,
      ...(args.securityId !== null && { securityId: args.securityId }),
      expectedSubscriptionId: resolution.subscriptionId,
      expectedTradingAccountSubscriptionId: resolution.tradingAccountSubscriptionId,
    });
    if (!linked) {
      const unresolved: SubscriptionResolutionResult = {
        status: "unresolved", source: "unresolved", subscriptionId: null, subscriptionKey: null,
        tradingAccountSubscriptionId: null, reason: "local_entry_origin_not_verified", evidence: resolution.evidence,
      };
      await createSubscriptionResolutionEvent({ ...args, result: unresolved });
      return unresolved;
    }
  } else {
    await prisma.trackedPosition.update({
      where: { id: args.trackedPositionId },
      data: {
        subscriptionId: resolution.subscriptionId,
        tradingAccountSubscriptionId: resolution.tradingAccountSubscriptionId,
      },
    });
  }

  await captureTrackedPositionConfigSnapshot({
    trackedPositionId: args.trackedPositionId,
    source:
      resolution.source === "local_order_intent"
        ? "position_opened"
        : "subscription_recovered",
    subscriptionResolutionSource: resolution.source,
  });

  await createSubscriptionResolutionEvent({
    trackedPositionId: args.trackedPositionId,
    tradingAccountId: args.tradingAccountId,
    symbol: args.symbol,
    result: resolution,
    environment: args.environment,
  });

  return resolution;
}

/** Internal operation: caller must hold the account lifecycle-mutation barrier. */
export async function syncTrackedPositionsForAccountUnlocked(
  tradingAccountId: number,
  environment: "PAPER" | "LIVE" = "PAPER",
): Promise<TrackedPositionSyncResult> {
  const decision = await adaptivePollingCoordinator.getDecision(
    tradingAccountId,
    "tracked_position_sync",
  );

  if (!decision.due) {
    return {
      polled: false,
      skipped: true,
      skipReason:
        decision.reason === "rate_limit_backoff"
          ? "rate_limited"
          : "adaptive_poll_not_due",
      deferred: false,
      seen: 0,
      created: 0,
      updated: 0,
      closed: 0,
      symbolErrors: [],
      mode: decision.mode,
      effectiveIntervalMs: decision.effectiveIntervalMs,
      nextDueAt: decision.nextDueAt?.toISOString() ?? null,
    };
  }

  let brokerPositions: Awaited<ReturnType<typeof getNormalizedPositions>>;

  try {
    adaptivePollingCoordinator.recordAttempt(
      "tracked_position_sync",
      tradingAccountId,
      new Date(),
    );
    brokerPositions = await getNormalizedPositions(
      tradingAccountId,
      "tracked_position_sync",
    );
  } catch (error) {
    if (error instanceof AlpacaRateLimitDeferredError) {
      adaptivePollingCoordinator.recordRateLimitDeferred(
        "tracked_position_sync",
        tradingAccountId,
        error.backoffUntil,
        new Date(),
      );

      return {
        polled: false,
        skipped: true,
        skipReason: "rate_limited",
        deferred: true,
        backoffUntil: error.backoffUntil?.toISOString() ?? null,
        seen: 0,
        created: 0,
        updated: 0,
        closed: 0,
        symbolErrors: [],
        mode: decision.mode,
        effectiveIntervalMs: decision.effectiveIntervalMs,
        nextDueAt: error.backoffUntil?.toISOString() ?? null,
      };
    }

    adaptivePollingCoordinator.recordFailure(
      "tracked_position_sync",
      tradingAccountId,
      new Date(),
    );
    throw error;
  }

  let createdCount = 0;
  let updatedCount = 0;
  let closedCount = 0;
  const symbolErrors: Array<{ symbol: string; error: string }> = [];

  for (const position of brokerPositions) {
    try {
      if (position.side.toLowerCase() === "short") {
        const existingShort = await findActiveTrackedPosition({
          broker: position.broker,
          symbol: position.symbol,
          tradingAccountId,
        });
        await observeUnexpectedShortExposure({
          tradingAccountId,
          environment,
          symbol: position.symbol,
          brokerQty: position.qty,
          brokerSide: position.side,
          broker: position.broker,
          trackedPositionId: existingShort?.id ?? null,
          source: "POSITION_SYNC",
        });
        continue;
      }
      let existing = await findActiveTrackedPosition({
        broker: position.broker,
        symbol: position.symbol,
        tradingAccountId,
      });

      const security = await prisma.security.findUnique({
        where: { symbol: position.symbol },
      });

      if (!security) {
        throw new Error(`Security not found for symbol: ${position.symbol}`);
      }

      if (!existing) {
        const openedAt = new Date();
        let initialResolution: SubscriptionResolutionResult;
        try {
          initialResolution = await resolveTrackedPositionSubscription({
            tradingAccountId, broker: position.broker, symbol: position.symbol,
            side: position.side, openedAt, qty: position.qty, avgEntryPrice: position.avgEntryPrice,
            brokerLookupPolicy: "ALLOW_EXACT_ORDER_ID_READ",
          });
        } catch {
          // Attribution failure must not hide newly observed broker exposure.
          // Persist safe ownership and let the existing recovery/diagnostic path run.
          initialResolution = { status: "unresolved", source: "unresolved", subscriptionId: null,
            subscriptionKey: null, tradingAccountSubscriptionId: null,
            reason: "origin_resolution_failed_at_position_creation", evidence: {} };
        }
        const persistedClientOrderId = resolvedPersistedClientOrderId(initialResolution);
        const localOrigin = initialResolution.status === "resolved" &&
          (initialResolution.source === "local_order_intent" || persistedClientOrderId !== undefined) ? initialResolution : null;
        const expectedOrderIntentId = resolvedLocalOrderIntentId(initialResolution);
        let positionCreated = false;
        let attachedClaim: { id: number; status: string; trackedPositionId: number | null; orderIntentId: number | null } | null = null;
        const created = await prisma.$transaction(async (tx) => {
          await lockPositionExposure(tx, {
            tradingAccountId, securityId: security.id, symbol: position.symbol,
            ...(localOrigin && {
              subscriptionId: localOrigin.subscriptionId,
              tradingAccountSubscriptionId: localOrigin.tradingAccountSubscriptionId,
            }),
          });
          const rechecked = await tx.trackedPosition.findFirst({
            where: {
              broker: position.broker,
              symbol: position.symbol,
              tradingAccountId,
              status: { in: [...ACTIVE_POSITION_STATUSES] },
            },
            orderBy: { openedAt: "desc" },
          });
          if (rechecked) return rechecked;
          positionCreated = true;
          const createdPosition = await tx.trackedPosition.create({
            data: {
              broker: position.broker,
              symbol: position.symbol,
              side: position.side,
              qty: position.qty,
              avgEntryPrice: position.avgEntryPrice,
              currentPrice: position.currentPrice,
              marketValue: position.marketValue,
              costBasis: position.costBasis,
              unrealizedPnL: position.unrealizedPnL,
              unrealizedPnLPct: position.unrealizedPnLPct,
              status: "open",
              tradingAccountId,
              openedAt,
              lastSyncedAt: new Date(),
              rawPositionJson: position as unknown as Prisma.InputJsonValue,
              securityId: security.id,
            },
          });
          // EXTERNAL_SIGNAL ownership may only be frozen once originating
          // ownership is verified/committed in THIS transaction. A local-order
          // resolution whose final linkage does not commit here must leave the
          // position BACKEND_MANAGED for its lifetime -- later recovery/reconciliation
          // may still attach subscriptionId for reporting, but can never promote
          // exit ownership after this snapshot is written. Unattributed/observer
          // -discovered exposure (unique_observer_fallback, unresolved, ambiguous)
          // never confers external ownership.
          let origin: { id: number; exitManagementMode: ExitManagementMode; strategyId: number } | null = null;
          let provenanceSource: string | null = null;
          let provenanceTradingAccountSubscriptionId: number | null = null;

          if (localOrigin && (expectedOrderIntentId !== undefined || persistedClientOrderId !== undefined)) {
            const linked = await linkLocalEntryOwnershipInTransaction(tx, {
              trackedPositionId: createdPosition.id,
              tradingAccountId,
              broker: position.broker,
              symbol: position.symbol,
              side: position.side,
              openedAt,
              securityId: security.id,
              ...(expectedOrderIntentId !== undefined && { expectedOrderIntentId }),
              ...(persistedClientOrderId !== undefined && { persistedClientOrderId }),
              expectedSubscriptionId: localOrigin.subscriptionId,
              expectedTradingAccountSubscriptionId: localOrigin.tradingAccountSubscriptionId,
            });
            if (linked) {
              origin = await tx.subscription.findUnique({ where: { id: localOrigin.subscriptionId },
                select: { id: true, exitManagementMode: true, strategyId: true } });
              provenanceSource = initialResolution.source;
              provenanceTradingAccountSubscriptionId = initialResolution.tradingAccountSubscriptionId;
            }
          } else if (initialResolution.status === "resolved" && initialResolution.source === "broker_client_order_id") {
            // Deterministic broker-fill-derived attribution is the resolution
            // itself, not a separate linkage step that can fail afterward.
            origin = await tx.subscription.findUnique({ where: { id: initialResolution.subscriptionId },
              select: { id: true, exitManagementMode: true, strategyId: true } });
            provenanceSource = initialResolution.source;
            provenanceTradingAccountSubscriptionId = initialResolution.tradingAccountSubscriptionId;
          }

          attachedClaim = await attachEntryExposureClaimToPosition({
            tx, tradingAccountId, securityId: security.id, trackedPositionId: createdPosition.id,
            symbol: position.symbol, expectedOrderIntentId,
          });

          await tx.positionExitState.create({
            data: {
              trackedPositionId: createdPosition.id,
              exitManagementModeSnapshot: origin?.exitManagementMode ?? "BACKEND_MANAGED",
              ...(origin ? { exitOwnershipProvenance: {
                tradingAccountId, tradingAccountSubscriptionId: provenanceTradingAccountSubscriptionId,
                subscriptionId: origin.id, strategyId: origin.strategyId, securityId: security.id,
                source: provenanceSource,
              } } : {}),
            },
          });

          return origin && localOrigin
            ? { ...createdPosition, subscriptionId: initialResolution.subscriptionId,
                tradingAccountSubscriptionId: provenanceTradingAccountSubscriptionId }
            : createdPosition;
        }, { isolationLevel: "ReadCommitted" });

        existing = created;
        if (positionCreated) {
          createdCount += 1;
          await resetPositionExitStateForOpenPosition(created.id);

          const openingSubscriptionResolution =
            await applySubscriptionResolution({
              trackedPositionId: created.id,
              tradingAccountId,
              broker: created.broker,
              symbol: created.symbol,
              side: created.side,
              openedAt: created.openedAt,
              currentSubscriptionId: created.subscriptionId,
              securityId: created.securityId,
              configSnapshotJson:
                created.configSnapshotJson as Prisma.JsonValue | null,
              initialObservation: true,
              initialResolution,
              qty: created.qty,
              avgEntryPrice: created.avgEntryPrice,
              environment,
            });

          await createSystemEvent({
            type: "position.opened",
            entityType: "trackedPosition",
            entityId: created.id,
            tradingAccountId,
            severity: positionAttributionSeverity({
              environment,
              resolved:
                openingSubscriptionResolution === null ||
                openingSubscriptionResolution.status === "resolved",
              expectedCanonical:
                openingSubscriptionResolution === null ||
                (openingSubscriptionResolution.status === "resolved" &&
                  openingSubscriptionResolution.source !==
                    "unique_observer_fallback"),
            }),
            message: `Position opened: ${created.symbol}`,
            payloadJson: {
              symbol: created.symbol,
              qty: created.qty,
              avgEntryPrice: created.avgEntryPrice,
              subscriptionId:
                openingSubscriptionResolution?.subscriptionId ??
                created.subscriptionId,
              subscriptionResolutionSource:
                openingSubscriptionResolution?.source ?? null,
              subscriptionResolutionStatus:
                openingSubscriptionResolution?.status ?? null,
              environment,
              deploymentRole: env.LIVE_WRITE_DEPLOYMENT_ROLE,
            } as Prisma.InputJsonValue,
          });

          if (attachedClaim && (attachedClaim as { status: string }).status === 'UNRESOLVED') {
            const claim = attachedClaim as { id: number; trackedPositionId: number | null; orderIntentId: number | null };
            await openOrObserveOperationalAttention({
              tradingAccountId,
              code: 'HISTORICAL_ENTRY_LIFECYCLE_INCOMPLETE',
              source: 'RECONCILIATION',
              severity: SystemEventSeverity.CRITICAL,
              title: `${created.symbol} entry ownership conflict`,
              message: 'Broker exposure was tracked, but its durable entry claim could not be safely attached.',
              details: {
                claimId: claim.id,
                claimedTrackedPositionId: claim.trackedPositionId,
                observedTrackedPositionId: created.id,
                orderIntentId: claim.orderIntentId,
                securityId: created.securityId,
                symbol: created.symbol,
              },
              fingerprint: `entry-claim-position-conflict:${claim.id}:${created.id}`,
              materialFingerprint: `entry-claim-position-conflict:${claim.id}:${claim.trackedPositionId}:${created.id}`,
              resolutionPolicy: OperationalAttentionResolutionPolicy.AUTHORITATIVE_ONLY,
              trackedPositionId: created.id,
              orderIntentId: claim.orderIntentId,
              orderIntentIsObservationContext: true,
            }).catch((error) => logger.error({ error, claimId: claim.id, trackedPositionId: created.id }, 'Failed to persist entry-claim conflict attention.'));
          }

          continue;
        }
      }

      if (existing.securityId !== security.id) throw new Error("Tracked position security does not match broker symbol.");

      const updated = await prisma.trackedPosition.update({
        where: { id: existing.id },
        data: {
          side: position.side,
          qty: position.qty,
          avgEntryPrice: position.avgEntryPrice,
          currentPrice: position.currentPrice,
          marketValue: position.marketValue,
          costBasis: position.costBasis,
          unrealizedPnL: position.unrealizedPnL,
          unrealizedPnLPct: position.unrealizedPnLPct,
          status: "open",
          lastSyncedAt: new Date(),
          rawPositionJson: position as unknown as Prisma.InputJsonValue,
        },
      });

      updatedCount += 1;
      await ensurePositionExitState(updated.id);

      await applySubscriptionResolution({
        trackedPositionId: updated.id,
        tradingAccountId: updated.tradingAccountId ?? tradingAccountId,
        broker: updated.broker,
        symbol: updated.symbol,
        side: updated.side,
        openedAt: updated.openedAt,
        currentSubscriptionId: updated.subscriptionId,
        securityId: updated.securityId,
        configSnapshotJson:
          updated.configSnapshotJson as Prisma.JsonValue | null,
        initialObservation: false,
        qty: updated.qty,
        avgEntryPrice: updated.avgEntryPrice,
        environment,
      });
      await prisma.$transaction(async (tx) => {
        await lockPositionExposure(tx, { tradingAccountId, securityId: security.id, symbol: updated.symbol });
        await attachEntryExposureClaimToPosition({
          tx, tradingAccountId, securityId: security.id, trackedPositionId: updated.id, symbol: updated.symbol,
        });
      }, { isolationLevel: "ReadCommitted" });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Unknown position sync error.";
      symbolErrors.push({ symbol: position.symbol, error: message });
      logger.trace(
        {
          workflow: "positions",
          tradingAccountId,
          symbol: position.symbol,
          outcome: "FAILED",
          error: message,
        },
        "Position sync item failure captured for account health.",
      );
    }
  }

  const activeTrackedPositions = await prisma.trackedPosition.findMany({
    where: {
      status: {
        in: [...ACTIVE_POSITION_STATUSES],
      },
      tradingAccountId,
    },
  });

  function positionKey(args: { broker: string; symbol: string }) {
    return `${args.broker}:${args.symbol}`;
  }

  const brokerPositionKeys = new Set(
    brokerPositions.map((position) =>
      positionKey({ broker: position.broker, symbol: position.symbol }),
    ),
  );

  for (const tracked of activeTrackedPositions) {
    if (
      brokerPositionKeys.has(
        positionKey({ broker: tracked.broker, symbol: tracked.symbol }),
      )
    ) {
      continue;
    }

    const closedResult = await prisma.trackedPosition.updateMany({
      where: {
        id: tracked.id,
        status: {
          in: [...ACTIVE_POSITION_STATUSES],
        },
      },
      data: {
        status: "closed",
        closedAt: new Date(),
        lastSyncedAt: new Date(),
      },
    });

    if (closedResult.count !== 1) {
      logger.trace(
        { trackedPositionId: tracked.id },
        "Tracked position was already closed by another sync.",
      );
      continue;
    }

    closedCount += 1;

    const closed = await prisma.trackedPosition.findUnique({
      where: { id: tracked.id },
    });

    if (!closed) {
      continue;
    }

    await syncBrokerActivitiesForAccountUnlocked(tradingAccountId, {
      activityType: "FILL",
      pageSize: 100,
      maxPages: 2,
    });

    const closeSide = getCloseFillSide(tracked.side);

    const closeFillAttribution = await attributeCloseFillsForTrackedPosition({
      trackedPositionId: closed.id,
      tradingAccountId,
      broker: closed.broker,
      symbol: closed.symbol,
      closeSide,
      openedAt: closed.openedAt,
      qty: closed.qty,
    });
    const closeFillSummary = summarizeCloseFills(
      closeFillAttribution.activities,
    );

    if (closeFillAttribution.status === "ambiguous") {
      await createSystemEvent({
        type: "position.close_fill_attribution_ambiguous",
        entityType: "trackedPosition",
        entityId: closed.id,
        tradingAccountId: closed.tradingAccountId,
        severity: SystemEventSeverity.ERROR,
        message: `${closed.symbol} close-fill attribution is ambiguous.`,
        payloadJson: {
          symbol: closed.symbol,
          trackedPositionId: closed.id,
          closeSide,
          reason: closeFillAttribution.reason ?? null,
          candidateBrokerActivityIds: closeFillAttribution.activities.map(
            (activity) => activity.id,
          ),
        } as Prisma.InputJsonValue,
      });
    }

    await createSystemEvent({
      type: "position.closed",
      entityType: "trackedPosition",
      entityId: closed.id,
      tradingAccountId: closed.tradingAccountId,
      severity: SystemEventSeverity.INFO,
      payloadJson: {
        symbol: closed.symbol,
        previousStatus: tracked.status,
        nextStatus: "closed",
        closeSide,
        closeFillAttributionStatus: closeFillAttribution.status,
        closeFillAttributionSource: closeFillAttribution.source,
        closeFillAttributionReason: closeFillAttribution.reason ?? null,
        ...closeFillSummary,
      } as Prisma.InputJsonValue,
    });

    await recordAccountSnapshot(tradingAccountId, {
      reason: "position_closed",
      force: true,
      sourceEntityType: "trackedPosition",
      sourceEntityId: closed.id,
    });

    await markPositionExitStateClosed(closed.id, {
      closeSide,
      closeFillAttributionStatus: closeFillAttribution.status,
      closeFillAttributionSource: closeFillAttribution.source,
      closeFillAttributionReason: closeFillAttribution.reason ?? null,
      ...closeFillSummary,
    } as Prisma.InputJsonValue);

    await reconcileRemainingExposureCloseAfterPositionClosure({
      tradingAccountId,
      trackedPositionId: closed.id,
    });

    await releaseEntryExposureClaimForClosedPosition({
      trackedPositionId: closed.id,
    });

    logger.trace({ trackedPositionId: closed.id }, "Tracked position closed.");
  }

  const completedAt = new Date();
  if (symbolErrors.length > 0) {
    adaptivePollingCoordinator.recordFailure(
      "tracked_position_sync",
      tradingAccountId,
      completedAt,
    );
  } else {
    adaptivePollingCoordinator.recordSuccess(
      "tracked_position_sync",
      tradingAccountId,
      completedAt,
      decision.effectiveIntervalMs,
    );
  }

  return {
    polled: true,
    skipped: false,
    skipReason: null,
    deferred: false,
    seen: brokerPositions.length,
    created: createdCount,
    updated: updatedCount,
    closed: closedCount,
    symbolErrors,
    mode: decision.mode,
    effectiveIntervalMs: decision.effectiveIntervalMs,
    nextDueAt:
      decision.effectiveIntervalMs === null
        ? null
        : new Date(
            completedAt.getTime() + decision.effectiveIntervalMs,
          ).toISOString(),
  };
}

/** Public/manual operation: acquires the account lifecycle-mutation barrier. */
export async function syncTrackedPositionsForAccount(tradingAccountId: number, environment?: "PAPER" | "LIVE") {
  const result = await withTradingAccountWorkflowLock({
    tradingAccountId, workflowKey: ACCOUNT_WORKFLOW_LOCK_FAMILIES.LIFECYCLE_MUTATION,
    processInstanceId: `tracked-position-sync:${Date.now()}`,
    execute: () => syncTrackedPositionsForAccountUnlocked(tradingAccountId, environment),
  });
  if (result.outcome !== 'ACQUIRED_AND_COMPLETED') throw (result.outcome === 'WORKFLOW_ERROR' || result.outcome === 'LOCK_ERROR' ? result.error : new HttpError(409, 'Lifecycle mutation is already in progress.'));
  return result.value;
}

export async function syncTrackedPositionsAcrossAccounts() {
  const accounts = await enumerateLifecycleAccounts("positions");
  const results = [];

  for (const account of accounts) {
    if (!account.eligible) {
      results.push({
        account,
        outcome:
          account.reason === "credentials_unavailable_with_exposure"
            ? ("CREDENTIALS_UNAVAILABLE" as const)
            : ("SKIPPED" as const),
      });
      continue;
    }

    try {
      const run = await runTradingAccountWorkflow({
        tradingAccountId: account.tradingAccountId,
        workerKey: "tracked_position_sync",
        lockFamily: ACCOUNT_WORKFLOW_LOCK_FAMILIES.LIFECYCLE_MUTATION,
        execute: () =>
          syncTrackedPositionsForAccountUnlocked(
            account.tradingAccountId,
            account.environment,
          ),
        classify: (result) =>
          result.symbolErrors.length > 0
            ? {
                outcome: "failure",
                error: new Error(
                  `${result.symbolErrors.length} tracked position symbol synchronization(s) failed.`,
                ),
                errorCode: "TRACKED_POSITION_ITEM_FAILURE",
                summary: result,
              }
            : result.skipped
              ? { outcome: "skipped", skipReason: "not_due", summary: result }
              : { outcome: "success", workSucceeded: true, summary: result },
      });
      if (run.outcome === "FAILED") {
        if (run.value !== undefined) {
          results.push({
            account,
            outcome: "FAILED" as const,
            result: run.value,
          });
          continue;
        }
        throw run.error;
      }
      if (run.outcome !== "PROCESSED") {
        results.push({ account, outcome: run.outcome });
        continue;
      }
      const result = run.value;
      results.push({
        account,
        outcome:
          result.symbolErrors.length > 0
            ? ("FAILED" as const)
            : result.skipped
              ? ("SKIPPED" as const)
              : ("PROCESSED" as const),
        result,
      });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Unknown worker error.";
      results.push({
        account,
        outcome: "FAILED" as const,
        error: message,
      });
      logger.trace(
        {
          workflow: "positions",
          tradingAccountId: account.tradingAccountId,
          displayName: account.displayName,
          environment: account.environment,
          outcome: "FAILED",
          error: message,
        },
        "Position sync account failure captured for account health.",
      );
    }
  }

  return {
    workflow: "positions" as const,
    processedAccounts: results.filter((item) => item.outcome === "PROCESSED")
      .length,
    failedAccounts: results.filter((item) => item.outcome === "FAILED").length,
    results,
  };
}

// Compatibility wrapper for legacy admin/manual callers. The scheduled trading
// loop uses syncTrackedPositionsAcrossAccounts.
export async function syncTrackedPositions(): Promise<TrackedPositionSyncResult> {
  return syncTrackedPositionsForAccount(await resolveDefaultTradingAccountId());
}

export async function getTrackedPositions() {
  const tradingAccountId = await resolveDefaultTradingAccountId();

  return prisma.trackedPosition.findMany({
    where: {
      tradingAccountId,
    },
    orderBy: { symbol: "asc" },
    include: {
      tradingAccount: {
        select: TRADING_ACCOUNT_SUMMARY_SELECT,
      },
      exitState: true,
      subscription: {
        include: {
          strategy: true,
          exitProfile: true,
        },
      },
    },
  });
}

export async function getOpenTrackedPositions() {
  const tradingAccountId = await resolveDefaultTradingAccountId();

  return getOpenTrackedPositionsForTradingAccount(tradingAccountId);
}

export async function getOpenTrackedPositionsForTradingAccount(
  tradingAccountId: number,
) {
  return prisma.trackedPosition.findMany({
    where: {
      tradingAccountId,
      status: {
        in: [...ACTIVE_POSITION_STATUSES],
      },
    },
    orderBy: { symbol: "asc" },
    include: {
      tradingAccount: {
        select: TRADING_ACCOUNT_SUMMARY_SELECT,
      },
      exitState: true,
      subscription: {
        include: {
          strategy: true,
          exitProfile: true,
        },
      },
    },
  });
}
