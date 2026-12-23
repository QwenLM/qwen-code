/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useSyncExternalStore } from 'react';
import type { DaemonClient, DaemonInboxCase } from '@qwen-code/sdk/daemon';
import {
  hasCaseWakeEntries,
  hasPendingCaseWakes,
  isCaseAtLeastAsNew,
} from './inbox-case-wake';

export interface InboxDecisionSnapshot {
  cases: readonly DaemonInboxCase[];
  available: boolean;
  refresh: () => void;
}

const unavailable = { cases: [], available: false } as const;
const disabled: InboxDecisionSnapshot = { ...unavailable, refresh: () => {} };
const WAKE_REFRESH_INTERVAL_MS = 30_000;
const stores = new WeakMap<DaemonClient, Map<string, DecisionStore>>();

type ReadCasesResult =
  | { kind: 'ready'; cases: DaemonInboxCase[] }
  | { kind: 'unavailable' };

const unavailableResult: ReadCasesResult = { kind: 'unavailable' };

async function readCases(
  client: DaemonClient,
  signal: AbortSignal,
): Promise<ReadCasesResult> {
  if (
    typeof client.getInboxAgentStatus !== 'function' ||
    typeof client.listInboxCases !== 'function'
  )
    return unavailableResult;
  const { mode } = await client.getInboxAgentStatus(signal);
  if (mode === 'off') return unavailableResult;
  const cases: DaemonInboxCase[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    if (signal.aborted) return unavailableResult;
    const page = await client.listInboxCases(
      { state: 'awaiting_user', cursor, limit: 100 },
      signal,
    );
    cases.push(...page.items.filter((item) => item.state === 'awaiting_user'));
    cursor = page.nextCursor;
    if (cursor) {
      if (seen.has(cursor)) {
        throw new Error('inbox cases cursor cycle');
      }
      seen.add(cursor);
    }
  } while (cursor);
  return { kind: 'ready', cases };
}

class DecisionStore {
  private readonly listeners = new Set<() => void>();
  private request?: AbortController;
  private pollTimer?: number;
  private sourceUnavailable = false;

  constructor(private readonly client: DaemonClient) {}

  private publish(cases: readonly DaemonInboxCase[], available: boolean) {
    this.snapshot = { cases, available, refresh: this.refresh };
    for (const notify of this.listeners) notify();
  }

  private refresh = () => {
    if (!this.listeners.size) return;
    this.request?.abort();
    this.sourceUnavailable = false;
    const request = new AbortController();
    this.request = request;
    const { signal } = request;
    void readCases(this.client, signal)
      .then((result) => {
        if (signal.aborted) return;
        if (this.request === request) this.request = undefined;
        if (result.kind === 'unavailable') {
          this.sourceUnavailable = true;
          this.publish(unavailable.cases, false);
          return;
        }
        this.publish(result.cases, true);
      })
      .catch(() => {
        if (signal.aborted) return;
        if (this.request === request) this.request = undefined;
      });
  };

  private shouldPollWake() {
    if (!this.listeners.size || this.request || this.sourceUnavailable) {
      return false;
    }
    if (this.snapshot.available) {
      return hasPendingCaseWakes(this.snapshot.cases);
    }
    return hasCaseWakeEntries();
  }

  private startWakePolling() {
    if (typeof window === 'undefined' || this.pollTimer !== undefined) return;
    this.pollTimer = window.setInterval(() => {
      if (!this.shouldPollWake()) return;
      this.refresh();
    }, WAKE_REFRESH_INTERVAL_MS);
  }

  private stopWakePolling() {
    if (this.pollTimer === undefined) return;
    window.clearInterval(this.pollTimer);
    this.pollTimer = undefined;
  }

  syncCase(item: DaemonInboxCase) {
    if (!this.snapshot.available) return;
    const matches = this.snapshot.cases.filter(
      (candidate) =>
        candidate.workspaceId === item.workspaceId && candidate.id === item.id,
    );
    if (matches.length === 0) return;
    let latest = matches[0]!;
    for (const candidate of matches.slice(1)) {
      if (isCaseAtLeastAsNew(candidate, latest)) latest = candidate;
    }
    if (!isCaseAtLeastAsNew(item, latest)) return;
    const nextCases = this.snapshot.cases.filter(
      (candidate) =>
        !(
          candidate.workspaceId === item.workspaceId && candidate.id === item.id
        ),
    );
    if (item.state === 'awaiting_user') nextCases.push(item);
    this.publish(nextCases, true);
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
        this.sourceUnavailable = false;
        this.snapshot = { ...unavailable, refresh: this.refresh };
        release();
      }
    };
  }
}

export function syncInboxDecisionCase(
  client: DaemonClient,
  item: DaemonInboxCase,
): void {
  const scopes = stores.get(client);
  if (!scopes) return;
  for (const store of scopes.values()) store.syncCase(item);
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
