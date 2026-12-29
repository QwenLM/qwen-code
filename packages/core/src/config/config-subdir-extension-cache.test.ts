/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToolRegistry } from '../tools/tool-registry.js';
import { Config } from './config.js';
import type { WorkspaceSessionCache } from './workspace-session-cache.js';

describe('Config subdir extension cache root & skipToolWarmup', () => {
  const temps: string[] = [];
  afterEach(() => {
    for (const dir of temps.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    vi.restoreAllMocks();
  });

  it('hydrates extension cache using storageTargetDir (workspace root) instead of subdir targetDir and honors skipToolWarmup', async () => {
    const wsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-cfg-subdir-'));
    temps.push(wsRoot);
    const subDir = path.join(wsRoot, 'packages', 'sub');
    fs.mkdirSync(subDir, { recursive: true });

    let observedCwd: string | undefined;
    const workspaceSessionCache: WorkspaceSessionCache = {
      getExtensionSnapshot: vi.fn((dims) => {
        observedCwd = dims.cwd;
        return [];
      }),
      setExtensionSnapshot: vi.fn(),
    } as unknown as WorkspaceSessionCache;
    const warmSpy = vi.spyOn(ToolRegistry.prototype, 'warmAll');
    const memSpy = vi.spyOn(Config.prototype, 'refreshHierarchicalMemory');

    const config = new Config({
      sessionId: 'subdir-ext-cache-test',
      targetDir: subDir,
      storageTargetDir: wsRoot,
      cwd: subDir,
      debugMode: false,
      model: 'test-model',
      trustedFolder: true,
    });

    await config.initialize({
      skipLlmInitialization: true,
      skipMcpDiscovery: true,
      skipFileWatching: true,
      skipSkillManager: true,
      lightweightBootstrap: true,
      workspaceSessionCache,
    });

    expect(observedCwd).toBe(path.resolve(wsRoot));
    expect(warmSpy).not.toHaveBeenCalled();
    expect(memSpy).not.toHaveBeenCalled();
    await config.shutdown();
  });
});
