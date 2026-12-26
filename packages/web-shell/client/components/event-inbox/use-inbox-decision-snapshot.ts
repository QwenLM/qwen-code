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

function isCaseStrictlyNewer(
  candidate: DaemonInboxCase,
  current: DaemonInboxCase,
): boolean {
  return (
    isCaseAtLeastAsNew(candidate, current) &&
    !isCaseAtLeastAsNew(current, candidate)
  );
}

function caseIdentity(
  item: Pick<DaemonInboxCase, 'workspaceId' | 'id'>,
): string {
  return JSON.stringify([item.workspaceId, item.id]);
}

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
  private readonly detailRemovals = new Map<string, DaemonInboxCase>();
  private readonly listRemovals = new Map<string, DaemonInboxCase>();
  private readonly recentDetailSyncs = new Map<string, DaemonInboxCase>();
  private readonly pendingListConfirmations = new Set<string>();
  private request?: AbortController;
  private syncChanges?: Map<string, DaemonInboxCase>;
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

  private recordListRemoval(identity: string, item: DaemonInboxCase) {
    const previous = this.listRemovals.get(identity);
    if (!previous || isCaseAtLeastAsNew(item, previous)) {
      this.listRemovals.set(identity, item);
      if (this.listRemovals.size > 200) {
        const oldest = this.listRemovals.keys().next().value;
        if (oldest !== undefined) this.listRemovals.delete(oldest);
      }
    }
  }

  private mergeSyncedCases(
    incoming: readonly DaemonInboxCase[],
    syncChanges: ReadonlyMap<string, DaemonInboxCase>,
  ): { cases: DaemonInboxCase[]; needsConfirmation: boolean } {
    const currentByIdentity = new Map<string, DaemonInboxCase>();
    for (const existing of this.snapshot.cases) {
      const identity = caseIdentity(existing);
      const previous = currentByIdentity.get(identity);
      if (!previous || isCaseAtLeastAsNew(existing, previous)) {
        currentByIdentity.set(identity, existing);
      }
    }
    const incomingByIdentity = new Map<string, DaemonInboxCase>();
    const incomingOrder: string[] = [];
    for (const row of incoming) {
      const identity = caseIdentity(row);
      const previous = incomingByIdentity.get(identity);
      if (!previous) {
        incomingOrder.push(identity);
        incomingByIdentity.set(identity, row);
      } else if (isCaseAtLeastAsNew(row, previous)) {
        incomingByIdentity.set(identity, row);
      }
    }
    const resolved = new Map<string, DaemonInboxCase>();
    let needsConfirmation = false;
    for (const identity of incomingOrder) {
      const row = incomingByIdentity.get(identity)!;
      const current = currentByIdentity.get(identity);
      const synced = syncChanges.get(identity);
      const removal =
        synced && synced.state !== 'awaiting_user'
          ? synced
          : synced
            ? undefined
            : this.detailRemovals.get(identity);
      if (removal) {
        if (isCaseStrictlyNewer(row, removal)) {
          resolved.set(identity, row);
          this.detailRemovals.delete(identity);
        }
        if (synced) needsConfirmation = true;
        continue;
      }
      const baseline = synced ?? current;
      resolved.set(
        identity,
        baseline && isCaseAtLeastAsNew(baseline, row) ? baseline : row,
      );
    }
    for (const existing of this.snapshot.cases) {
      const identity = caseIdentity(existing);
      if (resolved.has(identity) || incomingByIdentity.has(identity)) continue;
      const synced = syncChanges.get(identity);
      if (!synced || synced.state !== 'awaiting_user') continue;
      resolved.set(identity, synced);
      needsConfirmation = true;
    }
    for (const identity of incomingByIdentity.keys()) {
      this.listRemovals.delete(identity);
    }
    for (const [identity, removed] of this.detailRemovals) {
      if (!incomingByIdentity.has(identity)) {
        this.recordListRemoval(identity, removed);
        this.detailRemovals.delete(identity);
      }
    }
    for (const [identity, existing] of currentByIdentity) {
      if (resolved.has(identity) || incomingByIdentity.has(identity)) continue;
      this.recordListRemoval(identity, existing);
    }
    this.pendingListConfirmations.clear();
    const merged: DaemonInboxCase[] = [];
    for (const identity of incomingOrder) {
      const chosen = resolved.get(identity);
      if (chosen) merged.push(chosen);
    }
    for (const [identity, chosen] of resolved) {
      if (!incomingByIdentity.has(identity)) merged.push(chosen);
    }
    return { cases: merged, needsConfirmation };
  }

  private refresh = () => {
    if (!this.listeners.size) return;
    this.request?.abort();
    this.sourceUnavailable = false;
    const request = new AbortController();
    this.request = request;
    const syncChanges = new Map(this.syncChanges);
    for (const [identity, item] of this.recentDetailSyncs) {
      const previous = syncChanges.get(identity);
      if (!previous || isCaseAtLeastAsNew(item, previous)) {
        syncChanges.set(identity, item);
      }
    }
    this.recentDetailSyncs.clear();
    this.syncChanges = syncChanges;
    const { signal } = request;
    void readCases(this.client, signal)
      .then((result) => {
        if (signal.aborted) return;
        if (result.kind === 'unavailable') {
          if (result.reason === 'failed') {
            if (this.request === request) {
              this.request = undefined;
            }
            this.retryableFailure();
            return;
          }
          if (this.request === request) {
            this.request = undefined;
            this.syncChanges = undefined;
          }
          this.detailRemovals.clear();
          this.listRemovals.clear();
          this.recentDetailSyncs.clear();
          this.pendingListConfirmations.clear();
          this.sourceUnavailable = true;
          this.publish([], false, result.reason);
          return;
        }
        if (this.request === request) {
          this.request = undefined;
          this.syncChanges = undefined;
        }
        this.sourceUnavailable = false;
        const { cases, needsConfirmation } = this.mergeSyncedCases(
          result.cases,
          syncChanges,
        );
        this.publish(cases, true);
        if (needsConfirmation) this.refresh();
      })
      .catch(() => {
        if (signal.aborted) return;
        if (this.request === request) {
          this.request = undefined;
        }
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
    let latest = matches[0];
    for (const candidate of matches.slice(1)) {
      if (!latest || isCaseAtLeastAsNew(candidate, latest)) latest = candidate;
    }
    if (latest && !isCaseAtLeastAsNew(item, latest)) return;
    const identity = caseIdentity(item);
    const detailRemoval = this.detailRemovals.get(identity);
    const listRemoval = this.listRemovals.get(identity);
    const removal =
      detailRemoval &&
      (!listRemoval || isCaseAtLeastAsNew(detailRemoval, listRemoval))
        ? detailRemoval
        : listRemoval;
    if (item.state !== 'awaiting_user') {
      if (removal && !isCaseAtLeastAsNew(item, removal)) {
        return;
      }
      if (!detailRemoval || isCaseAtLeastAsNew(item, detailRemoval)) {
        this.detailRemovals.set(identity, item);
      }
      this.listRemovals.delete(identity);
      this.recentDetailSyncs.delete(identity);
      this.pendingListConfirmations.delete(identity);
    } else {
      if (!latest && removal) {
        if (!isCaseStrictlyNewer(item, removal)) {
          if (listRemoval && this.listeners.size) {
            if (!this.pendingListConfirmations.has(identity)) {
              this.pendingListConfirmations.add(identity);
              this.refresh();
            }
          }
          return;
        }
        this.detailRemovals.delete(identity);
        this.listRemovals.delete(identity);
      } else if (detailRemoval && isCaseStrictlyNewer(item, detailRemoval)) {
        this.detailRemovals.delete(identity);
      }
    }
    if (this.syncChanges) {
      const recorded = this.syncChanges.get(identity);
      if (!recorded || isCaseAtLeastAsNew(item, recorded)) {
        this.syncChanges.set(identity, item);
      }
    } else if (item.state === 'awaiting_user') {
      const recorded = this.recentDetailSyncs.get(identity);
      if (!recorded || isCaseAtLeastAsNew(item, recorded)) {
        this.recentDetailSyncs.set(identity, item);
      }
    }
    if (!latest) {
      if (item.state === 'awaiting_user') {
        this.publish(
          [...this.snapshot.cases, item],
          true,
          this.snapshot.reason,
        );
      }
      return;
    }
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
        this.syncChanges = undefined;
        this.detailRemovals.clear();
        this.listRemovals.clear();
        this.recentDetailSyncs.clear();
        this.pendingListConfirmations.clear();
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

export function isInboxDecisionKnownUnavailable(client: DaemonClient): boolean {
  const scopes = stores.get(client);
  if (!scopes || scopes.size === 0) return false;
  let sawKnown = false;
  for (const store of scopes.values()) {
    if (store.snapshot.available) return false;
    if (
      store.snapshot.reason === 'off' ||
      store.snapshot.reason === 'unsupported'
    ) {
      sawKnown = true;
    }
  }
  return sawKnown;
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
