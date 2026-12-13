import { API_BASE, IS_MOCK } from './config';
import { mockFetch } from './mock';

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** RFC 7807 problem details, as returned by the Users service; gateway errors are mapped into the same shape. */
export class ApiError extends Error {
  status: number;
  title: string;
  detail: string;
  body: unknown;
  constructor(status: number, title: string, detail: string, body: unknown) {
    super(detail || title);
    this.status = status;
    this.title = title;
    this.detail = detail;
    this.body = body;
  }
  get isNetwork() {
    return this.status === 0;
  }
}

export interface RawResponse {
  status: number;
  ok: boolean;
  ms: number;
  headers: Record<string, string>;
  body: unknown;
  text: string;
}

let tokenGetter: () => string | null = () => null;
let unauthorizedHandler: () => void = () => {};

/** Wired up by the auth provider so every call can attach the token and react to expiry. */
export function configureApi(opts: { getToken: () => string | null; onUnauthorized: () => void }) {
  tokenGetter = opts.getToken;
  unauthorizedHandler = opts.onUnauthorized;
}

export function currentToken() {
  return tokenGetter();
}

const doFetch = (url: string, init: RequestInit) => (IS_MOCK ? mockFetch(url, init) : fetch(API_BASE + url, init));

/** Low-level request: never throws on HTTP status, used by the API console and health probes. */
export async function rawRequest(
  method: Method,
  path: string,
  opts: { body?: unknown; auth?: boolean; signal?: AbortSignal; headers?: Record<string, string> } = {},
): Promise<RawResponse> {
  const headers: Record<string, string> = { Accept: 'application/json', ...opts.headers };
  const token = opts.auth === false ? null : tokenGetter();
  if (token) headers.Authorization = `Bearer ${token}`;
  let body: string | undefined;
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
  }
  const started = performance.now();
  let res: Response;
  try {
    res = await doFetch(path, { method, headers, body, signal: opts.signal });
  } catch (e) {
    if ((e as Error).name === 'AbortError') throw e;
    return { status: 0, ok: false, ms: performance.now() - started, headers: {}, body: null, text: String(e) };
  }
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    /* keep text */
  }
  const h: Record<string, string> = {};
  res.headers.forEach((v, k) => (h[k] = v));
  return { status: res.status, ok: res.ok, ms: performance.now() - started, headers: h, body: parsed, text };
}

function toError(r: RawResponse): ApiError {
  if (r.status === 0) {
    return new ApiError(0, 'Network error', 'Could not reach the API gateway. Check your connection or the gateway URL.', null);
  }
  const b = r.body as Record<string, unknown> | null;
  const title = (b && typeof b === 'object' && typeof b.title === 'string' && b.title) || defaultTitle(r.status);
  const detail =
    (b && typeof b === 'object' && ((typeof b.detail === 'string' && b.detail) || (typeof b.message === 'string' && b.message))) ||
    (typeof r.body === 'string' && r.body.length < 200 ? r.body : '') ||
    '';
  return new ApiError(r.status, title, detail, r.body);
}

function defaultTitle(status: number) {
  if (status === 401) return 'Unauthorized';
  if (status === 403) return 'Forbidden';
  if (status === 404) return 'Not Found';
  if (status === 409) return 'Conflict';
  if (status === 429) return 'Too Many Requests';
  if (status >= 500) return 'Service unavailable';
  return `Error ${status}`;
}

/** High-level request: throws ApiError on failure and signs the user out if their token was rejected. */
export async function api<T = unknown>(
  method: Method,
  path: string,
  opts: { body?: unknown; auth?: boolean; signal?: AbortSignal; headers?: Record<string, string> } = {},
): Promise<T> {
  const sentToken = opts.auth !== false && !!tokenGetter();
  const r = await rawRequest(method, path, opts);
  if (r.ok) return r.body as T;
  if (r.status === 401 && sentToken) unauthorizedHandler();
  throw toError(r);
}

/**
 * GET a file (for example an invoice PDF, with Accept: application/pdf) and return it as a Blob.
 * Throws ApiError like api() when the service answers with an error.
 */
export async function downloadBlob(path: string, accept: string): Promise<Blob> {
  const headers: Record<string, string> = { Accept: accept };
  const token = tokenGetter();
  if (token) headers.Authorization = `Bearer ${token}`;
  let res: Response;
  try {
    res = await doFetch(path, { method: 'GET', headers });
  } catch (e) {
    throw new ApiError(0, 'Network error', String(e), null);
  }
  if (res.ok) return res.blob();
  const text = await res.text();
  let body: unknown = text;
  try { body = text ? JSON.parse(text) : null; } catch { /* keep text */ }
  if (res.status === 401 && token) unauthorizedHandler();
  throw toError({ status: res.status, ok: false, ms: 0, headers: {}, body, text });
}

/** User-facing explanation for a failed call, with the owning group named where it helps. */
export function describeError(e: unknown, owner?: string): { title: string; detail: string } {
  if (!(e instanceof ApiError)) return { title: 'Something went wrong', detail: String((e as Error)?.message ?? e) };
  const who = owner ? `The ${owner} service` : 'The service';
  switch (true) {
    case e.status === 0:
      return { title: 'Can’t reach the gateway', detail: e.detail };
    case e.status === 401:
      return { title: 'Please sign in', detail: 'Your session is missing or has expired.' };
    case e.status === 403:
      return { title: 'Not allowed', detail: e.detail || 'Your account roles don’t permit this action.' };
    case e.status === 404:
      return { title: 'Not found', detail: e.detail || `${who} doesn’t expose this endpoint.` };
    case e.status === 429:
      return {
        title: 'Slow down',
        detail: e.detail && e.detail !== 'Too Many Requests'
          ? e.detail
          : 'The gateway is rate-limiting requests. Try again in a moment.',
      };
    case e.status >= 500:
      return {
        title: `${owner ?? 'Service'} unavailable`,
        detail: `${who} didn’t respond correctly (HTTP ${e.status}). It may not be deployed yet, or the gateway still points at a placeholder URL.`,
      };
    default:
      return { title: e.title, detail: e.detail };
  }
}
