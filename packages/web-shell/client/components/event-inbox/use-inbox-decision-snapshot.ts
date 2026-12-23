/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useSyncExternalStore } from 'react';
import type { DaemonClient, DaemonInboxCase } from '@qwen-code/sdk/daemon';

export type InboxDecisionSnapshotReason = 'off' | 'failed' | 'unsupported';

export interface InboxDecisionSnapshot {
  cases: readonly DaemonInboxCase[];
  available: boolean;
  reason?: InboxDecisionSnapshotReason;
  refresh: () => void;
  revalidate: () => void;
}

const unavailable = { cases: [], available: false } as const;
const unavailableFor = (reason: InboxDecisionSnapshotReason) => ({
  cases: [],
  available: false as const,
  reason,
});
const disabled: InboxDecisionSnapshot = {
  ...unavailable,
  refresh: () => {},
  revalidate: () => {},
};
const stores = new WeakMap<DaemonClient, Map<string, DecisionStore>>();

function isNotFound(error: unknown) {
  return (
    typeof error === 'object' &&
    error !== null &&
    'status' in error &&
    error.status === 404
  );
}

async function readCases(client: DaemonClient, signal: AbortSignal) {
  if (
    typeof client.getInboxAgentStatus !== 'function' ||
    typeof client.listInboxCases !== 'function'
  )
    return unavailableFor('unsupported');
  let status;
  try {
    status = await client.getInboxAgentStatus(signal);
  } catch (error) {
    if (signal.aborted) return unavailable;
    return unavailableFor(isNotFound(error) ? 'unsupported' : 'failed');
  }
  if (signal.aborted) return unavailable;
  if (status.mode === 'off') return unavailableFor('off');
  const cases: DaemonInboxCase[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    if (signal.aborted) return unavailable;
    let page;
    try {
      page = await client.listInboxCases(
        { state: 'awaiting_user', cursor, limit: 100 },
        signal,
      );
    } catch {
      if (signal.aborted) return unavailable;
      return unavailableFor('failed');
    }
    if (signal.aborted) return unavailable;
    cases.push(...page.items.filter((item) => item.state === 'awaiting_user'));
    cursor = page.nextCursor;
    if (cursor) {
      if (seen.has(cursor)) return unavailableFor('failed');
      seen.add(cursor);
    }
  } while (cursor);
  return { cases, available: true };
}

class DecisionStore {
  private readonly listeners = new Set<() => void>();
  private request?: AbortController;

  constructor(private readonly client: DaemonClient) {}

  private refresh = () => {
    if (!this.listeners.size) return;
    this.request?.abort();
    const request = new AbortController();
    this.request = request;
    const { signal } = request;
    void readCases(this.client, signal)
      .catch(() => unavailableFor('failed'))
      .then((result) => {
        if (signal.aborted) return;
        if (this.request === request) this.request = undefined;
        this.snapshot = {
          ...result,
          refresh: this.refresh,
          revalidate: this.revalidate,
        };
        for (const notify of this.listeners) notify();
      });
  };

  private revalidate = () => {
    if (!this.listeners.size || this.request) return;
    this.refresh();
  };

  snapshot: InboxDecisionSnapshot = {
    ...unavailable,
    refresh: this.refresh,
    revalidate: this.revalidate,
  };

  subscribe(notify: () => void, release: () => void) {
    this.listeners.add(notify);
    this.revalidate();
    return () => {
      this.listeners.delete(notify);
      if (!this.listeners.size) {
        this.request?.abort();
        this.request = undefined;
        this.snapshot = {
          ...unavailable,
          refresh: this.refresh,
          revalidate: this.revalidate,
        };
        release();
      }
    };
  }
}

export function useInboxDecisionSnapshot(
  client: DaemonClient,
  scope: string | undefined,
): InboxDecisionSnapshot {
  const subscribe = useCallback(
    (notify: () => void) => {
      if (scope === undefined) return () => {};
      const scopes = stores.get(client) ?? new Map<string, DecisionStore>();
      stores.set(client, scopes);
      const store = scopes.get(scope) ?? new DecisionStore(client);
      scopes.set(scope, store);
      return store.subscribe(notify, () => scopes.delete(scope));
    },
    [client, scope],
  );
  return useSyncExternalStore(
    subscribe,
    () =>
      scope === undefined
        ? disabled
        : (stores.get(client)?.get(scope)?.snapshot ?? disabled),
    () => disabled,
  );
}
