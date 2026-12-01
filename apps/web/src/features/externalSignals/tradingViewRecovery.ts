export const recoveryClassifications = {
  INCONSISTENT_EVIDENCE: 'The classifier found conflicting or incomplete recovery evidence.',
  ARMED_POTENTIAL_DELIVERY: 'Broker delivery may have occurred. Absence of broker evidence does not prove non-delivery.',
  DEFINITIVELY_WITHDRAWN: 'The atomic never-sent withdrawal protocol completed.',
  TERMINAL_PRE_PAIR_NO_BROKER_EXPOSURE: 'A pre-dispatch C2 refusal and exposure release are recorded.',
  TERMINAL_PRE_PAIR_RECOVERY_RELEASED: 'Exposure was released through a recognized recovery pathway.',
  EXPIRED_PAIR_WITHOUT_PERMISSION: 'The authorization pair expired without send permission. Withdrawal has not necessarily completed.',
  EXPIRED_PERMISSION_WITHOUT_RESOLUTION: 'The permission deadline passed without a send resolution. Withdrawal has not necessarily completed.',
  UNRESOLVED: 'The available evidence leaves entry recovery unresolved.',
  ACTIVE_AUTHORIZATION: 'Historical authorization evidence remains active at the observation time. Current trading eligibility is not established by this view.',
} as const;

export const recoveryReasons = {
  ORIGIN_GRAPH_MISMATCH: 'The intent and its frozen origin records do not agree.',
  WORKER_CLAIM_MISMATCH: 'The worker claim and its linked evidence do not agree.',
  AUTHORIZATION_PAIR_MISMATCH: 'The TradingView and Market Intelligence authorization records do not agree.',
  SEND_PROTOCOL_IDENTITY_MISMATCH: 'A permission or resolution does not match its linked dispatch records.',
  UNEXPECTED_BROKER_ATTRIBUTION: 'The intent has unexpected broker attribution or dispatch evidence.',
  MATCHING_CONSUMPTION_AND_ADAPTER_MARKER: 'The consumed resolution matches the adapter-invocation marker.',
  CONSUMED_PROTOCOL_INCOMPLETE_OR_CONTRADICTORY: 'The consumed resolution lacks consistent adapter or lifecycle evidence.',
  MATCHING_ATOMIC_WITHDRAWAL_EVIDENCE: 'The withdrawal resolution matches the lifecycle and audit evidence.',
  WITHDRAWAL_PROTOCOL_INCOMPLETE_OR_CONTRADICTORY: 'The withdrawal resolution lacks consistent lifecycle or audit evidence.',
  UNEXPECTED_DISPATCH_EVIDENCE: 'Dispatch or resolution evidence appeared outside the expected protocol.',
  PRE_PAIR_LIFECYCLE_MISMATCH: 'The lifecycle before paired authorization is inconsistent or carries delivery uncertainty.',
  MATCHING_C2_NOT_SENT_AND_RELEASE_EVIDENCE: 'The C2 refusal has matching not-sent and release evidence.',
  C2_TERMINAL_SWEEP_RELEASE: 'The evidence matches the C2 terminal-sweep release pattern.',
  STALE_ADMISSION_RECOVERY_RELEASE: 'The evidence matches the stale-admission recovery release pattern.',
  STALE_ADMISSION_TERMINAL_SWEEP_RELEASE: 'The evidence matches the stale-admission terminal-sweep release pattern.',
  ACCOUNT_DEACTIVATION_RELEASE: 'The evidence matches the account-deactivation release pattern.',
  C2_EXPOSURE_RELEASE_PENDING: 'The C2 refusal is recorded and exposure release is still pending.',
  STALE_ADMISSION_EXPOSURE_RELEASE_PENDING: 'Stale admission is recorded and exposure release is still pending.',
  C2_TERMINAL_EVIDENCE_INCOMPLETE_OR_CONTRADICTORY: 'The pre-pair terminal evidence is incomplete or contradictory.',
  AUTHORIZATION_PAIR_NOT_ESTABLISHED: 'The paired authorization has not been established.',
  UNARMED_LIFECYCLE_MISMATCH: 'The lifecycle conflicts with the unarmed authorization evidence.',
  EFFECTIVE_DEADLINE_EXPIRED: 'The effective authorization deadline had passed at observation time.',
  WITHDRAWAL_TRIGGER_OBSERVED: 'An authorization revocation or accepted EXIT was observed.',
  FROZEN_AUTHORIZATION_NO_LONGER_AUTHORIZED: 'The frozen execution authorization is no longer authorized.',
  UNEXPIRED_PERMISSION: 'The send permission was unexpired at observation time.',
  UNEXPIRED_PAIR: 'The authorization pair was unexpired at observation time.',
} as const;

