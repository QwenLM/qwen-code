/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useSyncExternalStore } from 'react';
import type { DaemonClient, DaemonInboxCase } from '@qwen-code/sdk/daemon';

export interface InboxDecisionSnapshot {
  cases: readonly DaemonInboxCase[];
  available: boolean;
  refresh: (options?: { reuseInFlight?: boolean }) => void;
}

const unavailable = { cases: [], available: false } as const;
const disabled: InboxDecisionSnapshot = { ...unavailable, refresh: () => {} };
const stores = new WeakMap<DaemonClient, Map<string, DecisionStore>>();

async function readCases(client: DaemonClient, signal: AbortSignal) {
  if (
    typeof client.getInboxAgentStatus !== 'function' ||
    typeof client.listInboxCases !== 'function'
  )
    return unavailable;
  const { mode } = await client.getInboxAgentStatus(signal);
  if (mode === 'off') return unavailable;
  const cases: DaemonInboxCase[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    if (signal.aborted) return unavailable;
    const page = await client.listInboxCases(
      { state: 'awaiting_user', cursor, limit: 100 },
      signal,
    );
    cases.push(...page.items.filter((item) => item.state === 'awaiting_user'));
    cursor = page.nextCursor;
    if (cursor) {
      if (seen.has(cursor)) return unavailable;
      seen.add(cursor);
    }
  } while (cursor);
  return { cases, available: true };
}

class DecisionStore {
  private readonly listeners = new Set<() => void>();
  private request?: AbortController;

  constructor(private readonly client: DaemonClient) {}

  private refresh = (options?: { reuseInFlight?: boolean }) => {
    if (!this.listeners.size) return;
    if (options?.reuseInFlight && this.request) return;
    this.request?.abort();
    const request = new AbortController();
    this.request = request;
    const { signal } = request;
    void readCases(this.client, signal)
      .catch(() => unavailable)
      .then((result) => {
        if (this.request === request) this.request = undefined;
        if (signal.aborted) return;
        this.snapshot = { ...result, refresh: this.refresh };
        for (const notify of this.listeners) notify();
      });
  };

  snapshot: InboxDecisionSnapshot = { ...unavailable, refresh: this.refresh };

  subscribe(notify: () => void, release: () => void) {
    this.listeners.add(notify);
    if (this.listeners.size === 1) this.refresh();
    return () => {
      this.listeners.delete(notify);
      if (!this.listeners.size) {
        this.request?.abort();
        this.request = undefined;
        this.snapshot = { ...unavailable, refresh: this.refresh };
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
