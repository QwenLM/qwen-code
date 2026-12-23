/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ChokidarBackendPool } from './chokidarBackend.js';
import { FileSystemWatcher } from './fileWatcher.js';
import {
  getResourceWatchDiagnosticsSnapshot,
  resetResourceWatchDiagnosticsForTesting,
  watchPathKind,
} from './watchDiagnostics.js';

describe('watchDiagnostics', () => {
  const tempDirs: string[] = [];

  const createTempDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'qoder-watch-diag-'));
    tempDirs.push(dir);
    return dir;
  };

  beforeEach(() => {
    resetResourceWatchDiagnosticsForTesting();
  });

  afterEach(() => {
    resetResourceWatchDiagnosticsForTesting();
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('classifies paths lexically without exposing raw path segments', () => {
    expect(watchPathKind(String.raw`\\80261509.bcloud.myoas.com\data\am`)).toBe(
      'unc',
    );
    expect(watchPathKind(String.raw`\\?\UNC\server\share\dir`)).toBe('unc');
    expect(watchPathKind('//server/share/dir')).toBe('unc');
    expect(watchPathKind(String.raw`G:\竞对分析\竞对分析`)).toBe(
      'windows_drive',
    );
    expect(watchPathKind('/Users/dev/project')).toBe('posix');
    expect(watchPathKind('relative/dir')).toBe('other');
  });

  it('reports polling watcher fallback counts and clears after stop', async () => {
    const root = createTempDir();
    writeFileSync(join(root, 'a.txt'), 'a');
    writeFileSync(join(root, 'b.txt'), 'b');
    const watcher = new FileSystemWatcher({
      usePolling: true,
      awaitWriteFinish: false,
    });
    watcher.watch(
      {
        path: join(root, '.qoder', 'agents'),
        recursive: true,
        logicalRoot: root,
      },
      () => undefined,
    );

    // Unstarted watchers hold no OS handles and do not appear as active.
    expect(getResourceWatchDiagnosticsSnapshot().active_watchers).toBe(0);

    await watcher.start();
    try {
      const snapshot = getResourceWatchDiagnosticsSnapshot();
      expect(snapshot.active_watchers).toBe(1);
      expect(snapshot.registrations).toBe(1);
      expect(snapshot.fallback_registrations).toBe(1);
      expect(snapshot.polling_anchors).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(snapshot)).not.toContain('qoder-watch-diag-');
    } finally {
      await watcher.stop();
    }

    expect(getResourceWatchDiagnosticsSnapshot().active_watchers).toBe(0);
  });

  it('caps watched entry traversal so large directory maps stay bounded', () => {
    const pool = new ChokidarBackendPool(
      { usePolling: true },
      () => undefined,
      () => false,
    );
    const fakeWatched = new Map<string, { items: { size: number } }>([
      [String.raw`\\host\share\dir1`, { items: { size: 60 } }],
      [String.raw`\\host\share\dir2`, { items: { size: 60 } }],
    ]);
    (
      pool as unknown as {
        watchers: Map<string, { _watched: typeof fakeWatched }>;
      }
    ).watchers.set('flat', { _watched: fakeWatched });

    const diag = pool.getDiagnostics(100, 50);
    expect(diag.usePolling).toBe(true);
    expect(diag.watchedEntries).toBe(100);
    expect(diag.uncWatchedEntries).toBe(100);
    expect(diag.watchedEntriesCapped).toBe(true);
  });
});
