/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/approval-mode.js';
import {
  ChatRecordingService,
  type ChatRecord,
} from './chatRecordingService.js';
import { SessionService } from './sessionService.js';
import {
  readSessionTitleSidecar,
  readSessionTitleSidecarAsync,
  sessionTitleSidecarPath,
  writeSessionTitleSidecar,
} from './session-title-sidecar.js';
import {
  readSessionCwdSidecar,
  sessionCwdSidecarPath,
  writeSessionCwdSidecar,
} from './session-cwd-sidecar.js';

const SESSION_ID = '550e8400-e29b-41d4-a716-446655440000';

function record(
  type: ChatRecord['type'],
  fields: Partial<ChatRecord> = {},
): ChatRecord {
  return {
    uuid: `${type}-${Math.random().toString(16).slice(2)}`,
    parentUuid: null,
    sessionId: SESSION_ID,
    timestamp: '2026-01-01T00:00:00.000Z',
    type,
    cwd: '',
    version: '1.0.0',
    ...fields,
  };
}

describe('SessionService - title sidecar fallback', () => {
  let root: string;
  let service: SessionService;
  let transcriptPath: string;
  let sidecarPath: string;

  const writeHeadlessTranscript = (records: ChatRecord[]) => {
    writeFileSync(
      transcriptPath,
      `${records.map((r) => JSON.stringify({ ...r, cwd: root })).join('\n')}\n`,
      'utf8',
    );
  };

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'qwen-title-fallback-'));
    service = new SessionService(root, {
      runtimeBaseDir: path.join(root, '.qwen'),
    });
    transcriptPath = service.getSessionTranscriptPath(SESSION_ID);
    mkdirSync(path.dirname(transcriptPath), { recursive: true });
    sidecarPath = sessionTitleSidecarPath(
      path.dirname(transcriptPath),
      SESSION_ID,
    );
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('keeps the first-prompt label after the transcript lost its head', async () => {
    // No `user` record in the head: the shape left behind when a missing
    // transcript is recreated mid-session.
    writeHeadlessTranscript([
      record('system', { subtype: 'ui_telemetry' }),
      record('tool_result'),
    ]);
    writeSessionTitleSidecar(sidecarPath, '处理 CI 报错与复验', 'prompt');

    const listed = await service.listSessions();
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0]!.prompt).toBe('处理 CI 报错与复验');
    expect(listed.items[0]!.customTitle).toBeUndefined();

    const item = await service.getSessionListItem(SESSION_ID);
    expect(item?.prompt).toBe('处理 CI 报错与复验');
    expect(await service.getSessionDisplayName(SESSION_ID)).toBe(
      '处理 CI 报错与复验',
    );
  });

  it('restores a renamed session title from the sidecar', async () => {
    writeHeadlessTranscript([record('system', { subtype: 'ui_telemetry' })]);
    writeSessionTitleSidecar(sidecarPath, 'CI 验证与复验', 'manual');

    expect(service.getSessionTitleInfo(SESSION_ID)).toEqual({
      title: 'CI 验证与复验',
      source: 'manual',
    });
    expect(service.getSessionTitle(SESSION_ID)).toBe('CI 验证与复验');

    const listed = await service.listSessions();
    expect(listed.items[0]!.customTitle).toBe('CI 验证与复验');
    expect(listed.items[0]!.titleSource).toBe('manual');
  });

  it('prefers a title that is still present in the transcript', async () => {
    writeHeadlessTranscript([
      record('system', { subtype: 'ui_telemetry' }),
      record('system', {
        subtype: 'custom_title',
        systemPayload: { customTitle: '新名字', titleSource: 'manual' },
      }),
    ]);
    writeSessionTitleSidecar(sidecarPath, '旧名字', 'manual');

    expect(service.getSessionTitleInfo(SESSION_ID)).toEqual({
      title: '新名字',
      source: 'manual',
    });
    const listed = await service.listSessions();
    expect(listed.items[0]!.customTitle).toBe('新名字');
  });

  it('leaves legacy history recoverable when the first backfill cannot read the transcript', async () => {
    writeHeadlessTranscript([
      record('user', {
        message: { role: 'user', parts: [{ text: 'Opening' }] },
      }),
      ...['A', 'B'].map((customTitle) =>
        record('system', {
          subtype: 'custom_title',
          systemPayload: { customTitle, titleSource: 'manual' },
        }),
      ),
    ]);
    writeSessionTitleSidecar(sidecarPath, 'B', 'manual');
    const fs = (await import('node:fs')).promises;
    const open = fs.open.bind(fs);
    const spy = vi
      .spyOn(fs, 'open')
      .mockImplementation(async (file, ...args) => {
        if (file === transcriptPath)
          throw Object.assign(new Error('read failed'), { code: 'EIO' });
        return open(file, ...args);
      });
    try {
      expect(await service.renameSession(SESSION_ID, 'C')).toBe(true);
    } finally {
      spy.mockRestore();
    }
    const result = await service.getSessionTitleHistory(SESSION_ID);
    expect(result?.current?.displayName).toBe('C');
    expect(result?.history.map((h) => h.displayName)).toEqual([
      'B',
      'A',
      'Opening',
    ]);
  });

  it('uses the transcript source when the same title becomes manual', async () => {
    writeHeadlessTranscript([
      record('system', {
        subtype: 'custom_title',
        systemPayload: { customTitle: 'Same', titleSource: 'manual' },
      }),
    ]);
    writeSessionTitleSidecar(sidecarPath, 'Opening', 'prompt');
    writeSessionTitleSidecar(sidecarPath, 'Same', 'auto');
    expect(await service.getSessionTitleHistory(SESSION_ID)).toMatchObject({
      current: { displayName: 'Same', source: 'manual' },
      history: [{ displayName: 'Opening' }],
    });
  });

  it.skipIf(process.platform === 'win32')(
    'ignores a symlinked history source',
    async () => {
      writeHeadlessTranscript([record('user')]);
      const target = path.join(root, 'original.jsonl');
      renameSync(transcriptPath, target);
      symlinkSync(target, transcriptPath);
      writeSessionTitleSidecar(sidecarPath, 'Old', 'manual');
      expect(await service.getSessionTitleHistory(SESSION_ID)).toBeUndefined();
    },
  );

  it.each([false, true])(
    'reconciles a stale sidecar (history = %s)',
    async (withHistory) => {
      writeHeadlessTranscript([
        record('system', {
          subtype: 'custom_title',
          systemPayload: { customTitle: 'New', titleSource: 'auto' },
        }),
      ]);
      if (withHistory)
        writeSessionTitleSidecar(sidecarPath, 'Opening', 'prompt');
      writeSessionTitleSidecar(sidecarPath, 'Old', 'manual');
      const result = await service.getSessionTitleHistory(SESSION_ID);
      expect(result?.current).toMatchObject({
        displayName: 'New',
        source: 'auto',
      });
      expect(result?.history.map((h) => h.displayName)).toEqual(
        withHistory ? ['Old', 'Opening'] : ['Old'],
      );
      await service.renameSession(SESSION_ID, 'Next');
      expect(
        (await service.getSessionTitleHistory(SESSION_ID))?.history.map(
          (h) => h.displayName,
        ),
      ).toEqual(withHistory ? ['New', 'Old', 'Opening'] : ['New', 'Old']);
    },
  );

  it.each([
    { archived: false, sidecar: true },
    { archived: true, sidecar: false },
  ])(
    'retains all legacy titles on first rename (%o)',
    async ({ archived, sidecar }) => {
      writeHeadlessTranscript([
        record('system', { subtype: 'ui_telemetry' }),
        record('user', {
          message: { role: 'user', parts: [{ text: 'Opening' }] },
        }),
        ...['A', 'B'].map((customTitle) =>
          record('system', {
            subtype: 'custom_title',
            systemPayload: { customTitle, titleSource: 'manual' },
          }),
        ),
      ]);
      if (sidecar) writeSessionTitleSidecar(sidecarPath, 'B', 'manual');
      if (archived) await service.archiveSessions([SESSION_ID]);
      const read = async () =>
        (
          await service.getSessionTitleHistory(SESSION_ID, { archived })
        )?.history.map((h) => h.displayName);
      expect(await read()).toEqual(['A', 'Opening']);
      expect(
        await service.renameSession(
          SESSION_ID,
          'C',
          'manual',
          archived ? 'archived' : 'active',
        ),
      ).toBe(true);
      expect(await read()).toEqual(['B', 'A', 'Opening']);
    },
  );

  it('persists a rename made through the service fallback path', async () => {
    writeHeadlessTranscript([record('system', { subtype: 'ui_telemetry' })]);

    await expect(service.renameSession(SESSION_ID, '手动改名')).resolves.toBe(
      true,
    );
    expect(readSessionTitleSidecar(sidecarPath)).toMatchObject({
      displayName: '手动改名',
      source: 'manual',
    });
  });

  it('writes the title sidecar for a forked session', async () => {
    writeHeadlessTranscript([
      record('user', {
        message: { role: 'user', parts: [{ text: '源会话' }] },
      }),
    ]);
    const forkId = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';

    await service.forkSession(SESSION_ID, forkId, { title: '分支标题' });

    expect(
      readSessionTitleSidecar(
        sessionTitleSidecarPath(path.dirname(transcriptPath), forkId),
      ),
    ).toMatchObject({ displayName: '分支标题', source: 'manual' });
  });

  it('moves the title sidecar through archive and unarchive', async () => {
    writeHeadlessTranscript([record('system', { subtype: 'ui_telemetry' })]);
    writeSessionTitleSidecar(sidecarPath, 'CI 验证与复验', 'manual');
    const archivedSidecar = sessionTitleSidecarPath(
      path.join(path.dirname(transcriptPath), 'archive'),
      SESSION_ID,
    );

    const archived = await service.archiveSessions([SESSION_ID]);
    expect(archived.archived).toEqual([SESSION_ID]);
    expect(readSessionTitleSidecar(sidecarPath)).toBeUndefined();
    expect(readSessionTitleSidecar(archivedSidecar)).toMatchObject({
      displayName: 'CI 验证与复验',
      source: 'manual',
    });
    // The archived list must read the name from the archived sidecar, not a
    // hard-coded 'active' state.
    const archivedList = await service.listSessions({
      archiveState: 'archived',
    });
    expect(archivedList.items[0]!.customTitle).toBe('CI 验证与复验');
    const archivedItem = await service.getSessionListItem(
      SESSION_ID,
      'archived',
    );
    expect(archivedItem!.customTitle).toBe('CI 验证与复验');

    const unarchived = await service.unarchiveSessions([SESSION_ID]);
    expect(unarchived.unarchived).toEqual([SESSION_ID]);
    expect(readSessionTitleSidecar(archivedSidecar)).toBeUndefined();
    expect(readSessionTitleSidecar(sidecarPath)).toMatchObject({
      displayName: 'CI 验证与复验',
      source: 'manual',
    });
  });

  it('drops the sidecar together with the session', async () => {
    writeHeadlessTranscript([record('system', { subtype: 'ui_telemetry' })]);
    writeSessionTitleSidecar(sidecarPath, 'CI 验证与复验', 'manual');
    const archivedSidecar = sessionTitleSidecarPath(
      path.join(path.dirname(transcriptPath), 'archive'),
      SESSION_ID,
    );
    mkdirSync(path.dirname(archivedSidecar), { recursive: true });
    writeSessionTitleSidecar(archivedSidecar, '归档的旧名字', 'manual');

    await expect(service.removeSession(SESSION_ID)).resolves.toBe(true);
    expect(readSessionTitleSidecar(sidecarPath)).toBeUndefined();
    expect(readSessionTitleSidecar(archivedSidecar)).toBeUndefined();
  });

  it('still reports a conflict archive as done when the sidecar move fails', async () => {
    writeHeadlessTranscript([record('system', { subtype: 'ui_telemetry' })]);
    writeSessionTitleSidecar(sidecarPath, '冲突会话', 'manual');
    const archiveDir = path.join(path.dirname(transcriptPath), 'archive');
    mkdirSync(archiveDir, { recursive: true });
    writeFileSync(
      path.join(archiveDir, `${SESSION_ID}.jsonl`),
      `${JSON.stringify({
        ...record('system', { subtype: 'ui_telemetry' }),
        cwd: root,
      })}\n`,
      'utf8',
    );
    // The kept side has no sidecar, so the dropped one is renamed into a
    // directory that cannot accept it: only the reconcile step fails.
    chmodSync(archiveDir, 0o555);
    try {
      const result = await service.archiveSessions([SESSION_ID], {
        resolveConflicts: true,
      });
      expect(result.archived).toEqual([SESSION_ID]);
      expect(result.resolvedConflicts).toEqual([SESSION_ID]);
      expect(result.errors).toEqual([]);
    } finally {
      chmodSync(archiveDir, 0o755);
    }
  });

  it('carries the source sidecar and its history into a fork made without a title', async () => {
    const headless = record('system', { subtype: 'ui_telemetry' });
    writeHeadlessTranscript([headless]);
    writeSessionTitleSidecar(sidecarPath, 'Opening prompt', 'prompt', {
      updatedAt: '2026-12-31T12:00:00.000Z',
    });
    writeSessionTitleSidecar(sidecarPath, 'Former title A', 'auto', {
      updatedAt: '2027-01-01T03:00:00.000Z',
    });
    writeSessionTitleSidecar(sidecarPath, 'Current title C', 'manual', {
      updatedAt: '2027-01-01T04:00:00.000Z',
    });
    const forkId = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';

    await service.forkSession(SESSION_ID, forkId);

    expect(
      readSessionTitleSidecar(
        sessionTitleSidecarPath(path.dirname(transcriptPath), forkId),
      ),
    ).toMatchObject({
      displayName: 'Current title C',
      source: 'manual',
      history: [
        expect.objectContaining({ displayName: 'Opening prompt' }),
        expect.objectContaining({ displayName: 'Former title A' }),
      ],
    });
    expect(
      (await service.getSessionTitleHistory(forkId))?.history.map(
        (entry) => entry.displayName,
      ),
    ).toEqual(['Former title A', 'Opening prompt']);
  });

  it('rejects title history when the transcript head session id does not match the filename', async () => {
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({
        ...record('user', {
          message: { role: 'user', parts: [{ text: 'Foreign' }] },
        }),
        sessionId: '22222222-2222-4222-8222-222222222222',
      })}\n`,
      'utf8',
    );
    writeSessionTitleSidecar(sidecarPath, 'Mismatched identity', 'manual');

    expect(await service.getSessionTitleHistory(SESSION_ID)).toBeUndefined();
  });

  it('rejects title history when the transcript cwd belongs to another project', async () => {
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({
        ...record('user', {
          message: { role: 'user', parts: [{ text: 'Foreign project' }] },
        }),
        cwd: path.join(tmpdir(), 'qwen-other-project-for-title-history'),
      })}\n`,
      'utf8',
    );
    writeSessionTitleSidecar(sidecarPath, 'Foreign project title', 'manual');

    expect(await service.getSessionTitleHistory(SESSION_ID)).toBeUndefined();
  });

  it('rejects title history when harness metadata disagrees with the requested id', async () => {
    const harnessDir = service.getHarnessProjectDir();
    mkdirSync(harnessDir, { recursive: true });
    const wrongId = '33333333-3333-4333-8333-333333333333';
    writeFileSync(
      path.join(harnessDir, `${SESSION_ID}.jsonl`),
      [
        JSON.stringify({
          type: 'user',
          uuid: `${wrongId}-u1`,
          parentUuid: null,
          isSidechain: false,
          userType: 'external',
          cwd: root,
          sessionId: wrongId,
          version: '1.0.0',
          timestamp: '2027-01-01T04:00:00.000Z',
          message: { role: 'user', content: 'Harness prompt' },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: `${wrongId}-a1`,
          parentUuid: `${wrongId}-u1`,
          isSidechain: false,
          userType: 'external',
          cwd: root,
          sessionId: wrongId,
          version: '1.0.0',
          timestamp: '2027-01-01T04:00:05.000Z',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'Hi' }],
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    writeSessionTitleSidecar(
      sessionTitleSidecarPath(harnessDir, SESSION_ID),
      'Mismatched harness title',
      'manual',
    );

    expect(await service.getSessionTitleHistory(SESSION_ID)).toBeUndefined();
  });

  it('copies the source cwd marker into a fork', async () => {
    writeHeadlessTranscript([record('system', { subtype: 'ui_telemetry' })]);
    writeSessionCwdSidecar(
      sessionCwdSidecarPath(path.dirname(transcriptPath), SESSION_ID),
      root,
    );
    const forkId = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';

    await service.forkSession(SESSION_ID, forkId);

    expect(
      readSessionCwdSidecar(
        sessionCwdSidecarPath(path.dirname(transcriptPath), forkId),
      ),
    ).toEqual({ version: 1, cwd: root });
  });

  it('finds a session whose name lives only in the sidecar', async () => {
    writeHeadlessTranscript([record('system', { subtype: 'ui_telemetry' })]);
    writeSessionTitleSidecar(sidecarPath, 'CI 验证与复验', 'manual');

    const matches = await service.findSessionsByTitle('CI 验证与复验');
    expect(matches.map((item) => item.sessionId)).toEqual([SESSION_ID]);
    expect(await service.findSessionTitlesByPrefix('ci')).toContain(
      'CI 验证与复验',
    );
  });

  it('does not return another project prompt from the sidecar', async () => {
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({
        ...record('system', { subtype: 'ui_telemetry' }),
        cwd: path.join(tmpdir(), 'qwen-other-project'),
      })}\n`,
      'utf8',
    );
    writeSessionTitleSidecar(sidecarPath, '别的项目的 prompt', 'prompt');

    expect(await service.getSessionDisplayName(SESSION_ID)).toBeUndefined();
  });

  it('returns the sidecar name when the transcript read fails', async () => {
    mkdirSync(transcriptPath, { recursive: true });
    writeSessionTitleSidecar(sidecarPath, '读失败仍保留', 'manual');

    expect(await service.getSessionDisplayName(SESSION_ID)).toBe(
      '读失败仍保留',
    );
  });

  it('drives the writer and the reader through one filesystem', async () => {
    const projectDir = path.dirname(path.dirname(transcriptPath));
    const recorder = new ChatRecordingService(
      {
        getSessionId: () => SESSION_ID,
        getProjectRoot: () => root,
        getCliVersion: () => '1.0.0',
        getModel: () => 'test-model',
        getAuthType: () => undefined,
        getApprovalMode: () => ApprovalMode.DEFAULT,
        getFastModel: () => undefined,
        isInteractive: () => false,
        getDebugMode: () => false,
        getResumedSessionData: () => undefined,
        storage: {
          getRuntimeBaseDir: () => path.join(root, '.qwen'),
          getProjectDir: () => projectDir,
          getProjectTempDir: () => path.join(root, '.qwen', 'tmp'),
        },
      } as unknown as Config,
      undefined,
      /* writerLeaseRequired */ false,
    );

    recorder.recordUserMessage([{ text: '端到端 prompt' }]);
    await recorder.flush();
    // The writer's own transcript exists at the path the reader uses; losing
    // its head must leave the label the writer persisted.
    writeHeadlessTranscript([record('system', { subtype: 'ui_telemetry' })]);

    const listed = await service.listSessions();
    expect(listed.items[0]!.prompt).toBe('端到端 prompt');
    const item = await service.getSessionListItem(SESSION_ID);
    expect(item!.prompt).toBe('端到端 prompt');
  });

  it('readSessionTitleSidecarAsync reads valid sidecars, refuses symlinks, returns undefined on ENOENT, and rethrows transient EMFILE when strict', async () => {
    expect(await readSessionTitleSidecarAsync(sidecarPath)).toBeUndefined();
    expect(
      await readSessionTitleSidecarAsync(sidecarPath, {
        rethrowTransientError: true,
      }),
    ).toBeUndefined();

    expect(writeSessionTitleSidecar(sidecarPath, 'Async Title', 'manual')).toBe(
      true,
    );
    expect(await readSessionTitleSidecarAsync(sidecarPath)).toMatchObject({
      displayName: 'Async Title',
      source: 'manual',
    });

    // Symlink sidecar must be refused (O_NOFOLLOW).
    const outside = path.join(root, 'outside-title.json');
    writeFileSync(
      outside,
      JSON.stringify({
        version: 1,
        displayName: 'Linked Title',
        source: 'manual',
        updatedAt: '2026-06-01T00:00:00.000Z',
      }),
    );
    const linkPath = path.join(path.dirname(sidecarPath), 'linked.title.json');
    symlinkSync(outside, linkPath);
    expect(await readSessionTitleSidecarAsync(linkPath)).toBeUndefined();
    expect(
      await readSessionTitleSidecarAsync(linkPath, {
        rethrowTransientError: true,
      }),
    ).toBeUndefined();

    // Transient EMFILE: rethrows when strict so readCatalogSessionItem returns
    // undefined instead of overwriting a valid cached title with an empty row.
    writeHeadlessTranscript([record('system', { subtype: 'ui_telemetry' })]);
    const fsPromises = (await import('node:fs')).promises;
    const realOpen = fsPromises.open.bind(fsPromises);
    const emfile = Object.assign(new Error('too many open files'), {
      code: 'EMFILE',
    });
    const openSpy = vi
      .spyOn(fsPromises, 'open')
      .mockImplementation(async (targetPath, ...rest) => {
        if (String(targetPath).endsWith('.title.json')) {
          throw emfile;
        }
        return realOpen(targetPath, ...rest);
      });
    try {
      await expect(
        readSessionTitleSidecarAsync(sidecarPath, {
          rethrowTransientError: true,
        }),
      ).rejects.toBe(emfile);
      expect(
        await service.readCatalogSessionItem(SESSION_ID, 'active'),
      ).toBeUndefined();
    } finally {
      openSpy.mockRestore();
    }
  });

  it('listSessions({ forCatalog: true }) skips transient .title.json EMFILE rows into retryFilenames while advancing pagination cursor (R3-28)', async () => {
    const sidB = '22222222-2222-4222-8222-222222222222';
    const sidC = '33333333-3333-4333-8333-333333333333';
    const chatsDir = path.dirname(transcriptPath);
    const t3 = new Date('2026-06-01T00:03:00.000Z');
    const t2 = new Date('2026-06-01T00:02:00.000Z');
    const t1 = new Date('2026-06-01T00:01:00.000Z');

    // Newest session has a manual title sidecar and only a user prompt in JSONL.
    writeHeadlessTranscript([
      record('user', {
        timestamp: t3.toISOString(),
        message: { role: 'user', parts: [{ text: 'First Prompt Fallback' }] },
      }),
    ]);
    expect(writeSessionTitleSidecar(sidecarPath, 'User Title', 'manual')).toBe(
      true,
    );

    const fileB = path.join(chatsDir, `${sidB}.jsonl`);
    const fileC = path.join(chatsDir, `${sidC}.jsonl`);
    writeFileSync(
      fileB,
      `${JSON.stringify({
        uuid: 'u-b',
        parentUuid: null,
        sessionId: sidB,
        timestamp: t2.toISOString(),
        type: 'user',
        cwd: root,
        version: '0.0.0-test',
        message: { role: 'user', parts: [{ text: 'Session B' }] },
      })}\n`,
      'utf8',
    );
    writeFileSync(
      fileC,
      `${JSON.stringify({
        uuid: 'u-c',
        parentUuid: null,
        sessionId: sidC,
        timestamp: t1.toISOString(),
        type: 'user',
        cwd: root,
        version: '0.0.0-test',
        message: { role: 'user', parts: [{ text: 'Session C' }] },
      })}\n`,
      'utf8',
    );
    const fsPromises = (await import('node:fs')).promises;
    await fsPromises.utimes(transcriptPath, t3, t3);
    await fsPromises.utimes(fileB, t2, t2);
    await fsPromises.utimes(fileC, t1, t1);

    const realOpen = fsPromises.open.bind(fsPromises);
    const emfile = Object.assign(new Error('too many open files'), {
      code: 'EMFILE',
    });
    const eacces = Object.assign(new Error('permission denied'), {
      code: 'EACCES',
    });
    const eperm = Object.assign(new Error('operation not permitted'), {
      code: 'EPERM',
    });
    let injectedError: NodeJS.ErrnoException = emfile;
    const openSpy = vi
      .spyOn(fsPromises, 'open')
      .mockImplementation(async (targetPath, ...rest) => {
        if (String(targetPath).endsWith(`${SESSION_ID}.title.json`)) {
          throw injectedError;
        }
        return realOpen(targetPath, ...rest);
      });
    try {
      const page1 = await service.listSessions({ forCatalog: true, size: 1 });
      // Transient EMFILE: must NOT return SESSION_ID with a missing customTitle;
      // must queue it for retry and still advance pagination to remaining pages.
      expect(page1.items.map((i) => i.sessionId)).toEqual([sidB]);
      expect(page1.retryFilenames).toEqual([`${SESSION_ID}.jsonl`]);
      expect(page1.hasMore).toBe(true);
      expect(page1.nextCursor).toBeDefined();

      const page2 = await service.listSessions({
        forCatalog: true,
        size: 1,
        cursor: page1.nextCursor,
      });
      expect(page2.items.map((i) => i.sessionId)).toEqual([sidC]);
      expect(page2.retryFilenames).toBeUndefined();

      // Permanent permission errors (EACCES / EPERM) are non-transient: must
      // fall back to the first-prompt label instead of hiding and re-queuing.
      for (const permErr of [eacces, eperm]) {
        injectedError = permErr;
        expect(
          await readSessionTitleSidecarAsync(sidecarPath, {
            rethrowTransientError: true,
          }),
        ).toBeUndefined();
        const degraded = await service.listSessions({
          forCatalog: true,
          size: 10,
        });
        const degradedRow = degraded.items.find(
          (i) => i.sessionId === SESSION_ID,
        );
        expect(degradedRow?.prompt).toBe('First Prompt Fallback');
        expect(degradedRow?.customTitle).toBeUndefined();
        expect(degraded.retryFilenames).toBeUndefined();
      }
    } finally {
      openSpy.mockRestore();
    }

    // Once EMFILE clears, cold catalog scan returns the intact manual title.
    const intact = await service.listSessions({ forCatalog: true, size: 10 });
    const rowA = intact.items.find((i) => i.sessionId === SESSION_ID);
    expect(rowA?.customTitle).toBe('User Title');
    expect(intact.retryFilenames).toBeUndefined();
  });

  it('returns sidecar title history newest-first, supports archived sessions, and reconstructs legacy transcripts', async () => {
    writeHeadlessTranscript([
      record('user', {
        timestamp: '2026-12-31T12:00:00.000Z',
        message: { role: 'user', parts: [{ text: 'First Prompt Fallback' }] },
      }),
    ]);

    const legacyId = '11111111-1111-4111-8111-111111111111';
    const legacyPath = path.join(
      path.dirname(transcriptPath),
      `${legacyId}.jsonl`,
    );
    writeFileSync(
      legacyPath,
      [
        JSON.stringify({
          uuid: 'u1',
          parentUuid: null,
          sessionId: legacyId,
          timestamp: '2026-12-31T12:10:08.000Z',
          type: 'user',
          cwd: root,
          version: '0.35.1',
          message: {
            role: 'user',
            parts: [{ text: 'Original Local Managed Dogfooding Goal' }],
          },
        }),
        JSON.stringify({
          uuid: 't1',
          parentUuid: 'u1',
          sessionId: legacyId,
          timestamp: '2027-01-01T03:39:36.000Z',
          type: 'system',
          subtype: 'custom_title',
          cwd: root,
          version: '0.35.1',
          systemPayload: {
            customTitle: 'Auto Renamed Title',
            titleSource: 'auto',
          },
        }),
      ].join('\n') + '\n',
    );
    // Legacy `.title.json` without `history` field.
    writeFileSync(
      sessionTitleSidecarPath(path.dirname(transcriptPath), legacyId),
      JSON.stringify({
        version: 1,
        displayName: 'Auto Renamed Title',
        source: 'auto',
        updatedAt: '2027-01-01T03:39:36.000Z',
      }),
    );

    const legacyHistory = await service.getSessionTitleHistory(legacyId);
    expect(legacyHistory).toEqual({
      current: {
        displayName: 'Auto Renamed Title',
        source: 'auto',
        updatedAt: '2027-01-01T03:39:36.000Z',
      },
      history: [
        {
          displayName: 'Original Local Managed Dogfooding Goal',
          source: 'prompt',
          updatedAt: '2026-12-31T12:10:08.000Z',
        },
      ],
    });

    // Renaming via SessionService appends previous title into `.title.json` history.
    await service.renameSession(SESSION_ID, 'First Manual Name');
    await service.renameSession(SESSION_ID, 'Second Manual Name');
    const activeHistory = await service.getSessionTitleHistory(SESSION_ID);
    expect(activeHistory?.current?.displayName).toBe('Second Manual Name');
    expect(activeHistory?.history.map((e) => e.displayName)).toEqual([
      'First Manual Name',
      'First Prompt Fallback',
    ]);

    // Searching by a former title matches even though the string is absent from message bodies.
    const search = await service.searchSessionContent('First Manual Name');
    const hit = search.hits.find((h) => h.sessionId === SESSION_ID);
    expect(hit).toBeDefined();
    expect(hit?.matchField).toBe('title_history');
    expect(hit?.snippet).toContain('First Manual Name');

    // Archiving carries title history into archived lookup.
    await service.archiveSessions([SESSION_ID]);
    expect(await service.getSessionTitleHistory(SESSION_ID)).toBeUndefined();
    const archivedHistory = await service.getSessionTitleHistory(SESSION_ID, {
      archived: true,
    });
    expect(archivedHistory?.current?.displayName).toBe('Second Manual Name');
    expect(archivedHistory?.history.map((e) => e.displayName)).toEqual([
      'First Manual Name',
      'First Prompt Fallback',
    ]);
  });
});
