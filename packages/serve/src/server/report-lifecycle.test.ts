/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { SessionOrganizationService } from '@qwen-code/qwen-code-core/services/session-organization-service.js';
import { lockDraft } from '@qwen-code/qwen-code-core/services/session-report-storage.js';
import { sessionTelemetrySidecarPath } from '@qwen-code/qwen-code-core/services/session-telemetry-sidecar.js';
import { SessionNotFoundError } from '../acp-session-bridge.js';
import { moveDaemonSession } from './session-archive.js';
import { sessionReport, withReportMove } from './report-draft.js';

const id = '550e8400-e29b-41d4-a716-446655440206';
const missing = '550e8400-e29b-41d4-a716-446655440207';
let root: string;
let source: SessionService;
let target: SessionService;
const empty = { revision: 2, document: null };
function file(service: SessionService, key = id) {
  return path.join(
    service.getChatsDirForArchiveState('active'),
    '..',
    'report-drafts',
    `${key}.json`,
  );
}

beforeEach(() => {
  root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'report-lifecycle-')),
  );
  vi.stubEnv('HOME', root);
  const cwd = path.join(root, 'source');
  fs.mkdirSync(cwd);
  fs.mkdirSync(path.join(root, 'target'));
  source = new SessionService(cwd, { runtimeBaseDir: root });
  target = new SessionService(path.join(root, 'target'), {
    runtimeBaseDir: root,
  });
  fs.mkdirSync(source.getChatsDirForArchiveState('active'), {
    recursive: true,
  });
  fs.writeFileSync(
    source.getSessionTranscriptPath(id),
    JSON.stringify({
      uuid: 'row',
      parentUuid: null,
      sessionId: id,
      cwd,
      timestamp: '2024-01-01T00:00:00.000Z',
      type: 'user',
      message: { role: 'user', parts: [{ text: 'hello' }] },
    }) + '\n',
  );
  fs.mkdirSync(path.dirname(file(source)), { recursive: true });
  fs.writeFileSync(file(source), JSON.stringify(empty));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

it.each(['single', 'batch'])(
  'cleans only removed drafts via Core %s',
  async (kind) => {
    fs.writeFileSync(file(source, missing), 'untouched');
    if (kind === 'single') {
      expect(await source.removeSession(missing)).toBe(false);
      expect(await source.removeSession(id)).toBe(true);
    } else {
      expect(await source.removeSessions([id, missing])).toEqual({
        removed: [id],
        notFound: [missing],
        errors: [],
      });
    }
    expect(fs.existsSync(file(source))).toBe(false);
    expect(fs.readFileSync(file(source, missing), 'utf8')).toBe('untouched');
  },
);

it('leaves foreign sessions and failed removals untouched', async () => {
  await expect(
    source.removeSession(id, {
      assertCanMutate() {
        throw new Error('revoked');
      },
    }),
  ).rejects.toThrow('revoked');
  const transcript = source.getSessionTranscriptPath(id);
  const record = JSON.parse(fs.readFileSync(transcript, 'utf8'));
  fs.writeFileSync(
    transcript,
    JSON.stringify({ ...record, cwd: target.getProjectRoot() }) + '\n',
  );
  expect(await source.removeSession(id)).toBe(false);
  expect(fs.existsSync(file(source))).toBe(true);
});

it('does not clean through a linked draft directory', async () => {
  const dir = path.dirname(file(source));
  const other = path.join(root, 'other');
  fs.renameSync(dir, other);
  fs.symlinkSync(other, dir, 'junction');
  await expect(source.removeSession(id)).rejects.toThrow(
    'Could not remove report draft',
  );
  expect(fs.existsSync(source.getSessionTranscriptPath(id))).toBe(true);
  expect(fs.existsSync(path.join(other, path.basename(file(source))))).toBe(
    true,
  );
});

