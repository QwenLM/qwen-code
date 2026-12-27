/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  getResourceWatchDiagnosticsSnapshot,
  resetResourceWatchDiagnosticsForTesting,
} from '../../file-watcher/watchDiagnostics.js';
import { ResourceService } from './resourceService.js';

describe('ResourceService watchDiagnostics', () => {
  const tempDirs: string[] = [];

  const createTempDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'qoder-resource-watch-diag-'));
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

  it('tracks cached and idle (users=0) ResourceService projects until dispose', async () => {
    const homeDir = createTempDir();
    const projectDir = createTempDir();
    mkdirSync(join(projectDir, '.qoder'), { recursive: true });
    const service = new ResourceService();
    try {
      await service.initializeUserResources({ homeDir });
      const handle = service.getProjectResource({
        cwd: projectDir,
        homeDir,
        isTrusted: true,
      });
      await handle.ready;

      const activeSnapshot = getResourceWatchDiagnosticsSnapshot();
      expect(activeSnapshot.active_services).toBe(1);
      expect(activeSnapshot.cached_projects).toBe(1);
      expect(activeSnapshot.idle_cached_projects).toBe(0);
      expect(activeSnapshot.cache_watcher_registrations).toBe(2);

      await handle.release();
      const idleSnapshot = getResourceWatchDiagnosticsSnapshot();
      expect(idleSnapshot.cached_projects).toBe(1);
      expect(idleSnapshot.idle_cached_projects).toBe(1);
    } finally {
      await service.dispose();
    }

    const disposedSnapshot = getResourceWatchDiagnosticsSnapshot();
    expect(disposedSnapshot.active_services).toBe(0);
    expect(disposedSnapshot.cached_projects).toBe(0);
  });
});
