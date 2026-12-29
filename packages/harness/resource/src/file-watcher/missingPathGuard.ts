/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  readlinkSync,
  watch as nodeWatch,
  type FSWatcher as NodeFSWatcher,
} from 'node:fs';
import { lstat, readlink, stat } from 'node:fs/promises';
import { basename } from 'node:path';
import type { EntryGuard, MissingPathSegment } from './anchorPlanner.js';
import type { FileWatcherOptions } from './types.js';
import { watchPathKind } from './watchDiagnostics.js';

export interface MissingPathGuardDiagnostics {
  readonly nativeAnchors: number;
  readonly uncNativeAnchors: number;
  readonly pollingAnchors: number;
  readonly uncPollingAnchors: number;
}

const DEFAULT_PROBE_INTERVAL_MS = 2000;
const MAX_FAILED_NATIVE_PARENTS = 256;

function isCaseInsensitivePlatform(): boolean {
  return process.platform === 'win32' || process.platform === 'darwin';
}

function matchesEntryName(reported: string, expected: string): boolean {
  if (reported === expected) return true;
  if (!isCaseInsensitivePlatform()) return false;
  return reported.toLowerCase() === expected.toLowerCase();
}

function extractDirectSegment(rawFilename: string): string {
  const index = rawFilename.search(/[\\/]/);
  return index === -1 ? rawFilename : rawFilename.slice(0, index);
}

function isMissingPathError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