it('reports a draft cleanup failure without removing the transcript', async () => {
  fs.rmSync(file(source));
  fs.mkdirSync(file(source));
  await expect(source.removeSession(id)).rejects.toThrow(
    'Could not remove report draft',
  );
  await expect(source.getSessionLocation(id)).resolves.toBe('active');
  expect(fs.statSync(file(source)).isDirectory()).toBe(true);
});

it('waits for an in-flight draft writer before removing the session draft', async () => {
  const lock = await lockDraft(file(source));
  const timer = setTimeout(() => {
    void lock.release();
  }, 2_200);
  try {
    expect(await source.removeSession(id)).toBe(true);
    expect(fs.existsSync(file(source))).toBe(false);
  } finally {
    clearTimeout(timer);
    await lock.release().catch(() => {});
  }
}, 10_000);

it('serializes a first draft save with transcript deletion', async () => {
  const draftFile = file(source);
  fs.rmSync(path.dirname(draftFile), { recursive: true });
  const writer = new SessionService(source.getProjectRoot(), {
    runtimeBaseDir: root,
  });
  const time = '2026-12-01T00:00:00Z';
  let save: ReturnType<typeof sessionReport> | undefined;
  const removed = await source.removeSession(id, {
    async assertStorageUnchanged() {
      expect(fs.existsSync(`${draftFile}.lock`)).toBe(true);
      save = sessionReport(
        writer,
        id,
        'PUT',
        {
          expectedRevision: 0,
          document: {
            schemaVersion: 1,
            id: 'doc',
            revision: 0,
            title: 'First draft',
            description: '',
            createdAt: time,
            updatedAt: time,
            blocks: [],
          },
        },
        () => {},
      );
    },
  });
  expect(removed).toBe(true);
  await expect(save).resolves.toMatchObject({ status: 404 });
  expect(fs.existsSync(draftFile)).toBe(false);
});

function move(
  liveSession?: Pick<
    Parameters<typeof moveDaemonSession>[0]['bridge'],
    'closeSession' | 'getSessionSummary'
  >,
) {
  return Storage.runWithResolvedRuntimeBaseDir(root, () =>
    moveDaemonSession({
      sessionIds: [id],
      source,
      target,
      bridge: {
        listWorkspaceSessions: () => [],
        closeSession: vi.fn(),
        hasSessionAttachments: vi.fn().mockResolvedValue(false),
        getSessionSummary: () => {
          throw new SessionNotFoundError(id);
        },
        ...liveSession,
      },
      assertCanMutate: () => {},
    }),
  );
}

it('preserves the active source when a saved report blocks a workspace move', async () => {
  const valid = JSON.stringify({
    revision: 2,
    document: {
      schemaVersion: 1,
      id: 'doc',
      revision: 2,
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-01T00:00:00Z',
      title: 'Draft',
      description: '',
      blocks: [{ id: 'a', type: 'text', title: 'Text', text: 'saved' }],
    },
  });
  const legacy = JSON.stringify({
    revision: 2,
    document: {
      schemaVersion: 1,
      id: 'doc',
      revision: 2,
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-01T00:00:00Z',
      title: 'Draft',
      description: '',
      blocks: [
        {
          id: 'chart',
          title: 'Chart',
          type: 'chart',
          alt: '',
          scope: {
            sourceType: 'CSV',
            selection: 'A1',
            capturedAt: '2026-12-01T00:00:00Z',
            actualRows: 1,
            actualColumns: 1,
            availableRows: 1,
            availableColumns: 1,
            sampled: false,
            truncated: false,
          },
          image: {
            kind: 'png-data-uri',
            dataUri:
              'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
          },
        },
      ],
    },
  });
  for (const draft of [valid, legacy, '{']) {
    fs.writeFileSync(file(source), draft);
    const closeSession = vi.fn();
    await expect(
      move({
        closeSession,
        getSessionSummary: () => ({
          sessionId: id,
          workspaceCwd: source.getProjectRoot(),
          createdAt: '2024-01-01T00:00:00.000Z',
          clientCount: 1,
          hasActivePrompt: false,
        }),
      }),
    ).rejects.toMatchObject({ reason: 'artifact_snapshot' });
    expect(closeSession).not.toHaveBeenCalled();
    await expect(source.getSessionLocation(id)).resolves.toBe('active');
    await expect(target.getSessionLocation(id)).resolves.toBeUndefined();
    expect(fs.readFileSync(file(source), 'utf8')).toBe(draft);
  }
});

