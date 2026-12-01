import { apiRequest, getApiUrl } from "../../lib/api";
import { isTradingViewRecovery } from "./tradingViewRecovery";
import { isRelatedAttentionPage } from "./tradingViewRelatedAttention";
import type { CreateBinding, CreateSource, ListResult, OperationsResult, Resources, Section, Source, UpdateBinding, UpdateSource, Revision, AuthorityMode } from "./types";
const root = "/api/external-signal-admin";
export async function getRelatedTradingViewAttention(
  accountId: number, intentId: number, token: string, beforeId: number | null, signal: AbortSignal,
) {
  const query = beforeId === null ? '' : `?beforeId=${beforeId}`;
  const result = await apiRequest<unknown>(
    `/api/operational-attention/trading-accounts/${accountId}/order-intents/${intentId}/related${query}`,
    { token, signal, cache: 'no-store' },
  );
  signal.throwIfAborted();
  if (!isRelatedAttentionPage(result, accountId, intentId, beforeId)) {
    throw new Error('Invalid related Operational Attention response.');
  }
  return result;
}
export async function getTradingViewRecovery(accountId: number, intentId: number, token: string, signal: AbortSignal) {
  const result = await apiRequest<unknown>(
    `/api/order-intents/trading-accounts/${accountId}/${intentId}/tradingview-recovery`,
    { token, signal, cache: 'no-store' },
  );
  if (!isTradingViewRecovery(result) || result.tradingAccountId !== accountId || result.orderIntentId !== intentId) {
    throw new Error('Recovery response did not match the requested intent.');
  }
  return result;
}
export function listExternalSignals<K extends Section>(section: K, query: string, token: string | null) {
  return apiRequest<ListResult<K>>(`${root}/${section}?${query}`, { token });
}
export function getExternalSignal<K extends Section>(section: K, id: number, token: string | null) {
  return apiRequest<Resources[K]>(`${root}/${section}/${id}`, { token });
}
export function listExternalSignalOperations(query:string,token:string|null){return apiRequest<OperationsResult>(`${root}/operations?${query}`,{token});}
export function getExternalSignalOperation(id:number,token:string|null){return apiRequest<Resources['operations']>(`${root}/operations/${id}`,{token});}
export function requeueCorrelationWork(id:number,token:string|null){return apiRequest(`${root}/correlation-work/${id}/requeue`,{method:'POST',token,body:{confirm:true}});}
export function getExecutionRollouts(token:string|null){return apiRequest<unknown>(`${root}/execution-rollouts`,{token});}
export function getDispatchStatus(token:string|null){return apiRequest<unknown>(`${root}/broker-dispatch-state`,{token});}
export function getEntryExecutionAuthorizations(accountId:number,assignmentId:number,token:string|null){return apiRequest<unknown>(`${root}/accounts/${accountId}/assignments/${assignmentId}/entry-execution-authorizations`,{token});}
export async function getSourceCatalog(token: string | null) {
  const sources: Source[] = [];
  let page = 1;
  // The existing API is paginated. Never silently truncate selectors at 100.
  while (true) {
    const result = await listExternalSignals("sources", `page=${page}&pageSize=100`, token);
    sources.push(...result.sources);
    if (page >= result.pagination.totalPages) return [...new Map(sources.map(source => [source.id, source])).values()];
    page++;
  }
}
export function createSource(input: CreateSource, token: string | null) {
  return apiRequest<Source>(`${root}/sources`, { method: "POST", token, body: input });
}
export function regenerateSource(id: number, token: string | null) {
  return apiRequest<Source>(`${root}/sources/${id}/regenerate-webhook`, { method: "POST", token });
}
export function updateSource(id: number, input: UpdateSource, token: string | null) {
  return apiRequest<Source>(`${root}/sources/${id}`, { method: "PATCH", token, body: input });
}
export function createBinding(input: CreateBinding, token: string | null) {
  return apiRequest<Resources["bindings"]>(`${root}/bindings`, { method: "POST", token, body: input });
}
export function updateBinding(id: number, input: UpdateBinding, token: string | null) {
  return apiRequest<Resources["bindings"]>(`${root}/bindings/${id}`, { method: "PATCH", token, body: input });
}
export function webhookUrl(webhookKey: string) { return getApiUrl(`/api/external-signals/${encodeURIComponent(webhookKey)}`); }
export function listRevisions(id: number, token: string | null) {
  return apiRequest<Revision[]>(`${root}/bindings/${id}/revisions`, { token });
}
export function changeRevision(id: number, action: "prepare" | "activate" | "retire" | "authority", revisionId: number | null, changeNote: string, token: string | null, authority?: { authorityMode: AuthorityMode; confirmTradeEligible: boolean }) {
  return apiRequest<Revision>(`${root}/bindings/${id}/revisions${action === "prepare" ? "" : `/${revisionId}/${action}`}`, {
    method: action === "authority" ? "PATCH" : "POST", token, body: action === "prepare" ? { ...(changeNote.trim() ? { changeNote: changeNote.trim() } : {}), ...authority } : action === "authority" ? authority : {},
  });
}

export function getSourceWebhook(id: number, token: string | null) { return apiRequest<{ webhookKey: string }>(`${root}/sources/${id}/webhook`, { token }); }
