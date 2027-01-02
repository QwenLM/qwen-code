/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WORKSPACE_CONTENT_SHA256_METADATA_KEY } from '@qwen-code/qwen-code-core/services/session-artifact-persistence.js';
import {
  dependencies,
  history,
  workspace,
} from '../__tests__/portable-session-fixture.js';
import {
  createDaemonLinkGrant,
  createDaemonLinkGrantAuthenticator,
  revokeDaemonLinkGrant,
} from '../daemon-link-grants.js';
import { archiveDaemonSessions } from '../server/session-archive.js';
import { createWorkspaceGenerationGuard } from '../workspace-registry.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import { exportHistory, sha } from './bundle.js';
import { registerTransferReceiver } from './receive-transfer.js';
import { registerPortableSessionRoutes } from './routes.js';

const base = '/daemon-link/session-transfers';
const report = 'report.md';
const sessionId = randomUUID();
const operationId = randomUUID();
let root: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'transfer-')));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { force: true, recursive: true, maxRetries: 3 });
});

function simulateInodeReuse(cwd: string) {
  const stat = fs.statSync;
  vi.spyOn(fs, 'statSync').mockImplementation((file, options) => {
    const info = stat(file, options);
    if (file === cwd && info && 'birthtimeNs' in info) info.birthtimeNs += 1n;
    return info;
  });
}

async function setup(mode: 'history' | 'files' | 'missing' = 'history') {
  const source = await workspace(
    root,
    'source',
    true,
    path.join(root, 'sender'),
  );
  const primary = await workspace(root, 'primary');
  const target = await workspace(root, 'target', false);
  const { workspaceId, workspaceCwd } = target;
  const grants = path.join(root, 'grants.json');
  const { secret } = await createDaemonLinkGrant(grants, 'sender', [
    workspaceId,
  ]);
  const auth = 'Bearer ' + secret;
  const url = base + '/' + workspaceId;
  const receipt = url + '/' + operationId;
  const start = (runtime = target) => {
    const app = express();
    const deps = dependencies(primary, runtime);
    registerTransferReceiver(app, {
      ...deps,
      authenticator: createDaemonLinkGrantAuthenticator(() => grants),
    });
    registerPortableSessionRoutes(app, deps, (_req, _res, next) => next());
    return {
      app,
      admission: deps.requestedSessionIdAdmission,
      coordinator: deps.archiveCoordinator,
    };
  };
  const { app, admission, coordinator } = start();
  const list = await request(app)
    .get(base)
    .set('Authorization', auth)
    .expect(200);
  const receiverId: string = list.body.receiverId;
  const workspaceGeneration: string =
    list.body.workspaces[0].workspaceGeneration;
  expect(workspaceGeneration).toEqual(expect.any(String));
  expect(list.body).toMatchObject({
    protocolVersion: 1,
    receiverId: expect.any(String),
    workspaces: [{ workspaceId, workspaceCwd, workspaceGeneration }],
  });
  const lines = history(sessionId, source.workspaceCwd, 'answer', report)
    .trimEnd()
    .split('\n');
  if (mode === 'files') {
    const event = JSON.parse(lines.pop()!);
    const [artifact] = event.systemPayload.artifacts;
    artifact.metadata = {
      [WORKSPACE_CONTENT_SHA256_METADATA_KEY]: sha('report content'),
    };
    event.subtype = 'session_artifact_event';
    delete event.systemPayload.artifacts;
    event.systemPayload.changes = [
      {
        action: 'created',
        artifactId: artifact.id,
        workspaceContentRegisteredBy: 'tool',
        artifact,
      },
    ];
    lines.push(JSON.stringify(event));
    await writeFile(path.join(source.workspaceCwd, report), 'report content');
  }
  const transcript =
    createWorkspaceRuntimeSessionService(source).getSessionTranscriptPath(
      sessionId,
    );
  await mkdir(path.dirname(transcript), { recursive: true });
  await writeFile(transcript, lines.join('\n') + '\n');
  const includeArtifacts = mode !== 'history';
  const data = await buffer(
    await exportHistory(
      { runtime: source, assertCurrent: () => {} },
      sessionId,
      includeArtifacts ? root : undefined,
    ),
  );
  const options = {
    protocolVersion: 1,
    receiverId,
    workspaceGeneration,
    sessionId,
    includeArtifacts,
    sizeBytes: data.length,
    digest: sha(data),
  };
  const check = (id = workspaceId) =>
    request(app)
      .post(base + '/' + id + '/check')
      .set('Authorization', auth)
      .send(options);
  const send = (changes: Partial<typeof options> = {}) =>
    request(app)
      .post(url)
      .set('Authorization', auth)
      .set('Idempotency-Key', operationId)
      .field('options', JSON.stringify({ ...options, ...changes }))
      .attach('file', data, sessionId + '.zip');
  const status = (server = app) =>
    request(server).get(receipt).set('Authorization', auth);
  return {
    app,
    start,
    target,
    primary,
    grants,
    receipt,
    admission,
    coordinator,
    check,
    send,
    status,
    options,
    service: createWorkspaceRuntimeSessionService(target),
  };
}

