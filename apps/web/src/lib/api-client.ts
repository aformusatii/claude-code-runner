import { type ApiErrorCode, isApiErrorBody } from '@app/shared';

/** Codes that only exist in the browser. */
export type ClientErrorCode = ApiErrorCode | 'NETWORK_ERROR' | 'LOGIN_PAGE' | 'INVALID_RESPONSE';

let apiToken: string | null = null;
let unauthorizedHandler: (() => void) | null = null;

export function setApiToken(token: string | null): void {
  apiToken = token;
}

export function getApiToken(): string | null {
  return apiToken;
}

/** The connection provider registers this to send the user back to Connect. */
export function setUnauthorizedHandler(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

/**
 * Thrown by `apiRequest` for every failed request, so components only ever
 * deal with one error type. `fields` maps form field names to messages.
 */
export class ApiError extends Error {
  readonly status: number;
  readonly code: ClientErrorCode;
  readonly fields: Record<string, string>;

  constructor(status: number, code: ClientErrorCode, message: string, fields: Record<string, string> = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.fields = fields;
  }
}

const LOGIN_PAGE_MESSAGE =
  "The runner's address answered with a login page. Reload the page to sign in again.";

/**
 * Small `fetch` wrapper for our JSON API.
 * - Paths are relative (`/api/...`): Vite proxies them in dev, Hono serves
 *   them on the same origin in production.
 * - Adds the bearer token from memory; it is never put in a URL.
 * - Non-2xx responses become an `ApiError` with the server's code and fields.
 * - An HTML answer (an SSO login page) becomes a readable login error, never
 *   raw HTML.
 */
export async function apiRequest<T>(
  path: string,
  init: RequestInit = {},
  options: { token?: string | null } = {},
): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set('Accept', 'application/json');
  if (init.body !== undefined) headers.set('Content-Type', 'application/json');
  const token = options.token === undefined ? apiToken : options.token;
  if (token) headers.set('Authorization', `Bearer ${token}`);

  const url = import.meta.env.BASE_URL.replace(/\/$/, '') + path;

  let response: Response;
  try {
    response = await fetch(url, { ...init, headers });
  } catch {
    throw new ApiError(0, 'NETWORK_ERROR', "Can't reach the runner. Check your connection and try again.");
  }

  if (response.status === 204) return undefined as T;

  const contentType = response.headers.get('content-type') ?? '';
  const isJson = contentType.includes('application/json');
  const body: unknown = isJson ? await response.json().catch(() => null) : null;

  if (!response.ok) {
    if (isApiErrorBody(body)) {
      if (response.status === 401) unauthorizedHandler?.();
      throw new ApiError(response.status, body.error.code, body.error.message, body.error.fields);
    }
    if (contentType.includes('text/html') || (!isJson && response.status === 200)) {
      throw new ApiError(response.status, 'LOGIN_PAGE', LOGIN_PAGE_MESSAGE);
    }
    if (response.status === 401) unauthorizedHandler?.();
    throw new ApiError(
      response.status,
      'INVALID_RESPONSE',
      response.status === 401
        ? 'Your access token was rejected.'
        : `Unexpected server response (${response.status}).`,
    );
  }

  if (body === null && isJson) {
    throw new ApiError(response.status, 'INVALID_RESPONSE', 'The server sent an empty response. Try again.');
  }
  return body as T;
}

export function isApiError(error: unknown): error is ApiError {
  return error instanceof ApiError;
}

/** A human sentence for any thrown value, for toasts and inline errors. */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return 'Something went wrong. Try again.';
}
