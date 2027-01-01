/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  unregisterSessionModel,
  unregisterSessionProjectDir,
} from '@qwen-code/qwen-code-core/utils/sessionIdContext.js';

export type ManagedToolEntryState =
  | 'prepared'
  | 'executing'
  | 'cancel_requested'
  | 'settled'
  | 'acknowledged'
  | 'unknown';

function adjustSessionCount(
  counts: Map<string, number>,
  sessionId: string,
  delta: number,
): void {
  const next = (counts.get(sessionId) ?? 0) + delta;
  if (next <= 0) counts.delete(sessionId);
  else counts.set(sessionId, next);
}

function addToSetMap(
  map: Map<string, Set<string>>,
  key: string,
  value: string,
): void {
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  set.add(value);
}

export function hasAny<T>(
  items: Iterable<T>,
  predicate: (item: T) => boolean,
): boolean {
  for (const item of items) {
    if (predicate(item)) return true;
  }
  return false;
}

export function hasPendingSession(
  pendingStarts: ReadonlyMap<unknown, string>,
  sessionId: string,
): boolean {
  for (const pending of pendingStarts.values()) {
    if (pending === sessionId) return true;
  }
  return false;
}

export interface IndexedToolEntry {
  readonly reference: { readonly sessionId: string };
  state: ManagedToolEntryState;
}

/**
 * Maintains O(1) active/unknown/session membership indexes over a
 * ManagedToolExecutor's journal so status, idle, admission, and shutdown
 * checks avoid scanning every historical entry.
 */
export class ManagedToolEntryIndex<TEntry extends IndexedToolEntry> {
  readonly activeEntries = new Set<TEntry>();
  private readonly sessionInFlightCount = new Map<string, number>();
  private readonly sessionUnknownCount = new Map<string, number>();
  private readonly entrySessions = new Set<string>();
  private readonly mcpCallSessions = new Set<string>();

  private adjust(
    entry: TEntry,
    state: ManagedToolEntryState,
    delta: 1 | -1,
  ): void {
    const { sessionId } = entry.reference;
    if (
      state === 'prepared' ||
      state === 'executing' ||
      state === 'cancel_requested'
    ) {
      if (delta > 0) this.activeEntries.add(entry);
      else this.activeEntries.delete(entry);
      adjustSessionCount(this.sessionInFlightCount, sessionId, delta);
    } else if (state === 'unknown') {
      adjustSessionCount(this.sessionUnknownCount, sessionId, delta);
    }
  }

  register(entry: TEntry): void {
    this.entrySessions.add(entry.reference.sessionId);
    this.adjust(entry, entry.state, 1);
  }

  transition(
    entry: TEntry,
    nextState: ManagedToolEntryState,
    onTerminal?: (entry: TEntry) => void,
  ): void {
    if (entry.state === nextState) return;
    this.adjust(entry, entry.state, -1);
    entry.state = nextState;
    this.adjust(entry, nextState, 1);
    if (
      onTerminal &&
      (nextState === 'settled' ||
        nextState === 'acknowledged' ||
        nextState === 'unknown')
    ) {
      onTerminal(entry);
    }
  }

  recordMcpSession(sessionId: string): void {
    this.mcpCallSessions.add(sessionId);
  }

  hasAnyEntryOrMcpSession(sessionId: string): boolean {
    return (
      this.entrySessions.has(sessionId) || this.mcpCallSessions.has(sessionId)
    );
  }

  hasInFlight(sessionId: string): boolean {
    return (this.sessionInFlightCount.get(sessionId) ?? 0) > 0;
  }

  hasUnknown(sessionId: string): boolean {
    return (this.sessionUnknownCount.get(sessionId) ?? 0) > 0;
  }

  isSessionSettled(sessionId: string): boolean {
    return !this.hasInFlight(sessionId) && !this.hasUnknown(sessionId);
  }
}

/**
 * Tracks process-global sessionProjectDir and sessionModel registrations owned
 * by a ManagedToolExecutor so each key is released once its owning sessions
 * (or the executor itself, for shared workspace keys) close.
 */
export class ManagedSessionRegistrationTracker {
  private readonly sessionKeys = new Map<string, Set<string>>();
  private readonly keySessions = new Map<string, Set<string>>();
  private readonly executorKeys = new Set<string>();
  private readonly inFlightResolutions = new Map<string, number>();
  private readonly pendingReleases = new Set<string>();

  addExecutorKeys(keys?: readonly string[]): void {
    for (const key of keys ?? []) {
      this.executorKeys.add(key);
    }
  }

  get pendingReleaseCount(): number {
    return this.pendingReleases.size;
  }

  hasPendingRelease(sessionId: string): boolean {
    return this.pendingReleases.size > 0 && this.pendingReleases.has(sessionId);
  }

  recordSessionKeys(sessionId: string, keys?: readonly string[]): void {
    for (const key of keys ?? []) {
      addToSetMap(this.sessionKeys, sessionId, key);
      addToSetMap(this.keySessions, key, sessionId);
    }
  }

  async trackResolve<
    T extends
      | {
          readonly sessionRegistrationKeys?: readonly string[];
          readonly isActive?: () => boolean;
        }
      | undefined,
  >(
    sessionId: string,
    resolve: () => Promise<T>,
    onFinish: (inactive: boolean) => void,
  ): Promise<T> {
    adjustSessionCount(this.inFlightResolutions, sessionId, 1);
    let inactive = false;
    try {
      const tools = await resolve();
      this.recordSessionKeys(sessionId, tools?.sessionRegistrationKeys);
      inactive = tools?.isActive?.() === false;
      return tools;
    } finally {
      adjustSessionCount(this.inFlightResolutions, sessionId, -1);
      onFinish(inactive);
    }
  }

  releaseOrDefer(sessionId: string, busy: boolean, defer = true): void {
    if (busy || this.inFlightResolutions.has(sessionId)) {
      if (defer) this.pendingReleases.add(sessionId);
      return;
    }
    this.releaseSession(sessionId);
  }

  releaseSession(sessionId: string): void {
    this.pendingReleases.delete(sessionId);
    const keys = this.sessionKeys.get(sessionId);
    if (!keys) return;
    this.sessionKeys.delete(sessionId);
    for (const key of keys) {
      const owners = this.keySessions.get(key);
      if (owners) {
        owners.delete(sessionId);
        if (owners.size > 0) continue;
        this.keySessions.delete(key);
      }
      if (this.executorKeys.has(key)) continue;
      unregisterSessionProjectDir(key);
      unregisterSessionModel(key);
    }
  }

  releaseAll(): void {
    const keys = new Set<string>([
      ...this.keySessions.keys(),
      ...this.executorKeys,
    ]);
    this.sessionKeys.clear();
    this.keySessions.clear();
    this.executorKeys.clear();
    this.inFlightResolutions.clear();
    this.pendingReleases.clear();
    for (const key of keys) {
      unregisterSessionProjectDir(key);
      unregisterSessionModel(key);
    }
  }
}