async function pathExistsAsync(targetPath: string): Promise<boolean> {
  try {
    await stat(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function isPathMissingAsync(targetPath: string): Promise<boolean> {
  try {
    await stat(targetPath);
    return false;
  } catch (error) {
    return isMissingPathError(error);
  }
}

function readLinkTargetSync(entryPath: string): string | undefined {
  try {
    return readlinkSync(entryPath);
  } catch {
    return undefined;
  }
}

async function hasSymlinkChangedOrDeletedAsync(
  entryPath: string,
  expectedLinkTarget: string | undefined,
): Promise<boolean> {
  try {
    const stats = await lstat(entryPath);
    if (!stats.isSymbolicLink()) return true;
    if (expectedLinkTarget === undefined) return false;
    const currentTarget = await readlink(entryPath);
    return currentTarget !== expectedLinkTarget;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return isMissingPathError(error) || code === 'EINVAL';
  }
}

interface ParentNativeWatch {
  parentAnchor: string;
  watcher: NodeFSWatcher;
  creationKeys: Set<string>;
  symlinkKeys: Set<string>;
}

interface CreationGuardState {
  key: string;
  segment: MissingPathSegment;
  registrations: Set<number>;
  wantNative: boolean;
  polling: boolean;
  inFlight: boolean;
  pendingRecheck: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

interface SymlinkGuardState {
  key: string;
  guard: EntryGuard;
  childName: string;
  expectedLinkTarget: string | undefined;
  registrations: Set<number>;
  wantNative: boolean;
  polling: boolean;
  inFlight: boolean;
  pendingRecheck: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * Lightweight O(1) guard for non-existent watch targets and symlink entry
 * deletion. Never enumerates parent directory contents or attaches per-sibling
 * pollers; slow or network filesystems degrade to a single-flight async stat
 * on the exact missing child path.
 */
export class MissingPathGuard {
  private readonly probeIntervalMs: number;
  private readonly failedNativeParents = new Set<string>();
  private readonly parentWatches = new Map<string, ParentNativeWatch>();
  private readonly creationGuards = new Map<string, CreationGuardState>();
  private readonly symlinkGuards = new Map<string, SymlinkGuardState>();
  private readonly registrationCreations = new Map<number, string>();
  private readonly registrationSymlinks = new Map<number, Set<string>>();
  private started = false;

  constructor(
    options: FileWatcherOptions,
    private readonly onMissingProgress: (
      registrationIds: readonly number[],
    ) => void,
    private readonly onEntryDeleted: (
      registrationIds: readonly number[],
      entryPath: string,
    ) => void,
  ) {
    const configured = options.pollingIntervalMs;
    this.probeIntervalMs =
      configured !== undefined && Number.isFinite(configured) && configured > 0
        ? configured
        : DEFAULT_PROBE_INTERVAL_MS;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    for (const guard of this.creationGuards.values()) {
      this.activateCreationGuard(guard);
    }
    for (const guard of this.symlinkGuards.values()) {
      this.activateSymlinkGuard(guard);
    }
  }

  stop(): void {
    this.started = false;
    for (const guard of this.creationGuards.values()) {
      if (guard.timer !== undefined) {
        clearTimeout(guard.timer);
        guard.timer = undefined;
      }
      guard.pendingRecheck = false;
    }
    for (const guard of this.symlinkGuards.values()) {
      if (guard.timer !== undefined) {
        clearTimeout(guard.timer);
        guard.timer = undefined;
      }
      guard.pendingRecheck = false;
    }
    this.creationGuards.clear();
    this.symlinkGuards.clear();
    this.registrationCreations.clear();
    this.registrationSymlinks.clear();
    for (const parent of this.parentWatches.values()) {
      this.closeParentWatcher(parent.watcher);
    }
    this.parentWatches.clear();
    this.failedNativeParents.clear();
  }

  retainCreation(
    registrationId: number,
    segment: MissingPathSegment,
    allowNative: boolean,
  ): void {
    this.releaseCreation(registrationId);
    const key = segment.childPath;
    this.registrationCreations.set(registrationId, key);
    let guard = this.creationGuards.get(key);
    if (!guard) {
      guard = {
        key,
        segment,
        registrations: new Set([registrationId]),
        wantNative: allowNative,
        polling: !allowNative,
        inFlight: false,
        pendingRecheck: false,
      };
      this.creationGuards.set(key, guard);
      if (this.started) this.activateCreationGuard(guard);
      return;
    }
    guard.registrations.add(registrationId);
    if (allowNative && !guard.wantNative) {
      guard.wantNative = true;
      if (
        this.started &&
        guard.polling &&
        !this.failedNativeParents.has(guard.segment.parentAnchor)
      ) {
        if (guard.timer !== undefined) {
          clearTimeout(guard.timer);
          guard.timer = undefined;
        }
        guard.polling = false;
        this.activateCreationGuard(guard);
      }
    }
  }

  releaseCreation(registrationId: number): void {
    const key = this.registrationCreations.get(registrationId);
    if (key === undefined) return;
    this.registrationCreations.delete(registrationId);
    const guard = this.creationGuards.get(key);
    if (!guard) return;
    guard.registrations.delete(registrationId);
    if (guard.registrations.size > 0) return;
    if (guard.timer !== undefined) {
      clearTimeout(guard.timer);
      guard.timer = undefined;
    }
    guard.pendingRecheck = false;
    this.creationGuards.delete(key);
    this.detachFromParentWatch(guard.segment.parentAnchor, key, 'creation');
  }

  retainSymlinkGuards(
    registrationId: number,
    guards: readonly EntryGuard[],
    allowNative: boolean,
  ): void {
    this.releaseSymlinkGuards(registrationId);
    if (guards.length === 0) return;
    const keys = new Set<string>();
    this.registrationSymlinks.set(registrationId, keys);
    for (const entryGuard of guards) {
      const key = entryGuard.entry;
      keys.add(key);
      let state = this.symlinkGuards.get(key);
      if (!state) {
        state = {
          key,
          guard: entryGuard,
          childName: basename(entryGuard.entry),
          expectedLinkTarget: readLinkTargetSync(entryGuard.entry),
          registrations: new Set([registrationId]),
          wantNative: allowNative,
          polling: !allowNative,
          inFlight: false,
          pendingRecheck: false,
        };
        this.symlinkGuards.set(key, state);
        if (this.started) this.activateSymlinkGuard(state);
      } else {
        state.registrations.add(registrationId);
      }
    }
  }

  releaseSymlinkGuards(registrationId: number): void {
    const keys = this.registrationSymlinks.get(registrationId);
    if (!keys) return;
    this.registrationSymlinks.delete(registrationId);
    for (const key of keys) {
      const state = this.symlinkGuards.get(key);
      if (!state) continue;
      state.registrations.delete(registrationId);
      if (state.registrations.size > 0) continue;
      if (state.timer !== undefined) {
        clearTimeout(state.timer);
        state.timer = undefined;
      }
      state.pendingRecheck = false;
      this.symlinkGuards.delete(key);
      this.detachFromParentWatch(state.guard.anchor, key, 'symlink');
    }
  }

  releaseAll(registrationId: number): void {
    this.releaseCreation(registrationId);
    this.releaseSymlinkGuards(registrationId);
  }

  getDiagnostics(): MissingPathGuardDiagnostics {
    let nativeAnchors = 0;
    let uncNativeAnchors = 0;
    for (const parentAnchor of this.parentWatches.keys()) {
      nativeAnchors++;
      if (watchPathKind(parentAnchor) === 'unc') uncNativeAnchors++;
    }
    const pollingPaths = new Set<string>();
    for (const guard of this.creationGuards.values()) {
      if (guard.polling) pollingPaths.add(guard.key);
    }
    for (const state of this.symlinkGuards.values()) {
      if (state.polling) pollingPaths.add(state.key);
    }
    let uncPollingAnchors = 0;
    for (const path of pollingPaths) {
      if (watchPathKind(path) === 'unc') uncPollingAnchors++;
    }
    return {
      nativeAnchors,
      uncNativeAnchors,
      pollingAnchors: pollingPaths.size,
      uncPollingAnchors,
    };
  }

  private activateCreationGuard(guard: CreationGuardState): void {
    if (
      guard.wantNative &&
      !this.failedNativeParents.has(guard.segment.parentAnchor) &&
      this.attachToParentWatch(guard.segment.parentAnchor, guard.key, 'creation')
    ) {
      guard.polling = false;
      // Close any TOCTOU window where the child was created right before
      // fs.watch finished registering on the parent directory.
      this.triggerCreationCheck(guard);
      return;
    }
    guard.polling = true;
    this.armCreationTimer(guard);
  }

  private activateSymlinkGuard(state: SymlinkGuardState): void {
    if (
      state.wantNative &&
      !this.failedNativeParents.has(state.guard.anchor) &&
      this.attachToParentWatch(state.guard.anchor, state.key, 'symlink')
    ) {
      state.polling = false;
      this.triggerSymlinkCheck(state);
      return;
    }
    state.polling = true;
    this.armSymlinkTimer(state);
  }

  private attachToParentWatch(
    parentAnchor: string,
    guardKey: string,
    kind: 'creation' | 'symlink',
  ): boolean {
    let parent = this.parentWatches.get(parentAnchor);
    if (!parent) {
      try {
        const watcher = nodeWatch(
          parentAnchor,
          { persistent: false, recursive: false },
          (_eventType, filename) => {
            const active = this.parentWatches.get(parentAnchor);
            if (!active || active.watcher !== watcher) return;
            this.handleParentNativeEvent(active, filename?.toString() ?? '');
          },
        );
        watcher.on('error', () => {
          const active = this.parentWatches.get(parentAnchor);
          if (!active || active.watcher !== watcher) return;
          this.downgradeParentWatch(parentAnchor);
        });
        parent = {
          parentAnchor,
          watcher,
          creationKeys: new Set(),
          symlinkKeys: new Set(),
        };
        this.parentWatches.set(parentAnchor, parent);
      } catch {
        this.rememberFailedNativeParent(parentAnchor);
        return false;
      }
    }
    if (kind === 'creation') parent.creationKeys.add(guardKey);
    else parent.symlinkKeys.add(guardKey);
    return true;
  }

  private detachFromParentWatch(
    parentAnchor: string,
    guardKey: string,
    kind: 'creation' | 'symlink',
  ): void {
    const parent = this.parentWatches.get(parentAnchor);
    if (!parent) return;
    if (kind === 'creation') parent.creationKeys.delete(guardKey);
    else parent.symlinkKeys.delete(guardKey);
    if (parent.creationKeys.size > 0 || parent.symlinkKeys.size > 0) return;
    this.parentWatches.delete(parentAnchor);
    this.closeParentWatcher(parent.watcher);
  }

  private closeParentWatcher(watcher: NodeFSWatcher): void {
    try {
      watcher.on?.('error', () => undefined);
      watcher.close();
    } catch {
      // Ignore close errors on already-failed OS watch handles.
    }
  }

  private rememberFailedNativeParent(parentAnchor: string): void {
    if (
      !this.failedNativeParents.has(parentAnchor) &&
      this.failedNativeParents.size >= MAX_FAILED_NATIVE_PARENTS
    ) {
      const oldest = this.failedNativeParents.values().next().value;
      if (oldest !== undefined) this.failedNativeParents.delete(oldest);
    }
    this.failedNativeParents.add(parentAnchor);
  }

  private downgradeParentWatch(parentAnchor: string): void {
    this.rememberFailedNativeParent(parentAnchor);
    const parent = this.parentWatches.get(parentAnchor);
    if (!parent) return;
    this.parentWatches.delete(parentAnchor);
    this.closeParentWatcher(parent.watcher);

    for (const key of parent.creationKeys) {
      const guard = this.creationGuards.get(key);
      if (!guard) continue;
      guard.polling = true;
      this.triggerCreationCheck(guard);
    }
    for (const key of parent.symlinkKeys) {
      const state = this.symlinkGuards.get(key);
      if (!state) continue;
      state.polling = true;
      this.triggerSymlinkCheck(state);
    }
  }

  private handleParentNativeEvent(
    parent: ParentNativeWatch,
    rawFilename: string,
  ): void {
    if (!this.started) return;
    const parentBase = basename(parent.parentAnchor);
    const wildcard =
      rawFilename === '' || matchesEntryName(rawFilename, parentBase);
    const directSegment = wildcard ? '' : extractDirectSegment(rawFilename);

    for (const key of [...parent.creationKeys]) {
      const guard = this.creationGuards.get(key);
      if (!guard) continue;
      if (wildcard || matchesEntryName(directSegment, guard.segment.childName)) {
        this.triggerCreationCheck(guard);
      }
    }
    for (const key of [...parent.symlinkKeys]) {
      const state = this.symlinkGuards.get(key);
      if (!state) continue;
      if (wildcard || matchesEntryName(directSegment, state.childName)) {
        this.triggerSymlinkCheck(state);
      }
    }
  }

  private armCreationTimer(guard: CreationGuardState): void {
    if (!this.started || !guard.polling || guard.inFlight) return;
    if (guard.timer !== undefined) return;
    if (this.creationGuards.get(guard.key) !== guard) return;
    guard.timer = setTimeout(() => {
      guard.timer = undefined;
      this.triggerCreationCheck(guard);
    }, this.probeIntervalMs);
    guard.timer.unref?.();
  }

  private triggerCreationCheck(guard: CreationGuardState): void {
    if (!this.started || this.creationGuards.get(guard.key) !== guard) return;
    if (guard.inFlight) {
      guard.pendingRecheck = true;
      return;
    }
    if (guard.timer !== undefined) {
      clearTimeout(guard.timer);
      guard.timer = undefined;
    }
    void this.runCreationCheck(guard);
  }

  private async runCreationCheck(guard: CreationGuardState): Promise<void> {
    guard.inFlight = true;
    let shouldNotify = false;
    try {
      if (await pathExistsAsync(guard.segment.childPath)) {
        shouldNotify = true;
      } else if (!guard.polling) {
        // Under native watch, if the watched parent directory itself was
        // removed, rebind upward to the nearest remaining ancestor. Ignore
        // transient network/OS errors (EBUSY/EACCES/EMFILE).
        if (await isPathMissingAsync(guard.segment.parentLogical)) {
          shouldNotify = true;
        }
      }
    } finally {
      guard.inFlight = false;
    }

    if (!this.started || this.creationGuards.get(guard.key) !== guard) return;
    if (shouldNotify) {
      const ids = [...guard.registrations];
      this.onMissingProgress(ids);
      // If any registration remained on this exact guard (e.g. broken symlink
      // where childPath existed briefly or was still missing), keep probing if active.
      if (this.started && this.creationGuards.get(guard.key) === guard) {
        if (guard.pendingRecheck) {
          guard.pendingRecheck = false;
          this.triggerCreationCheck(guard);
        } else if (guard.polling) {
          this.armCreationTimer(guard);
        }
      }
      return;
    }

    if (guard.pendingRecheck) {
      guard.pendingRecheck = false;
      this.triggerCreationCheck(guard);
    } else if (guard.polling) {
      this.armCreationTimer(guard);
    }
  }

  private armSymlinkTimer(state: SymlinkGuardState): void {
    if (!this.started || !state.polling || state.inFlight) return;
    if (state.timer !== undefined) return;
    if (this.symlinkGuards.get(state.key) !== state) return;
    state.timer = setTimeout(() => {
      state.timer = undefined;
      this.triggerSymlinkCheck(state);
    }, this.probeIntervalMs);
    state.timer.unref?.();
  }

  private triggerSymlinkCheck(state: SymlinkGuardState): void {
    if (!this.started || this.symlinkGuards.get(state.key) !== state) return;
    if (state.inFlight) {
      state.pendingRecheck = true;
      return;
    }
    if (state.timer !== undefined) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }
    void this.runSymlinkCheck(state);
  }

  private async runSymlinkCheck(state: SymlinkGuardState): Promise<void> {
    state.inFlight = true;
    let deleted = false;
    try {
      deleted = await hasSymlinkChangedOrDeletedAsync(
        state.guard.entry,
        state.expectedLinkTarget,
      );
    } finally {
      state.inFlight = false;
    }

    if (!this.started || this.symlinkGuards.get(state.key) !== state) return;
    if (deleted) {
      const ids = [...state.registrations];
      this.onEntryDeleted(ids, state.guard.entry);
      return;
    }
    if (state.pendingRecheck) {
      state.pendingRecheck = false;
      this.triggerSymlinkCheck(state);
    } else if (state.polling) {
      this.armSymlinkTimer(state);
    }
  }
}
