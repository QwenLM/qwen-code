/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export interface ManagedCreatedSessionPrItem {
  readonly number: number;
  readonly url: string;
  readonly state: 'open' | 'merged' | 'closed';
  readonly headRefName?: string;
}

export interface SessionPrRecordClient {
  readonly sessionKey: { readonly workspaceId: string };
  readonly writerId: string;
  ensureWriter(): Promise<void>;
  requireGrant(): { readonly writerGeneration: number };
  json(
    path: string,
    method: 'GET' | 'POST',
    body?: Readonly<Record<string, unknown>>,
    contentionDeadline?: number,
    budgetMs?: number,
    signal?: AbortSignal,
  ): Promise<unknown>;
}

export async function postSessionPrRecord(
  client: SessionPrRecordClient,
  request: {
    readonly prs: readonly ManagedCreatedSessionPrItem[];
    readonly signal?: AbortSignal;
  },
): Promise<void> {
  if (request.prs.length === 0) return;
  request.signal?.throwIfAborted();
  await client.ensureWriter();
  await client.json(
    '/prs:record',
    'POST',
    {
      workspaceId: client.sessionKey.workspaceId,
      writerId: client.writerId,
      writerGeneration: client.requireGrant().writerGeneration,
      prs: request.prs,
    },
    undefined,
    undefined,
    request.signal,
  );
}