describe('session transfer receiver', () => {
  it('receives once in the chosen workspace and rechecks the saved result after restart', async () => {
    const { target, primary, check, send, status, options, service, start } =
      await setup();
    await check().expect(200);
    const { body } = await send().expect(200);
    expect(body).toMatchObject({
      operationId,
      sessionId,
      workspaceId: target.workspaceId,
      receiverId: options.receiverId,
      digest: options.digest,
      includeArtifacts: false,
      status: 'succeeded',
    });
    expect(body).not.toHaveProperty('moveVerificationVersion');
    expect((await send().expect(200)).body).toEqual(body);
    expect(
      (await status().query({ verifyMove: '1' }).expect(200)).body,
    ).toEqual({
      ...body,
      moveVerificationVersion: 1,
    });
    const conflict = await send({ includeArtifacts: true }).expect(409);
    expect(conflict.body.code).toBe('operation_conflict');
    expect((await check().expect(409)).body.code).toBe('session_id_conflict');
    expect(
      await createWorkspaceRuntimeSessionService(primary).getSessionLocation(
        sessionId,
      ),
    ).toBeUndefined();
    const restarted = start({
      ...target,
      generationGuard: createWorkspaceGenerationGuard(),
    });
    expect((await status(restarted.app).expect(200)).body).toEqual(body);
    const file = service.getSessionTranscriptPath(sessionId);
    expect(await readFile(file, 'utf8')).toContain('answer');
    await writeFile(file, 'changed');
    expect((await status(restarted.app).expect(409)).body.code).toBe(
      'target_changed',
    );
  });

  it.each(['GET', 'POST'])(
    'blocks archiving while %s confirms restored files',
    async (method) => {
      const { target, service, coordinator, send, status } =
        await setup('files');
      await send().expect(200);
      const archive = () =>
        archiveDaemonSessions({
          sessionIds: [sessionId],
          service,
          bridge: target.bridge,
          coordinator,
        });
      const factory = target.routeFileSystemFactory;
      const files = factory.forRequest({ route: 'test' });
      const resolve = files.resolve.bind(files);
      let during: Awaited<ReturnType<typeof archive>> | undefined;
      vi.spyOn(files, 'resolve').mockImplementationOnce(async (...args) => {
        during = await archive();
        return resolve(...args);
      });
      vi.spyOn(factory, 'forRequest').mockReturnValue(files);

      const confirm = method === 'GET' ? status() : send();
      expect((await confirm.expect(200)).body.status).toBe('succeeded');
      expect(during).toMatchObject({
        archived: [],
        errors: [{ sessionId, error: { lockKind: 'shared' } }],
      });
      expect((await archive()).archived).toEqual([sessionId]);
      expect((await status().expect(409)).body.code).toBe('target_changed');
    },
  );

  it('rejects a replacement directory between preflight and the first upload', async () => {
    const { target, check, send, service } = await setup();
    await check().expect(200);
    const cwd = target.workspaceCwd;
    await rename(cwd, cwd + '-moved');
    await mkdir(cwd);
    await send().expect(409);
    expect(await service.getSessionLocation(sessionId)).toBeUndefined();
  });

  it('rejects an upload if the replacement directory reuses the inode', async () => {
    const { target, check, send, service } = await setup('files');
    await check().expect(200);
    simulateInodeReuse(target.workspaceCwd);
    expect((await send().expect(409)).body.code).toBe('workspace_changed');
    expect(await service.getSessionLocation(sessionId)).toBeUndefined();
    await expect(
      readFile(path.join(target.workspaceCwd, report)),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects an old receipt after restart if the directory inode was reused', async () => {
    const { target, send, start, status } = await setup();
    await send().expect(200);
    simulateInodeReuse(target.workspaceCwd);
    const restarted = start({
      ...target,
      generationGuard: createWorkspaceGenerationGuard(),
    });
    expect((await status(restarted.app).expect(409)).body.code).toBe(
      'target_changed',
    );
  });

  it('cannot confirm history against a missing or replaced workspace directory', async () => {
    const { target, send, status } = await setup();
    await send().expect(200);
    const cwd = target.workspaceCwd;
    await rename(cwd, cwd + '-moved');
    await status().expect(409);
    await mkdir(cwd);
    await status().expect(409);
  });

  it('keeps receipts private to the issuing grant and separate from manual imports', async () => {
    const { app, target, primary, check, send, status, grants, receipt } =
      await setup();
    await request(app).get(base).expect(401);
    await check(primary.workspaceId).expect(403);
    await send().expect(200);
    const other = await createDaemonLinkGrant(grants, 'other', [
      target.workspaceId,
    ]);
    await request(app)
      .get(receipt)
      .set('Authorization', 'Bearer ' + other.secret)
      .expect(404);
    await request(app)
      .get(
        '/workspaces/' + target.workspaceId + '/session-imports/' + operationId,
      )
      .expect(404);
    await revokeDaemonLinkGrant(grants, 'sender');
    await status().expect(401);
  });

  it('rechecks a revocation during admission before publishing any history', async () => {
    const { admission, grants, send, service } = await setup();
    const reserve = admission.reserveCreate;
    vi.spyOn(admission, 'reserveCreate').mockImplementationOnce(
      async (...args) => {
        const reservation = await reserve(...args);
        await revokeDaemonLinkGrant(grants, 'sender');
        return reservation;
      },
    );
    await send().expect(403);
    expect(await service.getSessionLocation(sessionId)).toBeUndefined();
  });

  it('rolls back a received file if access is revoked before publication', async () => {
    const { target, grants, send, service } = await setup('files');
    const factory = target.routeFileSystemFactory;
    const fs = factory.forRequest({ route: 'test' });
    const write = fs.writeBytesAtomic.bind(fs);
    vi.spyOn(fs, 'writeBytesAtomic').mockImplementationOnce(
      async (file, data) => {
        const result = await write(file, data);
        await revokeDaemonLinkGrant(grants, 'sender');
        return result;
      },
    );
    vi.spyOn(factory, 'forRequest').mockReturnValue(fs);
    await send().expect(403);
    expect(await service.getSessionLocation(sessionId)).toBeUndefined();
    await expect(
      readFile(path.join(target.workspaceCwd, report)),
    ).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('rejects stale selections and mismatched uploads before importing', async () => {
    const { send, service } = await setup();
    await send({ workspaceGeneration: 'stale' }).expect(409);
    await send({ receiverId: randomUUID() }).expect(409);
    await send({ digest: '0'.repeat(64) }).expect(422);
    await send({ sessionId: randomUUID() }).expect(422);
    expect(await service.getSessionLocation(sessionId)).toBeUndefined();
  });

  it('refuses a partial bundle when transferring files', async () => {
    const { send, service, status } = await setup('missing');
    expect((await send().expect(422)).body.code).toBe('transfer_mismatch');
    expect((await status().expect(200)).body).toMatchObject({
      operationId,
      status: 'failed',
      code: 'transfer_mismatch',
    });
    expect(await service.getSessionLocation(sessionId)).toBeUndefined();
  });

  it('stops confirming a transfer when the received file changes', async () => {
    const { target, send, status } = await setup('files');
    expect((await send().expect(200)).body.artifacts).toMatchObject([
      { status: 'restored' },
    ]);
    const dest = path.join(target.workspaceCwd, report);
    expect(await readFile(dest, 'utf8')).toBe('report content');
    await writeFile(dest, 'user edits');
    expect((await status().expect(409)).body.code).toBe('target_changed');
    expect(await readFile(dest, 'utf8')).toBe('user edits');
  });
});
