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
import {
  deleteDaemonSessionIfOrphan,
  deleteDaemonSessions,
  SessionArchiveCoordinator,
} from './session-archive.js';

describe('deleteDaemonSessions attachment cleanup after transcript removal', () => {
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

  function sessionFile(sessionId: string) {
    return path.join(
      new Storage(workspaceDir).getProjectDir(),
      'chats',
      `${sessionId}.jsonl`,
    );
  }

  function writeSessionFile(sessionId: string) {
    const file = sessionFile(sessionId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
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
    return file;
  }

  it('deletes attachments after transcript removal when deletion cleanup fails', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440190';
    const transcript = writeSessionFile(sessionId);
    const service = new SessionService(workspaceDir);
    vi.spyOn(service, 'removeSession').mockImplementation(async () => {
      fs.rmSync(transcript, { force: true });
      throw new Error('cleanup failed');
    });
    const deleteSessionAttachments = vi.fn().mockResolvedValue(undefined);

    const result = await deleteDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: {
        closeSession: vi.fn().mockResolvedValue(undefined),
        deleteSessionAttachments,
      },
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result).toEqual({
      removed: [],
      notFound: [],
      errors: [
        {
          sessionId,
          error: expect.stringContaining('cleanup failed'),
        },
      ],
    });
    expect(deleteSessionAttachments).toHaveBeenCalledWith(sessionId);
    expect(fs.existsSync(transcript)).toBe(false);
  });

  it('retains attachments when deletion fails before removing the transcript', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440192';
    const transcript = writeSessionFile(sessionId);
    const service = new SessionService(workspaceDir);
    vi.spyOn(service, 'removeSession').mockRejectedValue(
      new Error('cannot remove draft'),
    );
    const deleteSessionAttachments = vi.fn().mockResolvedValue(undefined);

    const result = await deleteDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: {
        closeSession: vi.fn().mockResolvedValue(undefined),
        deleteSessionAttachments,
      },
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result.removed).toEqual([]);
    expect(result.errors).toEqual([
      { sessionId, error: expect.stringContaining('cannot remove draft') },
    ]);
    expect(fs.existsSync(transcript)).toBe(true);
    expect(deleteSessionAttachments).not.toHaveBeenCalled();
  });

  it('deletes attachments when orphan cleanup fails after transcript removal', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440191';
    const transcript = writeSessionFile(sessionId);
    const service = new SessionService(workspaceDir);
    vi.spyOn(service, 'removeSession').mockImplementation(async () => {
      fs.rmSync(transcript, { force: true });
      throw new Error('cleanup failed');
    });
    const deleteSessionAttachments = vi.fn().mockResolvedValue(undefined);

    await expect(
      deleteDaemonSessionIfOrphan({
        sessionId,
        service,
        bridge: {
          killSession: vi.fn().mockResolvedValue(true),
          getSessionSummary: vi.fn(),
          markSessionCatalogChanged: vi.fn(),
          deleteSessionAttachments,
        },
        coordinator: new SessionArchiveCoordinator(),
      }),
    ).rejects.toThrow('cleanup failed');
    expect(deleteSessionAttachments).toHaveBeenCalledWith(sessionId);
    expect(fs.existsSync(transcript)).toBe(false);
  });
});
