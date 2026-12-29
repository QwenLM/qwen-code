/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Config } from '../config/config.js';
import { Storage } from '../config/storage.js';
import { ChatRecordingService } from './chatRecordingService.js';
import {
  readSessionCwdSidecar,
  sessionCwdSidecarPath,
  writeSessionCwdSidecar,
} from './session-cwd-sidecar.js';
import { SessionService } from './sessionService.js';

describe('SessionService subdirectory workingDir ownership', () => {
  let tmpRoot: string;
  let runtimeBaseDir: string;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-session-subdir-cwd-'),
    );
    runtimeBaseDir = path.join(tmpRoot, 'runtime');
  });

  afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  async function recordSubdirTurn(
    workspaceRoot: string,
    workingDir: string,
    sessionId: string,
    promptText: string,
  ): Promise<ChatRecordingService> {
    await fs.mkdir(workingDir, { recursive: true });
    const config = Storage.runWithResolvedRuntimeBaseDir(
      runtimeBaseDir,
      () =>
        new Config({
          sessionId,
          targetDir: workingDir,
          storageTargetDir: workspaceRoot,
          cwd: workingDir,
          debugMode: false,
          model: 'test-model',
          trustedFolder: true,
        }),
    );
    const recorder = new ChatRecordingService(config, undefined, false);
    recorder.recordUserMessage(promptText);
    recorder.recordAssistantTurn({
      model: 'test-model',
      message: [{ text: 'ok' }],
    });
    await recorder.flush();
    return recorder;
  }

  it('recognizes active, archived, listed, loaded, and relocated subdirectory sessions anchored to storageTargetDir', async () => {
    const workspaceRoot = path.join(tmpRoot, 'workspace');
    const sessionId = '11111111-1111-4111-8111-111111111111';
    const workingDir = path.join(workspaceRoot, 'sessions', sessionId);

    const recorder = await recordSubdirTurn(
      workspaceRoot,
      workingDir,
      sessionId,
      'hello from subdir',
    );

    const storage = new Storage(workspaceRoot, runtimeBaseDir);
    const sidecarPath = sessionCwdSidecarPath(
      path.join(storage.getProjectDir(), 'chats'),
      sessionId,
    );
    expect(readSessionCwdSidecar(sidecarPath)).toEqual({
      version: 1,
      cwd: path.resolve(workingDir),
      projectRoot: path.resolve(workspaceRoot),
    });

    const service = new SessionService(workspaceRoot, { runtimeBaseDir });
    expect(await service.getSessionLocation(sessionId)).toBe('active');
    expect(await service.readSessionHeadOwnership(sessionId, 'active')).toBe(
      true,
    );
    const listed = await service.listSessions();
    expect(listed.items.map((item) => item.sessionId)).toContain(sessionId);
    expect(listed.items[0]?.cwd).toBe(path.resolve(workingDir));

    const loaded = await service.loadSession(sessionId);
    expect(loaded?.conversation.sessionId).toBe(sessionId);
    expect(loaded?.conversation.messages).toHaveLength(2);

    // In-place subdirectory relocation keeps the session owned by the workspace.
    const subRelocated = path.join(workingDir, 'nested');
    await fs.mkdir(subRelocated, { recursive: true });
    recorder.writeWorkingDirectoryMarker(subRelocated);
    expect(readSessionCwdSidecar(sidecarPath)).toEqual({
      version: 1,
      cwd: path.resolve(subRelocated),
      projectRoot: path.resolve(workspaceRoot),
    });
    expect(await service.getSessionLocation(sessionId)).toBe('active');

    // Relocating back to the workspace root (e.g. `/cd <workspace>`) omits
    // projectRoot from the compact sidecar while keeping ownership intact.
    recorder.writeWorkingDirectoryMarker(workspaceRoot);
    expect(readSessionCwdSidecar(sidecarPath)).toEqual({
      version: 1,
      cwd: path.resolve(workspaceRoot),
    });
    expect(await service.getSessionLocation(sessionId)).toBe('active');
    expect(await service.readSessionHeadOwnership(sessionId, 'active')).toBe(
      true,
    );
    expect(
      (await service.listSessions()).items.map((item) => item.sessionId),
    ).toContain(sessionId);
    expect((await service.loadSession(sessionId))?.conversation.sessionId).toBe(
      sessionId,
    );

    // Archiving and unarchiving preserve ownership both after `/cd` to root and
    // when anchored by projectRoot in a subdirectory.
    recorder.writeWorkingDirectoryMarker(subRelocated);
    const archived = await service.archiveSessions([sessionId]);
    expect(archived.archived).toEqual([sessionId]);
    expect(await service.getSessionLocation(sessionId)).toBe('archived');
    const unarchived = await service.unarchiveSessions([sessionId]);
    expect(unarchived.unarchived).toEqual([sessionId]);
    expect(await service.getSessionLocation(sessionId)).toBe('active');
  });

  it('preserves cross-workspace isolation even when sanitizeCwd collides', async () => {
    // `/.../a-b` and `/.../a/b` produce the exact same sanitized project dir name.
    const workspaceDash = path.join(tmpRoot, 'a-b');
    const workspaceSlash = path.join(tmpRoot, 'a', 'b');
    await fs.mkdir(workspaceDash, { recursive: true });
    await fs.mkdir(workspaceSlash, { recursive: true });

    const sessionId = '22222222-2222-4222-8222-222222222222';
    const dashWorkingDir = path.join(workspaceDash, 'sessions', sessionId);
    await recordSubdirTurn(
      workspaceDash,
      dashWorkingDir,
      sessionId,
      'dash workspace turn',
    );

    const dashService = new SessionService(workspaceDash, { runtimeBaseDir });
    const slashService = new SessionService(workspaceSlash, { runtimeBaseDir });

    expect(await dashService.getSessionLocation(sessionId)).toBe('active');
    expect(await slashService.getSessionLocation(sessionId)).toBeUndefined();
    expect(await slashService.loadSession(sessionId)).toBeUndefined();
    expect(
      (await slashService.listSessions()).items.map((item) => item.sessionId),
    ).not.toContain(sessionId);

    // Even if slashService has an archived sidecar for the same sessionId, it
    // must not claim dashService's active transcript whose recordCwd is outside workspaceSlash.
    const slashArchivedChats = path.join(
      new Storage(workspaceSlash, runtimeBaseDir).getProjectDir(),
      'chats',
      'archive',
    );
    writeSessionCwdSidecar(
      sessionCwdSidecarPath(slashArchivedChats, sessionId),
      path.join(workspaceSlash, 'sessions', sessionId),
      workspaceSlash,
    );
    expect(
      await slashService.readSessionHeadOwnership(sessionId, 'active'),
    ).toBe(false);
  });

  it('does not accept bare subdirectory transcripts that lack a projectRoot sidecar', async () => {
    const workspaceRoot = path.join(tmpRoot, 'workspace-bare');
    const sessionId = '33333333-3333-4333-8333-333333333333';
    const chatsDir = path.join(
      new Storage(workspaceRoot, runtimeBaseDir).getProjectDir(),
      'chats',
    );
    await fs.mkdir(chatsDir, { recursive: true });
    await fs.writeFile(
      path.join(chatsDir, `${sessionId}.jsonl`),
      `${JSON.stringify({
        uuid: 'u1',
        parentUuid: null,
        sessionId,
        timestamp: '2026-12-30T00:00:00.000Z',
        type: 'user',
        cwd: path.join(workspaceRoot, '.worktrees', 'unconfigured'),
        version: '0.0.0',
        message: { role: 'user', parts: [{ text: 'unanchored' }] },
      })}\n`,
    );

    const service = new SessionService(workspaceRoot, { runtimeBaseDir });
    expect(await service.getSessionLocation(sessionId)).toBeUndefined();
  });
});
