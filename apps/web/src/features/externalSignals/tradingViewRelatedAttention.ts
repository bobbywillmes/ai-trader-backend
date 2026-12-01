export const matchBasisLabels = {
  TRADINGVIEW_DELIVERY_INTENT: 'TradingView delivery intent',
  RECONCILIATION_INTENT: 'Reconciliation intent',
  RECONCILIATION_BROKER_ORDER: 'Reconciliation broker order',
  RECONCILIATION_EXPOSURE_CLAIM: 'Reconciliation exposure claim',
} as const;

export const attentionSeverityColors = { INFO: 'blue', WARNING: 'yellow', ERROR: 'orange', CRITICAL: 'red' } as const;

type Episode = {
  id: number;
  code: string;
  source: 'WORKER' | 'RECONCILIATION';
  severity: keyof typeof attentionSeverityColors;
  status: 'OPEN' | 'ACKNOWLEDGED' | 'RESOLVED';
  revision: number;
  lastObservedAt: string;
  matchBasis: keyof typeof matchBasisLabels;
};

export type RelatedAttentionPage = {
  authority: 'OBSERVATION_ONLY';
  associationScope: 'VERIFIED_PRODUCERS_ONLY';
  tradingAccountId: number;
  orderIntentId: number;
  observedAt: string;
  episodes: Episode[];
  pagination: { pageSize: 25; nextBeforeId: number | null };
};

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function positiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 2147483647;
}

function timestamp(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) return false;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime())
    && parsed.toISOString() === (value.includes('.') ? value : value.replace('Z', '.000Z'));
}

function isEpisode(value: unknown): value is Episode {
  if (!record(value)) return false;
  const { matchBasis, source, code, status, severity } = value;
  if (!positiveInt(value.id) || !positiveInt(value.revision) || !timestamp(value.lastObservedAt)
    || (status !== 'OPEN' && status !== 'ACKNOWLEDGED' && status !== 'RESOLVED')
    || typeof severity !== 'string' || !Object.hasOwn(attentionSeverityColors, severity)) return false;

  switch (matchBasis) {
    case 'TRADINGVIEW_DELIVERY_INTENT':
      return source === 'WORKER' && code === 'TRADINGVIEW_C2_WORKER_RECOVERY_REQUIRED';
    case 'RECONCILIATION_INTENT':
    case 'RECONCILIATION_EXPOSURE_CLAIM':
      return source === 'RECONCILIATION' && code === 'LIFECYCLE_REVIEW_REQUIRED';
    case 'RECONCILIATION_BROKER_ORDER':
      return source === 'RECONCILIATION' && (code === 'LIFECYCLE_REVIEW_REQUIRED'
        || code === 'HISTORICAL_ENTRY_LIFECYCLE_INCOMPLETE');
    default:
      return false;
  }
}

export function isRelatedAttentionPage(value: unknown, accountId: number, intentId: number, beforeId: number | null): value is RelatedAttentionPage {
  if (!record(value)) return false;
  const { episodes, pagination } = value;
  if (value.authority !== 'OBSERVATION_ONLY' || value.associationScope !== 'VERIFIED_PRODUCERS_ONLY'
    || !positiveInt(value.tradingAccountId) || value.tradingAccountId !== accountId
    || !positiveInt(value.orderIntentId) || value.orderIntentId !== intentId
    || !timestamp(value.observedAt) || !record(pagination) || pagination.pageSize !== 25
    || !Array.isArray(episodes) || episodes.length > pagination.pageSize || !episodes.every(isEpisode)) return false;

  const { nextBeforeId } = pagination;
  return episodes.every((episode, index) => episode.id < (index === 0 ? beforeId ?? Infinity : episodes[index - 1].id))
    && (nextBeforeId === null || (episodes.length === pagination.pageSize && nextBeforeId === episodes.at(-1)?.id));
}
