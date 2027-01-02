/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import type { BridgeLiveSessionSummaryVersion } from '../bridgeTypes.js';

/**
 * Keep in lockstep with `toSessionSummary` and its helpers
 * (`hasInFlightPromptActivity`, `entryActiveWorkState`, `channelInfoForEntry`):
 * every `SessionEntry` property whose change can alter `listWorkspaceSessions`
 * output must be listed here. Enforced by the AST guard in
 * `live-summary-tracking.test.ts`.
 */
export const LIVE_SUMMARY_ENTRY_KEYS: ReadonlySet<PropertyKey> = new Set([
  'sessionId',
  'workspaceCwd',
  'createdAt',
  'lastTurnEndedAtMs',
  'lastUserPromptAt',
  'recencyAt',
  'displayName',
  'displayNameSource',
  'parentSessionId',
  'sourceType',
  'sourceId',
  'promptActive',
  'goalTurnActive',
  'pendingPromptCount',
  'pendingAgentNotificationCount',
  'sideRequestCount',
  'checkoutSideRequestCount',
  'backgroundTurn',
  'hasRunningBackgroundTasks',
  'turnError',
  'retryStatus',
  'worktree',
  'branch',
  'baseCommit',
  'prs',
  'childHolds',
  'childHoldsAt',
  'artifacts',
  'channel',
  'clientIds',
  'pendingInteractions',
  'mcpAppCalls',
  'deferredRestoreAskUserQuestionPrompts',
]);

export interface LiveSummaryClockEntry {
  readonly workspaceCwd: string;
  readonly childHoldsAt: number | null;
}

export interface LiveSummaryVersionTrackerOptions<
  TEntry extends LiveSummaryClockEntry,
> {
  readonly generation: string;
  readonly boundWorkspace: string;
  readonly canonicalizeWorkspace: (workspaceCwd: string) => string;
  readonly getEntries: () => Iterable<TEntry>;
  readonly getActiveWorkIntervalMs: (entry: TEntry) => number | undefined;
  readonly staleIntervals: number;
}

export interface LiveSummaryVersionTracker<
  TEntry extends LiveSummaryClockEntry = LiveSummaryClockEntry,
> {
  markChanged(): void;
  getVersion(workspaceCwd: string): BridgeLiveSessionSummaryVersion;
  createCountMap<K, V>(): Map<K, V>;
  createNotifyingMap<K, V>(): Map<K, V>;
  createNotifyingSet<T>(): Set<T>;
  trackEntry(target: TEntry): TEntry;
}

function sameEntrySet<T>(
  left: ReadonlySet<T> | null,
  right: ReadonlySet<T> | null,
): boolean {
  const leftSize = left?.size ?? 0;
  const rightSize = right?.size ?? 0;
  if (leftSize !== rightSize) return false;
  if (leftSize === 0) return true;
  for (const item of left!) {
    if (!right!.has(item)) return false;
  }
  return true;
}

export function createLiveSummaryVersionTracker<
  TEntry extends LiveSummaryClockEntry,
