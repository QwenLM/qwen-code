/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { SnapshotAnchorRestoreError } from '@qwen-code/qwen-code-core/services/worktree-snapshot-prune.js';
import * as worktreeSnapshotAnchorCleanup from './worktree-snapshot-anchor-cleanup.js';
import {
  DaemonDrainingError,
  deleteDaemonSessions,
  SessionArchiveCoordinator,
} from './session-archive.js';

function writeSessionFile(
  workspaceDir: string,
  sessionId: string,
  state: 'active' | 'archived',
): void {
  const chatsDir = path.join(
    new Storage(workspaceDir).getProjectDir(),
    'chats',
  );
  const targetDir =
    state === 'archived' ? path.join(chatsDir, 'archive') : chatsDir;
  fs.mkdirSync(targetDir, { recursive: true });
  fs.writeFileSync(
    path.join(targetDir, `${sessionId}.jsonl`),
    `${JSON.stringify({
      uuid: 'record-1',
      parentUuid: null,
      sessionId,
      timestamp: '2024-01-01T00:00:00.000Z',
      type: 'user',
      message: { role: 'user', parts: [{ text: 'hello' }] },
      cwd: workspaceDir,
      version: '1.0.0',
    })}\n`,
  );
}

function sessionPath(
  workspaceDir: string,
  sessionId: string,
  state: 'active' | 'archived',
): string {
  const chatsDir = path.join(
    new Storage(workspaceDir).getProjectDir(),
    'chats',
  );
  return path.join(
    state === 'archived' ? path.join(chatsDir, 'archive') : chatsDir,
    `${sessionId}.jsonl`,
  );
}

describe('deleteDaemonSessions failure reporting', () => {
  let runtimeDir: string;
  let workspaceDir: string;

  beforeEach(() => {
    runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-archive-test-'));
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-workspace-'));
    Storage.setRuntimeBaseDir(runtimeDir);
  });

  afterEach(() => {
    Storage.setRuntimeBaseDir(null);
    fs.rmSync(runtimeDir, { recursive: true, force: true });
    fs.rmSync(workspaceDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('rejects a multi-session delete with DaemonDrainingError after the coordinator is sealed', async () => {
    const sessionIds = [
      '550e8400-e29b-41d4-a716-446655440092',
      '550e8400-e29b-41d4-a716-446655440093',
    ];
    for (const sessionId of sessionIds) {
      writeSessionFile(workspaceDir, sessionId, 'active');
    }
    const coordinator = new SessionArchiveCoordinator();
    await coordinator.sealMaintenanceAndWait();

    await expect(
      deleteDaemonSessions({
        sessionIds,
        service: new SessionService(workspaceDir),
        bridge: {
          closeSession: vi.fn().mockResolvedValue(undefined),
          deleteSessionAttachments: vi.fn().mockResolvedValue(undefined),
        },
        coordinator,
      }),
    ).rejects.toThrow(DaemonDrainingError);
    for (const sessionId of sessionIds) {
      expect(
        fs.existsSync(sessionPath(workspaceDir, sessionId, 'active')),
      ).toBe(true);
    }
  });

  it('reports a snapshot-anchor release failure per participating session', async () => {
    const sessionIds = [
      '550e8400-e29b-41d4-a716-446655440094',
      '550e8400-e29b-41d4-a716-446655440095',
    ];
    for (const sessionId of sessionIds) {
      writeSessionFile(workspaceDir, sessionId, 'active');
    }
    const releaseError = new SnapshotAnchorRestoreError(
      workspaceDir,
      `refs/qwen-worktree-snapshots/${sessionIds[0]}`,
      sessionIds[0]!,
      '0'.repeat(40),
      new Error('restore failed'),
    );
    const release = vi
      .spyOn(
        worktreeSnapshotAnchorCleanup,
        'releaseDetachedSnapshotAnchorsIfUnused',
      )
      .mockRejectedValueOnce(releaseError);

    const result = await deleteDaemonSessions({
      sessionIds,
      service: new SessionService(workspaceDir),
      bridge: {
        closeSession: vi.fn().mockResolvedValue(undefined),
        deleteSessionAttachments: vi.fn().mockResolvedValue(undefined),
      },
      coordinator: new SessionArchiveCoordinator(),
      runtimeWorkspaceCwd: workspaceDir,
    });

    expect(release).toHaveBeenCalledOnce();
    expect(result.removed.sort()).toEqual([...sessionIds].sort());
    expect(result.notFound).toEqual([]);
    expect(result.errors.map((entry) => entry.sessionId).sort()).toEqual(
      [...sessionIds].sort(),
    );
    for (const entry of result.errors) {
      expect(entry.error).toContain('Failed to restore snapshot ref');
    }
    for (const sessionId of sessionIds) {
      expect(
        fs.existsSync(sessionPath(workspaceDir, sessionId, 'active')),
      ).toBe(false);
    }
  });
});