it('does not leave an empty draft directory after deleting a session with no draft', async () => {
  const dir = path.dirname(file(source));
  fs.rmSync(dir, { recursive: true, force: true });
  expect(await source.removeSession(id)).toBe(true);
  expect(fs.existsSync(dir)).toBe(false);
});

it('continues cleanup after post-commit draft removal fails', async () => {
  const chats = source.getChatsDirForArchiveState('active');
  const transcript = source.getSessionTranscriptPath(id);
  const goal = path.join(chats, `${id}.goal.json`);
  const telemetry = sessionTelemetrySidecarPath(chats, id);
  fs.writeFileSync(goal, '{}');
  fs.writeFileSync(telemetry, '{}');
  const removeOrganization = vi
    .spyOn(SessionOrganizationService.prototype, 'removeSession')
    .mockResolvedValue();
  const draftLock = `${file(source)}.lock`;
  let removed = false;
  const assertCleanupOwned = () => {
    if (!removed && !fs.existsSync(transcript) && fs.existsSync(draftLock)) {
      removed = true;
      fs.rmSync(draftLock, { recursive: true, force: true });
    }
  };
  await expect(
    source.removeSession(id, { assertCleanupOwned }),
  ).rejects.toThrow('Report lock lost');
  expect(fs.existsSync(transcript)).toBe(false);
  expect(fs.existsSync(goal)).toBe(false);
  expect(fs.existsSync(telemetry)).toBe(false);
  expect(removeOrganization).toHaveBeenCalledWith(id, expect.anything());
});

it('does not leave empty draft directories after a session with no draft moves', async () => {
  fs.rmSync(path.dirname(file(source)), { recursive: true, force: true });
  fs.rmSync(path.dirname(file(target)), { recursive: true, force: true });
  await move();
  expect(fs.existsSync(path.dirname(file(source)))).toBe(false);
  expect(fs.existsSync(path.dirname(file(target)))).toBe(false);
});

it('blocks a move when a deletion revision has an orphan temp file', async () => {
  const temp = `${file(source)}.0123456789ab.tmp`;
  fs.writeFileSync(temp, 'partial secret');
  const closeSession = vi.fn();
  await expect(
    move({
      closeSession,
      getSessionSummary: () => ({
        sessionId: id,
        workspaceCwd: source.getProjectRoot(),
        createdAt: '2024-01-01T00:00:00.000Z',
        clientCount: 1,
        hasActivePrompt: false,
      }),
    }),
  ).rejects.toMatchObject({ reason: 'artifact_snapshot' });
  expect(closeSession).not.toHaveBeenCalled();
  expect(fs.existsSync(temp)).toBe(true);
  expect(JSON.parse(fs.readFileSync(file(source), 'utf8'))).toEqual(empty);
});

it('keeps both drafts when publication reports moved but retains the source', async () => {
  await withReportMove(
    source,
    target,
    [id],
    () => {},
    async () => {},
    () => true,
  );
  expect(JSON.parse(fs.readFileSync(file(source), 'utf8'))).toEqual(empty);
  expect(JSON.parse(fs.readFileSync(file(target), 'utf8'))).toEqual(empty);
});

