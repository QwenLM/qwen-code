/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ChatRecord } from './chatRecordingService.js';
import { SessionMoveError, SessionService } from './sessionService.js';
import {
  sessionTitleSidecarPath,
  writeSessionTitleSidecar,
} from './session-title-sidecar.js';

const SESSION_ID = '550e8400-e29b-41d4-a716-446655440000';

describe('SessionService.moveSessionToProject', () => {
  let root: string;
  let sourceRoot: string;
  let targetRoot: string;
  let runtimeBaseDir: string;
  let source: SessionService;
  let target: SessionService;

  const record = (
    type: ChatRecord['type'],
    uuid: string,
    parentUuid: string | null,
  ): ChatRecord =>
    ({
      uuid,
      parentUuid,
      sessionId: SESSION_ID,
      timestamp: '2026-01-01T00:00:00.000Z',
      type,
      cwd: sourceRoot,
      version: '1.0.0',
      message: { role: type === 'user' ? 'user' : 'model', parts: [] },
    }) as unknown as ChatRecord;

  const writeTranscript = (): string => {
    const transcriptPath = source.getSessionTranscriptPath(SESSION_ID);
    mkdirSync(path.dirname(transcriptPath), { recursive: true });
    const lines = [
      record('user', 'u1', null),
      record('assistant', 'a1', 'u1'),
    ].map((r) => JSON.stringify(r));
    writeFileSync(transcriptPath, `${lines.join('\n')}\n`, 'utf8');
    return transcriptPath;
  };

  const listedIds = async (service: SessionService) =>
    (await service.listSessions()).items.map((item) => item.sessionId);

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'qwen-session-move-'));
    sourceRoot = path.join(root, 'source');
    targetRoot = path.join(root, 'target');
    runtimeBaseDir = path.join(root, '.qwen');
    mkdirSync(sourceRoot);
    mkdirSync(targetRoot);
    source = new SessionService(sourceRoot, { runtimeBaseDir });
    target = new SessionService(targetRoot, { runtimeBaseDir });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('moves the transcript and sidecars so only the target lists it', async () => {
    const sourcePath = writeTranscript();
    const original = readFileSync(sourcePath, 'utf8');
    const lastActivity = new Date('2026-01-02T03:04:05.000Z');
    utimesSync(sourcePath, lastActivity, lastActivity);
    writeSessionTitleSidecar(
      sessionTitleSidecarPath(path.dirname(sourcePath), SESSION_ID),
      'Moved title',
      'manual',
    );
    const subagentDir = path.join(
      path.dirname(path.dirname(sourcePath)),
      'subagents',
      SESSION_ID,
    );
    mkdirSync(subagentDir, { recursive: true });
    writeFileSync(path.join(subagentDir, 'agent-x.jsonl'), '{}\n');
    expect(await listedIds(source)).toEqual([SESSION_ID]);
    expect(await listedIds(target)).toEqual([]);

    await source.moveSessionToProject(SESSION_ID, target);

    expect(await listedIds(source)).toEqual([]);
    expect(await listedIds(target)).toEqual([SESSION_ID]);
    expect(existsSync(sourcePath)).toBe(false);
    const moved = readFileSync(
      target.getSessionTranscriptPath(SESSION_ID),
      'utf8',
    );
    const [head, ...rest] = moved.split('\n');
    expect(JSON.parse(head!).cwd).toBe(targetRoot);
    expect(rest.join('\n')).toBe(original.split('\n').slice(1).join('\n'));
    expect(
      statSync(target.getSessionTranscriptPath(SESSION_ID)).mtime.getTime(),
    ).toBe(lastActivity.getTime());
    const [listed] = (await target.listSessions()).items;
    expect(listed?.customTitle).toBe('Moved title');
    expect(
      existsSync(
        path.join(
          path.dirname(
            path.dirname(target.getSessionTranscriptPath(SESSION_ID)),
          ),
          'subagents',
          SESSION_ID,
          'agent-x.jsonl',
        ),
      ),
    ).toBe(true);
    expect(existsSync(subagentDir)).toBe(false);
  });

  it('refuses an archived session and leaves both workspaces unchanged', async () => {
    writeTranscript();
    await source.archiveSessions([SESSION_ID]);

    await expect(
      source.moveSessionToProject(SESSION_ID, target),
    ).rejects.toMatchObject({ reason: 'archived' });
    await expect(source.getSessionLocation(SESSION_ID)).resolves.toBe(
      'archived',
    );
    expect(existsSync(target.getSessionTranscriptPath(SESSION_ID))).toBe(false);
  });

  it('refuses a worktree-bound session', async () => {
    writeTranscript();
    writeFileSync(source.getWorktreeSessionPath(SESSION_ID), '{}');

    await expect(
      source.moveSessionToProject(SESSION_ID, target),
    ).rejects.toMatchObject({ reason: 'worktree' });
    expect(await listedIds(source)).toEqual([SESSION_ID]);
  });

  it('refuses when the target already has the session id', async () => {
    const sourcePath = writeTranscript();
    const targetPath = target.getSessionTranscriptPath(SESSION_ID);
    mkdirSync(path.dirname(targetPath), { recursive: true });
    writeFileSync(targetPath, 'existing\n');

    const error = await source
      .moveSessionToProject(SESSION_ID, target)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SessionMoveError);
    expect(error).toMatchObject({ reason: 'target_exists' });
    expect(existsSync(sourcePath)).toBe(true);
    expect(readFileSync(targetPath, 'utf8')).toBe('existing\n');
  });

  it('reports an unknown session as not found', async () => {
    await expect(
      source.moveSessionToProject(SESSION_ID, target),
    ).rejects.toMatchObject({ reason: 'not_found' });
  });
});
