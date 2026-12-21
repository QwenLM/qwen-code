/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import { randomUUID } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  rm,
  readFile,
  realpath,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  workspace,
  dependencies,
  history,
} from '../__tests__/portable-session-fixture.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import { operationPath } from './import-session.js';
import { registerPortableSessionRoutes } from './routes.js';

let root: string;
const id = randomUUID();
const file = '图表/报告.png';
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'portable-test-')));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { force: true, recursive: true, maxRetries: 3 });
});

async function setup() {
  const source = await workspace(root, 'source', true, path.join(root, 'a'));
  const primary = await workspace(root, 'primary');
  const target = await workspace(root, 'target', false);
  const a = express();
  const b = express();
  const from = dependencies(source);
  const to = dependencies(primary, target);
  registerPortableSessionRoutes(a, from, (_req, _res, next) => next());
  registerPortableSessionRoutes(b, to, (_req, _res, next) => next());
  const raw = history(id, source.workspaceCwd, 'test-marker', file);
  const transcript =
    createWorkspaceRuntimeSessionService(source).getSessionTranscriptPath(id);
  await mkdir(path.dirname(transcript), { recursive: true });
  await writeFile(transcript, raw);
  const dest = path.join(target.workspaceCwd, file);
  const service = createWorkspaceRuntimeSessionService(target);
  const url = '/workspaces/' + target.workspaceId + '/session-imports';
  const download = (includeArtifacts = false) =>
    request(a)
      .get('/workspaces/' + source.workspaceId + '/session/' + id + '/bundle')
      .query({
        workspaceGeneration: source.generationGuard.id,
        includeArtifacts,
      })
      .buffer(true)
      .parse((res, done) => {
        const chunks: Buffer[] = [];
        res.on('data', (data: Buffer) => chunks.push(data));
        res.on('end', () => done(null, Buffer.concat(chunks)));
      });
  const upload = (
    data: Buffer,
    includeArtifacts: boolean,
    operationId: string = randomUUID(),
    regenerate = false,
    filename = id + '.zip',
    generation = target.generationGuard.id,
  ) =>
    request(b)
      .post(url)
      .set('Idempotency-Key', operationId)
      .field(
        'options',
        JSON.stringify({
          workspaceGeneration: generation,
          idPolicy: regenerate ? 'regenerate' : 'preserve',
          includeArtifacts,
        }),
      )
      .attach('file', data, filename);
  const status = (operationId: string) =>
    request(b).get(url + '/' + operationId);
  return {
    admission: to.requestedSessionIdAdmission,
    target,
    primary,
    dest,
    raw,
    download,
    upload,
    status,
    service,
    transcript,
  };
}

