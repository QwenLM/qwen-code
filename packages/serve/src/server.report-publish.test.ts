/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, readFile, rm, stat, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import * as storage from '@qwen-code/qwen-code-core/services/session-report-storage.js';
import { ReportValidationError } from '@qwen-code/web-templates';
import { ReportPublicationPreflight } from './server/report-publication.js';
import {
  baseOpts,
  createServeApp,
  fakeBridge,
  makeWorkspaceRuntimeForTest,
  request,
  WS_BOUND,
} from './__tests__/server-test-fixture.js';
import {
  createWorkspaceRegistry,
  createWorkspaceGenerationGuard,
} from './workspace-registry.js';
import * as csrf from './remote-oauth/csrf.js';
import type { AuthorizeReportPublication } from './server/report-publish.js';

const id = '22222222-2222-4222-a222-222222222222';
const url = `/session/${id}/report`;
const headers = {
  Host: `127.0.0.1:${baseOpts.port}`,
  Authorization: 'Bearer test-report',
};
const time = '2026-12-01T00:00:00Z';
const document = {
  schemaVersion: 1,
  id: 'doc',
  revision: 0,
  createdAt: time,
  updatedAt: time,
  title: 'Frozen',
  description: '',
  blocks: [{ id: 'a', title: 'Text', type: 'text', text: 'draft-only-marker' }],
};
const browser = {
  id: 'auth',
  providerId: 'github',
  providerType: 'github',
  subject: 'alice',
  displayName: 'Alice',
  createdAt: 1,
  lastSeenAt: 1,
  expiresAt: Date.now() + 3600000,
  idleExpiresAt: Date.now() + 3600000,
} as const;
let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'report-publish-'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(root, { recursive: true, force: true });
});

async function setup() {
  const auth = vi
    .spyOn(csrf, 'getRequestOAuthSession')
    .mockReturnValue(browser);
  const bridge = fakeBridge({
    summaryImpl: (sessionId) => ({
      sessionId,
      workspaceCwd: WS_BOUND,
      createdAt: time,
      clientCount: 1,
      hasActivePrompt: false,
    }),
  });
  const register = vi.fn(async (_url: string, _title: string) => 'trusted-id');
  const owner = { generation: 'live', register };
  bridge.reportArtifactOwner = () => owner;
  const guard = createWorkspaceGenerationGuard();
  const runtime = makeWorkspaceRuntimeForTest({
    workspaceId: 'primary',
    workspaceCwd: WS_BOUND,
    primary: true,
    sessionRuntimeBaseDir: root,
    bridge,
    generationGuard: guard,
  });
  runtime.routeFileSystemFactory.assertCanWrite = vi.fn();
  const authorize = vi.fn<AuthorizeReportPublication>(() => ({
    target: 'local',
    writable: true,
  }));
  const app = createServeApp(
    { ...baseOpts, workspace: WS_BOUND, token: 'test-report' },
    undefined,
    {
      workspaceRegistry: createWorkspaceRegistry([runtime]),
      authorizeReportPublication: authorize,
    },
  );
  const api = request(app);
  await api
    .put(url)
    .set(headers)
    .send({ expectedRevision: 0, document })
    .expect(200);
  const post = (action: string, body: object) =>
    api.post(`${url}/${action}`).set(headers).send(body);
  const prepare = () => post('prepare', { expectedRevision: 1 });
  const confirm = (publicationId: string) =>
    post('publish', { publicationId, revision: 1, confirmed: true });
  const artifacts = path.join(
    new Storage(WS_BOUND, root).getProjectDir(),
    'report-artifacts',
  );
  return {
    api,
    auth,
    authorize,
    bridge,
    guard,
    runtime,
    register,
    owner,
    post,
    prepare,
    confirm,
    artifacts,
  };
}

it('publishes preview bytes exactly once, independently of later edits and client artifact POST', async () => {
  const {
    api,
    authorize,
    bridge,
    register,
    prepare,
    confirm,
    post,
    artifacts,
  } = await setup();
  const { body } = await prepare().expect(200);
  expect(authorize).toHaveBeenCalledWith({
    providerId: 'github',
    subject: 'alice',
    workspaceId: 'primary',
    sessionId: id,
  });
  expect(body.destination).toMatchObject({
    target: 'local',
    visibility: 'local',
  });
  expect(body.html).toBe(
    (await post('preview', { expectedRevision: 1 })).body.html,
  );
  await expect(stat(artifacts)).rejects.toMatchObject({ code: 'ENOENT' });
  const results = await Promise.all([
    confirm(body.publicationId),
    confirm(body.publicationId),
  ]);
  expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  const published = results.find((r) => r.status === 200)!.body;
  expect(published).toMatchObject({
    status: 'published',
    registration: 'ephemeral',
    artifactId: 'trusted-id',
  });
  expect(register).toHaveBeenCalledExactlyOnceWith(
    published.url,
    document.title,
  );
  expect(bridge.addSessionArtifactCalls).toEqual([]);
  await api
    .put(url)
    .set(headers)
    .send({ document: { ...document, title: 'changed' }, expectedRevision: 1 })
    .expect(200);
  const file = path.join(artifacts, body.publicationId, 'index.html');
  expect(fileURLToPath(published.url)).toBe(file);
  expect(await readFile(file, 'utf8')).toBe(body.html);
});

