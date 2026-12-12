/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export interface DaemonRestJsonOptions {
  signal?: AbortSignal;
  clientId?: string;
}

export interface DaemonPostJsonContext {
  readonly baseUrl: string;
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
  readonly headers: (
    extra?: Record<string, string>,
    clientId?: string,
  ) => Record<string, string>;
  readonly failOnError: (res: Response, label: string) => Promise<Error>;
}

export async function postDaemonJsonNoTimeout<T>(
  ctx: DaemonPostJsonContext,
  path: string,
  label: string,
  opts?: DaemonRestJsonOptions,
): Promise<T> {
  const res = await ctx.fetch(`${ctx.baseUrl}${path}`, {
    method: 'POST',
    headers: ctx.headers(
      { 'Content-Type': 'application/json' },
      opts?.clientId,
    ),
    body: '{}',
    ...(opts?.signal ? { signal: opts.signal } : {}),
  });
  if (!res.ok) throw await ctx.failOnError(res, label);
  return (await res.json()) as T;
}
