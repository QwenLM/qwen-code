/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs, {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatRecord } from './chatRecordingService.js';
import { writeRuntimeStatus } from '../utils/runtimeStatus.js';
import {
  readArtifactSnapshot,
  saveArtifactSnapshot,
} from '../tools/artifact/artifact-snapshots.js';
import { SessionMoveError, SessionService } from './sessionService.js';
import {
  assertSessionArchiveGeneration,
  readSessionArchiveGeneration,
} from './session-archive-write-fence.js';
import {
  sessionTitleSidecarPath,
  writeSessionTitleSidecar,
} from './session-title-sidecar.js';
import {
  readSessionCwdSidecar,
  sessionCwdSidecarPath,
  writeSessionCwdSidecar,
} from './session-cwd-sidecar.js';
import {
  addSessionBookmark,
  readSessionBookmarksSidecar,
  sessionBookmarksSidecarPath,
} from './session-bookmarks-sidecar.js';
import {
  getSessionWriterLockPath,
  SessionTranscriptIdentityUnavailableError,
  SessionWriterConflictError,
} from './session-writer-lease.js';

const SESSION_ID = '550e8400-e29b-41d4-a716-446655440000';
const CHILD_ID = '550e8400-e29b-41d4-a716-446655440001';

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

  const writeTranscript = (sessionId = SESSION_ID): string => {
    const transcriptPath = source.getSessionTranscriptPath(sessionId);
    mkdirSync(path.dirname(transcriptPath), { recursive: true });
    const lines = [
      record('user', 'u1', null),
      record('assistant', 'a1', 'u1'),
    ].map((r) => JSON.stringify({ ...r, sessionId }));
    writeFileSync(transcriptPath, `${lines.join('\n')}\n`, { mode: 0o600 });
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
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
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
    const movedStats = statSync(target.getSessionTranscriptPath(SESSION_ID));
    expect(movedStats.mtime.getTime()).toBe(lastActivity.getTime());
    if (process.platform !== 'win32')
      expect(movedStats.mode & 0o777).toBe(0o600);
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

  it('moves a parent and child together with their lineage and sidecars', async () => {
    const parent = writeTranscript();
    const child = writeTranscript(CHILD_ID);
    appendFileSync(
      child,
      JSON.stringify({
        ...record('system', 'p1', 'a1'),
        sessionId: CHILD_ID,
        subtype: 'parent_session',
        systemPayload: { parentSessionId: SESSION_ID },
      }) + '\n',
    );
    writeSessionTitleSidecar(
      sessionTitleSidecarPath(path.dirname(child), CHILD_ID),
      'Child title',
      'manual',
    );
    await source.moveSessionsToProject([SESSION_ID, CHILD_ID], target, {
      assertStorageUnchanged: async () => {
        expect(existsSync(parent)).toBe(true);
        expect(existsSync(child)).toBe(true);
      },
    });
    expect(await listedIds(source)).toEqual([]);
    expect((await listedIds(target)).sort()).toEqual([SESSION_ID, CHILD_ID]);
    expect((await target.listSessions()).items).toContainEqual(
      expect.objectContaining({
        sessionId: CHILD_ID,
        parentSessionId: SESSION_ID,
        customTitle: 'Child title',
      }),
    );
  });

  it.each(['publish', 'unlink'])(
    'restores both sources if the second %s fails',
    async (failure) => {
      const parent = writeTranscript();
      const child = writeTranscript(CHILD_ID);
      const original = readFileSync(parent);
      const childTarget = target.getSessionTranscriptPath(CHILD_ID);
      if (failure === 'publish') {
        const link = fs.linkSync;
        vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
          if (to === childTarget) throw new Error('Cannot publish child');
          link(from, to);
        });
      } else {
        const unlink = fs.unlinkSync;
        vi.spyOn(fs, 'unlinkSync').mockImplementation((file) => {
          if (file === child) throw new Error('Cannot unlink child');
          unlink(file);
        });
      }
      await expect(
        source.moveSessionsToProject([SESSION_ID, CHILD_ID], target),
      ).rejects.toThrow(
        failure === 'publish' ? 'Cannot publish child' : 'Failed to move',
      );
      expect(readFileSync(parent)).toEqual(original);
      expect((await listedIds(source)).sort()).toEqual([SESSION_ID, CHILD_ID]);
      expect(existsSync(target.getSessionTranscriptPath(SESSION_ID))).toBe(
        false,
      );
      expect(existsSync(childTarget)).toBe(false);
      for (const file of [parent, childTarget]) {
        expect(fs.readdirSync(path.dirname(file))).not.toContainEqual(
          expect.stringMatching(/\.tmp$/),
        );
      }
    },
  );

  describe('workspaces sharing a legacy chats directory', () => {
    beforeEach(() => {
      sourceRoot = path.join(root, '星河');
      targetRoot = path.join(root, '月海');
      source = new SessionService(sourceRoot, { runtimeBaseDir });
      target = new SessionService(targetRoot, { runtimeBaseDir });
      expect(source.getSessionTranscriptPath(SESSION_ID)).toBe(
        target.getSessionTranscriptPath(SESSION_ID),
      );
    });

    it('moves an existing session in place and preserves its history and sidecars', async () => {
      const file = writeTranscript();
      const original = readFileSync(file, 'utf8');
      const generation = readSessionArchiveGeneration(file);
      const chats = path.dirname(file);
      const marker = sessionCwdSidecarPath(chats, SESSION_ID);
      writeSessionCwdSidecar(marker, sourceRoot);
      await writeRuntimeStatus(path.join(chats, `${SESSION_ID}.runtime.json`), {
        sessionId: SESSION_ID,
        workDir: sourceRoot,
      });
      writeSessionTitleSidecar(
        sessionTitleSidecarPath(chats, SESSION_ID),
        '旧会话',
        'manual',
      );
      const ledger = source.getPromptLedgerPath(SESSION_ID);
      writeFileSync(ledger, '{"prompt":"old"}\n');
      const agents = path.join(path.dirname(chats), 'subagents', SESSION_ID);
      mkdirSync(agents, { recursive: true });
      const child = path.join(agents, 'agent-x.jsonl');
      writeFileSync(child, 'child\n');

      expect(await listedIds(source)).toEqual([SESSION_ID]);
      expect(await listedIds(target)).toEqual([]);
      source.assertSessionMoveStorageCompatible(SESSION_ID, target);
      await source.moveSessionToProject(SESSION_ID, target);

      expect(await listedIds(source)).toEqual([]);
      expect((await target.listSessions()).items).toMatchObject([
        { sessionId: SESSION_ID, customTitle: '旧会话' },
      ]);
      expect(readSessionCwdSidecar(marker)?.cwd).toBe(targetRoot);
      expect(readFileSync(ledger, 'utf8')).toBe('{"prompt":"old"}\n');
      expect(readFileSync(child, 'utf8')).toBe('child\n');
      expect(readFileSync(file, 'utf8')).toBe(
        original.replace(
          JSON.stringify(sourceRoot),
          JSON.stringify(targetRoot),
        ),
      );
      expect(() => assertSessionArchiveGeneration(file, generation)).toThrow();

      await target.moveSessionToProject(SESSION_ID, source);
      expect(readFileSync(file, 'utf8')).toBe(original);
      expect(await listedIds(source)).toEqual([SESSION_ID]);
      expect(await listedIds(target)).toEqual([]);
    });

    it.each([
      ['replacement', SESSION_ID],
      ['status cleanup', SESSION_ID],
      ['replacement', CHILD_ID],
      ['status cleanup', CHILD_ID],
    ] as const)(
      'preserves relocated sessions when %s fails on %s',
      async (failure, failingId) => {
        const file = writeTranscript(failingId);
        const chats = path.dirname(file);
        const original = readFileSync(file, 'utf8').replace(
          JSON.stringify(sourceRoot),
          JSON.stringify(path.join(root, 'previous')),
        );
        writeFileSync(file, original);
        const status = await writeRuntimeStatus(
          path.join(chats, `${failingId}.runtime.json`),
          {
            sessionId: failingId,
            workDir: sourceRoot,
          },
        );
        const ids = [SESSION_ID];
        if (failingId === CHILD_ID) {
          ids.push(CHILD_ID);
          writeTranscript();
          await writeRuntimeStatus(
            path.join(chats, `${SESSION_ID}.runtime.json`),
            {
              sessionId: SESSION_ID,
              workDir: sourceRoot,
            },
          );
        }
        const before = fs.readdirSync(chats).map((name) => {
          const pathName = path.join(chats, name);
          return [pathName, readFileSync(pathName)] as const;
        });
        expect((await listedIds(source)).sort()).toEqual(ids);
        if (failure === 'replacement') {
          vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            if (to === file) throw new Error('replacement failed');
            renameSync(from, to);
          });
        } else {
          vi.spyOn(fs, 'rmSync').mockImplementation((filePath, options) => {
            if (filePath === status) throw new Error('status cleanup failed');
            rmSync(filePath, options);
          });
        }
        await expect(source.moveSessionsToProject(ids, target)).rejects.toThrow(
          `${failure} failed`,
        );
        for (const [pathName, bytes] of before) {
          expect(readFileSync(pathName)).toEqual(bytes);
        }
        expect(fs.readdirSync(chats)).not.toContainEqual(
          expect.stringContaining('.move-'),
        );
        expect((await listedIds(source)).sort()).toEqual(ids);
        expect(await listedIds(target)).toEqual([]);
      },
    );

    it('keeps the published parent readable if restoring its legacy ownership also fails', async () => {
      const parent = writeTranscript();
      const child = writeTranscript(CHILD_ID);
      const chats = path.dirname(parent);
      const original = readFileSync(parent, 'utf8').replace(
        JSON.stringify(sourceRoot),
        JSON.stringify(path.join(root, 'previous')),
      );
      writeFileSync(parent, original);
      const status = await writeRuntimeStatus(
        path.join(chats, `${SESSION_ID}.runtime.json`),
        {
          sessionId: SESSION_ID,
          workDir: sourceRoot,
        },
      );
      const evidence = readFileSync(status);
      vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (to === child || to === status) throw new Error('cannot rename');
        renameSync(from, to);
      });
      await expect(
        source.moveSessionsToProject([SESSION_ID, CHILD_ID], target),
      ).rejects.toThrow('cannot rename');
      expect(await listedIds(source)).toEqual([CHILD_ID]);
      expect(await listedIds(target)).toEqual([SESSION_ID]);
      const names = fs.readdirSync(chats);
      const backup = names.find((name) => name.endsWith('.original'));
      const runtime = names.find((name) => name.endsWith('.runtime'));
      expect(readFileSync(path.join(chats, backup!), 'utf8')).toBe(original);
      expect(readFileSync(path.join(chats, runtime!))).toEqual(evidence);
    });

    it('keeps the move committed if the optional cwd marker cannot be written', async () => {
      const file = writeTranscript();
      mkdirSync(sessionCwdSidecarPath(path.dirname(file), SESSION_ID));
      await source.moveSessionToProject(SESSION_ID, target);
      expect(await listedIds(target)).toEqual([SESSION_ID]);
      expect(await listedIds(source)).toEqual([]);
    });

    it('never adopts a foreign transcript or ignores an archived duplicate', async () => {
      const file = writeTranscript();
      const original = readFileSync(file, 'utf8');
      await expect(
        target.moveSessionToProject(SESSION_ID, source),
      ).rejects.toMatchObject({
        reason: 'foreign_project',
      });
      const archive = path.join(path.dirname(file), 'archive');
      mkdirSync(archive);
      const duplicate = path.join(archive, `${SESSION_ID.toUpperCase()}.jsonl`);
      writeFileSync(duplicate, 'existing\n');
      expect(() =>
        source.assertSessionMoveStorageCompatible(SESSION_ID, target),
      ).toThrow(expect.objectContaining({ reason: 'target_exists' }));
      await expect(
        source.moveSessionToProject(SESSION_ID, target),
      ).rejects.toThrow();
      expect(readFileSync(file, 'utf8')).toBe(original);
      expect(readFileSync(duplicate, 'utf8')).toBe('existing\n');
    });

    it('does not overwrite a concurrent change to the shared transcript', async () => {
      const file = writeTranscript();
      const original = readFileSync(file, 'utf8');
      await expect(
        source.moveSessionToProject(SESSION_ID, target, {
          assertStorageUnchanged: async () => {
            appendFileSync(file, 'new record\n');
          },
        }),
      ).rejects.toThrow();
      expect(readFileSync(file, 'utf8')).toBe(`${original}new record\n`);
    });
  });

  it('rewrites the cwd sidecar to the target project root on a cross-project move', async () => {
    const sourcePath = writeTranscript();
    const sourceMarker = sessionCwdSidecarPath(
      path.dirname(sourcePath),
      SESSION_ID,
    );
    writeSessionCwdSidecar(sourceMarker, sourceRoot);

    await source.moveSessionToProject(SESSION_ID, target);

    const targetMarker = sessionCwdSidecarPath(
      path.dirname(target.getSessionTranscriptPath(SESSION_ID)),
      SESSION_ID,
    );
    expect(existsSync(sourceMarker)).toBe(false);
    expect(readSessionCwdSidecar(targetMarker)).toEqual({
      version: 1,
      cwd: targetRoot,
    });
  });

  it('moves the bookmark sidecar to the target chats directory', async () => {
    const sourcePath = writeTranscript();
    const sourceBookmarks = sessionBookmarksSidecarPath(
      path.dirname(sourcePath),
      SESSION_ID,
    );
    addSessionBookmark(sourceBookmarks, 'u1', {
      createdAt: '2026-01-01T00:00:00.000Z',
    });

    await source.moveSessionToProject(SESSION_ID, target);

    const targetBookmarks = sessionBookmarksSidecarPath(
      path.dirname(target.getSessionTranscriptPath(SESSION_ID)),
      SESSION_ID,
    );
    expect(existsSync(sourceBookmarks)).toBe(false);
    expect(readSessionBookmarksSidecar(targetBookmarks)).toEqual([
      { turnId: 'u1', createdAt: '2026-01-01T00:00:00.000Z' },
    ]);
  });

  it('rewrites the first recoverable object and preserves every surrounding byte', async () => {
    const sourcePath = writeTranscript();
    const prefix = Buffer.concat([
      Buffer.from('\uFEFF \r\n\r\n'),
      Buffer.from([0xff]),
      Buffer.from(' {broken} \t'),
    ]);
    const first = record('user', 'u1', null);
    const suffix = Buffer.from(
      `${JSON.stringify(record('assistant', 'a1', 'u1'))}\r\n`,
    );
    writeFileSync(
      sourcePath,
      Buffer.concat([prefix, Buffer.from(JSON.stringify(first)), suffix]),
    );

    await expect(source.getSessionLocation(SESSION_ID)).resolves.toBe('active');
    await source.moveSessionToProject(SESSION_ID, target);

    expect(readFileSync(target.getSessionTranscriptPath(SESSION_ID))).toEqual(
      Buffer.concat([
        prefix,
        Buffer.from(JSON.stringify({ ...first, cwd: targetRoot })),
        suffix,
      ]),
    );
    await expect(target.getSessionLocation(SESSION_ID)).resolves.toBe('active');
  });

  it('preserves the decoded size allowance for an existing non-ASCII transcript', async () => {
    const sourcePath = writeTranscript();
    const first = {
      ...record('user', 'u1', null),
      message: { role: 'user', parts: [{ text: '字'.repeat(400_000) }] },
    };
    writeFileSync(sourcePath, `${JSON.stringify(first)}\n`);

    await source.moveSessionToProject(SESSION_ID, target);

    expect(
      readFileSync(target.getSessionTranscriptPath(SESSION_ID), 'utf8'),
    ).toBe(`${JSON.stringify({ ...first, cwd: targetRoot })}\n`);
  });

  it('preserves the source if the rewritten first record cannot be scanned', async () => {
    const sourcePath = writeTranscript();
    const longerRoot = path.join(root, 'target-with-a-longer-workspace-name');
    mkdirSync(longerRoot);
    const longerTarget = new SessionService(longerRoot, { runtimeBaseDir });
    const targetPath = longerTarget.getSessionTranscriptPath(SESSION_ID);
    const part = { text: '' };
    const first = {
      ...record('user', 'u1', null),
      message: { role: 'user', parts: [part] },
    };
    // Put the newline near the end of the scanner's last accepted read.
    const boundary = 17 * 64 * 1024;
    part.text = 'x'.repeat(
      boundary - 16 - Buffer.byteLength(JSON.stringify(first)),
    );
    const original = `${JSON.stringify(first)}\n`;
    writeFileSync(sourcePath, original);

    await expect(
      source.getMaintainableSessionLocation(SESSION_ID),
    ).resolves.toBe('active');
    await expect(
      source.moveSessionToProject(SESSION_ID, longerTarget),
    ).rejects.toBeInstanceOf(SessionTranscriptIdentityUnavailableError);
    expect(readFileSync(sourcePath, 'utf8')).toBe(original);
    expect(fs.readdirSync(path.dirname(targetPath))).toEqual([]);
    await expect(
      source.getMaintainableSessionLocation(SESSION_ID),
    ).resolves.toBe('active');
  });

  it('rejects a stored channel session', async () => {
    const sourcePath = writeTranscript();
    const metadata = {
      ...record('system', 'source', 'a1'),
      subtype: 'session_source',
      systemPayload: { sourceType: 'channel' },
    };
    appendFileSync(sourcePath, `${JSON.stringify(metadata)}\n`);

    await expect(
      source.assertSessionMoveSupported(SESSION_ID, target),
    ).rejects.toMatchObject({ reason: 'channel' });
    await expect(
      source.moveSessionToProject(SESSION_ID, target),
    ).rejects.toMatchObject({ reason: 'channel' });
    expect(existsSync(sourcePath)).toBe(true);
  });

  it('preserves a saved webpage when retrying an interrupted move in the same snapshot namespace', async () => {
    const sourcePath = writeTranscript();
    const snapshot = await saveArtifactSnapshot(
      '<p>saved</p>',
      'Saved webpage',
      'https://example.com/',
      SESSION_ID,
      runtimeBaseDir,
    );
    const timestamp = record('user', 'u1', null).timestamp;
    const snapshotRecord = {
      ...record('system', 'artifact', 'a1'),
      subtype: 'session_artifact_snapshot',
      systemPayload: {
        v: 2,
        sessionId: SESSION_ID,
        sequence: 1,
        recordedAt: timestamp,
        artifacts: [
          {
            ...snapshot,
            id: 'saved-webpage',
            source: 'tool',
            toolName: 'artifact',
            status: 'available',
            retention: 'restorable',
            clientRetained: false,
            createdAt: timestamp,
            updatedAt: timestamp,
          },
        ],
      },
    };
    appendFileSync(sourcePath, `${JSON.stringify(snapshotRecord)}\n`);
    const separateTarget = new SessionService(targetRoot, {
      runtimeBaseDir: path.join(root, 'other-runtime'),
    });

    await expect(
      source.assertSessionMoveSupported(SESSION_ID, separateTarget),
    ).rejects.toMatchObject({ reason: 'artifact_snapshot' });
    await expect(
      source.moveSessionToProject(SESSION_ID, separateTarget),
    ).rejects.toMatchObject({ reason: 'artifact_snapshot' });
    expect(existsSync(sourcePath)).toBe(true);

    const targetPath = target.getSessionTranscriptPath(SESSION_ID);
    const [, ...rest] = readFileSync(sourcePath, 'utf8').split('\n');
    const first = { ...record('user', 'u1', null), cwd: targetRoot };
    const provisional = [JSON.stringify(first), ...rest].join('\n');
    mkdirSync(path.dirname(targetPath), { recursive: true });
    writeFileSync(targetPath, provisional, { mode: 0o600 });
    await expect(
      source.moveSessionToProject(SESSION_ID, target),
    ).rejects.toMatchObject({ reason: 'target_exists' });

    const backupPath = path.join(root, 'interrupted-move.jsonl');
    renameSync(targetPath, backupPath);
    await source.moveSessionToProject(SESSION_ID, target);

    expect(readFileSync(backupPath, 'utf8')).toBe(provisional);
    expect(readFileSync(targetPath, 'utf8')).toBe(provisional);
    expect(existsSync(sourcePath)).toBe(false);
    const saved = await target.readSessionArtifactSnapshot(SESSION_ID);
    expect(saved?.artifacts).toHaveLength(1);
    await expect(
      readArtifactSnapshot(saved!.artifacts[0], runtimeBaseDir),
    ).resolves.toBe('<p>saved</p>');
  });

  it('refuses an archived session and leaves both workspaces unchanged', async () => {
    writeTranscript();
    await source.archiveSessions([SESSION_ID]);

    await expect(
      source.assertSessionMoveSupported(SESSION_ID, target),
    ).rejects.toMatchObject({ reason: 'archived' });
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
      source.assertSessionMoveSupported(SESSION_ID, target),
    ).rejects.toMatchObject({ reason: 'worktree' });
    await expect(
      source.moveSessionToProject(SESSION_ID, target),
    ).rejects.toMatchObject({ reason: 'worktree' });
    expect(await listedIds(source)).toEqual([SESSION_ID]);
  });

  it('refuses a managed session at preflight and commit', async () => {
    const sourcePath = writeTranscript();
    appendFileSync(
      sourcePath,
      `${JSON.stringify({
        ...record('system', 'owner', 'a1'),
        subtype: 'session_execution_engine',
        systemPayload: { engine: 'managed' },
      })}\n`,
    );

    await expect(
      source.assertSessionMoveSupported(SESSION_ID, target),
    ).rejects.toMatchObject({ reason: 'managed' });
    await expect(
      source.moveSessionToProject(SESSION_ID, target),
    ).rejects.toMatchObject({ reason: 'managed' });
    expect(existsSync(sourcePath)).toBe(true);
    expect(existsSync(target.getSessionTranscriptPath(SESSION_ID))).toBe(false);
  });

  it.each([false, true])(
    'preserves both subagent directories on a move conflict (appears during move: %s)',
    async (appearsDuringMove) => {
      const sourcePath = writeTranscript();
      const targetPath = target.getSessionTranscriptPath(SESSION_ID);
      const sourceAgent = path.join(
        path.dirname(path.dirname(sourcePath)),
        'subagents',
        SESSION_ID,
        'agent-source.jsonl',
      );
      const targetAgent = path.join(
        path.dirname(path.dirname(targetPath)),
        'subagents',
        SESSION_ID,
        'agent-target.jsonl',
      );
      mkdirSync(path.dirname(sourceAgent), { recursive: true });
      writeFileSync(sourceAgent, '{"uuid":"source"}\n');
      const writeTargetAgent = () => {
        mkdirSync(path.dirname(targetAgent), { recursive: true });
        writeFileSync(targetAgent, '{"uuid":"target"}\n');
      };
      if (!appearsDuringMove) writeTargetAgent();

      if (appearsDuringMove) {
        expect(() =>
          source.assertSessionMoveStorageCompatible(SESSION_ID, target),
        ).not.toThrow();
      } else {
        expect(() =>
          source.assertSessionMoveStorageCompatible(SESSION_ID, target),
        ).toThrow(expect.objectContaining({ reason: 'subagent_conflict' }));
      }
      await expect(
        source.moveSessionToProject(SESSION_ID, target, {
          assertStorageUnchanged: async () => {
            if (appearsDuringMove) writeTargetAgent();
          },
        }),
      ).rejects.toMatchObject({ reason: 'subagent_conflict' });
      expect(existsSync(sourcePath)).toBe(true);
      expect(existsSync(targetPath)).toBe(false);
      expect(readFileSync(sourceAgent, 'utf8')).toBe('{"uuid":"source"}\n');
      expect(readFileSync(targetAgent, 'utf8')).toBe('{"uuid":"target"}\n');
    },
  );

  it('refuses to adopt subagents retained from a deleted target session', async () => {
    const targetPath = target.getSessionTranscriptPath(SESSION_ID);
    mkdirSync(path.dirname(targetPath), { recursive: true });
    writeFileSync(
      targetPath,
      `${JSON.stringify({ ...record('user', 'old', null), cwd: targetRoot })}\n`,
    );
    const targetAgent = path.join(
      path.dirname(path.dirname(targetPath)),
      'subagents',
      SESSION_ID,
      'agent-old.jsonl',
    );
    const agentRecord = '{"uuid":"old"}\n';
    mkdirSync(path.dirname(targetAgent), { recursive: true });
    writeFileSync(targetAgent, agentRecord);
    await expect(target.removeSession(SESSION_ID)).resolves.toBe(true);
    const sourcePath = writeTranscript();
    const original = readFileSync(sourcePath, 'utf8');

    expect(() =>
      source.assertSessionMoveStorageCompatible(SESSION_ID, target),
    ).toThrow(expect.objectContaining({ reason: 'subagent_conflict' }));
    await expect(
      source.moveSessionToProject(SESSION_ID, target),
    ).rejects.toMatchObject({ reason: 'subagent_conflict' });
    expect(readFileSync(sourcePath, 'utf8')).toBe(original);
    expect(existsSync(targetPath)).toBe(false);
    expect(readFileSync(targetAgent, 'utf8')).toBe(agentRecord);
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

  it.each(['active', 'archived'] as const)(
    'refuses a target id spelled in uppercase in %s storage',
    async (state) => {
      const sourcePath = writeTranscript();
      const chatsDirectory = path.dirname(
        target.getSessionTranscriptPath(SESSION_ID),
      );
      const directory =
        state === 'archived'
          ? path.join(chatsDirectory, 'archive')
          : chatsDirectory;
      const targetPath = path.join(
        directory,
        `${SESSION_ID.toUpperCase()}.jsonl`,
      );
      mkdirSync(path.dirname(targetPath), { recursive: true });
      writeFileSync(targetPath, 'existing\n');

      expect(() =>
        source.assertSessionMoveStorageCompatible(SESSION_ID, target),
      ).toThrow(expect.objectContaining({ reason: 'target_exists' }));
      await expect(
        source.moveSessionToProject(SESSION_ID, target),
      ).rejects.toMatchObject({ reason: 'target_exists' });
      expect(existsSync(sourcePath)).toBe(true);
      expect(readFileSync(targetPath, 'utf8')).toBe('existing\n');
    },
  );

  it('refuses a move across storage filesystems before publishing either copy', async () => {
    const sourcePath = writeTranscript();
    const targetPath = target.getSessionTranscriptPath(SESSION_ID);
    const targetDirectory = path.dirname(targetPath);
    mkdirSync(targetDirectory, { recursive: true });
    const originalStat = fs.statSync;
    vi.spyOn(fs, 'statSync').mockImplementation((pathname, options) => {
      const stats = originalStat(pathname, options);
      if (pathname === targetDirectory && stats) stats.dev++;
      return stats;
    });

    expect(() =>
      source.assertSessionMoveStorageCompatible(SESSION_ID, target),
    ).toThrow(expect.objectContaining({ reason: 'cross_device' }));
    await expect(
      source.moveSessionToProject(SESSION_ID, target),
    ).rejects.toMatchObject({ reason: 'cross_device' });
    expect(existsSync(sourcePath)).toBe(true);
    expect(existsSync(targetPath)).toBe(false);
  });

  it.skipIf(process.platform === 'win32')(
    'refuses Linux mounts with the same device but different mount IDs',
    () => {
      writeTranscript();
      vi.stubGlobal(
        'process',
        Object.create(process, { platform: { value: 'linux' } }),
      );
      const readInfo = vi.spyOn(fs, 'readFileSync');
      readInfo
        .mockReturnValueOnce('mnt_id:\t4\n')
        .mockReturnValueOnce('mnt_id:\t5\n');

      expect(() =>
        source.assertSessionMoveStorageCompatible(SESSION_ID, target),
      ).toThrow(expect.objectContaining({ reason: 'cross_device' }));
      expect(readInfo).toHaveBeenCalledTimes(2);
      expect(
        readInfo.mock.calls.every(([file]) =>
          String(file).startsWith('/proc/self/fdinfo/'),
        ),
      ).toBe(true);
    },
  );

  it('falls back to the device on Linux when fdinfo is unavailable', () => {
    writeTranscript();
    vi.stubGlobal(
      'process',
      Object.create(process, { platform: { value: 'linux' } }),
    );
    vi.spyOn(fs, 'readFileSync').mockImplementation(() => {
      throw Object.assign(new Error('fdinfo unavailable'), { code: 'ENOENT' });
    });

    expect(() =>
      source.assertSessionMoveStorageCompatible(SESSION_ID, target),
    ).not.toThrow();
  });

  it('does not replace a target transcript created during publication', async () => {
    const sourcePath = writeTranscript();
    const targetPath = target.getSessionTranscriptPath(SESSION_ID);
    const originalLink = fs.linkSync;
    vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
      if (to === targetPath) writeFileSync(targetPath, 'existing\n');
      originalLink(from, to);
    });

    await expect(
      source.moveSessionToProject(SESSION_ID, target),
    ).rejects.toMatchObject({ reason: 'target_exists' });
    expect(existsSync(sourcePath)).toBe(true);
    expect(readFileSync(targetPath, 'utf8')).toBe('existing\n');
  });

  it('rolls back the target when writing the source archive generation fails', async () => {
    const sourcePath = writeTranscript();
    const targetPath = target.getSessionTranscriptPath(SESSION_ID);
    const generationPath = `${sourcePath}.archive-generation`;
    mkdirSync(generationPath);
    const previousTargetGeneration = readSessionArchiveGeneration(targetPath);

    await expect(
      source.moveSessionToProject(SESSION_ID, target),
    ).rejects.toThrow('archive-generation');
    expect(existsSync(sourcePath)).toBe(true);
    expect(existsSync(targetPath)).toBe(false);
    expect(() =>
      assertSessionArchiveGeneration(targetPath, previousTargetGeneration),
    ).toThrow();
    rmSync(generationPath, { recursive: true });

    await source.moveSessionToProject(SESSION_ID, target);
    expect(existsSync(sourcePath)).toBe(false);
    expect(existsSync(targetPath)).toBe(true);
  });

  it.each([false, true])(
    'reserves and releases the target writer with a separate runtime directory (rollback=%s)',
    async (rollback) => {
      const sourcePath = writeTranscript();
      const targetBase = path.join(root, 'target-runtime');
      target = new SessionService(targetRoot, { runtimeBaseDir: targetBase });
      const targetPath = target.getSessionTranscriptPath(SESSION_ID);
      const targetLock = getSessionWriterLockPath(targetBase, SESSION_ID);
      const acquireTargetWriter = () =>
        target.acquireSessionWriterLease(SESSION_ID, {
          processKind: 'daemon',
          reclaimPolicy: 'never',
        });
      const stopMove = new Error('stop after the target is published');
      let observedPublishedCopy = false;

      const move = source.moveSessionToProject(SESSION_ID, target, {
        assertStorageUnchanged: async () => {
          if (!existsSync(targetPath)) return;
          observedPublishedCopy = true;
          await expect(acquireTargetWriter()).rejects.toBeInstanceOf(
            SessionWriterConflictError,
          );
          if (rollback) throw stopMove;
        },
        assertCleanupOwned: () => expect(existsSync(targetLock)).toBe(true),
      });
      if (rollback) await expect(move).rejects.toThrow(stopMove.message);
      else await move;

      expect(observedPublishedCopy).toBe(true);
      expect(existsSync(sourcePath)).toBe(rollback);
      expect(existsSync(targetPath)).toBe(!rollback);
      const nextWriter = await acquireTargetWriter();
      await nextWriter.release();
    },
  );

  it.each(['commit', 'rollback'] as const)(
    'fences a delayed legacy resume after the move ends in %s',
    async (outcome) => {
      const { ChatRecordingService } = await import(
        './chatRecordingService.js'
      );
      const sourcePath = writeTranscript();
      const targetPath = target.getSessionTranscriptPath(SESSION_ID);
      const staleService = outcome === 'rollback' ? target : source;
      const stalePath = staleService.getSessionTranscriptPath(SESSION_ID);
      let loaded: Awaited<ReturnType<SessionService['loadSession']>>;
      const cancelMove = new Error('cancel before source unlink');
      const move = source.moveSessionToProject(SESSION_ID, target, {
        assertStorageUnchanged: async () => {
          if (!existsSync(targetPath)) return;
          loaded = await staleService.loadSession(SESSION_ID);
          if (outcome === 'rollback') throw cancelMove;
        },
      });
      if (outcome === 'rollback')
        await expect(move).rejects.toThrow(cancelMove.message);
      else await move;

      expect(loaded?.archiveReadIdentity).toBeDefined();
      expect(existsSync(stalePath)).toBe(false);
      const recorder = new ChatRecordingService(
        {
          getResumedSessionData: () => loaded,
          getSessionService: () => staleService,
          getSessionId: () => SESSION_ID,
          getProjectRoot: () => staleService.getProjectRoot(),
          getCliVersion: () => '1.0.0',
          getModel: () => 'test',
          getAuthType: () => 'test',
          getApprovalMode: () => 'default',
          storage: {
            getProjectDir: () => path.dirname(path.dirname(stalePath)),
          },
        } as unknown as ConstructorParameters<typeof ChatRecordingService>[0],
        undefined,
        false,
      );
      recorder.recordUserMessage('prompt from delayed legacy resume');

      await expect(recorder.flush()).rejects.toMatchObject({
        name: 'SessionTranscriptChangedError',
      });
      expect(existsSync(stalePath)).toBe(false);
      expect(existsSync(outcome === 'rollback' ? sourcePath : targetPath)).toBe(
        true,
      );
    },
  );

  it('rejects a missing resumed transcript even when its generation is unchanged', async () => {
    const { advanceSessionArchiveGeneration } = await import(
      './session-archive-write-fence.js'
    );
    const sourcePath = writeTranscript();
    advanceSessionArchiveGeneration(sourcePath);
    const loaded = await source.loadSession(SESSION_ID);
    const identity = loaded?.archiveReadIdentity;
    expect(identity?.generation).toBeDefined();
    rmSync(sourcePath);

    expect(readSessionArchiveGeneration(sourcePath)).toBe(identity?.generation);
    expect(() =>
      assertSessionArchiveGeneration(
        sourcePath,
        identity?.generation,
        identity,
      ),
    ).toThrow();
  });

  it('reuses the source writer fence when runtime directories alias', async () => {
    writeTranscript();
    const alias = path.join(root, 'runtime-alias');
    symlinkSync(runtimeBaseDir, alias, 'junction');
    target = new SessionService(targetRoot, { runtimeBaseDir: alias });
    const sourceWriter = await source.acquireSessionWriterLease(SESSION_ID, {
      processKind: 'daemon',
      reclaimPolicy: 'never',
    });

    try {
      await source.moveSessionToProject(SESSION_ID, target);
      await expect(listedIds(target)).resolves.toEqual([SESSION_ID]);
    } finally {
      await sourceWriter.release();
    }
  });

  it('reports an unknown session as not found', async () => {
    await expect(
      source.moveSessionToProject(SESSION_ID, target),
    ).rejects.toMatchObject({ reason: 'not_found' });
  });

  it('rejects a non-session id during move preflight', () => {
    expect(() =>
      source.assertSessionMoveStorageCompatible('not-a-session', target),
    ).toThrow(expect.objectContaining({ reason: 'not_found' }));
  });

  it('migrates session-owned workflow snapshots, journals, and inline scripts alongside moved sessions', async () => {
    writeTranscript(SESSION_ID);
    writeTranscript(CHILD_ID);
    const otherSessionId = '550e8400-e29b-41d4-a716-446655440099';
    const sourceProjectDir = path.dirname(
      path.dirname(source.getSessionTranscriptPath(SESSION_ID)),
    );
    const targetProjectDir = path.dirname(
      path.dirname(target.getSessionTranscriptPath(SESSION_ID)),
    );
    const makeSnapshot = (
      runId: string,
      parentSessionId: string,
      scriptPath?: string,
    ) => ({
      runId,
      parentSessionId,
      meta: null,
      status: 'completed',
      script: 'export default async function () {}',
      ...(scriptPath ? { scriptPath } : {}),
      phases: [],
      agentsDispatched: 0,
      agentsCompleted: 0,
      tokensSpent: 0,
      tokenBudgetTotal: null,
      perPhaseTokens: [],
      recentLogs: [],
      startTime: 1_700_000_000_000,
      endTime: 1_700_000_001_000,
    });

    const parentRunId = 'wf_1111111111111111';
    const childRunId = 'wf_2222222222222222';
    const otherRunId = 'wf_3333333333333333';
    const sourceWorkflowsDir = path.join(sourceProjectDir, 'workflows');
    const sourceInlinePath = path.join(
      sourceWorkflowsDir,
      'generated',
      'inline',
      `${parentRunId}.js`,
    );
    mkdirSync(path.dirname(sourceInlinePath), { recursive: true });
    writeFileSync(sourceInlinePath, 'export default async () => "parent";\n');
    mkdirSync(path.join(sourceWorkflowsDir, parentRunId), { recursive: true });
    writeFileSync(
      path.join(sourceWorkflowsDir, parentRunId, 'journal.jsonl'),
      '{"step":1}\n',
    );
    writeFileSync(
      path.join(sourceWorkflowsDir, `${parentRunId}.json`),
      JSON.stringify(makeSnapshot(parentRunId, SESSION_ID, sourceInlinePath)),
    );
    writeFileSync(
      path.join(sourceWorkflowsDir, `${childRunId}.json`),
      JSON.stringify(makeSnapshot(childRunId, CHILD_ID)),
    );
    writeFileSync(
      path.join(sourceWorkflowsDir, `${otherRunId}.json`),
      JSON.stringify(makeSnapshot(otherRunId, otherSessionId)),
    );

    await source.moveSessionsToProject([SESSION_ID, CHILD_ID], target);

    const targetWorkflowsDir = path.join(targetProjectDir, 'workflows');
    const targetInlinePath = path.join(
      targetWorkflowsDir,
      'generated',
      'inline',
      `${parentRunId}.js`,
    );
    expect(
      existsSync(path.join(sourceWorkflowsDir, `${parentRunId}.json`)),
    ).toBe(false);
    expect(
      existsSync(path.join(sourceWorkflowsDir, `${childRunId}.json`)),
    ).toBe(false);
    expect(existsSync(sourceInlinePath)).toBe(false);
    expect(existsSync(path.join(sourceWorkflowsDir, parentRunId))).toBe(false);

    const movedParent = JSON.parse(
      readFileSync(
        path.join(targetWorkflowsDir, `${parentRunId}.json`),
        'utf8',
      ),
    ) as { parentSessionId?: string; scriptPath?: string };
    expect(movedParent.parentSessionId).toBe(SESSION_ID);
    expect(movedParent.scriptPath).toBe(targetInlinePath);
    expect(existsSync(targetInlinePath)).toBe(true);
    expect(
      existsSync(path.join(targetWorkflowsDir, parentRunId, 'journal.jsonl')),
    ).toBe(true);
    expect(
      existsSync(path.join(targetWorkflowsDir, `${childRunId}.json`)),
    ).toBe(true);

    // Another session's workflow stays in the source project
    expect(
      existsSync(path.join(sourceWorkflowsDir, `${otherRunId}.json`)),
    ).toBe(true);
    expect(
      existsSync(path.join(targetWorkflowsDir, `${otherRunId}.json`)),
    ).toBe(false);
  });
  it('moves a worktree session with a replacement worktree sidecar and target worktree cwd when relocated', async () => {
    const sourceWorktreeCwd = path.join(
      sourceRoot,
      '.qwen',
      'worktrees',
      'src-slug',
    );
    const targetWorktreeCwd = path.join(
      targetRoot,
      '.qwen',
      'worktrees',
      'dst-slug',
    );
    mkdirSync(sourceWorktreeCwd, { recursive: true });
    mkdirSync(targetWorktreeCwd, { recursive: true });
    const sourcePath = writeTranscript();
    const lines = readFileSync(sourcePath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    lines[0] = { ...lines[0], cwd: sourceWorktreeCwd };
    writeFileSync(
      sourcePath,
      `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`,
    );
    const sourceSidecarPath = source.getWorktreeSessionPath(SESSION_ID);
    writeFileSync(
      sourceSidecarPath,
      JSON.stringify({
        slug: 'src-slug',
        worktreePath: sourceWorktreeCwd,
        worktreeBranch: 'feat/move-me',
        originalCwd: sourceRoot,
        workspaceCwd: sourceRoot,
        originalBranch: 'main',
        originalHeadCommit: '1111111111111111111111111111111111111111',
      }),
    );
    const replacementSidecar = {
      slug: 'dst-slug',
      worktreePath: targetWorktreeCwd,
      worktreeBranch: 'feat/move-me',
      originalCwd: targetRoot,
      workspaceCwd: targetRoot,
      originalBranch: 'main',
      originalHeadCommit: '2222222222222222222222222222222222222222',
    };

    await source.assertSessionMoveSupported(SESSION_ID, target, {
      allowWorktree: true,
    });
    await source.moveSessionToProject(SESSION_ID, target, {
      relocations: new Map([
        [
          SESSION_ID,
          { cwd: targetWorktreeCwd, worktreeSession: replacementSidecar },
        ],
      ]),
    });

    expect(existsSync(sourceSidecarPath)).toBe(false);
    const targetSidecarPath = target.getWorktreeSessionPath(SESSION_ID);
    expect(JSON.parse(readFileSync(targetSidecarPath, 'utf8'))).toEqual(
      replacementSidecar,
    );
    const movedFirst = JSON.parse(
      readFileSync(target.getSessionTranscriptPath(SESSION_ID), 'utf8').split(
        '\n',
      )[0]!,
    ) as { cwd: string };
    expect(movedFirst.cwd).toBe(targetWorktreeCwd);
    await expect(listedIds(target)).resolves.toEqual([SESSION_ID]);
  });

  it('drops the worktree sidecar and lands at target root when relocated with a null worktree session', async () => {
    writeTranscript();
    const sourceSidecarPath = source.getWorktreeSessionPath(SESSION_ID);
    writeFileSync(
      sourceSidecarPath,
      JSON.stringify({
        slug: 'src-slug',
        worktreePath: path.join(sourceRoot, '.qwen', 'worktrees', 'src-slug'),
        worktreeBranch: '',
        originalCwd: sourceRoot,
        originalBranch: 'main',
        originalHeadCommit: '1111111111111111111111111111111111111111',
      }),
    );

    await source.moveSessionToProject(SESSION_ID, target, {
      relocations: new Map([
        [SESSION_ID, { cwd: targetRoot, worktreeSession: null }],
      ]),
    });

    expect(existsSync(sourceSidecarPath)).toBe(false);
    expect(existsSync(target.getWorktreeSessionPath(SESSION_ID))).toBe(false);
    const movedFirst = JSON.parse(
      readFileSync(target.getSessionTranscriptPath(SESSION_ID), 'utf8').split(
        '\n',
      )[0]!,
    ) as { cwd: string };
    expect(movedFirst.cwd).toBe(targetRoot);
    await expect(listedIds(target)).resolves.toEqual([SESSION_ID]);
  });
});