function failNextRelease() {
  const lockDraft = storage.lockDraft;
  vi.spyOn(storage, 'lockDraft').mockImplementationOnce(async (file) => {
    const lock = await lockDraft(file);
    return {
      ...lock,
      async release() {
        await lock.release();
        throw new Error('private draft path');
      },
    };
  });
}

it.each(['ephemeral', 'failed'])(
  'preserves %s registration after a release error',
  async (registration) => {
    const { prepare, confirm, register, artifacts } = await setup();
    const { body } = await prepare().expect(200);
    if (registration === 'failed')
      register.mockRejectedValueOnce(new Error('offline'));
    failNextRelease();
    const result = await confirm(body.publicationId).expect(200);
    expect(result.body).toEqual({
      publicationId: body.publicationId,
      status: 'published',
      url: expect.any(String),
      registration,
      ...(registration === 'ephemeral' ? { artifactId: 'trusted-id' } : {}),
    });
    expect(fileURLToPath(result.body.url)).toBe(
      path.join(artifacts, body.publicationId, 'index.html'),
    );
    await confirm(body.publicationId).expect(409);
    expect(register).toHaveBeenCalledExactlyOnceWith(
      result.body.url,
      document.title,
    );
  },
);

it('does not suppress a release failure before delivery', async () => {
  const { prepare, register, artifacts } = await setup();
  failNextRelease();
  const response = await prepare().expect(500);
  expect(response.text).not.toContain('private draft path');
  expect(register).not.toHaveBeenCalled();
  await expect(stat(artifacts)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('rejects HTML over 8 MiB during prepare just like preview, before publication', async () => {
  const { api, post, register, artifacts } = await setup();
  const table = {
    type: 'table',
    id: 'grid',
    title: 'Grid',
    scope: {
      sourceType: 'CSV',
      selection: 'all',
      capturedAt: time,
      actualRows: 100,
      actualColumns: 20,
      availableRows: null,
      availableColumns: null,
      sampled: false,
      truncated: false,
    },
    columns: Array.from({ length: 20 }, (_, i) => ({
      key: String(i),
      label: 'Value',
    })),
    rows: Array.from({ length: 100 }, () =>
      Array<string>(20).fill('&'.repeat(900)),
    ),
  };
  await api
    .put(url)
    .set(headers)
    .send({ expectedRevision: 1, document: { ...document, blocks: [table] } })
    .expect(200);
  const revision = { expectedRevision: 2 };
  const preview = await post('preview', revision).expect(413);
  expect(preview.body.code).toBe('capacity-exceeded');
  await post('prepare', revision).expect(413, preview.body);
  expect(register).not.toHaveBeenCalled();
  await expect(stat(artifacts)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('maps other prepare validation errors to 400 before publishing', async () => {
  const { prepare, register, artifacts } = await setup();
  vi.spyOn(
    ReportPublicationPreflight.prototype,
    'prepare',
  ).mockImplementationOnce(() => {
    throw new ReportValidationError('invalid-field', 'title');
  });
  const { body } = await prepare().expect(400);
  expect(body.code).toBe('invalid-field');
  expect(register).not.toHaveBeenCalled();
  await expect(stat(artifacts)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('requires current OAuth and writable host authority; preview stays independent', async () => {
  const { auth, authorize, runtime, post, prepare, confirm, register } =
    await setup();
  auth.mockReturnValue(undefined);
  await prepare().set('X-Qwen-Client-Id', 'alice').expect(403);
  auth.mockReturnValue(browser);
  await post('prepare', {
    expectedRevision: 1,
    target: 'host',
    authorized: true,
  }).expect(400);
  const { body } = await prepare().expect(200);
  const payload = {
    publicationId: body.publicationId,
    revision: 1,
    confirmed: true,
  };
  await post('publish', { ...payload, confirmed: false }).expect(400);
  await post('publish', { ...payload, html: 'raw', target: 'oss' }).expect(400);
  auth.mockReturnValue({ ...browser, subject: 'bob' });
  await confirm(body.publicationId).expect(409);
  auth.mockReturnValue(browser);
  authorize.mockReturnValue(undefined);
  await prepare().expect(403);
  authorize.mockReturnValue({ target: 'local', writable: true });
  runtime.routeFileSystemFactory.assertCanWrite = () => {
    throw new Error('read only');
  };
  await prepare().expect(403);
  await post('preview', { expectedRevision: 1 }).expect(200);
  expect(register).not.toHaveBeenCalled();
});

it('rejects stale owners, changed drafts and revoked generations', async () => {
  const { api, owner, guard, prepare, confirm, register } = await setup();
  const first = await prepare().expect(200);
  owner.generation = 'replacement';
  await confirm(first.body.publicationId).expect(409);
  const second = await prepare().expect(200);
  await api
    .put(url)
    .set(headers)
    .send({ document, expectedRevision: 1 })
    .expect(200);
  await confirm(second.body.publicationId).expect(409);
  guard.close();
  await prepare().expect(503);
  expect(register).not.toHaveBeenCalled();
});

it('does not follow an alternate local publication directory', async () => {
  const { artifacts, prepare, confirm, register } = await setup();
  const { body } = await prepare().expect(200);
  await symlink(root, artifacts, 'dir');
  await confirm(body.publicationId).expect(403);
  expect(register).not.toHaveBeenCalled();
});

it('aborts in-flight OSS on generation close without claiming rollback', async () => {
  const { authorize, prepare, confirm, guard, register } = await setup();
  authorize.mockReturnValue({
    target: 'oss',
    trustedHost: true,
    writable: true,
    bucket: 'fixture',
    endpoint: 'oss-cn-hangzhou.aliyuncs.com',
    acl: 'private',
  });
  vi.stubEnv('OSS_ACCESS_KEY_ID', 'fixture');
  vi.stubEnv('OSS_ACCESS_KEY_SECRET', 'fixture');
  vi.stubEnv('OSS_SESSION_TOKEN', 'fixture');
  const put = vi.fn<typeof fetch>(async (_url, init) => {
    guard.close();
    init?.signal?.throwIfAborted();
    return new Response(null);
  });
  vi.stubGlobal('fetch', put);
  const { body } = await prepare().expect(200);
  const result = await confirm(body.publicationId).expect(200);
  expect(put.mock.calls[0][1]?.signal?.aborted).toBe(true);
  expect(result.body.status).toBe('unknown');
  expect(register).not.toHaveBeenCalled();
});

it('binds the host OSS ACL, never retries uncertainty and preserves a partial success URL', async () => {
  const put = vi
    .fn<typeof fetch>()
    .mockRejectedValueOnce(new Error('lost'))
    .mockResolvedValueOnce(
      new Response(
        new ReadableStream({
          cancel() {
            throw new Error('cleanup failure after 200');
          },
        }),
      ),
    );
  vi.stubGlobal('fetch', put);
  vi.stubEnv('OSS_ACCESS_KEY_ID', 'fixture');
  vi.stubEnv('OSS_ACCESS_KEY_SECRET', 'fixture');
  vi.stubEnv('OSS_SESSION_TOKEN', 'fixture');
  const { authorize, prepare, confirm, register, post, guard } = await setup();
  const grant = {
    target: 'oss',
    writable: true,
    trustedHost: true,
    bucket: 'fixture',
    endpoint: 'oss-cn-hangzhou.aliyuncs.com',
    acl: 'private',
  } as const;
  authorize.mockReturnValue(grant);
  const first = await prepare().expect(200);
  authorize.mockReturnValue({ ...grant, acl: 'public-read' });
  await confirm(first.body.publicationId).expect(409);
  const second = await prepare().expect(200);
  expect(second.body.destination.visibility).toBe('public-read');
  await post('publish', {
    publicationId: second.body.publicationId,
    revision: 1,
    confirmed: false,
  }).expect(400);
  expect(put).not.toHaveBeenCalled();
  const onClose = guard.onClose;
  guard.onClose = (listener) => {
    listener();
    return () => {};
  };
  await confirm(second.body.publicationId).expect(403);
  guard.onClose = onClose;
  expect(put).not.toHaveBeenCalled();
  const unknown = await confirm(second.body.publicationId).expect(200);
  expect(unknown.body.status).toBe('unknown');
  await confirm(second.body.publicationId).expect(409);
  expect(put).toHaveBeenCalledTimes(1);
  expect(register).not.toHaveBeenCalled();
  register.mockRejectedValueOnce(new Error('registration failed'));
  const third = await prepare().expect(200);
  const partial = await confirm(third.body.publicationId).expect(200);
  expect(partial.body).toMatchObject({
    status: 'published',
    registration: 'failed',
    url: `${third.body.destination.id}/${third.body.publicationId}/index.html`,
  });
  expect(put).toHaveBeenLastCalledWith(
    partial.body.url,
    expect.objectContaining({
      redirect: 'error',
      method: 'PUT',
      body: third.body.html,
      headers: expect.objectContaining({ 'x-oss-object-acl': 'public-read' }),
    }),
  );
});
