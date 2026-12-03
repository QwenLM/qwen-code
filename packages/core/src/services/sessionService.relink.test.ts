/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '../config/storage.js';
import { atomicWriteFileSync } from '../utils/atomicFileWrite.js';

vi.mock('../utils/atomicFileWrite.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/atomicFileWrite.js')>();
  return { ...actual, atomicWriteFileSync: vi.fn(actual.atomicWriteFileSync) };
});
import * as processLiveness from '../utils/process-liveness.js';
import { SessionWriterLease } from './session-writer-lease.js';
import { SessionService } from './sessionService.js';

const SESSION_ID = '11111111-1111-4111-8111-111111111111';

describe('SessionService project relinking', () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  function makeFixture(name = 'old-project') {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-relink-'));
    roots.push(root);
    const runtimeBaseDir = path.join(root, 'runtime');
    const oldCwd = path.join(root, name);
    // Keep the destination at a different depth so an external cwd would
    // visibly change if remapRelinkPath lost its parent-path guard.
    const newCwd = path.join(root, 'moved', 'project');
    fs.mkdirSync(oldCwd);
    fs.mkdirSync(newCwd, { recursive: true });
    const oldStorage = new Storage(oldCwd, runtimeBaseDir);
    const oldChatsDir = path.join(oldStorage.getProjectDir(), 'chats');
    fs.mkdirSync(oldChatsDir, { recursive: true });
    const transcriptPath = path.join(oldChatsDir, `${SESSION_ID}.jsonl`);
    const records = [
      {
        sessionId: SESSION_ID,
        uuid: 'first',
        parentUuid: null,
        type: 'user',
        cwd: oldCwd,
        timestamp: '2026-09-24T00:00:00.000Z',
        message: { role: 'user', parts: [{ text: 'keep every field' }] },
        unknownFutureField: { preserved: true },
      },
      {
        sessionId: SESSION_ID,
        uuid: 'second',
        parentUuid: 'first',
        type: 'assistant',
        cwd: path.join(oldCwd, 'packages', 'app'),
        timestamp: '2026-09-24T00:00:01.000Z',
        message: { role: 'model', parts: [{ text: 'done' }] },
      },
      {
        sessionId: SESSION_ID,
        uuid: 'third',
        parentUuid: 'second',
        type: 'assistant',
        cwd: `${oldCwd}-backup`,
        timestamp: '2026-09-24T00:00:02.000Z',
        message: { role: 'model', parts: [{ text: 'external path' }] },
      },
    ];
    fs.writeFileSync(
      transcriptPath,
      `${records.map((record) => JSON.stringify(record)).join('\n')}\n`,
    );
    return {
      root,
      runtimeBaseDir,
      oldCwd,
      newCwd,
      oldStorage,
      oldChatsDir,
      transcriptPath,
      service: new SessionService(newCwd, { runtimeBaseDir }),
    };
  }

  it('moves a unique session and its sidecars while preserving its contents', async () => {
    const fixture = makeFixture();
    const runtimePath = path.join(
      fixture.oldChatsDir,
      `${SESSION_ID}.runtime.json`,
    );
    const prPath = path.join(fixture.oldChatsDir, `${SESSION_ID}.pr.json`);
    const ledgerPath = path.join(
      fixture.oldChatsDir,
      `${SESSION_ID}.ledger.jsonl`,
    );
    const titlePath = path.join(
      fixture.oldChatsDir,
      `${SESSION_ID}.title.json`,
    );
    fs.writeFileSync(
      runtimePath,
      JSON.stringify({
        schema_version: 1,
        pid: 2147483647,
        session_id: SESSION_ID,
        work_dir: fixture.oldCwd,
        hostname: os.hostname(),
        started_at: 1,
        qwen_version: null,
      }),
    );
    fs.writeFileSync(prPath, '{"number":42}\n');
    fs.writeFileSync(ledgerPath, '{"event":"terminal"}\n');
    fs.writeFileSync(
      titlePath,
      '{"version":1,"displayName":"kept title","source":"manual","updatedAt":"2026-09-24T00:00:00.000Z"}\n',
    );
    const additionalSidecars = [
      '.prompt-time.json',
      '.branch.json',
      '.artifacts.json',
      '.goal.json',
    ];
    for (const suffix of additionalSidecars) {
      fs.writeFileSync(
        path.join(fixture.oldChatsDir, `${SESSION_ID}${suffix}`),
        `{"sidecar":"${suffix}"}\n`,
      );
    }
    const projectTempDir = fixture.oldStorage.getProjectTempDir();
    fs.mkdirSync(projectTempDir, { recursive: true });
    const tempSentinel = path.join(projectTempDir, 'unrelated-project-data');
    fs.writeFileSync(tempSentinel, 'leave me');
    fs.rmSync(fixture.oldCwd, { recursive: true });

    const lookup = await fixture.service.findRelinkCandidate(SESSION_ID);
    expect(lookup.status).toBe('candidate');
    if (lookup.status !== 'candidate') throw new Error('expected candidate');
    await expect(
      fixture.service.relinkSession(lookup.candidate),
    ).resolves.toEqual({ status: 'relinked' });

    const newChatsDir = path.dirname(
      fixture.service.getSessionTranscriptPath(SESSION_ID),
    );
    expect(fs.existsSync(fixture.transcriptPath)).toBe(false);
    expect(fs.existsSync(runtimePath)).toBe(false);
    expect(fs.existsSync(prPath)).toBe(false);
    expect(fs.existsSync(ledgerPath)).toBe(false);
    expect(fs.existsSync(titlePath)).toBe(false);
    for (const suffix of additionalSidecars) {
      expect(
        fs.existsSync(path.join(fixture.oldChatsDir, `${SESSION_ID}${suffix}`)),
      ).toBe(false);
      expect(
        fs.readFileSync(
          path.join(newChatsDir, `${SESSION_ID}${suffix}`),
          'utf8',
        ),
      ).toBe(`{"sidecar":"${suffix}"}\n`);
    }
    expect(fs.readFileSync(tempSentinel, 'utf8')).toBe('leave me');

    const migratedRecords = fs
      .readFileSync(path.join(newChatsDir, `${SESSION_ID}.jsonl`), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(migratedRecords[0]['cwd']).toBe(fixture.newCwd);
    expect(migratedRecords[0]['unknownFutureField']).toEqual({
      preserved: true,
    });
    expect(migratedRecords[1]['cwd']).toBe(
      path.join(fixture.newCwd, 'packages', 'app'),
    );
    expect(migratedRecords[2]['cwd']).toBe(`${fixture.oldCwd}-backup`);
    expect(
      JSON.parse(
        fs.readFileSync(
          path.join(newChatsDir, `${SESSION_ID}.runtime.json`),
          'utf8',
        ),
      ).work_dir,
    ).toBe(fixture.newCwd);
    expect(
      fs.readFileSync(path.join(newChatsDir, `${SESSION_ID}.pr.json`), 'utf8'),
    ).toBe('{"number":42}\n');
    expect(
      fs.readFileSync(
        path.join(newChatsDir, `${SESSION_ID}.ledger.jsonl`),
        'utf8',
      ),
    ).toBe('{"event":"terminal"}\n');
    expect(
      fs.readFileSync(
        path.join(newChatsDir, `${SESSION_ID}.title.json`),
        'utf8',
      ),
    ).toContain('"displayName":"kept title"');
    await expect(
      fixture.service.loadSession(SESSION_ID),
    ).resolves.toBeDefined();
  });

  it('refuses to relink while the recorded source directory still exists', async () => {
    const fixture = makeFixture();
    await expect(
      fixture.service.findRelinkCandidate(SESSION_ID),
    ).resolves.toMatchObject({
      status: 'blocked',
      reason: 'source_directory_exists',
      recordedCwd: fixture.oldCwd,
    });
  });

  it('rewrites ownership in place when old and new paths share a storage key', async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-relink-collision-'),
    );
    roots.push(root);
    const runtimeBaseDir = path.join(root, 'runtime');
    const oldCwd = path.join(root, 'project-one');
    const newCwd = path.join(root, 'project', 'one');
    fs.mkdirSync(oldCwd);
    fs.mkdirSync(newCwd, { recursive: true });
    const oldStorage = new Storage(oldCwd, runtimeBaseDir);
    const newStorage = new Storage(newCwd, runtimeBaseDir);
    expect(oldStorage.getProjectDir()).toBe(newStorage.getProjectDir());
    const chatsDir = path.join(oldStorage.getProjectDir(), 'chats');
    fs.mkdirSync(chatsDir, { recursive: true });
    const transcriptPath = path.join(chatsDir, `${SESSION_ID}.jsonl`);
    fs.writeFileSync(
      transcriptPath,
      `${JSON.stringify({
        sessionId: SESSION_ID,
        uuid: 'first',
        parentUuid: null,
        type: 'user',
        cwd: oldCwd,
        timestamp: '2026-09-24T00:00:00.000Z',
        message: { role: 'user', parts: [{ text: 'collision' }] },
      })}\n`,
    );
    fs.rmSync(oldCwd, { recursive: true });
    const service = new SessionService(newCwd, { runtimeBaseDir });

    const lookup = await service.findRelinkCandidate(SESSION_ID);
    expect(lookup.status).toBe('candidate');
    if (lookup.status !== 'candidate') throw new Error('expected candidate');
    await expect(service.relinkSession(lookup.candidate)).resolves.toEqual({
      status: 'relinked',
    });

    expect(service.getSessionTranscriptPath(SESSION_ID)).toBe(transcriptPath);
    const record = JSON.parse(fs.readFileSync(transcriptPath, 'utf8')) as {
      cwd: string;
    };
    expect(record.cwd).toBe(newCwd);
    await expect(service.getSessionLocation(SESSION_ID)).resolves.toBe(
      'active',
    );
  });

  it('refuses ambiguous UUID matches', async () => {
    const first = makeFixture('first-old-project');
    const secondOldCwd = path.join(first.root, 'second-old-project');
    const secondStorage = new Storage(secondOldCwd, first.runtimeBaseDir);
    const secondChatsDir = path.join(secondStorage.getProjectDir(), 'chats');
    fs.mkdirSync(secondChatsDir, { recursive: true });
    const firstContents = fs.readFileSync(first.transcriptPath, 'utf8');
    fs.writeFileSync(
      path.join(secondChatsDir, `${SESSION_ID}.jsonl`),
      firstContents.replaceAll(first.oldCwd, secondOldCwd),
    );
    fs.rmSync(first.oldCwd, { recursive: true });

    const lookup = await first.service.findRelinkCandidate(SESSION_ID);
    expect(lookup).toMatchObject({ status: 'ambiguous' });
    if (lookup.status !== 'ambiguous') throw new Error('expected ambiguity');
    expect(lookup.matches).toHaveLength(2);
    expect(lookup.matches.map((match) => match.recordedCwd)).toEqual(
      expect.arrayContaining([first.oldCwd, secondOldCwd]),
    );
    expect(fs.existsSync(first.transcriptPath)).toBe(true);
    expect(
      fs.existsSync(first.service.getSessionTranscriptPath(SESSION_ID)),
    ).toBe(false);
  });

  it('returns not_found for an exact UUID that is absent', async () => {
    const fixture = makeFixture();
    fs.rmSync(fixture.oldCwd, { recursive: true });

    await expect(
      fixture.service.findRelinkCandidate(
        '22222222-2222-4222-8222-222222222222',
      ),
    ).resolves.toEqual({ status: 'not_found' });
    expect(fs.existsSync(fixture.transcriptPath)).toBe(true);
  });

  it('refuses a session protected by a live writer lease', async () => {
    const fixture = makeFixture();
    const lease = await SessionWriterLease.acquire({
      runtimeBaseDir: fixture.runtimeBaseDir,
      sessionId: SESSION_ID,
      transcriptPath: fixture.transcriptPath,
      processKind: 'daemon',
      reclaimPolicy: 'never',
      takeoverPolicy: 'never',
    });
    fs.rmSync(fixture.oldCwd, { recursive: true });

    try {
      await expect(
        fixture.service.findRelinkCandidate(SESSION_ID),
      ).resolves.toMatchObject({
        status: 'blocked',
        reason: 'active_writer',
      });
      expect(fs.existsSync(fixture.transcriptPath)).toBe(true);
      expect(
        fs.existsSync(fixture.service.getSessionTranscriptPath(SESSION_ID)),
      ).toBe(false);
    } finally {
      await lease.release();
    }
  });

  it('refuses a worktree sidecar that cannot be safely reattached', async () => {
    const fixture = makeFixture();
    const worktreePath = path.join(
      fixture.oldChatsDir,
      `${SESSION_ID}.worktree.json`,
    );
    const original = '{"worktreePath":"/missing/worktree"}\n';
    fs.writeFileSync(worktreePath, original);
    fs.rmSync(fixture.oldCwd, { recursive: true });

    await expect(
      fixture.service.findRelinkCandidate(SESSION_ID),
    ).resolves.toMatchObject({
      status: 'blocked',
      reason: 'unsupported_artifacts',
    });
    expect(fs.readFileSync(worktreePath, 'utf8')).toBe(original);
    expect(fs.existsSync(fixture.transcriptPath)).toBe(true);
  });

  it('refuses subagent transcripts that cannot be safely reattached', async () => {
    const fixture = makeFixture();
    const subagentDir = path.join(
      fixture.oldStorage.getProjectDir(),
      'subagents',
      SESSION_ID,
    );
    fs.mkdirSync(subagentDir, { recursive: true });
    const subagentPath = path.join(subagentDir, 'child.jsonl');
    fs.writeFileSync(subagentPath, '{"child":true}\n');
    fs.rmSync(fixture.oldCwd, { recursive: true });

    await expect(
      fixture.service.findRelinkCandidate(SESSION_ID),
    ).resolves.toMatchObject({
      status: 'blocked',
      reason: 'unsupported_artifacts',
    });
    expect(fs.readFileSync(subagentPath, 'utf8')).toBe('{"child":true}\n');
    expect(fs.existsSync(fixture.transcriptPath)).toBe(true);
  });

  it('refuses a parseable transcript with no loadable conversation', async () => {
    const fixture = makeFixture();
    fs.writeFileSync(
      fixture.transcriptPath,
      `${JSON.stringify({
        sessionId: SESSION_ID,
        uuid: 'metadata-only',
        parentUuid: null,
        type: 'system',
        subtype: 'metadata',
        cwd: fixture.oldCwd,
        timestamp: '2026-09-24T00:00:00.000Z',
      })}\n`,
    );
    fs.rmSync(fixture.oldCwd, { recursive: true });

    await expect(
      fixture.service.findRelinkCandidate(SESSION_ID),
    ).resolves.toMatchObject({
      status: 'blocked',
      reason: 'invalid_transcript',
    });
    expect(fs.existsSync(fixture.transcriptPath)).toBe(true);
  });

  it('reports a target sidecar conflict before confirmation', async () => {
    const fixture = makeFixture();
    fs.rmSync(fixture.oldCwd, { recursive: true });
    const targetChatsDir = path.dirname(
      fixture.service.getSessionTranscriptPath(SESSION_ID),
    );
    fs.mkdirSync(targetChatsDir, { recursive: true });
    const targetSidecar = path.join(targetChatsDir, `${SESSION_ID}.pr.json`);
    fs.writeFileSync(targetSidecar, '{"number":99}\n');

    await expect(
      fixture.service.findRelinkCandidate(SESSION_ID),
    ).resolves.toMatchObject({ status: 'blocked', reason: 'target_conflict' });
    expect(fs.existsSync(fixture.transcriptPath)).toBe(true);
    expect(
      fs.existsSync(fixture.service.getSessionTranscriptPath(SESSION_ID)),
    ).toBe(false);
    expect(fs.readFileSync(targetSidecar, 'utf8')).toBe('{"number":99}\n');
  });

  it.each([
    '.prompt-time.json',
    '.branch.json',
    '.artifacts.json',
    '.goal.json',
  ])('refuses an existing %s target before moving files', async (suffix) => {
    const fixture = makeFixture();
    fs.rmSync(fixture.oldCwd, { recursive: true });
    const targetChatsDir = path.dirname(
      fixture.service.getSessionTranscriptPath(SESSION_ID),
    );
    fs.mkdirSync(targetChatsDir, { recursive: true });
    const targetPath = path.join(targetChatsDir, `${SESSION_ID}${suffix}`);
    fs.writeFileSync(targetPath, 'existing');
    await expect(
      fixture.service.findRelinkCandidate(SESSION_ID),
    ).resolves.toMatchObject({ status: 'blocked', reason: 'target_conflict' });
    expect(fs.readFileSync(targetPath, 'utf8')).toBe('existing');
    expect(fs.existsSync(fixture.transcriptPath)).toBe(true);
  });

  it('refuses a session with a live runtime writer', async () => {
    const fixture = makeFixture();
    fs.writeFileSync(
      path.join(fixture.oldChatsDir, `${SESSION_ID}.runtime.json`),
      JSON.stringify({
        schema_version: 1,
        pid: process.pid,
        session_id: SESSION_ID,
        work_dir: fixture.oldCwd,
        hostname: os.hostname(),
        started_at: 1,
        qwen_version: null,
      }),
    );
    fs.rmSync(fixture.oldCwd, { recursive: true });

    await expect(
      fixture.service.findRelinkCandidate(SESSION_ID),
    ).resolves.toMatchObject({ status: 'blocked', reason: 'active_writer' });
  });

  it('reports the recorded host when writer status is unknown', async () => {
    const fixture = makeFixture();
    fs.writeFileSync(
      path.join(fixture.oldChatsDir, `${SESSION_ID}.runtime.json`),
      JSON.stringify({
        schema_version: 1,
        pid: 2147483647,
        session_id: SESSION_ID,
        work_dir: fixture.oldCwd,
        hostname: 'another-host.example',
        started_at: 1,
        qwen_version: null,
      }),
    );
    fs.rmSync(fixture.oldCwd, { recursive: true });

    await expect(
      fixture.service.findRelinkCandidate(SESSION_ID),
    ).resolves.toMatchObject({
      status: 'blocked',
      reason: 'writer_status_unknown',
      detail: expect.stringContaining('another-host.example'),
    });
  });

  it('reports a foreign PID namespace as unknown', async () => {
    const fixture = makeFixture();
    fs.writeFileSync(
      path.join(fixture.oldChatsDir, `${SESSION_ID}.runtime.json`),
      JSON.stringify({
        schema_version: 1,
        pid: 2147483647,
        proc_start: 'foreign-start',
        pid_ns: -1,
        session_id: SESSION_ID,
        work_dir: fixture.oldCwd,
        hostname: os.hostname(),
        started_at: 1,
        qwen_version: null,
      }),
    );
    fs.rmSync(fixture.oldCwd, { recursive: true });

    await expect(
      fixture.service.findRelinkCandidate(SESSION_ID),
    ).resolves.toMatchObject({
      status: 'blocked',
      reason: 'writer_status_unknown',
      detail: expect.stringContaining('PID namespace: -1'),
    });
  });

  it('does not treat a recycled PID as the original writer', async () => {
    const fixture = makeFixture();
    const procStart = vi
      .spyOn(processLiveness, 'readProcStartToken')
      .mockReturnValue('actual-process-start');
    fs.writeFileSync(
      path.join(fixture.oldChatsDir, `${SESSION_ID}.runtime.json`),
      JSON.stringify({
        schema_version: 1,
        pid: process.pid,
        proc_start: 'definitely-not-this-process',
        pid_ns: null,
        session_id: SESSION_ID,
        work_dir: fixture.oldCwd,
        hostname: os.hostname(),
        started_at: 1,
        qwen_version: null,
      }),
    );
    fs.rmSync(fixture.oldCwd, { recursive: true });

    try {
      await expect(
        fixture.service.findRelinkCandidate(SESSION_ID),
      ).resolves.toMatchObject({ status: 'candidate' });
    } finally {
      procStart.mockRestore();
    }
  });

  it('refuses a hard-linked transcript', async () => {
    const fixture = makeFixture();
    fs.linkSync(fixture.transcriptPath, `${fixture.transcriptPath}.link`);
    fs.rmSync(fixture.oldCwd, { recursive: true });

    await expect(
      fixture.service.findRelinkCandidate(SESSION_ID),
    ).resolves.toMatchObject({ status: 'blocked', reason: 'scan_incomplete' });
  });

  it('refuses a transcript containing another session ID', async () => {
    const fixture = makeFixture();
    fs.appendFileSync(
      fixture.transcriptPath,
      `${JSON.stringify({
        sessionId: '22222222-2222-4222-8222-222222222222',
        uuid: 'foreign',
        parentUuid: 'third',
        type: 'assistant',
        cwd: fixture.oldCwd,
        timestamp: '2026-09-24T00:00:03.000Z',
        message: { role: 'model', parts: [{ text: 'foreign session' }] },
      })}\n`,
    );
    fs.rmSync(fixture.oldCwd, { recursive: true });

    await expect(
      fixture.service.findRelinkCandidate(SESSION_ID),
    ).resolves.toMatchObject({
      status: 'blocked',
      reason: 'invalid_transcript',
    });
  });

  it('refuses a transcript stored under a different project directory', async () => {
    const fixture = makeFixture();
    const wrongStorage = new Storage(
      path.join(fixture.root, 'different-project'),
      fixture.runtimeBaseDir,
    );
    const wrongChatsDir = path.join(wrongStorage.getProjectDir(), 'chats');
    fs.mkdirSync(wrongChatsDir, { recursive: true });
    fs.renameSync(
      fixture.transcriptPath,
      path.join(wrongChatsDir, `${SESSION_ID}.jsonl`),
    );
    fs.rmSync(fixture.oldCwd, { recursive: true });

    await expect(
      fixture.service.findRelinkCandidate(SESSION_ID),
    ).resolves.toMatchObject({
      status: 'blocked',
      reason: 'invalid_transcript',
    });
  });

  it('leaves managed sessions with their session authority', async () => {
    const fixture = makeFixture();
    fs.writeFileSync(
      fixture.transcriptPath,
      `${JSON.stringify({
        sessionId: SESSION_ID,
        uuid: 'managed-header',
        parentUuid: null,
        type: 'system',
        subtype: 'managed_session_header_v1',
        cwd: fixture.oldCwd,
        timestamp: '2026-09-24T00:00:00.000Z',
        managedSession: {
          sessionKey: {
            tenantId: 'local',
            workspaceId: 'old-workspace',
            sessionId: SESSION_ID,
          },
        },
      })}\n`,
    );
    fs.rmSync(fixture.oldCwd, { recursive: true });

    await expect(
      fixture.service.findRelinkCandidate(SESSION_ID),
    ).resolves.toMatchObject({ status: 'blocked', reason: 'managed_session' });
    expect(fs.existsSync(fixture.transcriptPath)).toBe(true);
    expect(
      fs.existsSync(fixture.service.getSessionTranscriptPath(SESSION_ID)),
    ).toBe(false);
  });

  it.each(['interior', 'terminated tail'])(
    'refuses a corrupt %s without changing source bytes',
    async (shape) => {
      const fixture = makeFixture();
      const original = fs.readFileSync(fixture.transcriptPath, 'utf8');
      const damaged =
        shape === 'interior'
          ? original.replace('\n', '\n{broken\n')
          : original + '{broken\n';
      fs.writeFileSync(fixture.transcriptPath, damaged);
      fs.rmdirSync(fixture.oldCwd);
      await expect(
        fixture.service.findRelinkCandidate(SESSION_ID),
      ).resolves.toMatchObject({
        status: 'blocked',
        reason: 'invalid_transcript',
      });
      expect(fs.readFileSync(fixture.transcriptPath)).toEqual(
        Buffer.from(damaged),
      );
      expect(
        fs.existsSync(fixture.service.getSessionTranscriptPath(SESSION_ID)),
      ).toBe(false);
    },
  );

  it('identifies an unreadable runtime record without claiming a live writer', async () => {
    const fixture = makeFixture();
    const statusPath = path.join(
      fixture.oldChatsDir,
      `${SESSION_ID}.runtime.json`,
    );
    fs.writeFileSync(statusPath, '{broken');
    fs.rmdirSync(fixture.oldCwd);
    await expect(
      fixture.service.findRelinkCandidate(SESSION_ID),
    ).resolves.toMatchObject({
      status: 'blocked',
      reason: 'writer_status_unknown',
      detail: statusPath,
    });
  });

  it('retains each complete record from a glued line', async () => {
    const fixture = makeFixture();
    const original = fs.readFileSync(fixture.transcriptPath, 'utf8');
    fs.writeFileSync(fixture.transcriptPath, original.replace('\n', ''));
    fs.rmdirSync(fixture.oldCwd);
    const lookup = await fixture.service.findRelinkCandidate(SESSION_ID);
    if (lookup.status !== 'candidate') throw new Error('expected candidate');
    await expect(
      fixture.service.relinkSession(lookup.candidate),
    ).resolves.toEqual({ status: 'relinked' });
    const moved = fs.readFileSync(
      fixture.service.getSessionTranscriptPath(SESSION_ID),
      'utf8',
    );
    expect(
      moved
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line).uuid),
    ).toEqual(['first', 'second', 'third']);
    await expect(
      fixture.service.loadSession(SESSION_ID),
    ).resolves.toBeDefined();
  });

  it('recovers the same truncated tail that normal session loading tolerates', async () => {
    const fixture = makeFixture();
    fs.appendFileSync(fixture.transcriptPath, '{truncated');
    fs.rmSync(fixture.oldCwd, { recursive: true });

    const lookup = await fixture.service.findRelinkCandidate(SESSION_ID);
    expect(lookup.status).toBe('candidate');
    if (lookup.status !== 'candidate') throw new Error('expected candidate');
    await expect(
      fixture.service.relinkSession(lookup.candidate),
    ).resolves.toEqual({ status: 'relinked' });
    await expect(
      fixture.service.loadSession(SESSION_ID),
    ).resolves.toBeDefined();
  });

  it('returns source_unavailable with read diagnostics', async () => {
    const fixture = makeFixture();
    fs.rmSync(fixture.oldCwd, { recursive: true });
    const originalReadFile = fs.promises.readFile.bind(fs.promises);
    const readFile = vi
      .spyOn(fs.promises, 'readFile')
      .mockImplementation(async (filePath, options) => {
        if (filePath === fixture.transcriptPath) {
          throw Object.assign(new Error('permission denied'), {
            code: 'EACCES',
          });
        }
        return originalReadFile(filePath, options as never);
      });
    try {
      await expect(
        fixture.service.findRelinkCandidate(SESSION_ID),
      ).resolves.toMatchObject({
        status: 'blocked',
        reason: 'source_unavailable',
        detail: expect.stringContaining('permission denied'),
      });
    } finally {
      readFile.mockRestore();
    }
  });

  it('refuses a transcript appended after candidate lookup', async () => {
    const fixture = makeFixture();
    fs.rmSync(fixture.oldCwd, { recursive: true });
    const lookup = await fixture.service.findRelinkCandidate(SESSION_ID);
    expect(lookup.status).toBe('candidate');
    if (lookup.status !== 'candidate') throw new Error('expected candidate');
    fs.appendFileSync(fixture.transcriptPath, '\n');

    await expect(
      fixture.service.relinkSession(lookup.candidate),
    ).resolves.toEqual({
      status: 'blocked',
      result: { status: 'blocked', reason: 'source_unavailable' },
    });
    expect(fs.existsSync(fixture.transcriptPath)).toBe(true);
  });

  it('returns the refreshed active-writer refusal', async () => {
    const fixture = makeFixture();
    fs.rmSync(fixture.oldCwd, { recursive: true });
    const lookup = await fixture.service.findRelinkCandidate(SESSION_ID);
    expect(lookup.status).toBe('candidate');
    if (lookup.status !== 'candidate') throw new Error('expected candidate');
    fs.writeFileSync(
      path.join(fixture.oldChatsDir, `${SESSION_ID}.runtime.json`),
      JSON.stringify({
        schema_version: 1,
        pid: process.pid,
        proc_start: null,
        pid_ns: null,
        session_id: SESSION_ID,
        work_dir: fixture.oldCwd,
        hostname: os.hostname(),
        started_at: 1,
        qwen_version: null,
      }),
    );

    await expect(
      fixture.service.relinkSession(lookup.candidate),
    ).resolves.toEqual({
      status: 'blocked',
      result: {
        status: 'blocked',
        reason: 'active_writer',
        recordedCwd: fixture.oldCwd,
      },
    });
    expect(fs.existsSync(fixture.transcriptPath)).toBe(true);
  });

  it('rolls back a partial publish without leaving staging files', async () => {
    const fixture = makeFixture();
    fs.writeFileSync(
      path.join(fixture.oldChatsDir, `${SESSION_ID}.pr.json`),
      '{"number":42}\n',
    );
    fs.rmSync(fixture.oldCwd, { recursive: true });
    const lookup = await fixture.service.findRelinkCandidate(SESSION_ID);
    expect(lookup.status).toBe('candidate');
    if (lookup.status !== 'candidate') throw new Error('expected candidate');
    const sourceBefore = fs.readFileSync(fixture.transcriptPath);
    const originalLink = fs.linkSync;
    let calls = 0;
    const link = vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
      calls += 1;
      if (calls === 2) throw new Error('forced publish failure');
      return originalLink(from, to);
    });
    try {
      await expect(
        fixture.service.relinkSession(lookup.candidate),
      ).rejects.toThrow('forced publish failure');
    } finally {
      link.mockRestore();
    }
    expect(fs.readFileSync(fixture.transcriptPath)).toEqual(sourceBefore);
    const targetChatsDir = path.dirname(
      fixture.service.getSessionTranscriptPath(SESSION_ID),
    );
    expect(
      fs.existsSync(fixture.service.getSessionTranscriptPath(SESSION_ID)),
    ).toBe(false);
    expect(
      fs.existsSync(path.join(targetChatsDir, `${SESSION_ID}.pr.json`)),
    ).toBe(false);
    expect(
      fs.readdirSync(targetChatsDir).some((name) => name.includes('.relink-')),
    ).toBe(false);
  });

  it('restores removed sources when a later source unlink fails', async () => {
    const fixture = makeFixture();
    const prPath = path.join(fixture.oldChatsDir, `${SESSION_ID}.pr.json`);
    fs.writeFileSync(prPath, '{"number":42}\n');
    fs.rmSync(fixture.oldCwd, { recursive: true });
    const lookup = await fixture.service.findRelinkCandidate(SESSION_ID);
    expect(lookup.status).toBe('candidate');
    if (lookup.status !== 'candidate') throw new Error('expected candidate');
    const transcriptBefore = fs.readFileSync(fixture.transcriptPath);
    const prBefore = fs.readFileSync(prPath);
    const originalUnlink = fs.unlinkSync;
    let failed = false;
    const unlink = vi.spyOn(fs, 'unlinkSync').mockImplementation((filePath) => {
      if (!failed && filePath === prPath) {
        failed = true;
        throw new Error('forced source unlink failure');
      }
      return originalUnlink(filePath);
    });

    try {
      await expect(
        fixture.service.relinkSession(lookup.candidate),
      ).rejects.toThrow('forced source unlink failure');
    } finally {
      unlink.mockRestore();
    }

    expect(fs.readFileSync(fixture.transcriptPath)).toEqual(transcriptBefore);
    expect(fs.readFileSync(prPath)).toEqual(prBefore);
    const targetChatsDir = path.dirname(
      fixture.service.getSessionTranscriptPath(SESSION_ID),
    );
    expect(
      fs.existsSync(fixture.service.getSessionTranscriptPath(SESSION_ID)),
    ).toBe(false);
    expect(
      fs.existsSync(path.join(targetChatsDir, `${SESSION_ID}.pr.json`)),
    ).toBe(false);
    expect(
      fs.readdirSync(targetChatsDir).some((name) => name.includes('.relink-')),
    ).toBe(false);
  });

  it('restores an in-place transcript when a later rewrite fails', async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-relink-collision-rollback-'),
    );
    roots.push(root);
    const runtimeBaseDir = path.join(root, 'runtime');
    const oldCwd = path.join(root, 'project-one');
    const newCwd = path.join(root, 'project', 'one');
    fs.mkdirSync(oldCwd);
    fs.mkdirSync(newCwd, { recursive: true });
    const oldStorage = new Storage(oldCwd, runtimeBaseDir);
    const newStorage = new Storage(newCwd, runtimeBaseDir);
    expect(oldStorage.getProjectDir()).toBe(newStorage.getProjectDir());
    const chatsDir = path.join(oldStorage.getProjectDir(), 'chats');
    fs.mkdirSync(chatsDir, { recursive: true });
    const transcriptPath = path.join(chatsDir, `${SESSION_ID}.jsonl`);
    const runtimePath = path.join(chatsDir, `${SESSION_ID}.runtime.json`);
    fs.writeFileSync(
      transcriptPath,
      `${JSON.stringify({
        sessionId: SESSION_ID,
        uuid: 'first',
        parentUuid: null,
        type: 'user',
        cwd: oldCwd,
        timestamp: '2026-09-24T00:00:00.000Z',
        message: { role: 'user', parts: [{ text: 'collision rollback' }] },
      })}\n`,
    );
    fs.writeFileSync(
      runtimePath,
      `${JSON.stringify({
        schema_version: 1,
        pid: 2147483647,
        session_id: SESSION_ID,
        work_dir: oldCwd,
        hostname: os.hostname(),
        started_at: 1,
        qwen_version: null,
      })}\n`,
    );
    const transcriptBefore = fs.readFileSync(transcriptPath);
    const runtimeBefore = fs.readFileSync(runtimePath);
    fs.rmSync(oldCwd, { recursive: true });
    const service = new SessionService(newCwd, { runtimeBaseDir });
    const lookup = await service.findRelinkCandidate(SESSION_ID);
    expect(lookup.status).toBe('candidate');
    if (lookup.status !== 'candidate') throw new Error('expected candidate');
    const write = vi.mocked(atomicWriteFileSync);
    const originalWrite = write.getMockImplementation();
    if (!originalWrite) throw new Error('atomic write mock is unavailable');
    let transcriptWritten = false;
    let failureInjected = false;
    write.mockImplementation((filePath, data, options) => {
      if (filePath === runtimePath && !failureInjected) {
        failureInjected = true;
        expect(transcriptWritten).toBe(true);
        throw new Error('forced in-place rewrite failure');
      }
      originalWrite(filePath, data, options);
      if (filePath === transcriptPath) transcriptWritten = true;
    });

    try {
      await expect(service.relinkSession(lookup.candidate)).rejects.toThrow(
        'forced in-place rewrite failure',
      );
    } finally {
      write.mockImplementation(originalWrite);
    }
    expect(failureInjected).toBe(true);

    expect(fs.readFileSync(transcriptPath)).toEqual(transcriptBefore);
    expect(fs.readFileSync(runtimePath)).toEqual(runtimeBefore);
  });

  it('refuses a sidecar changed while targets are being staged', async () => {
    const fixture = makeFixture();
    const prPath = path.join(fixture.oldChatsDir, `${SESSION_ID}.pr.json`);
    fs.writeFileSync(prPath, '{"number":42}\n');
    fs.rmSync(fixture.oldCwd, { recursive: true });
    const lookup = await fixture.service.findRelinkCandidate(SESSION_ID);
    expect(lookup.status).toBe('candidate');
    if (lookup.status !== 'candidate') throw new Error('expected candidate');
    const transcriptBefore = fs.readFileSync(fixture.transcriptPath);
    const originalWrite = fs.writeFileSync;
    let changed = false;
    const write = vi
      .spyOn(fs, 'writeFileSync')
      .mockImplementation((filePath, data, options) => {
        const result = originalWrite(filePath, data, options);
        if (!changed && String(filePath).includes('.relink-')) {
          changed = true;
          fs.appendFileSync(prPath, '{"changed":true}\n');
        }
        return result;
      });

    try {
      await expect(
        fixture.service.relinkSession(lookup.candidate),
      ).rejects.toThrow('transcript changed');
    } finally {
      write.mockRestore();
    }

    expect(changed).toBe(true);
    expect(fs.readFileSync(fixture.transcriptPath)).toEqual(transcriptBefore);
    expect(fs.readFileSync(prPath, 'utf8')).toBe(
      '{"number":42}\n{"changed":true}\n',
    );
    const targetChatsDir = path.dirname(
      fixture.service.getSessionTranscriptPath(SESSION_ID),
    );
    expect(
      fs.existsSync(fixture.service.getSessionTranscriptPath(SESSION_ID)),
    ).toBe(false);
    expect(
      fs.existsSync(path.join(targetChatsDir, `${SESSION_ID}.pr.json`)),
    ).toBe(false);
    expect(
      fs.readdirSync(targetChatsDir).some((name) => name.includes('.relink-')),
    ).toBe(false);
  });
});
