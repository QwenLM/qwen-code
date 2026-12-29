/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { FSWatcher } from 'chokidar';
import { closeFileWatcher } from '../utils/file-watcher-cleanup.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { invalidateWorkspaceSkillDir } from './workspace-discovery-cache.js';

const debugLogger = createDebugLogger('SKILL_MANAGER');

export interface SharedSkillWatcherLease {
  readonly ready?: Promise<void>;
  release(): void;
}

export type SkillWatcherAcquirer = (
  watchPath: string,
  onChange: () => void,
  createWatcher: (watchPath: string) => FSWatcher,
) => SharedSkillWatcherLease | undefined;

interface SharedWatcherEntry {
  readonly watcher: FSWatcher;
  readonly listeners: Set<() => void>;
  readonly ready: Promise<void>;
  readonly resolveReady: () => void;
}

const sharedWatchers = new Map<string, SharedWatcherEntry>();

function canonicalWatchPathKey(watchPath: string): string {
  const resolved = path.resolve(watchPath);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Acquires a reference-counted subscription to a process-wide chokidar watcher
 * for `watchPath`.
 *
 * Multiple live `SkillManager` instances in the same daemon/ACP worker share a
 * single native watcher per canonical directory instead of opening duplicate
 * OS file-watch handles per session. The underlying watcher is closed only
 * when the last subscriber releases its lease, preserving
 * `prepareFileWatchersForProcessExit()` behavior on macOS.
 */
export function acquireSharedSkillWatcher(
  watchPath: string,
  onChange: () => void,
  createWatcher: (watchPath: string) => FSWatcher,
): SharedSkillWatcherLease | undefined {
  const key = canonicalWatchPathKey(watchPath);
  let entry = sharedWatchers.get(key);
  if (!entry) {
    let watcher: FSWatcher | undefined;
    const listeners = new Set<() => void>();
    let resolveReady!: () => void;
    const ready = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });
    try {
      watcher = createWatcher(watchPath);
      watcher.once('ready', resolveReady);
      watcher.on('all', () => {
        invalidateWorkspaceSkillDir(watchPath);
        for (const listener of [...listeners]) {
          try {
            listener();
          } catch (error) {
            debugLogger.warn(
              `Skills watcher listener failed for ${watchPath}:`,
              error,
            );
          }
        }
      });
      watcher.on('error', (error) => {
        resolveReady();
        debugLogger.warn(`Skills watcher error for ${watchPath}:`, error);
      });
    } catch (error) {
      resolveReady();
      if (watcher) {
        void closeFileWatcher(watcher).catch(() => {});
      }
      debugLogger.warn(
        `Failed to watch skills directory at ${watchPath}:`,
        error,
      );
      return undefined;
    }

    entry = { watcher, listeners, ready, resolveReady };
    sharedWatchers.set(key, entry);
  }

  const boundEntry = entry;
  // Wrap per lease so two leases passing the same callback reference remain
  // independently ref-counted.
  const subscriber = () => onChange();
  boundEntry.listeners.add(subscriber);
  let resolveLeaseReady!: () => void;
  const leaseReady = new Promise<void>((resolve) => {
    resolveLeaseReady = resolve;
  });
  void boundEntry.ready.then(resolveLeaseReady);
  let released = false;

  return {
    ready: leaseReady,
    release(): void {
      if (released) {
        return;
      }
      released = true;
      resolveLeaseReady();
      boundEntry.listeners.delete(subscriber);
      if (boundEntry.listeners.size > 0) {
        return;
      }
      boundEntry.resolveReady();
      if (sharedWatchers.get(key) === boundEntry) {
        sharedWatchers.delete(key);
      }
      void closeFileWatcher(boundEntry.watcher).catch((error) => {
        debugLogger.warn(
          `Failed to close skills watcher for ${watchPath}:`,
          error,
        );
      });
    },
  };
}

export function getSharedSkillWatcherCountForTesting(): number {
  return sharedWatchers.size;
}
