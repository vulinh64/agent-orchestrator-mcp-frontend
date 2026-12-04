// Thin client for the agent-orchestrator-mcp admin REST API (see docs/admin-api-contract.md).

import type { Agent, ApiErrorBody, QuestionDetail, QuestionSummary, Snapshot, Stats } from './types';

export interface ApiConfig {
  baseUrl: string;
  token: string;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: ApiErrorBody | null,
  ) {
    super(body?.message ?? `HTTP ${status}`);
    this.name = 'ApiError';
  }
}

interface RequestOptions {
  method?: string;
  signal?: AbortSignal;
  headers?: Record<string, string>;
}

export function createApi(getConfig: () => ApiConfig, fetchImpl: typeof fetch = fetch) {
  async function raw(path: string, { method = 'GET', signal, headers = {} }: RequestOptions = {}) {
    const { baseUrl, token } = getConfig();
    const response = await fetchImpl(`${baseUrl.replace(/\/+$/, '')}/api/admin${path}`, {
      method,
      signal,
      cache: 'no-store',
      headers: { Authorization: `Bearer ${token}`, ...headers },
    });
    if (!response.ok) {
      let body: ApiErrorBody | null = null;
      try {
        body = (await response.json()) as ApiErrorBody;
      } catch {
        // Non-JSON error (for example the origin filter's 403); keep the status only.
      }
      throw new ApiError(response.status, body);
    }
    return response;
  }

  async function json<T>(path: string, options?: RequestOptions): Promise<T> {
    const response = await raw(path, options);
    return (response.status === 204 ? null : await response.json()) as T;
  }

  return {
    raw,
    stats: (signal?: AbortSignal) => json<Stats>('/stats', { signal }),
    agents: (signal?: AbortSignal) => json<Snapshot<Agent>>('/agents', { signal }),
    questions: (signal?: AbortSignal) => json<Snapshot<QuestionSummary>>('/questions', { signal }),
    question: (id: string) => json<QuestionDetail>(`/questions/${encodeURIComponent(id)}`),
    deleteAgent: (id: string) => json<null>(`/agents/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    deleteQuestion: (id: string) =>
      json<null>(`/questions/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  };
}

export type Api = ReturnType<typeof createApi>;

/** Errors that retrying will not fix: wrong token, disallowed origin, admin API disabled. */
export function isFatal(error: unknown): boolean {
  return error instanceof ApiError && [401, 403, 404].includes(error.status);
}

export function describeError(error: unknown): string {
  if (error instanceof ApiError) {
    switch (error.status) {
      case 401:
        return 'Unauthorized: check the admin token.';
      case 403:
        return 'Forbidden: this page origin is not in MCP_SECURITY_ALLOWED_ORIGIN_PATTERNS.';
      case 404:
        return error.body?.error === 'not_found' && error.body.message
          ? error.body.message
          : 'Admin API not found: the server has no MCP_ADMIN_TOKEN configured, or the URL is wrong.';
      default:
        return error.message;
    }
  }
  if (error instanceof TypeError) {
    return (
      'Cannot reach the admin API. The server is down, the URL is wrong, or it is a server without ' +
      'the admin API (its missing CORS headers make the browser block the request; see the browser console).'
    );
  }
  return error instanceof Error ? error.message : String(error);
}