export const recoveryEvidenceLabels = {
  sourceCycleId: 'Source cycle',
  accountCycleId: 'Account cycle',
  exposureClaimId: 'Exposure claim',
  workerClaimId: 'Worker claim',
  tradingViewConsumptionId: 'TradingView consumption',
  marketPolicyConsumptionId: 'Market Intelligence consumption',
  marketPolicyDecisionId: 'Market Intelligence decision',
  permissionId: 'Send permission',
  resolutionId: 'Send resolution',
} as const;

export type TradingViewRecovery = {
  tradingAccountId: number;
  orderIntentId: number;
  classification: keyof typeof recoveryClassifications;
  reasonCode: keyof typeof recoveryReasons;
  observedAt: string;
  effectiveDeadlineAt: string | null;
  resolutionOutcome: 'CONSUMED' | 'WITHDRAWN_NEVER_SENT' | null;
  missingLocalBrokerOrder: {
    state: 'DIAGNOSTIC_OBSERVED' | 'NO_DIAGNOSTIC_OBSERVED' | 'UNKNOWN';
    events: { eventId: number; createdAt: string }[];
    unattributedEvents: { eventId: number; createdAt: string }[];
  };
  withdrawalSignals: { deadlineExpired: boolean; authorizationRevoked: boolean; exitAccepted: boolean };
  evidence: Record<keyof typeof recoveryEvidenceLabels, number | null> & { accountCycleId: number };
  authority: 'OBSERVATION_ONLY';
};

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function timestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function diagnosticEvents(value: unknown): boolean {
  return Array.isArray(value) && value.every(event =>
    record(event) && Number.isInteger(event.eventId) && timestamp(event.createdAt));
}

export function isTradingViewRecovery(value: unknown): value is TradingViewRecovery {
  if (!record(value)) return false;
  const { classification, reasonCode, resolutionOutcome, withdrawalSignals, evidence } = value;
  const diagnostic = value.missingLocalBrokerOrder;
  return Number.isInteger(value.tradingAccountId) && Number.isInteger(value.orderIntentId)
    && value.authority === 'OBSERVATION_ONLY'
    && typeof classification === 'string' && Object.hasOwn(recoveryClassifications, classification)
    && typeof reasonCode === 'string' && Object.hasOwn(recoveryReasons, reasonCode)
    && timestamp(value.observedAt) && (value.effectiveDeadlineAt === null || timestamp(value.effectiveDeadlineAt))
    && (resolutionOutcome === null || resolutionOutcome === 'CONSUMED' || resolutionOutcome === 'WITHDRAWN_NEVER_SENT')
    && record(diagnostic)
    && (diagnostic.state === 'DIAGNOSTIC_OBSERVED' || diagnostic.state === 'NO_DIAGNOSTIC_OBSERVED' || diagnostic.state === 'UNKNOWN')
    && diagnosticEvents(diagnostic.events) && diagnosticEvents(diagnostic.unattributedEvents)
    && record(withdrawalSignals) && typeof withdrawalSignals.deadlineExpired === 'boolean'
    && typeof withdrawalSignals.authorizationRevoked === 'boolean' && typeof withdrawalSignals.exitAccepted === 'boolean'
    && record(evidence) && Number.isInteger(evidence.accountCycleId)
    && Object.keys(recoveryEvidenceLabels).every(key => evidence[key] === null || Number.isInteger(evidence[key]));
}
