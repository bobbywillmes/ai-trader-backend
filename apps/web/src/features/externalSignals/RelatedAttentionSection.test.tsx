// @vitest-environment happy-dom
import { MantineProvider } from '@mantine/core';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RelatedAttentionSection } from './RelatedAttentionSection';
import type { RelatedAttentionPage } from './tradingViewRelatedAttention';

const fetchMock = vi.fn<typeof fetch>();
const observedAt = '2026-11-04T10:12:00.123Z';
const later = '2026-11-04T10:13:00.000Z';
const empty = 'No verified related Operational Attention episodes were returned for this entry.';
const unavailable = 'Related Operational Attention evidence unavailable';
const denied = 'Related Operational Attention access denied';
const loading = 'Loading related Operational Attention…';
type Episode = RelatedAttentionPage['episodes'][number];
const episode = (id: number, overrides: Partial<Episode> = {}): Episode => ({
  id, code: 'LIFECYCLE_REVIEW_REQUIRED', source: 'RECONCILIATION',
  severity: 'WARNING', status: 'OPEN', revision: 1, lastObservedAt: observedAt,
  matchBasis: 'RECONCILIATION_INTENT', ...overrides,
});
const page = (episodes: Episode[] = [], overrides: Partial<RelatedAttentionPage> = {}): RelatedAttentionPage => ({
  authority: 'OBSERVATION_ONLY', associationScope: 'VERIFIED_PRODUCERS_ONLY',
  tradingAccountId: 120, orderIntentId: 70, observedAt, episodes,
  pagination: { pageSize: 25, nextBeforeId: null }, ...overrides,
});
const full = () => page(Array.from({ length: 25 }, (_, index) => episode(50 - index)), {
  pagination: { pageSize: 25, nextBeforeId: 26 },
});
const section = (accountId = 120, intentId = 70, token = 'operator') => (
  <MantineProvider><MemoryRouter><RelatedAttentionSection accountId={accountId} intentId={intentId} token={token} /></MemoryRouter></MantineProvider>
);
const refresh = () => fireEvent.click(screen.getByRole('button', { name: 'Refresh related attention' }));
const loadMore = () => fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
function holdRequest() {
  let resolve!: (value: Response) => void;
  fetchMock.mockReturnValueOnce(new Promise<Response>(done => { resolve = done; }));
  return (value: Response) => act(async () => resolve(value));
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('Related Operational Attention', () => {
  it('shows verified bases, recorded mixed statuses and existing detail links through a scoped GET', async () => {
    fetchMock.mockResolvedValueOnce(Response.json(page([
      episode(50, { matchBasis: 'TRADINGVIEW_DELIVERY_INTENT', code: 'TRADINGVIEW_C2_WORKER_RECOVERY_REQUIRED', source: 'WORKER' }),
      episode(49, { matchBasis: 'RECONCILIATION_INTENT', status: 'RESOLVED', revision: 2 }),
      episode(48, { matchBasis: 'RECONCILIATION_BROKER_ORDER', status: 'ACKNOWLEDGED', code: 'HISTORICAL_ENTRY_LIFECYCLE_INCOMPLETE' }),
      episode(47, { matchBasis: 'RECONCILIATION_EXPOSURE_CLAIM' }),
    ])));
    render(section());
    expect(screen.getByText(loading)).toBeTruthy();
    await screen.findByText('Resolved — historical association');
    for (const label of [/TradingView delivery intent/, /Reconciliation intent/, /Reconciliation broker order/, /Reconciliation exposure claim/]) {
      expect(screen.getByText(label)).toBeTruthy();
    }
    expect(screen.getAllByText('OPEN')).toHaveLength(2);
    expect(screen.getByText('ACKNOWLEDGED')).toBeTruthy();
    expect(screen.getByText('RESOLVED')).toBeTruthy();
    expect(screen.getAllByText('Unresolved episode')).toHaveLength(3);
    expect(screen.getByRole('link', { name: 'View episode #49' }).getAttribute('href'))
      .toBe('/operational-attention?account=120&status=all&attention=49');
    expect(screen.getAllByRole('button').map(button => button.textContent)).toEqual(['Refresh related attention']);
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(
      /\/api\/operational-attention\/trading-accounts\/120\/order-intents\/70\/related$/,
    ), expect.objectContaining({ method: 'GET', cache: 'no-store', headers: {
      Accept: 'application/json', Authorization: 'Bearer operator',
    } }));
  });

  it('appends a deliberately requested snapshot with historical episodes, then refreshes their status from page one', async () => {
    fetchMock.mockResolvedValueOnce(Response.json(full()))
      .mockResolvedValueOnce(Response.json(page([episode(24, { status: 'RESOLVED' })], { observedAt: later })))
      .mockResolvedValueOnce(Response.json(page([episode(50, { status: 'ACKNOWLEDGED', revision: 2 })], { observedAt: later })));
    render(section());
    await screen.findByRole('button', { name: 'Load more' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    loadMore();
    await screen.findByText('Resolved — historical association');
    expect(fetchMock.mock.calls[1]?.[0]).toMatch(/\?beforeId=26$/);
    expect(screen.getAllByRole('link').map(link => link.textContent)).toEqual(
      [...full().episodes.map(item => `View episode #${item.id}`), 'View episode #24'],
    );
    expect(screen.getByText(/page 1 observed/).textContent).toContain(observedAt);
    expect(screen.getByText(/page 2 observed/).textContent).toContain(later);
    refresh();
    expect(screen.queryByRole('link')).toBeNull();
    await screen.findByText('ACKNOWLEDGED');
    expect(fetchMock.mock.calls[2]?.[0]).toMatch(/\/related$/);
    expect(screen.getAllByRole('link')).toHaveLength(1);
  });

  it('ends pagination on a successful empty final page without dropping prior observations', async () => {
    fetchMock.mockResolvedValueOnce(Response.json(full())).mockResolvedValueOnce(Response.json(page()));
    render(section());
    await screen.findByRole('button', { name: 'Load more' });
    loadMore();
    await screen.findByText('No additional verified episodes were returned.');
    expect(screen.queryByText(empty)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
    expect(screen.getAllByRole('link')).toHaveLength(25);
  });

  it.each([400, 401, 403, 404, 500])('clears the previous result on refresh and reports HTTP %i', async status => {
    fetchMock.mockResolvedValueOnce(Response.json(page([episode(50)])))
      .mockResolvedValueOnce(Response.json({}, { status }));
    render(section());
    await screen.findByRole('link');
    refresh();
    expect(screen.getByText(loading)).toBeTruthy();
    const title = status === 404 ? 'Entry not found or out of scope for related Operational Attention'
      : status === 401 || status === 403 ? denied : unavailable;
    await screen.findByText(title);
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByText(empty)).toBeNull();
  });

  it.each([
    { authority: 'UNSUPPORTED' }, { associationScope: 'ACCOUNT_WIDE' },
    { tradingAccountId: 121 }, { orderIntentId: 71 }, { observedAt: '2026-02-30T00:00:00Z' },
    { episodes: [{ ...episode(50), matchBasis: 'UNVERIFIED' }] }, { episodes: [episode(50), episode(50)] },
    { episodes: [{ ...episode(50), status: 'SUPPRESSED' }] }, { episodes: [{ ...episode(50), revision: 0 }] },
    { pagination: { pageSize: 25, nextBeforeId: 50 } }, { pagination: { pageSize: 100, nextBeforeId: null } },
  ])('rejects malformed or unsupported response %j', async override => {
    fetchMock.mockResolvedValueOnce(Response.json({ ...page(), ...override }));
    render(section());
    await screen.findByText(unavailable);
    expect(screen.queryByText(empty)).toBeNull();
  });

  it('hides previously loaded rows when pagination fails or returns an overlapping ID', async () => {
    fetchMock.mockResolvedValueOnce(Response.json(full()))
      .mockResolvedValueOnce(Response.json(page([episode(26, { status: 'RESOLVED' })])));
    render(section());
    await screen.findByRole('button', { name: 'Load more' });
    loadMore();
    await screen.findByText(unavailable);
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('rejects network failures and timeouts as unavailable evidence', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Network failed'));
    render(section());
    await screen.findByText(unavailable);
    const timeout = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(timeout.signal);
    fetchMock.mockImplementationOnce((_url, options) => new Promise((_resolve, reject) => {
      options?.signal?.addEventListener('abort', () => reject(options?.signal?.reason), { once: true });
    }));
    refresh();
    expect(screen.getByText(loading)).toBeTruthy();
    timeout.abort(new DOMException('Timed out', 'TimeoutError'));
    await screen.findByText(unavailable);
    expect(screen.queryByText(empty)).toBeNull();
  });

  it.each([
    [121, 70, 'operator'], [120, 71, 'operator'], [120, 70, 'different-token'],
  ] as const)('isolates a late response after account %s, intent %s, token %s selection', async (accountId, intentId, token) => {
    const finishOld = holdRequest();
    fetchMock.mockResolvedValueOnce(Response.json(page([], { tradingAccountId: accountId, orderIntentId: intentId })));
    const view = render(section());
    view.rerender(section(accountId, intentId, token));
    await screen.findByText(empty);
    expect(screen.getByText(/Historical episodes with insufficient or conflicting producer evidence may be omitted/)).toBeTruthy();
    expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(fetchMock.mock.calls[1]?.[1]?.headers).toMatchObject({ Authorization: `Bearer ${token}` });
    await finishOld(Response.json(page([episode(50)])));
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('clears visible episodes when a replacement token loses permission', async () => {
    fetchMock.mockResolvedValueOnce(Response.json(page([episode(50)])))
      .mockResolvedValueOnce(Response.json({}, { status: 403 }));
    const view = render(section());
    await screen.findByRole('link');
    view.rerender(section(120, 70, 'restricted'));
    expect(screen.queryByRole('link')).toBeNull();
    await screen.findByText(denied);
  });

  it('restarts pagination on repeated refresh and discards late results from both old requests', async () => {
    fetchMock.mockResolvedValueOnce(Response.json(full()));
    const finishPage = holdRequest();
    const finishRefresh = holdRequest();
    fetchMock.mockResolvedValueOnce(Response.json(page([episode(80)])));
    render(section());
    await screen.findByRole('button', { name: 'Load more' });
    loadMore();
    refresh();
    refresh();
    await screen.findByRole('link', { name: 'View episode #80' });
    expect(fetchMock.mock.calls.slice(2).map(([url]) => String(url).split('?')[1])).toEqual([undefined, undefined]);
    for (const index of [1, 2]) expect(fetchMock.mock.calls[index]?.[1]?.signal?.aborted).toBe(true);
    await finishPage(Response.json(page([episode(24)])));
    await finishRefresh(Response.json(page([episode(100)])));
    expect(screen.getAllByRole('link').map(link => link.textContent)).toEqual(['View episode #80']);
  });

  it('cancels an in-flight observation on detail unmount', async () => {
    const finish = holdRequest();
    const view = render(section());
    view.unmount();
    expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    await finish(Response.json(page([episode(50)])));
    expect(screen.queryByRole('link')).toBeNull();
  });
});
