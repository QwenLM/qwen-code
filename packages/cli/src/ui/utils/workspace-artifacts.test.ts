/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { WORKSPACE_CONTENT_SHA256_METADATA_KEY } from '@qwen-code/qwen-code-core/services/session-artifact-persistence.js';
import {
  verifiedArtifactFile,
  workspaceArtifacts,
  type WorkspaceArtifact,
} from './workspace-artifacts.js';

const item: WorkspaceArtifact = {
  id: 'video',
  sessionId: 'current',
  title: 'video',
  kind: 'video',
  source: 'tool',
  retention: 'restorable',
  clientRetained: false,
  createdAt: '2026-12-21',
  updatedAt: '2026-12-21',
  workspacePath: 'out.mp4',
  storage: 'workspace',
  status: 'available',
  sizeBytes: 4,
  metadata: {
    [WORKSPACE_CONTENT_SHA256_METADATA_KEY]: createHash('sha256')
      .update('test')
      .digest('hex'),
  },
};

it('yields current files before reading history, skips unreadable journals and sorts across archives', async () => {
  const listAllProjectSessionIds = vi.fn(async (state: string) =>
    state === 'active' ? ['current', 'bad', 'old'] : ['newer'],
  );
  const readSessionArtifactSnapshot = vi.fn(async (id: string) => {
    if (id === 'bad') throw new Error();
    return {
      artifacts: [
        { ...item, updatedAt: id === 'newer' ? '2026' : '2025' },
        { storage: 'managed', workspacePath: 'hidden.mp4' },
      ],
    };
  });
  const config = {
    getSessionId: () => 'current',
    canUseLocalArtifacts: () => true,
    getChatRecordingService: () => undefined,
    getSessionService: () => ({
      listAllProjectSessionIds,
      readSessionArtifactSnapshot,
    }),
  } as unknown as Config;
  const pages = workspaceArtifacts(config, new AbortController().signal);
  expect((await pages.next()).value).toMatchObject({
    files: [{ sessionId: 'current' }],
  });
  expect(listAllProjectSessionIds).not.toHaveBeenCalled();
  expect((await pages.next()).value).toMatchObject({
    files: [
      { sessionId: 'current' },
      { sessionId: 'newer' },
      { sessionId: 'old' },
    ],
    skipped: 1,
  });
  expect(readSessionArtifactSnapshot).toHaveBeenCalledTimes(4);

  readSessionArtifactSnapshot.mockRejectedValueOnce(
    new Error('current session changed'),
  );
  const retry = workspaceArtifacts(config, new AbortController().signal);
  expect((await retry.next()).value).toEqual({ files: [], skipped: 1 });
  expect((await retry.next()).value).toMatchObject({
    files: [{ sessionId: 'newer' }, { sessionId: 'old' }],
    skipped: 2,
  });
});

it('refuses untrusted files, symlinks, traversal, executables and same-size replacements', async () => {
  const root = await realpath(
    await mkdtemp(path.join(os.tmpdir(), 'artifact-picker-')),
  );
  try {
    const file = path.join(root, item.workspacePath);
    await writeFile(file, 'test');
    await writeFile(path.join(root, 'run.sh'), 'test');
    const check = (workspacePath: string, trusted = true) =>
      verifiedArtifactFile(
        {
          canUseLocalArtifacts: () => trusted,
          storage: { getProjectRoot: () => root },
          getTargetDir: () => path.join(root, '.qwen/worktrees/other'),
        } as unknown as Config,
        { ...item, workspacePath },
        new AbortController().signal,
      );
    expect(await check(item.workspacePath)).toBe(file);
    await mkdir(path.join(root, '..reports'));
    const report = path.join(root, '..reports', 'out.mp4');
    await writeFile(report, 'test');
    expect(await check('..reports/out.mp4')).toBe(report);
    expect(await check('../out.mp4')).toBeUndefined();
    expect(await check(item.workspacePath, false)).toBeUndefined();
    if (process.platform !== 'win32') {
      await symlink(file, path.join(root, 'link.mp4'));
      expect(await check('link.mp4')).toBeUndefined();
    }
    for (const value of ['run.sh', 'folder/../out.mp4', file])
      expect(await check(value)).toBeUndefined();
    await writeFile(file, 'abcd');
    expect(await check(item.workspacePath)).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
