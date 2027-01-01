/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import { randomUUID } from 'node:crypto';
import { WriteStream } from 'node:fs';
import {
  appendFile,
  link,
  mkdir,
  mkdtemp,
  rm,
  readFile,
  realpath,
  rename,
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
import { readWorkspaceActivity } from '../workspace-activity.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { reportDraftPath } from '@qwen-code/qwen-code-core/services/session-report-storage.js';
import {
  stableSessionArtifactId,
  WORKSPACE_CONTENT_SHA256_METADATA_KEY,
} from '@qwen-code/qwen-code-core/services/session-artifact-persistence.js';
import {
  saveArtifactSnapshot,
  readArtifactSnapshot,
} from '@qwen-code/qwen-code-core/tools/artifact/artifact-snapshots.js';
import {
  ARTIFACT_META_CSP,
  MAX_ARTIFACT_BYTES,
  wrapArtifactHtml,
} from '@qwen-code/qwen-code-core/tools/artifact/html.js';
import {
  getSessionWriterLockPath,
  SessionWriterUnavailableError,
} from '@qwen-code/qwen-code-core/services/session-writer-lease.js';
import { RequestedSessionIdAdmissionError } from '../session-id-admission.js';
import { SessionArchivingError } from '../acp-session-bridge.js';
import { readBundle } from './input.js';
import { sha } from './bundle.js';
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

async function setup(report = file) {
  const source = await workspace(root, 'source', true, path.join(root, 'a'));
  const primary = await workspace(root, 'primary');
  const target = await workspace(root, 'target', false);
  const a = express();
  const b = express();
  const from = dependencies(source);
  const to = dependencies(primary, target);
  registerPortableSessionRoutes(a, from, (_req, _res, next) => next());
  registerPortableSessionRoutes(b, to, (_req, _res, next) => next());
  const raw = history(id, source.workspaceCwd, 'test-marker', report);
  const transcript =
    createWorkspaceRuntimeSessionService(source).getSessionTranscriptPath(id);
  await mkdir(path.dirname(transcript), { recursive: true });
  await writeFile(transcript, raw);
  const dest = path.join(target.workspaceCwd, report);
  const service = createWorkspaceRuntimeSessionService(target);
  const url = '/workspaces/' + target.workspaceId + '/session-imports';
  const download = (includeArtifacts = false, importedId?: string) => {
    const workspace = importedId ? target : source;
    return request(importedId ? b : a)
      .get(
        '/workspaces/' +
          workspace.workspaceId +
          '/session/' +
          (importedId ?? id) +
          '/bundle',
      )
      .query({
        workspaceGeneration: workspace.generationGuard.id,
        includeArtifacts,
      })
      .buffer(true)
      .parse((res, done) => {
        const chunks: Buffer[] = [];
        res.on('data', (data: Buffer) => chunks.push(data));
        res.on('end', () => done(null, Buffer.concat(chunks)));
      });
  };
  const upload = (
    data: Buffer,
    includeArtifacts: unknown,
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
    archive: to.archiveCoordinator,
    source,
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

  it('rejects an import when the destination already has report draft state', async () => {
    const { service, upload, raw, status } = await setup();
    const draft = reportDraftPath(
      path.dirname(service.getChatsDirForArchiveState('active')),
      id,
    );
    await mkdir(path.dirname(draft), { recursive: true });
    await writeFile(draft, '{"revision":2,"document":null}');
    const key = randomUUID();
    const conflict = await upload(
      Buffer.from(raw),
      false,
      key,
      false,
      id + '.jsonl',
    ).expect(409);
    expect(conflict.body.code).toBe('session_artifact_snapshot');
    expect(await readFile(draft, 'utf8')).toBe(
      '{"revision":2,"document":null}',
    );
    expect((await status(key).expect(200)).body).toMatchObject({
      status: 'failed',
      error: { code: 'session_artifact_snapshot' },
    });
    expect(await service.getSessionLocation(id)).toBeUndefined();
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

  it('protects a live writer but lets the same import reclaim a dead local writer', async () => {
    const { service, target, upload, raw, status } = await setup();
    const lock = getSessionWriterLockPath(target.sessionRuntimeBaseDir, id);
    const key = randomUUID();
    const send = (operationId: string) =>
      upload(Buffer.from(raw), false, operationId, false, id + '.jsonl');
    const writer = await service.acquireSessionWriterLease(id, {
      processKind: 'daemon',
      reclaimPolicy: 'never',
    });
    const owner = JSON.parse(await readFile(lock, 'utf8'));
    try {
      const busy = await send(key).expect(409);
      expect(busy.body.code).toBe('session_writer_conflict');
      expect((await status(key).expect(200)).body.error).toMatchObject({
        code: 'session_writer_conflict',
        retryable: false,
      });
      await writer.assertOwnedAndUnchanged();
    } finally {
      await writer.release();
    }
    await writeFile(lock, JSON.stringify({ ...owner, pid: 2147483647 }), {
      flag: 'wx',
      mode: 0o600,
    });
    expect((await send(key).expect(200)).body.status).toBe('succeeded');
    expect((await send(randomUUID()).expect(409)).body.code).toBe(
      'session_id_conflict',
    );
  });

  it.each([
    new SessionWriterUnavailableError(),
    new RequestedSessionIdAdmissionError(
      'session_id_admission_unavailable',
      id,
      'Cannot verify persisted state.',
      { retryable: true },
    ),
  ])(
    'returns the same retryable error for $name after reconnect',
    async (error) => {
      const { admission, raw, upload, status } = await setup();
      const key = randomUUID();
      if (error instanceof RequestedSessionIdAdmissionError)
        vi.spyOn(admission, 'reserveCreate').mockRejectedValueOnce(error);
      else
        vi.spyOn(
          SessionService.prototype,
          'acquireSessionWriterLease',
        ).mockRejectedValueOnce(error);
      const code =
        error instanceof RequestedSessionIdAdmissionError
          ? error.code
          : error.errorKind;
      const response = await upload(
        Buffer.from(raw),
        false,
        key,
        false,
        id + '.jsonl',
      ).expect(503);
      expect(response.body).toMatchObject({
        code,
        error: error.message,
        retryable: true,
      });
      expect((await status(key).expect(200)).body).toMatchObject({
        status: 'failed',
        error: { code, message: error.message, retryable: true },
      });
    },
  );

  it('finishes recovery if the published transcript has changed, without altering it', async () => {
    const { raw, upload, status, target, service } = await setup();
    const key = randomUUID();
    const send = () =>
      upload(Buffer.from(raw), false, key, false, id + '.jsonl');
    await send().expect(200);
    const file = service.getSessionTranscriptPath(id);
    const journal = operationPath(target, key);
    const record = JSON.parse(await readFile(journal, 'utf8'));
    const temp = file + '.import-' + record.candidate.suffix;
    await link(file, temp);
    record.state.status = 'pending';
    await writeFile(journal, JSON.stringify(record));
    await appendFile(file, '\n');
    const changed = await readFile(file, 'utf8');

    const receipt = (await status(key).expect(200)).body;
    expect(receipt).toMatchObject({
      status: 'failed',
      error: { code: 'target_changed' },
    });
    expect(JSON.parse(await readFile(journal, 'utf8')).state).toEqual(receipt);
    await expect(readFile(temp)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await status(key).expect(200)).body).toEqual(receipt);
    expect((await send().expect(200)).body).toEqual(receipt);
    expect(await readFile(file, 'utf8')).toBe(changed);
  });

  it('waits for an existing reader before publishing the import', async () => {
    const { archive, upload, raw } = await setup();
    let response!: Promise<request.Response>;
    await archive.runSharedMany([id], async () => {
      response = upload(
        Buffer.from(raw),
        false,
        randomUUID(),
        false,
        id + '.jsonl',
      ).then((res) => res);
      await vi.waitFor(() =>
        expect(() => archive.assertNotTransitioning(id)).toThrow(
          SessionArchivingError,
        ),
      );
    });
    expect((await response).body).toMatchObject({
      status: 'succeeded',
      sessionId: id,
    });
  });

  it('reports a draining daemon when maintenance stops after reservation', async () => {
    const { archive, admission, upload, raw, status } = await setup();
    const key = randomUUID();
    const reserve = admission.reserveCreate;
    vi.spyOn(admission, 'reserveCreate').mockImplementationOnce(
      async (...args) => {
        const reserved = await reserve(...args);
        await archive.sealMaintenanceAndWait();
        return reserved;
      },
    );
    const response = await upload(
      Buffer.from(raw),
      false,
      key,
      false,
      id + '.jsonl',
    ).expect(503);
    expect(response.body).toMatchObject({
      code: 'daemon_draining',
      retryable: true,
    });
    expect((await status(key).expect(200)).body.error).toMatchObject({
      code: 'daemon_draining',
      retryable: true,
    });
  });

  it.each([
    ['ENOSPC', 507, 'insufficient_space'],
    ['EACCES', 403, 'session_access_denied'],
    ['EIO', 503, 'io_error'],
  ] as const)(
    'preserves %s when staging a multipart upload fails',
    async (errno, http, code) => {
      const { upload } = await setup();
      const failure = Object.assign(new Error(errno), { code: errno });
      vi.spyOn(WriteStream.prototype, '_write').mockImplementationOnce(
        (_chunk, _encoding, done) => done(failure),
      );
      const response = await upload(Buffer.alloc(256 * 1024), false).expect(
        http,
      );
      expect(response.body).toMatchObject({ code, retryable: http >= 500 });
    },
  );

  it('rejects stale workspaces and unsupported options without publishing a transcript', async () => {
    const { download, upload, service, status } = await setup();
    const { body } = await download().expect(200);
    const key = randomUUID();
    await upload(body, false, key, false, 'test.zip', 'stale').expect(409);
    await upload(body, 'true', key).expect(422);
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

const bytes = Buffer.from([137, 80, 78, 71, 0, 254, 222]);

async function withFile(report = file) {
  const fixture = await setup(report);
  const filename = path.join(fixture.source.workspaceCwd, report);
  await mkdir(path.dirname(filename), { recursive: true });
  await writeFile(filename, bytes);
  const lines = fixture.raw.trimEnd().split('\n');
  const event = JSON.parse(lines.pop()!);
  event.subtype = 'session_artifact_event';
  const [artifact] = event.systemPayload.artifacts;
  artifact.metadata = { [WORKSPACE_CONTENT_SHA256_METADATA_KEY]: sha(bytes) };
  delete event.systemPayload.artifacts;
  event.systemPayload.changes = [
    {
      action: 'created',
      artifactId: artifact.id,
      workspaceContentRegisteredBy: 'tool',
      artifact,
    },
  ];
  await writeFile(
    fixture.transcript,
    [...lines, JSON.stringify(event), ''].join('\n'),
  );
  const { body } = await fixture.download(true).expect(200);
  return { ...fixture, filename, bundle: body as Buffer };
}

describe('importing files with a session', () => {
  it('restores the registered bytes and original turns in the selected workspace only', async () => {
    const { bundle, upload, target, primary, service, dest, filename } =
      await withFile();
    const key = randomUUID();
    const { body } = await upload(bundle, true, key).expect(200);
    expect(body).toMatchObject({
      sessionId: id,
      artifacts: [{ status: 'restored', relativePath: file }],
    });
    expect(await readFile(dest)).toEqual(bytes);
    await expect(
      readFile(path.join(primary.workspaceCwd, file)),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    const restored = await service.readRestoreProjection(id, {
      replay: { kind: 'all', hideInheritedHistory: false },
    });
    expect(restored?.runtime.artifactSnapshot?.artifacts).toMatchObject([
      {
        workspacePath: file,
        id: stableSessionArtifactId(id, 'workspace:' + file),
        turnId: id + '########1',
        status: 'available',
      },
    ]);
    expect(
      restored?.replay?.records[0]?.systemPayload ?? {},
    ).not.toHaveProperty('omittedArtifacts');
    await writeFile(dest, 'user edit');
    expect((await upload(bundle, true, key).expect(200)).body).toEqual(body);
    expect(await readFile(dest, 'utf8')).toBe('user edit');
    expect(await readFile(filename)).toEqual(bytes);
    await upload(bundle, false, key).expect(409);
    expect(body.workspaceId).toBe(target.workspaceId);
  });
  it.each([false, true])(
    're-exports only unchanged copies (regenerate=%s)',
    async (regenerate) => {
      const { download, bundle, upload, target } = await withFile();
      const { body } = await upload(
        bundle,
        true,
        randomUUID(),
        regenerate,
      ).expect(200);
      const relativePath = body.artifacts[0].relativePath;
      const reexport = async () => {
        const { body: data } = await download(true, body.sessionId).expect(200);
        const archive = path.join(root, 'again.zip');
        await writeFile(archive, data);
        return readBundle(archive, 'again.zip', root);
      };
      const again = await reexport();
      expect(again.manifest?.artifacts).toMatchObject([
        { status: 'included', file: { relativePath, digest: sha(bytes) } },
      ]);
      expect(
        await readFile(again.files.get('artifacts/workspace/' + relativePath)!),
      ).toEqual(bytes);
      expect(again.history).not.toContain(sha(bytes));
      await writeFile(
        path.join(target.workspaceCwd, relativePath),
        Buffer.alloc(bytes.length),
      );
      const edited = await reexport();
      expect(edited.manifest?.artifacts).toMatchObject([{ status: 'changed' }]);
      expect(edited.files.size).toBe(0);
    },
  );
  it('lets the user skip included files without checking or registering a namesake', async () => {
    const { bundle, upload, dest, target, service } = await withFile();
    await mkdir(path.dirname(dest));
    await writeFile(dest, 'mine');
    const files = vi.spyOn(target.routeFileSystemFactory, 'forRequest');
    const { body } = await upload(bundle, false).expect(200);
    expect(body.artifacts).toMatchObject([{ status: 'skipped' }]);
    expect(files).not.toHaveBeenCalled();
    expect(await readFile(dest, 'utf8')).toBe('mine');
    const restored = await service.readRestoreProjection(id, {
      replay: { kind: 'all', hideInheritedHistory: false },
    });
    expect(restored?.runtime.artifactSnapshot?.artifacts ?? []).toEqual([]);
    expect(restored?.replay?.records[0]?.systemPayload).toMatchObject({
      omittedArtifacts: [{ title: file, reason: 'skipped' }],
    });
  });
  it('accepts a shared parent created by another import without claiming it', async () => {
    const { bundle, upload, target } = await withFile();
    const factory = target.routeFileSystemFactory;
    const fs = factory.forRequest({ route: 'test' });
    const create = fs.createDirectory!.bind(fs);
    fs.createDirectory = async (dir) => {
      fs.createDirectory = create;
      await mkdir(dir);
      return create(dir);
    };
    vi.spyOn(factory, 'forRequest').mockReturnValueOnce(fs);
    const key = randomUUID();
    const { body } = await upload(bundle, true, key, true).expect(200);
    const journal = JSON.parse(
      await readFile(operationPath(target, key), 'utf8'),
    );
    expect(journal.created).not.toContainEqual(
      expect.objectContaining({ relativePath: 'imports' }),
    );
    expect(
      await readFile(
        path.join(target.workspaceCwd, body.artifacts[0].relativePath),
      ),
    ).toEqual(bytes);
  });
  it('checks the path including the copy directory before writing', async () => {
    const { bundle, upload, target } = await withFile('d/'.repeat(62) + file);
    const result = await upload(bundle, true, randomUUID(), true).expect(422);
    expect(result.body.code).toBe('invalid_artifact_path');
    await expect(
      readFile(path.join(target.workspaceCwd, 'imports')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('rejects collisions before publishing and gives each new ID an editable copy', async () => {
    const { bundle, upload, service, dest, target } = await withFile();
    await mkdir(path.dirname(dest));
    await writeFile(dest, 'mine');
    expect((await upload(bundle, true).expect(409)).body.code).toBe(
      'file_already_exists',
    );
    expect(await service.getSessionLocation(id)).toBeUndefined();
    async function copy() {
      const { body } = await upload(bundle, true, randomUUID(), true).expect(
        200,
      );
      const relative = 'imports/' + body.sessionId + '/' + file;
      expect(body.artifacts).toMatchObject([
        { status: 'restored', relativePath: relative },
      ]);
      const projection = await service.readRestoreProjection(body.sessionId, {
        replay: { kind: 'none' },
      });
      expect(projection?.runtime.artifactSnapshot?.artifacts).toMatchObject([
        {
          id: stableSessionArtifactId(body.sessionId, 'workspace:' + relative),
          workspacePath: relative,
          turnId: body.sessionId + '########1',
        },
      ]);
      return path.join(target.workspaceCwd, relative);
    }
    const first = await copy();
    const second = await copy();
    await writeFile(first, 'changed');
    expect(await readFile(second)).toEqual(bytes);
    expect(await readFile(dest, 'utf8')).toBe('mine');
  });
  it.each([false, true])(
    'reconciles an interrupted copy and protects user changes (edited=%s)',
    async (edited) => {
      const { bundle, upload, target, status, service } = await withFile();
      const key = randomUUID();
      const send = () => upload(bundle, true, key, true);
      const { body } = await send().expect(200);
      const imported = path.join(
        target.workspaceCwd,
        body.artifacts[0].relativePath,
      );
      const journal = operationPath(target, key);
      const pending = JSON.parse(await readFile(journal, 'utf8'));
      await rm(service.getSessionTranscriptPath(body.sessionId));
      pending.state.status = 'pending';
      await writeFile(journal, JSON.stringify(pending));
      if (edited) await writeFile(imported, 'user content');
      const recovered = (await status(key).expect(200)).body;
      expect(recovered).toMatchObject({
        status: 'failed',
        error: { code: edited ? 'target_changed' : 'import_interrupted' },
      });
      if (edited) {
        expect((await send().expect(200)).body).toEqual(recovered);
        expect(await readFile(imported, 'utf8')).toBe('user content');
      } else {
        await expect(readFile(imported)).rejects.toMatchObject({
          code: 'ENOENT',
        });
        expect((await send().expect(200)).body).toEqual(body);
        expect(await readFile(imported)).toEqual(bytes);
      }
    },
  );
  it('records new directories before writing the first file and can reuse the reserved ID after an interruption', async () => {
    const { bundle, upload, target, service, status } = await withFile();
    const key = randomUUID();
    const journal = operationPath(target, key);
    const factory = target.routeFileSystemFactory;
    const fs = factory.forRequest({ route: 'test' });
    const write = fs.writeBytesAtomic.bind(fs);
    let beforeFile = '';
    vi.spyOn(fs, 'writeBytesAtomic').mockImplementationOnce(
      async (path, data) => {
        beforeFile = await readFile(journal, 'utf8');
        return write(path, data);
      },
    );
    vi.spyOn(factory, 'forRequest').mockReturnValueOnce(fs);
    const send = () => upload(bundle, true, key, true);
    const { body } = await send().expect(200);
    const prefix = 'imports/' + body.sessionId;
    expect(JSON.parse(beforeFile)).toMatchObject({
      state: { sessionId: body.sessionId, status: 'pending' },
      created: [
        { relativePath: 'imports' },
        { relativePath: prefix },
        { relativePath: prefix + '/图表' },
      ],
    });
    await rm(service.getSessionTranscriptPath(body.sessionId));
    await rm(path.join(target.workspaceCwd, prefix, file));
    await writeFile(journal, beforeFile);
    expect((await status(key).expect(200)).body.error.code).toBe(
      'import_interrupted',
    );
    expect((await send().expect(200)).body.sessionId).toBe(body.sessionId);
    expect(
      await readFile(path.join(target.workspaceCwd, prefix, file)),
    ).toEqual(bytes);
  });
  it('does not remove a new, unrelated file in an interrupted import directory', async () => {
    const { bundle, upload, service, target, status, dest } = await withFile();
    const key = randomUUID();
    await upload(bundle, true, key).expect(200);
    const other = path.join(path.dirname(dest), 'separate.txt');
    await writeFile(other, 'user content');
    const journal = operationPath(target, key);
    const pending = JSON.parse(await readFile(journal, 'utf8'));
    await rm(service.getSessionTranscriptPath(id));
    pending.state.status = 'pending';
    await writeFile(journal, JSON.stringify(pending));
    expect((await status(key).expect(200)).body.error.code).toBe(
      'import_interrupted',
    );
    await expect(readFile(dest)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(other, 'utf8')).toBe('user content');
  });
  it.each([false, true])(
    'reuses a retained copy directory only while its identity matches (replaced=%s)',
    async (replaced) => {
      const { bundle, upload, service, target, status } = await withFile();
      const key = randomUUID();
      const send = () => upload(bundle, true, key, true);
      const { body } = await send().expect(200);
      const prefix = path.join(target.workspaceCwd, 'imports', body.sessionId);
      const imported = path.join(prefix, file);
      const other = path.join(path.dirname(imported), 'separate.txt');
      await writeFile(other, 'user content');
      const journal = operationPath(target, key);
      const pending = JSON.parse(await readFile(journal, 'utf8'));
      await rm(service.getSessionTranscriptPath(body.sessionId));
      pending.state.status = 'pending';
      await writeFile(journal, JSON.stringify(pending));
      expect((await status(key).expect(200)).body.error).toMatchObject({
        code: 'import_interrupted',
        retryable: true,
      });
      await expect(readFile(imported)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      if (replaced) {
        await rename(prefix, prefix + '-old');
        await mkdir(path.dirname(other), { recursive: true });
        await writeFile(other, 'user content');
        expect((await send().expect(409)).body.code).toBe('target_changed');
        await expect(readFile(imported)).rejects.toMatchObject({
          code: 'ENOENT',
        });
      } else {
        expect((await send().expect(200)).body.sessionId).toBe(body.sessionId);
        expect(await readFile(imported)).toEqual(bytes);
      }
      expect(await readFile(other, 'utf8')).toBe('user content');
    },
  );
  it('keeps unavailable items and native JSONL history-only even with files enabled', async () => {
    const { download, upload, raw, target } = await setup();
    const { body } = await download(true).expect(200);
    const files = vi.spyOn(target.routeFileSystemFactory, 'forRequest');
    const partial = await upload(body, true).expect(200);
    expect(partial.body.artifacts).toMatchObject([{ status: 'missing' }]);
    const native = await upload(
      Buffer.from(raw),
      true,
      randomUUID(),
      true,
      id + '.jsonl',
    ).expect(200);
    expect(native.body.artifacts).toMatchObject([{ status: 'excluded' }]);
    expect(files).not.toHaveBeenCalled();
  });
  it('removes new files if validating the imported session fails', async () => {
    const { bundle, upload, service, dest, target } = await withFile();
    Object.assign(target.bridge, {
      getWorkspaceRuntimeLifecycleSnapshot: () => ({ activeWork: false }),
    });
    const activity = () => readWorkspaceActivity(target).workspaceRuntime;
    let duringRestore = 0;
    vi.spyOn(
      SessionService.prototype,
      'readRestoreProjection',
    ).mockImplementationOnce(async () => {
      duringRestore = activity();
      throw new Error('Cannot restore');
    });
    await upload(bundle, true).expect(422);
    expect(duringRestore).toBe(1);
    expect(activity()).toBe(0);
    await expect(readFile(dest)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await service.getSessionLocation(id)).toBeUndefined();
  });
  it.each(['plain', 'wrapped', 'at limit'])(
    'saves a %s offline snapshot with the standard CSP',
    async (scenario) => {
      const { source, target, transcript, raw, upload, download, service } =
        await setup();
      const prefix = '<!doctype html><html><!--';
      const preamble =
        scenario === 'at limit'
          ? prefix.padEnd(900 - '-->'.length, 'x') + '-->'
          : '<html>';
      const fragment = preamble + '<body><p>报告</p></body></html>';
      let html = wrapArtifactHtml(fragment, 'Report');
      if (scenario === 'at limit') {
        const padding = 'x'.repeat(
          MAX_ARTIFACT_BYTES - Buffer.byteLength(html),
        );
        html = wrapArtifactHtml(
          fragment.replace('</p>', padding + '</p>'),
          'Report',
        );
        expect(Buffer.byteLength(html)).toBe(MAX_ARTIFACT_BYTES);
      }
      const snapshot = await saveArtifactSnapshot(
        scenario === 'plain' ? fragment : html,
        'Report',
        'https://example.org',
        id,
        source.sessionRuntimeBaseDir,
      );
      const lines = raw.trim().split('\n');
      const last = JSON.parse(lines.pop()!);
      const artifact = last.systemPayload.artifacts[0];
      delete artifact.workspacePath;
      Object.assign(artifact, snapshot, {
        id: stableSessionArtifactId(id, 'managed:' + snapshot.managedId),
        toolName: 'artifact',
      });
      await writeFile(
        transcript,
        [...lines, JSON.stringify(last), ''].join('\n'),
      );
      const { body } = await download(true).expect(200);
      await rm(source.sessionRuntimeBaseDir, { recursive: true, force: true });
      const result = await upload(body, true).expect(200);
      expect(result.body.artifacts).toMatchObject([{ status: 'restored' }]);
      const [saved] = (await service.readRestoreProjection(id, {
        replay: { kind: 'none' },
      }))!.runtime.artifactSnapshot!.artifacts;
      expect(saved!.managedId).not.toBe(snapshot.managedId);
      expect(saved!.sizeBytes).toBe(Buffer.byteLength(html));
      const restored = await readArtifactSnapshot(
        saved!,
        target.sessionRuntimeBaseDir,
      );
      expect(restored).toContain(ARTIFACT_META_CSP);
      expect(restored).toBe(html);
    },
  );
});