>(
  opts: LiveSummaryVersionTrackerOptions<TEntry>,
): LiveSummaryVersionTracker<TEntry> {
  let revision = 0;
  let expiryScanRevision = -1;
  let nextExpiryMs: number | null = null;
  let expiryCheckedAtMs = 0;
  let expiryCacheDirty = true;
  let observedStaleEntries: Set<TEntry> | null = null;

  const markChanged = (): void => {
    revision += 1;
    expiryCacheDirty = true;
    observedStaleEntries = null;
  };

  const syncClockRevision = (now: number): void => {
    if (!expiryCacheDirty && expiryScanRevision === revision) {
      const expired = nextExpiryMs !== null && now > nextExpiryMs;
      const clockRegressedIntoFreshness =
        (observedStaleEntries?.size ?? 0) > 0 && now < expiryCheckedAtMs;
      if (!expired && !clockRegressedIntoFreshness) {
        return;
      }
    }
    let earliestExpiry: number | null = null;
    let currentStaleEntries: Set<TEntry> | null = null;
    for (const entry of opts.getEntries()) {
      if (entry.workspaceCwd !== opts.boundWorkspace) continue;
      if (entry.childHoldsAt === null) continue;
      const intervalMs = opts.getActiveWorkIntervalMs(entry);
      if (intervalMs === undefined) continue;
      const expiresAt = entry.childHoldsAt + intervalMs * opts.staleIntervals;
      if (now <= expiresAt) {
        earliestExpiry =
          earliestExpiry === null
            ? expiresAt
            : Math.min(earliestExpiry, expiresAt);
      } else {
        (currentStaleEntries ??= new Set()).add(entry);
      }
    }
    if (
      expiryScanRevision === revision &&
      !sameEntrySet(observedStaleEntries, currentStaleEntries)
    ) {
      revision += 1;
    }
    observedStaleEntries = currentStaleEntries;
    expiryScanRevision = revision;
    nextExpiryMs = earliestExpiry;
    expiryCheckedAtMs = now;
    expiryCacheDirty = false;
  };

  const trackEntry = (target: TEntry): TEntry => {
    const proxy: TEntry = new Proxy(target, {
      set(obj, prop, value) {
        const had = Reflect.has(obj, prop);
        const prev = Reflect.get(obj, prop, obj);
        const ok = Reflect.set(obj, prop, value, obj);
        if (!ok || !LIVE_SUMMARY_ENTRY_KEYS.has(prop)) {
          return ok;
        }
        if (prop === 'childHolds') {
          const prevMap = prev instanceof Map ? prev : null;
          const nextMap = value instanceof Map ? value : null;
          if (
            !had ||
            (prevMap === null) !== (nextMap === null) ||
            (prevMap !== null &&
              nextMap !== null &&
              prevMap.size > 0 !== nextMap.size > 0)
          ) {
            markChanged();
          }
          return ok;
        }
        if (prop === 'childHoldsAt') {
          if (!had) {
            markChanged();
            return ok;
          }
          if (Object.is(prev, value)) {
            return ok;
          }
          if (typeof prev !== 'number' || typeof value !== 'number') {
            markChanged();
            return ok;
          }
          const intervalMs = opts.getActiveWorkIntervalMs(proxy);
          if (intervalMs === undefined) {
            return ok;
          }
          const staleWindowMs = intervalMs * opts.staleIntervals;
          const prevExpiresAt = prev + staleWindowMs;
          const nextExpiresAt = value + staleWindowMs;
          const now = Date.now();
          const prevObservedStale =
            expiryScanRevision === revision &&
            (observedStaleEntries?.has(proxy) === true ||
              prevExpiresAt < expiryCheckedAtMs);
          const wasFresh =
            !prevObservedStale &&
            now <= prevExpiresAt &&
            value <= prevExpiresAt;
          const isFresh = now <= nextExpiresAt;
          if (wasFresh && isFresh) {
            expiryCacheDirty = true;
          } else {
            markChanged();
          }
          return ok;
        }
        if (!had || !Object.is(prev, value)) {
          markChanged();
        }
        return ok;
      },
      deleteProperty(obj, prop) {
        const had = Reflect.has(obj, prop);
        const ok = Reflect.deleteProperty(obj, prop);
        if (ok && had && LIVE_SUMMARY_ENTRY_KEYS.has(prop)) {
          markChanged();
        }
        return ok;
      },
    });
    return proxy;
  };

  const getVersion = (
    workspaceCwd: string,
  ): BridgeLiveSessionSummaryVersion => {
    if (!path.isAbsolute(workspaceCwd)) {
      return {
        generation: opts.generation,
        revision: 0,
        workspaceMatched: false,
      };
    }
    const key =
      workspaceCwd === opts.boundWorkspace
        ? opts.boundWorkspace
        : opts.canonicalizeWorkspace(workspaceCwd);
    if (key !== opts.boundWorkspace) {
      return {
        generation: opts.generation,
        revision: 0,
        workspaceMatched: false,
      };
    }
    syncClockRevision(Date.now());
    return {
      generation: opts.generation,
      revision,
      workspaceMatched: true,
    };
  };

  return {
    markChanged,
    getVersion,
    createCountMap: <K, V>() => new CountTrackedMap<K, V>(markChanged),
    createNotifyingMap: <K, V>() => new NotifyingMap<K, V>(markChanged),
    createNotifyingSet: <T>() => new NotifyingSet<T>(markChanged),
    trackEntry,
  };
}

/**
 * Map that fires `onChange` only when its entry count changes. Suitable for
 * collections whose summary projection depends solely on `.size` (e.g.
 * `clientIds`, `mcpAppCalls`, `deferredRestoreAskUserQuestionPrompts`,
 * `SessionArtifactStore.artifacts`).
 */
export class CountTrackedMap<K, V> extends Map<K, V> {
  constructor(private readonly onChange: () => void) {
    super();
  }

  override set(key: K, value: V): this {
    const had = this.has(key);
    super.set(key, value);
    if (!had) this.onChange();
    return this;
  }

  override delete(key: K): boolean {
    const deleted = super.delete(key);
    if (deleted) this.onChange();
    return deleted;
  }

  override clear(): void {
    if (this.size === 0) return;
    super.clear();
    this.onChange();
  }
}

/**
 * Map that fires `onChange` whenever membership changes or a key's stored
 * value changes by `Object.is`.
 */
export class NotifyingMap<K, V> extends Map<K, V> {
  constructor(private readonly onChange: () => void) {
    super();
  }

  override set(key: K, value: V): this {
    const had = this.has(key);
    const prev = this.get(key);
    super.set(key, value);
    if (!had || !Object.is(prev, value)) this.onChange();
    return this;
  }

  override delete(key: K): boolean {
    const deleted = super.delete(key);
    if (deleted) this.onChange();
    return deleted;
  }

  override clear(): void {
    if (this.size === 0) return;
    super.clear();
    this.onChange();
  }
}

/**
 * Set that fires `onChange` whenever membership changes.
 */
export class NotifyingSet<T> extends Set<T> {
  constructor(private readonly onChange: () => void) {
    super();
  }

  override add(value: T): this {
    const had = this.has(value);
    super.add(value);
    if (!had) this.onChange();
    return this;
  }

  override delete(value: T): boolean {
    const deleted = super.delete(value);
    if (deleted) this.onChange();
    return deleted;
  }

  override clear(): void {
    if (this.size === 0) return;
    super.clear();
    this.onChange();
  }
}
