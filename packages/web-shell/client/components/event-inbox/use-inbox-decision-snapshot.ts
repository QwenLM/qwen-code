/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useSyncExternalStore } from 'react';
import type { DaemonClient, DaemonInboxCase } from '@qwen-code/sdk/daemon';
import { hasPendingCaseWakes } from './inbox-case-wake';

export interface InboxDecisionSnapshot {
  cases: readonly DaemonInboxCase[];
  available: boolean;
  failed?: boolean;
  refresh: () => void;
}

const unavailable = { cases: [], available: false } as const;
const disabled: InboxDecisionSnapshot = { ...unavailable, refresh: () => {} };
const WAKE_REFRESH_INTERVAL_MS = 30_000;
const stores = new WeakMap<DaemonClient, Map<string, DecisionStore>>();

function isUnsupported(error: unknown) {
  return (
    typeof error === 'object' &&
    error !== null &&
    'status' in error &&
    (error as { status?: unknown }).status === 404
  );
}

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
  private pollTimer?: number;

  constructor(private readonly client: DaemonClient) {}

  private refresh = () => {
    if (!this.listeners.size) return;
    this.request?.abort();
    const request = new AbortController();
    this.request = request;
    const { signal } = request;
    void readCases(this.client, signal)
      .catch((error) =>
        isUnsupported(error) ? unavailable : { ...unavailable, failed: true },
      )
      .then((result) => {
        if (signal.aborted) return;
        if (this.request === request) this.request = undefined;
        this.snapshot = { ...result, refresh: this.refresh };
        for (const notify of this.listeners) notify();
      });
  };

  private startWakePolling() {
    if (typeof window === 'undefined' || this.pollTimer !== undefined) return;
    this.pollTimer = window.setInterval(() => {
      if (!this.listeners.size) return;
      if (
        !this.snapshot.available ||
        !hasPendingCaseWakes(this.snapshot.cases)
      ) {
        return;
      }
      this.refresh();
    }, WAKE_REFRESH_INTERVAL_MS);
  }

  private stopWakePolling() {
    if (this.pollTimer === undefined) return;
    window.clearInterval(this.pollTimer);
    this.pollTimer = undefined;
  }

  snapshot: InboxDecisionSnapshot = { ...unavailable, refresh: this.refresh };

  subscribe(notify: () => void, release: () => void) {
    this.listeners.add(notify);
    if (!this.request) this.refresh();
    if (this.listeners.size === 1) this.startWakePolling();
    return () => {
      this.listeners.delete(notify);
      if (!this.listeners.size) {
        this.stopWakePolling();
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
