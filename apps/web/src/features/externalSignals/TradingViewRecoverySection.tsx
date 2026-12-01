import { useEffect, useState } from 'react';
import { Alert, Button, Card, Group, Stack, Text } from '@mantine/core';
import { DataState } from '../../components/data-display';
import { ApiError } from '../../lib/api';
import { getTradingViewRecovery } from './api';
import {
  recoveryClassifications, recoveryEvidenceLabels, recoveryReasons, type TradingViewRecovery,
} from './tradingViewRecovery';

const withdrawalLabels = {
  deadlineExpired: 'Deadline expired',
  authorizationRevoked: 'Authorization revoked',
  exitAccepted: 'Accepted EXIT',
} as const;

const diagnosticDescriptions = {
  DIAGNOSTIC_OBSERVED: 'A historical missing local BrokerOrder diagnostic was observed. This observation does not establish current reconciliation disposition or broker-side absence.',
  NO_DIAGNOSTIC_OBSERVED: 'No matching diagnostic was found in this exact evidence observation. Reconciliation disposition requires separate evidence.',
  UNKNOWN: 'Diagnostic attribution could not be established. Diagnostic presence and reconciliation disposition remain uncertain.',
} as const;

const diagnosticDisplayLimit = 5;

type RecoveryResult = { data: TradingViewRecovery } | { error: unknown };

export function TradingViewRecoverySection({ accountId, intentId, token }: {
  accountId: number;
  intentId: number;
  token: string;
}) {
  const [attempt, setAttempt] = useState(0);
  const [snapshot, setSnapshot] = useState<{
    accountId: number; intentId: number; token: string; attempt: number; result: RecoveryResult;
  }>();
  const result = snapshot?.accountId === accountId && snapshot.intentId === intentId
    && snapshot.token === token && snapshot.attempt === attempt ? snapshot.result : undefined;

  useEffect(() => {
    const controller = new AbortController();
    const timeout = AbortSignal.timeout(15_000);
    const publish = (result: RecoveryResult) => {
      if (!controller.signal.aborted) setSnapshot({ accountId, intentId, token, attempt, result });
    };
    void getTradingViewRecovery(accountId, intentId, token, AbortSignal.any([controller.signal, timeout]))
      .then(data => publish({ data }), error => publish({ error }));
    return () => controller.abort();
  }, [accountId, intentId, token, attempt]);

  return <Card component="section" aria-label="TradingView entry recovery" withBorder padding="sm">
    <Stack gap="xs">
      <Group justify="space-between">
        <Text component="h4" fw={600}>TradingView entry recovery · Intent #{intentId}</Text>
        <Button size="xs" variant="light" disabled={!result} onClick={() => setAttempt(current => current + 1)}>
          Refresh recovery evidence
        </Button>
      </Group>
      <Text size="xs" c="dimmed">Observation only. Account-cycle closure, position status, and reconciliation are assessed separately.</Text>
      {!result ? <DataState state="loading" message="Loading TradingView recovery evidence…" />
        : 'data' in result ? <RecoveryEvidence evidence={result.data} />
          : <RecoveryError error={result.error} />}
    </Stack>
  </Card>;
}

function RecoveryError({ error }: { error: unknown }) {
  const status = error instanceof ApiError ? error.status : undefined;
  if (status === 404) return <DataState state="empty" title="No applicable TradingView recovery record" />;
  if (status === 401 || status === 403) return <Alert color="red" role="alert" title="Recovery access denied">
    An authorized session for this trading account is required.
  </Alert>;
  return <Alert color="orange" role="alert" title="TradingView recovery evidence unavailable">
    The recovery observation could not be loaded. Refresh to request a new observation.
  </Alert>;
}

function RecoveryEvidence({ evidence }: { evidence: TradingViewRecovery }) {
  const { classification, reasonCode, observedAt, effectiveDeadlineAt, resolutionOutcome, withdrawalSignals } = evidence;
  const observations = (Object.keys(withdrawalLabels) as Array<keyof typeof withdrawalLabels>)
    .filter(key => withdrawalSignals[key]).map(key => withdrawalLabels[key]);
  return <>
    <Text fw={700} size="sm" style={{ overflowWrap: 'anywhere' }}>{classification}</Text>
    <Text size="sm">{recoveryClassifications[classification]}</Text>
    <Text size="xs" style={{ overflowWrap: 'anywhere' }}>{reasonCode} — {recoveryReasons[reasonCode]}</Text>
    {classification === 'TERMINAL_PRE_PAIR_RECOVERY_RELEASED' &&
      <Text size="xs" c="dimmed">The reason code describes an evidence pattern and does not independently establish the release producer.</Text>}
    <Text size="xs">Observed at <time dateTime={observedAt}>{observedAt}</time></Text>
    {effectiveDeadlineAt && <Text size="xs">Effective deadline <time dateTime={effectiveDeadlineAt}>{effectiveDeadlineAt}</time></Text>}
    {resolutionOutcome && <Text size="xs">Send resolution {resolutionOutcome}</Text>}
    {observations.length > 0 && <Text size="xs">Withdrawal observations · {observations.join(' · ')}</Text>}
    <MissingLocalBrokerOrder diagnostic={evidence.missingLocalBrokerOrder} />
    <details>
      <summary>Recovery evidence identifiers</summary>
      {(Object.keys(recoveryEvidenceLabels) as Array<keyof typeof recoveryEvidenceLabels>).map(key => (
        evidence.evidence[key] !== null && <Text key={key} size="xs">{recoveryEvidenceLabels[key]} #{evidence.evidence[key]}</Text>
      ))}
    </details>
  </>;
}

function MissingLocalBrokerOrder({ diagnostic }: { diagnostic: TradingViewRecovery['missingLocalBrokerOrder'] }) {
  return <Stack gap={4} component="section" aria-label="Missing local BrokerOrder diagnostic">
    <Text component="h5" fw={600} size="sm">Missing local BrokerOrder diagnostic</Text>
    <Text size="xs">{diagnosticDescriptions[diagnostic.state]}</Text>
    <DiagnosticEvents label="Attributed events" events={diagnostic.events} />
    {diagnostic.unattributedEvents.length > 0 &&
      <DiagnosticEvents label="Unattributed evidence" events={diagnostic.unattributedEvents} />}
  </Stack>;
}

function DiagnosticEvents({ label, events }: {
  label: string;
  events: TradingViewRecovery['missingLocalBrokerOrder']['events'];
}) {
  const hiddenCount = events.length - diagnosticDisplayLimit;
  return <Stack gap={2}>
    <Text size="xs">{label} · {events.length}</Text>
    {events.slice(0, diagnosticDisplayLimit).map(event => <Text key={event.eventId} size="xs" style={{ overflowWrap: 'anywhere' }}>
      Event #{event.eventId} · <time dateTime={event.createdAt}>{event.createdAt}</time>
    </Text>)}
    {hiddenCount > 0 && <Text size="xs" c="dimmed">{hiddenCount} additional records omitted from this display.</Text>}
  </Stack>;
}
