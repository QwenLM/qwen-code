/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HostActionStore } from './store.js';

describe('HostActionStore', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'test-host-action-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('falls back to direct write on EXDEV during stage, commit, and receipt update', async () => {
    const store = new HostActionStore(tempDir);
    vi.spyOn(fs, 'rename').mockRejectedValue(
      Object.assign(new Error('EXDEV: cross-device link not permitted'), {
        code: 'EXDEV',
        syscall: 'rename',
      }),
    );

    const staged = await store.stageCompletedResult({
      resultUuid: 'res-1',
      sessionId: 'sess-1',
      requestSetId: 'req-1',
    });
    await store.commitCompletedResult(staged);

    await expect(
      store.getCompletedResult('sess-1', 'res-1'),
    ).resolves.toMatchObject({
      resultUuid: 'res-1',
      sessionId: 'sess-1',
      requestSetId: 'req-1',
    });
    await expect(fs.stat(staged.stagedPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });

    const receipt = {
      schemaVersion: 1 as const,
      actionEventUuid: 'evt-1',
      action: 'helpful' as const,
      parentResultUuid: 'res-1',
      sessionId: 'sess-1',
      requestSetId: 'req-1',
      tracingEventUuid: 'trace-1',
      tracingStatus: 'reported' as const,
      createdAt: new Date().toISOString(),
    };
    await store.updateReceipt(receipt);
    await expect(store.getReceipt('evt-1')).resolves.toEqual(receipt);

    const stagedFiles = await fs.readdir(path.dirname(staged.stagedPath));
    expect(stagedFiles.filter((file) => file.endsWith('.tmp'))).toEqual([]);
  });

  it('rethrows non-fallback rename errors during stage and cleans up temp files', async () => {
    const store = new HostActionStore(tempDir);
    const error = Object.assign(new Error('ENOSPC: no space left on device'), {
      code: 'ENOSPC',
      syscall: 'rename',
    });
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(error);

    await expect(
      store.stageCompletedResult({
        resultUuid: 'res-2',
        sessionId: 'sess-1',
        requestSetId: 'req-2',
      }),
    ).rejects.toBe(error);

    const stagedDir = path.join(
      tempDir,
      'host-actions',
      'result-index',
      '.staged',
    );
    const stagedFiles = await fs.readdir(stagedDir);
    expect(stagedFiles.filter((file) => file.endsWith('.tmp'))).toEqual([]);
  });
});
