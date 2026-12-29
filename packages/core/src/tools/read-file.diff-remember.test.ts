/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Config } from '../config/config.js';
import { DiffRememberService } from '../services/diff-remember.js';
import { FileReadCache } from '../services/fileReadCache.js';
import { FileDiscoveryService } from '../services/fileDiscoveryService.js';
import { StandardFileSystemService } from '../services/fileSystemService.js';
import { createMockWorkspaceContext } from '../test-utils/mockWorkspaceContext.js';
import { ReadFileTool } from './read-file.js';

describe('ReadFileTool diff-remember integration', () => {
  let tempRootDir: string;
  let fileReadCache: FileReadCache;
  const abortSignal = new AbortController().signal;

  function makeConfig(overrides: Record<string, unknown> = {}): Config {
    return {
      getFileService: () => new FileDiscoveryService(tempRootDir),
      getFileSystemService: () => new StandardFileSystemService(),
      getTargetDir: () => tempRootDir,
      getModel: () => 'test-model',
      getWorkspaceContext: () => createMockWorkspaceContext(tempRootDir),
      getTruncateToolOutputThreshold: () => 2500,
      getTruncateToolOutputLines: () => 500,
      getContentGeneratorConfig: () => ({ modalities: {} }),
      getFileReadCache: () => fileReadCache,
      getFileReadCacheDisabled: () => false,
      getUsageStatisticsEnabled: () => false,
      ...overrides,
    } as unknown as Config;
  }

  async function put(file: string, content: string): Promise<string> {
    const filePath = path.join(tempRootDir, file);
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
    await fsp.writeFile(filePath, content);
    return filePath;
  }

  async function read(
    params: string | { file_path: string; offset?: number; limit?: number },
    tool = new ReadFileTool(makeConfig()),
  ) {
    const normalized =
      typeof params === 'string' ? { file_path: params } : params;
    return tool.build(normalized).execute(abortSignal);
  }

  beforeEach(async () => {
    tempRootDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'read-diff-rem-'));
    fileReadCache = new FileReadCache();
  });

  afterEach(async () => {
    await fsp.rm(tempRootDir, { recursive: true, force: true });
  });

  it('re-arms diff-remember after LRU eviction on a fast-path read', async () => {
    const service = new DiffRememberService(fileReadCache);
    const first = await put('lru-first.txt', 'old\n');
    await read(first);
    for (let i = 0; i < 100; i += 1) {
      await read(await put(`lru-${i}.txt`, `value-${i}\n`));
    }
    expect(service.getSnapshot(first)).toBeUndefined();
    const fastTool = new ReadFileTool(
      makeConfig({
        getDiffRememberEnabled: () => true,
        getDiffRememberService: () => service,
      }),
    );
    await read(first, fastTool);
    await service.collectPromptReminder(fileReadCache);
    await fsp.writeFile(first, 'new\n', 'utf8');
    await expect(
      service.collectPromptReminder(fileReadCache),
    ).resolves.toContain('1\tnew');
  });

  it('captures ranged read snapshots through the disk fallback', async () => {
    const service = new DiffRememberService(fileReadCache);
    const filePath = await put('ranged.txt', 'one\ntwo\nthree\n');
    await read({ file_path: filePath, offset: 0, limit: 2 });
    await service.collectPromptReminder(fileReadCache);
    await fsp.writeFile(filePath, 'one\nchanged\nthree\n', 'utf8');
    const reminder = await service.collectPromptReminder(fileReadCache);
    expect(reminder).toContain('2\tchanged');
  });
});
