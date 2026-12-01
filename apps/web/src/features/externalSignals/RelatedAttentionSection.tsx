import { useEffect, useState } from 'react';
import { Alert, Anchor, Badge, Button, Card, Group, Stack, Text } from '@mantine/core';
import { Link } from 'react-router-dom';
import { DataState } from '../../components/data-display';
import { ApiError } from '../../lib/api';
import { getRelatedTradingViewAttention } from './api';
import { attentionSeverityColors, matchBasisLabels, type RelatedAttentionPage } from './tradingViewRelatedAttention';

type Entry = { accountId: number; intentId: number; token: string };
type Result = { pages: RelatedAttentionPage[]; error: null } | { error: string };

export function RelatedAttentionSection(props: Entry) {
  const [refresh, setRefresh] = useState(0);
  return <Card component="section" aria-label="Related Operational Attention" withBorder padding="sm">
    <Stack gap="xs">
      <Group justify="space-between">
        <Text component="h4" fw={600}>Related Operational Attention</Text>
        <Button size="xs" variant="light" onClick={() => setRefresh(value => value + 1)}>
          Refresh related attention
        </Button>
      </Group>
      <Text size="xs" c="dimmed">Verified producer associations only. Historical episodes with insufficient or conflicting producer evidence may be omitted. Current exposure and reconciliation require separate evidence.</Text>
      <AttentionPages key={JSON.stringify([props.accountId, props.intentId, props.token, refresh])} {...props} />
    </Stack>
  </Card>;
}

function errorTitle(error: unknown) {
  const status = error instanceof ApiError ? error.status : undefined;
  if (status === 401 || status === 403) return 'Related Operational Attention access denied';
  if (status === 404) return 'Entry not found or out of scope for related Operational Attention';
  return 'Related Operational Attention evidence unavailable';
}

function AttentionPages({ accountId, intentId, token }: Entry) {
  const [beforeId, setBeforeId] = useState<number | null>(null);
  const [result, setResult] = useState<Result>();

  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
    void getRelatedTradingViewAttention(accountId, intentId, token, beforeId, signal).then(page => {
      if (controller.signal.aborted) return;
      setResult(previous => ({ error: null, pages: [...(previous?.error === null ? previous.pages : []), page] }));
    }, error => {
      if (!controller.signal.aborted) setResult({ error: errorTitle(error) });
    });
    return () => controller.abort();
  }, [accountId, intentId, token, beforeId]);

  if (!result) return <DataState state="loading" message="Loading related Operational Attention…" />;
  if (result.error !== null) return <Alert color="orange" role="alert" title={result.error}>
    Refresh related attention to request a new observation.
  </Alert>;

  const { pages } = result;
  const nextBeforeId = pages.at(-1)!.pagination.nextBeforeId;
  const loadingMore = beforeId !== null && beforeId === nextBeforeId;
  return <>
    {pages.length > 1 && <Text size="xs" c="dimmed">Each page is a separate database observation. Refresh to recheck recorded statuses from the first page.</Text>}
    {pages.map((page, index) => <Stack key={index} gap="xs">
      <Text size="xs" c="dimmed">Operational Attention page {index + 1} observed at <time dateTime={page.observedAt}>{page.observedAt}</time></Text>
      {page.episodes.length === 0 && <Text size="sm">{index === 0
        ? 'No verified related Operational Attention episodes were returned for this entry.'
        : 'No additional verified episodes were returned.'}</Text>}
      {page.episodes.map(episode => <Card key={episode.id} withBorder padding="xs">
        <Stack gap={4}>
          <Group gap="xs">
            <Badge color={attentionSeverityColors[episode.severity]}>{episode.severity}</Badge>
            <Badge variant="outline">{episode.status}</Badge>
            <Text size="xs" c="dimmed">{episode.status === 'RESOLVED' ? 'Resolved — historical association' : 'Unresolved episode'}</Text>
          </Group>
          <Text size="sm" fw={600} style={{ overflowWrap: 'anywhere' }}>{episode.code}</Text>
          <Text size="xs">{matchBasisLabels[episode.matchBasis]} · Last observed <time dateTime={episode.lastObservedAt}>{episode.lastObservedAt}</time></Text>
          <Anchor size="xs" component={Link} to={`/operational-attention?account=${accountId}&status=all&attention=${episode.id}`}>
            View episode #{episode.id}
          </Anchor>
        </Stack>
      </Card>)}
    </Stack>)}
    {nextBeforeId !== null && <Button size="xs" variant="default" loading={loadingMore} onClick={() => setBeforeId(nextBeforeId)}>
      Load more
    </Button>}
  </>;
}
