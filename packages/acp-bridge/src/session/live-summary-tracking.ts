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
  'parentSessionId',
  'sourceType',
  'sourceId',
  'promptActive',
  'goalTurnActive',
  'pendingPromptCount',
  'pendingAgentNotificationCount',
  'sideRequestCount',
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

export interface LiveSummaryVersionTracker {
  markChanged(): void;
  getVersion(workspaceCwd: string): BridgeLiveSessionSummaryVersion;
  createCountMap<K, V>(): Map<K, V>;
  createNotifyingMap<K, V>(): Map<K, V>;
  createNotifyingSet<T>(): Set<T>;
  trackEntry<T extends object>(target: T): T;
}

export function createLiveSummaryVersionTracker<
  TEntry extends LiveSummaryClockEntry,
>(opts: LiveSummaryVersionTrackerOptions<TEntry>): LiveSummaryVersionTracker {
  let revision = 0;
  let expiryScanRevision = -1;
  let nextExpiryMs: number | null = null;
  let expiryCheckedAtMs = 0;
  let hasStaleChildHolds = false;

  const markChanged = (): void => {
    revision += 1;
  };

  const syncClockRevision = (now: number): void => {
    if (expiryScanRevision === revision) {
      const expired = nextExpiryMs !== null && now > nextExpiryMs;
      const clockRegressedIntoFreshness =
        hasStaleChildHolds && now < expiryCheckedAtMs;
      if (!expired && !clockRegressedIntoFreshness) {
        return;
      }
      revision += 1;
    }
    let earliestExpiry: number | null = null;
    let sawStale = false;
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
        sawStale = true;
      }
    }
    expiryScanRevision = revision;
    nextExpiryMs = earliestExpiry;
    expiryCheckedAtMs = now;
    hasStaleChildHolds = sawStale;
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
    trackEntry: <T extends object>(target: T) =>
      trackLiveSummaryEntry(target, markChanged),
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

/**
 * Wraps `target` in a lightweight write-tracking Proxy that fires `onChange`
 * whenever any property in `trackedKeys` is added, deleted, or assigned a
 * different value (`!Object.is`). Reads pass straight through without a `get`
 * trap.
 */
export function trackLiveSummaryEntry<T extends object>(
  target: T,
  onChange: () => void,
): T {
  return trackObjectProperties(target, LIVE_SUMMARY_ENTRY_KEYS, onChange);
}

export function trackObjectProperties<T extends object>(
  target: T,
  trackedKeys: ReadonlySet<PropertyKey>,
  onChange: () => void,
): T {
  return new Proxy(target, {
    set(obj, prop, value) {
      const had = Reflect.has(obj, prop);
      const prev = Reflect.get(obj, prop, obj);
      const ok = Reflect.set(obj, prop, value, obj);
      if (ok && trackedKeys.has(prop) && (!had || !Object.is(prev, value))) {
        onChange();
      }
      return ok;
    },
    deleteProperty(obj, prop) {
      const had = Reflect.has(obj, prop);
      const ok = Reflect.deleteProperty(obj, prop);
      if (ok && had && trackedKeys.has(prop)) {
        onChange();
      }
      return ok;
    },
  });
}