describe('workspace session import', () => {
  it('replays the selected workspace history and recovers a lost acknowledgement without overwriting files', async () => {
    const {
      target,
      primary,
      dest,
      download,
      upload,
      status,
      service,
      transcript,
      raw,
    } = await setup();
    await mkdir(path.dirname(dest));
    await writeFile(dest, 'unrelated');
    const { body } = await download().expect(200);
    const key = randomUUID();
    const result = await upload(body, false, key).expect(200);
    expect(result.body).toMatchObject({
      sessionId: id,
      workspaceId: target.workspaceId,
      status: 'succeeded',
      artifacts: [{ status: 'excluded', title: file }],
    });
    const restored = await service.readRestoreProjection(id, {
      replay: { kind: 'all', hideInheritedHistory: false },
    });
    expect(restored?.runtime.apiHistory[0]?.parts?.[0]?.text).toBe(
      'test-marker',
    );
    expect(restored?.runtime.artifactSnapshot?.artifacts ?? []).toEqual([]);
    expect(restored?.replay?.records[0]).toMatchObject({
      cwd: target.workspaceCwd,
      systemPayload: {
        omittedArtifacts: [{ title: file, reason: 'excluded' }],
      },
    });
    expect(
      await createWorkspaceRuntimeSessionService(primary).getSessionLocation(
        id,
      ),
    ).toBeUndefined();
    expect(await readFile(dest, 'utf8')).toBe('unrelated');
    expect(await readFile(transcript, 'utf8')).toEqual(raw);
    const receipt = operationPath(target, key);
    const pending = JSON.parse(await readFile(receipt, 'utf8'));
    pending.state.status = 'pending';
    await writeFile(receipt, JSON.stringify(pending));
    expect((await status(key).expect(200)).body).toEqual(result.body);
    expect((await upload(body, false, key).expect(200)).body).toEqual(
      result.body,
    );
    await upload(body, false, key, true).expect(409);
    await upload(body, false).expect(409);
  });
  it('regenerates independent IDs for legacy histories and reuses the same one on a concurrent retry', async () => {
    const { raw, upload, service, status } = await setup();
    const key = randomUUID();
    const send = (k: string) =>
      upload(Buffer.from(raw), false, k, true, id + '.jsonl');
    const results = await Promise.all([
      send(key).expect(200),
      send(key).expect(200),
    ]);
    const receipt = (await status(key).expect(200)).body;
    expect(receipt.status).toBe('succeeded');
    const copyId = receipt.sessionId;
    expect(copyId).not.toBe(id);
    for (const r of results) expect(r.body.sessionId).toBe(copyId);
    expect((await send(randomUUID()).expect(200)).body.sessionId).not.toBe(
      copyId,
    );
    const saved = await readFile(
      service.getSessionTranscriptPath(copyId),
      'utf8',
    );
    expect(saved).toContain(copyId + '########1');
    expect(saved).not.toContain(id + '########1');
    expect(await service.getSessionLocation(id)).toBeUndefined();
  });
  it('keeps a damaged ZIP failure queryable and rejects different input under the same key', async () => {
    const { upload, status, download, target, service } = await setup();
    const key = randomUUID();
    const failed = await upload(Buffer.from('damaged'), false, key).expect(422);
    const receipt = (await status(key).expect(200)).body;
    expect(receipt).toMatchObject({
      operationId: key,
      workspaceId: target.workspaceId,
      status: 'failed',
      error: { code: 'invalid_session_bundle', message: failed.body.error },
    });
    expect(receipt).not.toHaveProperty('sessionId');

    const { body } = await download().expect(200);
    const conflict = await upload(body, false, key).expect(409);
    expect(conflict.body.code).toBe('operation_conflict');
    expect((await status(key).expect(200)).body).toEqual(receipt);
    expect(await service.getSessionLocation(id)).toBeUndefined();
    await upload(body, false, randomUUID()).expect(200);
  });

  it('reports a preserved ID collision after reconnect and keeps the original receipt', async () => {
    const { raw, upload, status, target } = await setup();
    const send = (key: string) =>
      upload(Buffer.from(raw), false, key, false, id + '.jsonl');
    const original = randomUUID();
    const created = await send(original).expect(200);
    const retry = randomUUID();
    const conflict = await send(retry).expect(409);
    expect((await status(retry).expect(200)).body).toMatchObject({
      operationId: retry,
      workspaceId: target.workspaceId,
      sessionId: id,
      status: 'failed',
      error: { code: 'session_id_conflict', message: conflict.body.error },
    });
    expect((await status(original).expect(200)).body).toEqual(created.body);
  });

  it('recovers an import interrupted before the session ID was available', async () => {
    const { target, upload, status } = await setup();
    const key = randomUUID();
    await upload(Buffer.from('damaged'), false, key).expect(422);
    const file = operationPath(target, key);
    const record = JSON.parse(await readFile(file, 'utf8'));
    record.state.status = 'pending';
    delete record.state.error;
    await writeFile(file, JSON.stringify(record));
    expect((await status(key).expect(200)).body).toMatchObject({
      operationId: key,
      status: 'failed',
      error: { code: 'import_interrupted' },
    });
  });

  it('reports a retry as pending while it waits for a previously occupied ID', async () => {
    const { raw, target, admission, status, upload } = await setup();
    const key = randomUUID();
    const send = () =>
      upload(Buffer.from(raw), false, key, false, id + '.jsonl');
    const held = await admission.reserveCreate(id, target);
    await send().expect(409);
    held.release();

    const reserve = admission.reserveCreate;
    let observed: unknown;
    vi.spyOn(admission, 'reserveCreate').mockImplementationOnce(
      async (...args) => {
        observed = (await status(key).expect(200)).body;
        return reserve(...args);
      },
    );
    const retried = await send().expect(200);
    expect(observed).toMatchObject({ operationId: key, status: 'pending' });
    expect(observed).not.toHaveProperty('error');
    expect(retried.body.status).toBe('succeeded');
    expect((await status(key).expect(200)).body).toEqual(retried.body);
  });

  it('rejects stale workspaces and unsupported options without publishing a transcript', async () => {
    const { download, upload, service, status } = await setup();
    const { body } = await download().expect(200);
    const key = randomUUID();
    await upload(body, false, key, false, 'test.zip', 'stale').expect(409);
    await upload(body, true, key).expect(422);
    expect((await status(key).expect(404)).body.code).toBe(
      'operation_not_found',
    );
    expect(await service.getSessionLocation(id)).toBeUndefined();
  });
  it('rejects invalid histories independently so the next valid file can still be imported', async () => {
    const { raw, upload, service } = await setup();
    for (const [text, filename] of [
      [raw, 'wrong.jsonl'],
      [raw, randomUUID() + '.jsonl'],
      [raw, 'download.zip'],
      ['{"title":"display only"}', id + '.jsonl'],
      [raw + '{', id + '.jsonl'],
    ] as const) {
      await upload(
        Buffer.from(text),
        false,
        randomUUID(),
        false,
        filename,
      ).expect(422);
      expect(await service.getSessionLocation(id)).toBeUndefined();
    }
    await upload(
      Buffer.from(raw),
      false,
      randomUUID(),
      false,
      id + '.jsonl',
    ).expect(200);
    expect(await service.getSessionLocation(id)).toBe('active');
  });
});
