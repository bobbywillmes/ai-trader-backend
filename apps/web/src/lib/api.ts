import { assertAcceptanceApiRouting, resolveApiBaseUrl } from "./api-routing";

const API_BASE_URL = resolveApiBaseUrl(
  import.meta.env.MODE,
  import.meta.env.VITE_API_BASE_URL,
);

if (import.meta.env.MODE === "acceptance") {
  if (typeof window === "undefined") {
    throw new Error("Acceptance API routing requires a browser origin.");
  }
  assertAcceptanceApiRouting(import.meta.env.MODE, API_BASE_URL, window.location.origin);
}

export function getApiUrl(path: string) {
  return new URL(`${API_BASE_URL}${path}`, window.location.origin).href;
}

const TOKEN_STORAGE_KEY = 'ai_trader_admin_token';

export class ApiError extends Error {
  status: number;
  data: unknown;

  constructor(status: number, message: string, data: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.data = data;
  }
}

export function getAdminToken() {
  return localStorage.getItem(TOKEN_STORAGE_KEY);
}

export function setAdminToken(token: string) {
  localStorage.setItem(TOKEN_STORAGE_KEY, token);
}

export function clearAdminToken() {
  localStorage.removeItem(TOKEN_STORAGE_KEY);
}

type ApiRequestOptions = {
  method?: string;
  token?: string | null;
  body?: unknown;
  signal?: AbortSignal;
  cache?: RequestCache;
};

function serializeBody(body: unknown): BodyInit | undefined {
  if (body === undefined || body === null) {
    return undefined;
  }

  if (
    typeof body === 'string' ||
    body instanceof FormData ||
    body instanceof URLSearchParams ||
    body instanceof Blob
  ) {
    return body;
  }

  return JSON.stringify(body);
}

export async function apiRequest<T>(
  path: string,
  options: ApiRequestOptions = {}
): Promise<T> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };

  const body = serializeBody(options.body);

  if (body !== undefined && !(options.body instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
  }

  if (options.token) {
    headers.Authorization = `Bearer ${options.token}`;
  }

  const response = await fetch(`${API_BASE_URL}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body,
    ...(options.signal && { signal: options.signal }),
    ...(options.cache && { cache: options.cache }),
  });

  const responseText = await response.text();

  let data: unknown = null;

  if (responseText) {
    try {
      data = JSON.parse(responseText);
    } catch {
      data = { message: responseText };
    }
  }

  if (!response.ok) {
    const message =
      typeof data === "object" &&
      data !== null &&
      "message" in data &&
      typeof data.message === "string"
        ? data.message
        : `Request failed with status ${response.status}`;

    throw new ApiError(response.status, message, data);
  }

  return data as T;
}

export async function patchSubscription(
  subscriptionId: number,
  payload: {
    enabled?: boolean;
    sizingValue?: number;
    exitProfileKey?: string;
  },
  token: string
) {
  const res = await fetch(`${API_BASE_URL}/api/subscriptions/${subscriptionId}`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(payload),
  });

  const data = await res.json().catch(() => null);

  if (!res.ok) {
    throw new Error(data?.message ?? `Failed to update subscription. Status: ${res.status}`);
  }

  return data;
}
