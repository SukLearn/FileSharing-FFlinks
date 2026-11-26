/**
 * Thin fetch wrapper for the same-origin REST API.
 *  - cookies are sent automatically (same origin);
 *  - state-changing requests carry the CSRF token from GET /api/auth/csrf;
 *  - errors are normalised into ApiError with the server's error code.
 */

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

let csrfToken: string | null = null;
let csrfPromise: Promise<string> | null = null;

export async function getCsrfToken(force = false): Promise<string> {
  if (force) {
    csrfToken = null;
    csrfPromise = null;
  }
  if (csrfToken) return csrfToken;
  csrfPromise ??= fetch('/api/auth/csrf', { credentials: 'same-origin', cache: 'no-store' })
    .then((r) => r.json())
    .then((j: { csrfToken: string }) => {
      csrfToken = j.csrfToken;
      return j.csrfToken;
    })
    .finally(() => {
      csrfPromise = null;
    });
  return csrfPromise;
}

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

export async function api<T = unknown>(path: string, opts: RequestOptions = {}): Promise<T> {
  const method = opts.method ?? 'GET';
  const send = async (token?: string): Promise<Response> => {
    const headers: Record<string, string> = { Accept: 'application/json', ...opts.headers };
    if (token) headers['X-CSRF-Token'] = token;
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    return fetch(`/api${path}`, {
      method,
      headers,
      credentials: 'same-origin',
      cache: 'no-store',
      signal: opts.signal,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
  };

  const mutating = method !== 'GET';
  let res = await send(mutating ? await getCsrfToken() : undefined);
  if (mutating && res.status === 403) {
    const peek = (await res.clone().json().catch(() => null)) as { error?: { code?: string } } | null;
    if (peek?.error?.code === 'CSRF_FAILED') res = await send(await getCsrfToken(true));
  }
  return parse<T>(res);
}

export async function parse<T>(res: Response): Promise<T> {
  if (res.status === 204) return undefined as T;
  const data = (await res.json().catch(() => null)) as
    | (T & { error?: { code?: string; message?: string } & Record<string, unknown> })
    | null;
  if (!res.ok) {
    const err = data?.error;
    throw new ApiError(res.status, err?.code ?? `HTTP_${res.status}`, err?.message ?? res.statusText, err ?? {});
  }
  return data as T;
}

export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code === 'RATE_LIMITED') {
      const s = Number(err.details.retryAfterSeconds ?? 0);
      return s > 0 ? `${err.message} (retry in ${formatWait(s)})` : err.message;
    }
    return err.message;
  }
  if (err instanceof Error) return err.message;
  return 'Unexpected error';
}

function formatWait(s: number): string {
  if (s < 60) return `${s}s`;
  const m = Math.ceil(s / 60);
  return m < 60 ? `${m} min` : `${Math.ceil(m / 60)} h`;
}
