// @vitest-environment happy-dom
import { MantineProvider } from '@mantine/core';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TradingViewRecoverySection } from './TradingViewRecoverySection';
import type { TradingViewRecovery } from './tradingViewRecovery';

const fetchMock = vi.fn<typeof fetch>();
const evidence: TradingViewRecovery = {
  tradingAccountId: 120, orderIntentId: 70, authority: 'OBSERVATION_ONLY',
  missingLocalBrokerOrder: { state: 'NO_DIAGNOSTIC_OBSERVED', events: [], unattributedEvents: [] },
  classification: 'DEFINITIVELY_WITHDRAWN', reasonCode: 'MATCHING_ATOMIC_WITHDRAWAL_EVIDENCE',
  observedAt: '2026-11-04T10:10:00.123Z', effectiveDeadlineAt: '2026-11-04T10:05:00.456Z',
  resolutionOutcome: 'WITHDRAWN_NEVER_SENT', withdrawalSignals: {
    deadlineExpired: true, authorizationRevoked: true, exitAccepted: true,
  },
  evidence: {
    sourceCycleId: 40, accountCycleId: 20, exposureClaimId: 60, workerClaimId: 81,
    tradingViewConsumptionId: 91, marketPolicyConsumptionId: 92, marketPolicyDecisionId: 93,
    permissionId: null, resolutionId: 99,
  },
};
const response = (overrides: Partial<TradingViewRecovery> = {}) => Response.json({ ...evidence, ...overrides });
const section = (accountId = 120, intentId = 70) => (
  <MantineProvider><TradingViewRecoverySection accountId={accountId} intentId={intentId} token="operator" /></MantineProvider>
);
const refresh = () => fireEvent.click(screen.getByRole('button', { name: 'Refresh recovery evidence' }));

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('TradingView recovery evidence', () => {
  it.each([
    ['DIAGNOSTIC_OBSERVED', /historical missing local BrokerOrder.*does not establish current reconciliation disposition or broker-side absence/, 7, 6],
    ['NO_DIAGNOSTIC_OBSERVED', /No matching diagnostic was found in this exact evidence observation/, 0, 0],
    ['UNKNOWN', /Diagnostic attribution could not be established/, 0, 2],
  ] as const)('displays the independent %s diagnostic with bounded event evidence', async (state, description, attributed, unattributed) => {
    const events = (count: number, start: number) => Array.from({ length: count }, (_, index) => ({
      eventId: start + index, createdAt: '2026-11-04T10:09:00.000Z',
    }));
    fetchMock.mockResolvedValueOnce(response({
      missingLocalBrokerOrder: { state, events: events(attributed, 10), unattributedEvents: events(unattributed, 20) },
    }));
    render(section());
    const diagnostic = within(await screen.findByRole('region', { name: 'Missing local BrokerOrder diagnostic' }));
    expect(diagnostic.getByText(description)).toBeTruthy();
    expect(diagnostic.getByText(`Attributed events · ${attributed}`)).toBeTruthy();
    if (unattributed) {
      expect(diagnostic.getByText(`Unattributed evidence · ${unattributed}`)).toBeTruthy();
      expect(diagnostic.getByText(/Event #20/)).toBeTruthy();
    }
    if (attributed > 5) {
      expect(diagnostic.getByText(/Event #10/)).toBeTruthy();
      expect(diagnostic.queryByText(/Event #15|Event #25/)).toBeNull();
      expect(diagnostic.getByText(/2 additional records omitted/)).toBeTruthy();
      expect(diagnostic.getByText(/1 additional records omitted/)).toBeTruthy();
    }
  });

  it.each([
    ['INCONSISTENT_EVIDENCE', 'ORIGIN_GRAPH_MISMATCH', /conflicting or incomplete/, /frozen origin records/],
    ['ARMED_POTENTIAL_DELIVERY', 'MATCHING_CONSUMPTION_AND_ADAPTER_MARKER', /Broker delivery may have occurred.*Absence.*does not prove non-delivery/, /adapter-invocation marker/],
    ['DEFINITIVELY_WITHDRAWN', 'MATCHING_ATOMIC_WITHDRAWAL_EVIDENCE', /atomic never-sent withdrawal protocol completed/, /lifecycle and audit evidence/],
    ['TERMINAL_PRE_PAIR_NO_BROKER_EXPOSURE', 'MATCHING_C2_NOT_SENT_AND_RELEASE_EVIDENCE', /pre-dispatch C2 refusal and exposure release/, /matching not-sent and release evidence/],
    ['TERMINAL_PRE_PAIR_RECOVERY_RELEASED', 'STALE_ADMISSION_RECOVERY_RELEASE', /recognized recovery pathway/, /stale-admission recovery release pattern/],
    ['EXPIRED_PAIR_WITHOUT_PERMISSION', 'EFFECTIVE_DEADLINE_EXPIRED', /pair expired without send permission.*Withdrawal has not necessarily completed/, /deadline had passed at observation/],
    ['EXPIRED_PERMISSION_WITHOUT_RESOLUTION', 'EFFECTIVE_DEADLINE_EXPIRED', /deadline passed without a send resolution.*Withdrawal has not necessarily completed/, /deadline had passed at observation/],
    ['UNRESOLVED', 'C2_EXPOSURE_RELEASE_PENDING', /entry recovery unresolved/, /exposure release is still pending/],
    ['ACTIVE_AUTHORIZATION', 'UNEXPIRED_PAIR', /Current trading eligibility is not established/, /authorization pair was unexpired/],
  ] as const)('displays %s and its reason', async (classification, reasonCode, explanation, reason) => {
    fetchMock.mockResolvedValue(response({ classification, reasonCode, resolutionOutcome: null }));
    render(section());
    await screen.findByText(classification);
    expect(screen.getByText(explanation)).toBeTruthy();
    expect(screen.getByText(reason)).toBeTruthy();
    expect(screen.getByText(new RegExp(reasonCode))).toBeTruthy();
    expect(screen.getByText(evidence.observedAt).getAttribute('datetime')).toBe(evidence.observedAt);
    if (classification === 'TERMINAL_PRE_PAIR_RECOVERY_RELEASED') {
      expect(screen.getByText(/does not independently establish the release producer/)).toBeTruthy();
    }
  });

  it('uses the scoped authenticated GET and displays snapshot metadata with Refresh as its only action', async () => {
    fetchMock.mockResolvedValue(response());
    render(section());
    await screen.findByText('DEFINITIVELY_WITHDRAWN');
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(
      /\/api\/order-intents\/trading-accounts\/120\/70\/tradingview-recovery$/,
    ), expect.objectContaining({ method: 'GET', cache: 'no-store', headers: {
      Accept: 'application/json', Authorization: 'Bearer operator',
    } }));
    const region = within(screen.getByRole('region', { name: 'TradingView entry recovery' }));
    expect(region.getByText('2026-11-04T10:05:00.456Z').getAttribute('datetime')).toBe(evidence.effectiveDeadlineAt);
    expect(region.getByText('Send resolution WITHDRAWN_NEVER_SENT')).toBeTruthy();
    expect(region.getByText(/Withdrawal observations.*Deadline expired.*Authorization revoked.*Accepted EXIT/)).toBeTruthy();
    fireEvent.click(region.getByText('Recovery evidence identifiers'));
    expect(region.getByText('Send resolution #99')).toBeTruthy();
    expect(region.getByText(/Observation only.*reconciliation are assessed separately/)).toBeTruthy();
    expect(region.getAllByRole('button').map(button => button.textContent)).toEqual(['Refresh recovery evidence']);
    expect(region.queryByText(/Nothing to reconcile/)).toBeNull();
  });

  it.each([
    [404, 'No applicable TradingView recovery record'],
    [401, 'Recovery access denied'],
    [403, 'Recovery access denied'],
    [500, 'TradingView recovery evidence unavailable'],
    ['network', 'TradingView recovery evidence unavailable'],
    ['timeout', 'TradingView recovery evidence unavailable'],
  ] as const)('clears the prior classification while refreshing and on %s', async (status, message) => {
    fetchMock.mockResolvedValueOnce(response());
    render(section());
    await screen.findByText('DEFINITIVELY_WITHDRAWN');
    if (status === 'network') fetchMock.mockRejectedValueOnce(new TypeError('Network failed'));
    else if (status === 'timeout') {
      const timeout = new AbortController();
      vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(timeout.signal);
      fetchMock.mockImplementationOnce((_url, options) => new Promise((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true });
      }));
      queueMicrotask(() => timeout.abort(new DOMException('Timed out', 'TimeoutError')));
    } else fetchMock.mockResolvedValueOnce(Response.json({}, { status }));
    refresh();
    expect(screen.getByText('Loading TradingView recovery evidence…')).toBeTruthy();
    expect(screen.queryByText('DEFINITIVELY_WITHDRAWN')).toBeNull();
    await screen.findByText(message);
    expect(screen.queryByText('DEFINITIVELY_WITHDRAWN')).toBeNull();
    fetchMock.mockResolvedValueOnce(response({ effectiveDeadlineAt: null }));
    refresh();
    await screen.findByText('DEFINITIVELY_WITHDRAWN');
    expect(screen.queryByText(/Effective deadline/)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it.each([[121, 70], [120, 71]])('ignores a late response after switching to account %i / intent %i', async (accountId, intentId) => {
    let resolveOld!: (value: Response) => void;
    const old = new Promise<Response>(resolve => { resolveOld = resolve; });
    fetchMock.mockReturnValueOnce(old).mockResolvedValueOnce(response({
      tradingAccountId: accountId, orderIntentId: intentId, classification: 'UNRESOLVED',
      reasonCode: 'C2_EXPOSURE_RELEASE_PENDING', resolutionOutcome: null,
    }));
    const view = render(section());
    expect(screen.getByText('Loading TradingView recovery evidence…')).toBeTruthy();
    view.rerender(section(accountId, intentId));
    await screen.findByText('UNRESOLVED');
    expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(fetchMock.mock.calls[1]?.[0]).toMatch(new RegExp(`/${accountId}/${intentId}/tradingview-recovery$`));
    await act(async () => resolveOld(response()));
    expect(screen.getByText('UNRESOLVED')).toBeTruthy();
    expect(screen.queryByText('DEFINITIVELY_WITHDRAWN')).toBeNull();
  });

  it('does not display evidence returned for another account', async () => {
    fetchMock.mockResolvedValue(response({ tradingAccountId: 121 }));
    render(section());
    await screen.findByText('TradingView recovery evidence unavailable');
    expect(screen.queryByText('DEFINITIVELY_WITHDRAWN')).toBeNull();
  });
});
