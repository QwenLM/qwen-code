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

export type InboxDecisionSnapshotReason = 'off' | 'failed' | 'unsupported';

export interface InboxDecisionSnapshot {
  cases: readonly DaemonInboxCase[];
  available: boolean;
  reason?: InboxDecisionSnapshotReason;
  refresh: () => void;
  revalidate: () => void;
}

const unavailable = { cases: [], available: false } as const;
const disabled: InboxDecisionSnapshot = {
  ...unavailable,
  refresh: () => {},
  revalidate: () => {},
};
const WAKE_REFRESH_INTERVAL_MS = 30_000;
const stores = new WeakMap<DaemonClient, Map<string, DecisionStore>>();

type ReadCasesResult =
  | { kind: 'ready'; cases: DaemonInboxCase[] }
  | { kind: 'unavailable'; reason: InboxDecisionSnapshotReason };

const unavailableFor = (
  reason: InboxDecisionSnapshotReason,
): ReadCasesResult => ({
  kind: 'unavailable',
  reason,
});

function isNotFound(error: unknown) {
  return (
    typeof error === 'object' &&
    error !== null &&
    'status' in error &&
    error.status === 404
  );
}

async function readCases(
  client: DaemonClient,
  signal: AbortSignal,
): Promise<ReadCasesResult> {
  if (
    typeof client.getInboxAgentStatus !== 'function' ||
    typeof client.listInboxCases !== 'function'
  ) {
    return unavailableFor('unsupported');
  }
  let status;
  try {
    status = await client.getInboxAgentStatus(signal);
  } catch (error) {
    if (signal.aborted) return unavailableFor('failed');
    return unavailableFor(isNotFound(error) ? 'unsupported' : 'failed');
  }
  if (signal.aborted) return unavailableFor('failed');
  if (status.mode === 'off') return unavailableFor('off');
  const cases: DaemonInboxCase[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    if (signal.aborted) return unavailableFor('failed');
    let page;
    try {
      page = await client.listInboxCases(
        { state: 'awaiting_user', cursor, limit: 100 },
        signal,
      );
    } catch {
      if (signal.aborted) return unavailableFor('failed');
      return unavailableFor('failed');
    }
    if (signal.aborted) return unavailableFor('failed');
    cases.push(...page.items.filter((item) => item.state === 'awaiting_user'));
    cursor = page.nextCursor;
    if (cursor) {
      if (seen.has(cursor)) return unavailableFor('failed');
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

  private publish(
    cases: readonly DaemonInboxCase[],
    available: boolean,
    reason?: InboxDecisionSnapshotReason,
  ) {
    this.snapshot = {
      cases,
      available,
      ...(reason ? { reason } : {}),
      refresh: this.refresh,
      revalidate: this.revalidate,
    };
    for (const notify of this.listeners) notify();
  }

  private retryableFailure() {
    if (this.snapshot.available) {
      if (this.snapshot.reason === 'failed') return;
      this.publish(this.snapshot.cases, true, 'failed');
      return;
    }
    if (this.snapshot.reason === 'failed') return;
    this.publish([], false, 'failed');
  }

  private mergeSyncedCases(
    incoming: readonly DaemonInboxCase[],
  ): DaemonInboxCase[] {
    const currentByIdentity = new Map<string, DaemonInboxCase>();
    for (const existing of this.snapshot.cases) {
      const identity = JSON.stringify([existing.workspaceId, existing.id]);
      const previous = currentByIdentity.get(identity);
      if (!previous || isCaseAtLeastAsNew(existing, previous)) {
        currentByIdentity.set(identity, existing);
      }
    }
    const merged: DaemonInboxCase[] = [];
    const indexByIdentity = new Map<string, number>();
    for (const row of incoming) {
      const identity = JSON.stringify([row.workspaceId, row.id]);
      const synced = currentByIdentity.get(identity);
      const chosen = synced && isCaseAtLeastAsNew(synced, row) ? synced : row;
      const index = indexByIdentity.get(identity);
      if (index === undefined) {
        indexByIdentity.set(identity, merged.length);
        merged.push(chosen);
      } else if (isCaseAtLeastAsNew(chosen, merged[index]!)) {
        merged[index] = chosen;
      }
    }
    return merged;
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
          if (result.reason === 'failed') {
            this.retryableFailure();
            return;
          }
          this.sourceUnavailable = true;
          this.publish([], false, result.reason);
          return;
        }
        this.sourceUnavailable = false;
        this.publish(this.mergeSyncedCases(result.cases), true);
      })
      .catch(() => {
        if (signal.aborted) return;
        if (this.request === request) this.request = undefined;
        this.retryableFailure();
      });
  };

  private shouldPollWake() {
    if (!this.listeners.size || this.request || this.sourceUnavailable) {
      return false;
    }
    if (this.snapshot.reason === 'failed') return true;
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

  private revalidate = () => {
    if (!this.listeners.size || this.request) return;
    this.refresh();
  };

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
    if (
      matches.length === 1 &&
      JSON.stringify(matches[0]) === JSON.stringify(item)
    ) {
      return;
    }
    const nextCases: DaemonInboxCase[] = [];
    let placed = false;
    for (const candidate of this.snapshot.cases) {
      if (
        candidate.workspaceId === item.workspaceId &&
        candidate.id === item.id
      ) {
        if (item.state === 'awaiting_user' && !placed) {
          nextCases.push(item);
          placed = true;
        }
        continue;
      }
      nextCases.push(candidate);
    }
    this.publish(nextCases, true, this.snapshot.reason);
  }

  snapshot: InboxDecisionSnapshot = {
    ...unavailable,
    refresh: this.refresh,
    revalidate: this.revalidate,
  };

  subscribe(notify: () => void, release: () => void) {
    this.listeners.add(notify);
    this.revalidate();
    if (this.listeners.size === 1) this.startWakePolling();
    return () => {
      this.listeners.delete(notify);
      if (!this.listeners.size) {
        this.stopWakePolling();
        this.request?.abort();
        this.request = undefined;
        this.sourceUnavailable = false;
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