it('removes a staged target when fstat fails after creation', async () => {
  const fstat = vi.spyOn(fs, 'fstatSync').mockImplementationOnce(() => {
    throw new Error('fstat failed');
  });
  try {
    await expect(
      withReportMove(
        source,
        target,
        [id],
        () => {},
        async () => {},
        () => false,
      ),
    ).rejects.toThrow('fstat failed');
  } finally {
    fstat.mockRestore();
  }
  expect(fs.existsSync(file(target))).toBe(false);
  expect(JSON.parse(fs.readFileSync(file(source), 'utf8'))).toEqual(empty);
});

it('moves a deletion revision without resetting CAS', async () => {
  await move();
  expect(fs.existsSync(file(source))).toBe(false);
  expect(JSON.parse(fs.readFileSync(file(target), 'utf8'))).toEqual(empty);
  expect(
    await sessionReport(
      target,
      id,
      'DELETE',
      { expectedRevision: 0 },
      () => {},
    ),
  ).toMatchObject({ status: 409, body: { revision: 2 } });
});

it('retries a move with the matching deletion revision staged at the target', async () => {
  fs.mkdirSync(path.dirname(file(target)), { recursive: true });
  fs.writeFileSync(file(target), JSON.stringify(empty));
  await move();
  expect(await target.getSessionLocation(id)).toBe('active');
  expect(fs.existsSync(file(source))).toBe(false);
  expect(JSON.parse(fs.readFileSync(file(target), 'utf8'))).toEqual(empty);
});

it('replaces a partial move staging file without exposing it as a draft', async () => {
  fs.mkdirSync(path.dirname(file(target)), { recursive: true });
  const staging = `${file(target)}.move`;
  fs.writeFileSync(staging, '{');
  await move();
  expect(fs.existsSync(staging)).toBe(false);
  expect(JSON.parse(fs.readFileSync(file(target), 'utf8'))).toEqual(empty);
});

it('rejects a queued source write after the transcript moves', async () => {
  const publish = source.moveSessionsToProject.bind(source);
  let queued: ReturnType<typeof sessionReport> | undefined;
  vi.spyOn(source, 'moveSessionsToProject').mockImplementation(
    async (...args) => {
      expect(fs.existsSync(`${file(source)}.lock`)).toBe(true);
      expect(fs.existsSync(`${file(target)}.lock`)).toBe(true);
      queued = sessionReport(
        source,
        id,
        'DELETE',
        { expectedRevision: 0 },
        () => {},
      );
      await publish(...args);
    },
  );
  await move();
  await expect(queued).resolves.toMatchObject({ status: 404 });
  expect(fs.existsSync(file(source))).toBe(false);
});

it('keeps the published revision when later cleanup fails', async () => {
  const publish = source.moveSessionsToProject.bind(source);
  vi.spyOn(source, 'moveSessionsToProject').mockImplementation(
    async (...args) => {
      await publish(...args);
      throw new Error('late failure');
    },
  );
  await expect(move()).rejects.toThrow('late failure');
  expect(JSON.parse(fs.readFileSync(file(target), 'utf8'))).toEqual(empty);
  expect(fs.existsSync(file(source))).toBe(false);
});

it('does not overwrite target revisions', async () => {
  fs.mkdirSync(path.dirname(file(target)), { recursive: true });
  fs.writeFileSync(file(target), 'occupied');
  await expect(move()).rejects.toMatchObject({ reason: 'target_exists' });
  expect(fs.readFileSync(file(target), 'utf8')).toBe('occupied');
  expect(fs.existsSync(file(source))).toBe(true);
});

it('rolls back only staged revisions on publication failure', async () => {
  vi.spyOn(source, 'moveSessionsToProject').mockImplementation(async () => {
    expect(JSON.parse(fs.readFileSync(file(target), 'utf8'))).toEqual(empty);
    throw new Error('publish failed');
  });
  await expect(move()).rejects.toThrow('publish failed');
  expect(fs.existsSync(file(target))).toBe(false);
  expect(JSON.parse(fs.readFileSync(file(source), 'utf8'))).toEqual(empty);
});
