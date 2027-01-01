/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  readSessionBookmarksSidecar,
  sessionBookmarksSidecarPathForTranscript,
  writeSessionBookmarksSidecar,
} from '@qwen-code/qwen-code-core/services/session-bookmarks-sidecar.js';
import { SessionTranscriptReader } from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import {
  dependencies,
  history,
  workspace,
} from '../__tests__/portable-session-fixture.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import { directoryIdentity, prepareSessionBundle, sha } from './bundle.js';
import {
  importSession,
  operationPath,
  readImport,
  recordOperation,
  verifyImport,
  type ImportRecord,
} from './import-session.js';
import { withStaging } from './input.js';
import { bookmarkContent, bookmarkVersion } from './portable-bookmarks.js';
import { registerPortableSessionRoutes } from './routes.js';

const sessionId = randomUUID();
const bookmark = {
  turnId: 'user',
  createdAt: '2026-12-24T01:02:03.000Z',
};
let root: string;

beforeEach(async () => {
  root = await realpath(
    await mkdtemp(path.join(tmpdir(), 'portable-bookmarks-')),
  );
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function setup(hasBookmark = true) {
  const source = await workspace(
    root,
    'source',
    true,
    path.join(root, 'sender'),
  );
  const target = await workspace(root, 'target');
  const sourceTranscript =
    createWorkspaceRuntimeSessionService(source).getSessionTranscriptPath(
      sessionId,
    );
  const targetTranscript =
    createWorkspaceRuntimeSessionService(target).getSessionTranscriptPath(
      sessionId,
    );
  const sourceBookmark =
    sessionBookmarksSidecarPathForTranscript(sourceTranscript);
  const targetBookmark =
    sessionBookmarksSidecarPathForTranscript(targetTranscript);
  await mkdir(path.dirname(sourceTranscript), { recursive: true });
  await writeFile(
    sourceTranscript,
    history(sessionId, source.workspaceCwd, 'answer'),
  );
  if (hasBookmark) writeSessionBookmarksSidecar(sourceBookmark, [bookmark]);
  const prepared = await prepareSessionBundle(
    { runtime: source, assertCurrent: () => {} },
    sessionId,
    undefined,
    new Date(),
    true,
  );
  const data = await buffer(prepared.stream);
  const transfer = {
    directory: directoryIdentity(target)!,
    receiverId: randomUUID(),
    sessionId,
    assertGranted: () => {},
  };
  const operationId = randomUUID();
  const targetContext = { runtime: target, assertCurrent: () => {} };
  const deps = dependencies(target);
  const send = (linked = true) =>
    withStaging(root, async (stage) => {
      const file = path.join(stage, 'incoming');
      await writeFile(file, data);
      return importSession(deps, targetContext, {
        file,
        filename: sessionId + '.zip',
        digest: sha(data),
        operationId,
        stage,
        ...(linked && { transfer }),
        options: {
          workspaceGeneration: target.generationGuard.id!,
          includeArtifacts: false,
          idPolicy: 'preserve',
        },
      });
    });
  return {
    data,
    prepared,
    sourceBookmark,
    targetBookmark,
    targetTranscript,
    targetContext,
    transfer,
    operationId,
    send,
  };
}

it('restores the original turn bookmark when moving history without files', async () => {
  const { send, targetContext, targetBookmark, prepared } = await setup();
  expect(prepared.bookmarkVersion).toBe(bookmarkVersion([bookmark]));
  const record = await send();
  expect(record.state.status).toBe('succeeded');
  const { workspaceCwd, sessionRuntimeBaseDir } = targetContext.runtime;
  const reader = new SessionTranscriptReader(
    workspaceCwd,
    undefined,
    sessionRuntimeBaseDir,
  );
  expect(
    (
      await reader.readTurnIndexPage(sessionId, {
        includeBookmarks: true,
        limit: 10,
      })
    ).bookmarks,
  ).toMatchObject([bookmark]);
  expect((await send()).state).toEqual(record.state);
  await rm(targetBookmark);
  await expect(verifyImport(targetContext, record)).rejects.toMatchObject({
    code: 'target_changed',
  });
});

it('detects a new bookmark even when the original bundle had no bookmarks', async () => {
  const { prepared, sourceBookmark } = await setup(false);
  expect(prepared.bookmarkVersion).toBeUndefined();
  writeSessionBookmarksSidecar(sourceBookmark, [bookmark]);
  await expect(prepared.assertUnchanged()).rejects.toMatchObject({
    code: 'source_changed',
  });
});

it('restores a retained bundle through ordinary import with its original ID', async () => {
  const { data, targetBookmark, targetContext } = await setup();
  const { runtime } = targetContext;
  const app = express();
  registerPortableSessionRoutes(
    app,
    dependencies(runtime),
    (_req, _res, next) => next(),
  );
  const upload = (idPolicy: 'preserve' | 'regenerate') =>
    request(app)
      .post(`/workspaces/${runtime.workspaceId}/session-imports`)
      .set('Idempotency-Key', randomUUID())
      .field(
        'options',
        JSON.stringify({
          workspaceGeneration: runtime.generationGuard?.id,
          idPolicy,
          includeArtifacts: false,
        }),
      )
      .attach('file', data, sessionId + '.zip');

  expect((await upload('regenerate').expect(422)).body).toMatchObject({
    error: 'Session bookmarks require keeping the original session ID.',
  });
  expect((await upload('preserve').expect(200)).body).toMatchObject({
    sessionId,
    status: 'succeeded',
  });
  expect(readSessionBookmarksSidecar(targetBookmark)).toEqual([bookmark]);
});

it('preserves conflicting destination bookmarks and allows retry after removal', async () => {
  const { send, targetBookmark, targetTranscript } = await setup();
  const existing = { ...bookmark, createdAt: '2026-12-20T00:00:00.000Z' };
  writeSessionBookmarksSidecar(targetBookmark, [existing]);
  await expect(send()).rejects.toMatchObject({ code: 'EEXIST' });
  expect(readSessionBookmarksSidecar(targetBookmark)).toEqual([existing]);
  await expect(lstat(targetTranscript)).rejects.toMatchObject({
    code: 'ENOENT',
  });
  await rm(targetBookmark);
  expect((await send()).state.status).toBe('succeeded');
  expect(readSessionBookmarksSidecar(targetBookmark)).toEqual([bookmark]);
});

it.each(['direct import', 'linked transfer'])(
  'keeps an existing empty destination free of imported bookmarks on %s',
  async (entryPoint) => {
    const { send, targetBookmark, targetTranscript } = await setup();
    const linked = entryPoint === 'linked transfer';
    await mkdir(path.dirname(targetTranscript), { recursive: true });
    await writeFile(targetTranscript, '');

    await expect(send(linked)).rejects.toMatchObject({
      code: 'session_conflict',
    });
    expect(await readFile(targetTranscript, 'utf8')).toBe('');
    await expect(lstat(targetBookmark)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await rm(targetTranscript);
    expect((await send(linked)).state.status).toBe('succeeded');
    expect(readSessionBookmarksSidecar(targetBookmark)).toEqual([bookmark]);
  },
);

it.each(['direct import', 'linked transfer'])(
  'rolls back the new bookmark when transcript publication loses a race on %s',
  async (entryPoint) => {
    const { send, targetBookmark, targetContext, targetTranscript } =
      await setup();
    const linked = entryPoint === 'linked transfer';
    const otherHistory = history(
      sessionId,
      targetContext.runtime.workspaceCwd,
      'Unrelated destination history',
    );
    let collided = false;
    targetContext.assertCurrent = () => {
      if (collided || !existsSync(targetBookmark)) return;
      writeFileSync(targetTranscript, otherHistory, { flag: 'wx' });
      collided = true;
    };

    await expect(send(linked)).rejects.toMatchObject({ code: 'EEXIST' });
    expect(collided).toBe(true);
    expect(await readFile(targetTranscript, 'utf8')).toBe(otherHistory);
    await expect(lstat(targetBookmark)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await rm(targetTranscript);
    expect((await send(linked)).state.status).toBe('succeeded');
    expect(readSessionBookmarksSidecar(targetBookmark)).toEqual([bookmark]);
  },
);

it.each([
  'absent',
  'replacement',
  'empty replacement',
  'harness replacement',
  'replaced bookmark',
  'edited bookmark',
  'edited transcript',
])(
  'rolls back only its own bookmark after an interrupted import (%s)',
  async (scenario) => {
    const {
      operationId,
      targetBookmark,
      targetContext,
      targetTranscript,
      transfer,
    } = await setup();
    const { runtime } = targetContext;
    const suffix = randomUUID();
    const pendingBookmark = targetBookmark + '.import-' + suffix;
    const pendingTranscript = targetTranscript + '.import-' + suffix;
    await mkdir(path.dirname(pendingBookmark), { recursive: true });
    await writeFile(pendingBookmark, bookmarkContent([bookmark]));
    const { dev, ino } = await lstat(pendingBookmark);
    await link(pendingBookmark, targetBookmark);
    const original = history(sessionId, runtime.workspaceCwd, 'answer');
    await writeFile(pendingTranscript, original);
    const transcriptIdentity = await lstat(pendingTranscript);
    let destination = targetTranscript;
    let replacement = history(sessionId, runtime.workspaceCwd, 'new answer');
    if (scenario === 'empty replacement') replacement = '';
    if (scenario === 'harness replacement') {
      const service = createWorkspaceRuntimeSessionService(runtime);
      destination = path.join(
        service.getHarnessDirForArchiveState('active'),
        sessionId + '.jsonl',
      );
      await mkdir(path.dirname(destination), { recursive: true });
      replacement =
        JSON.stringify({
          type: 'user',
          uuid: randomUUID(),
          parentUuid: null,
          isSidechain: false,
          cwd: runtime.workspaceCwd,
          sessionId,
          timestamp: bookmark.createdAt,
          message: { role: 'user', content: 'new harness session' },
        }) + '\n';
    }
    if (scenario === 'edited transcript')
      await link(pendingTranscript, destination);
    if (scenario !== 'absent') await writeFile(destination, replacement);
    const edited = { ...bookmark, createdAt: '2026-12-26T01:02:03.000Z' };
    if (scenario === 'replaced bookmark') {
      await rm(targetBookmark);
      await writeFile(targetBookmark, bookmarkContent([bookmark]));
    } else if (scenario === 'edited bookmark') {
      await writeFile(targetBookmark, bookmarkContent([edited]));
    }
    const journal = operationPath(runtime, operationId, transfer.receiverId);
    await mkdir(path.dirname(journal), { recursive: true });
    await recordOperation(journal, {
      directory: transfer.directory,
      input: 'interrupted',
      historyDigest: sha(original),
      candidate: {
        dev: transcriptIdentity.dev,
        ino: transcriptIdentity.ino,
        suffix,
        bookmark: { dev, ino, version: bookmarkVersion([bookmark])! },
      },
      state: {
        operationId,
        workspaceId: runtime.workspaceId,
        workspaceCwd: runtime.workspaceCwd,
        sessionId,
        status: 'pending',
        artifacts: [],
      },
    } satisfies ImportRecord);
    expect(
      (await readImport(targetContext, journal, transfer.directory))?.state
        .error?.code,
    ).toBe(
      scenario === 'absent' || scenario === 'empty replacement'
        ? 'import_interrupted'
        : 'target_changed',
    );
    for (const file of [pendingBookmark, pendingTranscript])
      await expect(lstat(file)).rejects.toMatchObject({ code: 'ENOENT' });
    if (scenario === 'absent') expect(existsSync(targetTranscript)).toBe(false);
    else expect(await readFile(destination, 'utf8')).toBe(replacement);
    if (scenario === 'absent' || scenario.endsWith('replacement'))
      expect(existsSync(targetBookmark)).toBe(false);
    else
      expect(readSessionBookmarksSidecar(targetBookmark)).toEqual([
        scenario === 'edited bookmark' ? edited : bookmark,
      ]);
  },
);
