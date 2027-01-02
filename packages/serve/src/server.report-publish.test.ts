/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Request, Response } from 'express';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { LocalPublisher } from '@qwen-code/qwen-code-core/tools/artifact/local-publisher.js';
import * as storage from '@qwen-code/qwen-code-core/services/session-report-storage.js';
import { ReportValidationError } from '@qwen-code/web-templates';
import { ReportPublicationPreflight } from './server/report-publication.js';
import {
  handlePublication,
  type AuthorizeReportPublication,
} from './server/report-publish.js';
import { SessionNotFoundError } from './acp-session-bridge.js';
import { createWorkspaceRuntimeSessionService } from './workspace-runtime-storage.js';
import {
  baseOpts,
  createServeApp,
  fakeBridge,
  makeWorkspaceRuntimeForTest,
  request,
  WS_BOUND,
  WS_DIFFERENT,
} from './__tests__/server-test-fixture.js';
import {
  createWorkspaceRegistry,
  createWorkspaceGenerationGuard,
} from './workspace-registry.js';
import type { SessionArchiveCoordinator } from './server/session-archive.js';
import * as csrf from './remote-oauth/csrf.js';

const id = '22222222-2222-4222-a222-222222222222';
const secondaryId = '33333333-3333-4333-a333-333333333333';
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

async function setup(
  options: {
    authorize?: boolean;
    secondary?: boolean;
    trusted?: boolean;
    title?: string;
  } = {},
) {
  const auth = vi
    .spyOn(csrf, 'getRequestOAuthSession')
    .mockReturnValue(browser);
  const bridge = fakeBridge({
    summaryImpl: (sessionId) => {
      if (sessionId !== id) throw new SessionNotFoundError(sessionId);
      return {
        sessionId,
        workspaceCwd: WS_BOUND,
        createdAt: time,
        clientCount: 1,
        hasActivePrompt: false,
      };
    },
  });
  let ownerGeneration = 'live';
  const register = vi.fn(
    async (_url: string, _title: string, _clientId?: string) => 'trusted-id',
  );
  const owner = {
    register,
    get generation() {
      return ownerGeneration;
    },
    set generation(value: string) {
      ownerGeneration = value;
    },
  };
  bridge.reportArtifactOwner = (sessionId) => {
    if (sessionId !== id) throw new SessionNotFoundError(sessionId);
    return { generation: ownerGeneration, register };
  };
  const secondaryRegister = vi.fn(async () => 'secondary-artifact');
  const guard = createWorkspaceGenerationGuard();
  const runtime = makeWorkspaceRuntimeForTest({
    workspaceId: 'primary',
    workspaceCwd: WS_BOUND,
    primary: true,
    trusted: options.trusted,
    sessionRuntimeBaseDir: root,
    bridge,
    generationGuard: guard,
  });
  runtime.routeFileSystemFactory.assertCanWrite = vi.fn();
  const runtimes = [runtime];
  let secondary: ReturnType<typeof makeWorkspaceRuntimeForTest> | undefined;
  if (options.secondary) {
    const secondaryBridge = fakeBridge({
      summaryImpl: (sessionId) => {
        if (sessionId !== secondaryId)
          throw new SessionNotFoundError(sessionId);
        return {
          sessionId,
          workspaceCwd: WS_DIFFERENT,
          createdAt: time,
          clientCount: 1,
          hasActivePrompt: false,
        };
      },
    });
    secondaryBridge.reportArtifactOwner = (sessionId) => {
      if (sessionId !== secondaryId) throw new SessionNotFoundError(sessionId);
      return { generation: 'secondary-live', register: secondaryRegister };
    };
    secondary = makeWorkspaceRuntimeForTest({
      workspaceId: 'secondary',
      workspaceCwd: WS_DIFFERENT,
      primary: false,
      sessionRuntimeBaseDir: path.join(root, 'secondary'),
      bridge: secondaryBridge,
      generationGuard: createWorkspaceGenerationGuard(),
    });
    secondary.routeFileSystemFactory.assertCanWrite = vi.fn();
    runtimes.push(secondary);
  }
  const authorize = vi.fn<AuthorizeReportPublication>(() => ({
    target: 'local',
    writable: true,
  }));
  const app = createServeApp(
    { ...baseOpts, workspace: WS_BOUND, token: 'test-report' },
    undefined,
    {
      workspaceRegistry: createWorkspaceRegistry(runtimes),
      ...(options.authorize === false
        ? {}
        : { authorizeReportPublication: authorize }),
    },
  );
  const api = request(app);
  const save = {
    expectedRevision: 0,
    document: { ...document, title: options.title ?? document.title },
  };
  if (options.trusted !== false)
    await api.put(url).set(headers).send(save).expect(200);
  if (secondary) {
    await api
      .put(`/session/${secondaryId}/report`)
      .set(headers)
      .send(save)
      .expect(200);
  }
  const post = (action: string, body: object) =>
    api.post(`${url}/${action}`).set(headers).send(body);
  const prepare = () => post('prepare', { expectedRevision: 1 });
  const confirm = (publicationId: string) =>
    post('publish', { publicationId, revision: 1, confirmed: true });
  const artifacts = path.join(
    new Storage(WS_BOUND, root).getProjectDir(),
    'report-artifacts',
  );
  const draftFile = path.join(
    path.dirname(artifacts),
    'report-drafts',
    `${id}.json`,
  );
  const coordinator = app.locals[
    'sessionArchiveCoordinator'
  ] as SessionArchiveCoordinator;
  return {
    api,
    app,
    auth,
    authorize,
    bridge,
    guard,
    runtime,
    secondary,
    secondaryRegister,
    register,
    owner,
    post,
    prepare,
    confirm,
    artifacts,
    draftFile,
    coordinator,
    secondaryUrl: `/session/${secondaryId}/report`,
  };
}

it('publishes preview bytes exactly once, independently of later edits and client artifact POST', async () => {
  const prefix = 'A'.repeat(119);
  const title = prefix + '📊' + 'B'.repeat(78) + '📊';
  const publish = vi.spyOn(LocalPublisher.prototype, 'publish');
  const {
    api,
    authorize,
    bridge,
    register,
    prepare,
    confirm,
    post,
    artifacts,
  } = await setup({ title });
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
  expect(publish.mock.calls[0][0].title).toBe(prefix);
  expect(register).toHaveBeenCalledExactlyOnceWith(published.url, title);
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

it('reports lock contention without consuming a pending confirmation', async () => {
  const { prepare, confirm, draftFile, register, artifacts } = await setup();
  const { body } = await prepare().expect(200);
  const lock = await storage.lockDraft(draftFile);
  try {
    const results = await Promise.all([prepare(), confirm(body.publicationId)]);
    for (const result of results) {
      expect(result.status).toBe(409);
      expect(result.body.code).toBe('report_busy');
    }
    expect(register).not.toHaveBeenCalled();
    await expect(stat(artifacts)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await lock.release();
  }
  await confirm(body.publicationId).expect(200);
  expect(register).toHaveBeenCalledOnce();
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

it('preserves a request error when the draft lock release also fails', async () => {
  const { prepare, register, artifacts } = await setup();
  vi.spyOn(
    ReportPublicationPreflight.prototype,
    'prepare',
  ).mockImplementationOnce(() => {
    throw new Error('report-credential');
  });
  failNextRelease();
  const response = await prepare().expect(422, {
    code: 'report_credential',
    error: 'report_credential',
  });
  expect(response.text).not.toContain('private draft path');
  expect(register).not.toHaveBeenCalled();
  await expect(stat(artifacts)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('denies publication in an untrusted workspace', async () => {
  const { prepare, confirm, register } = await setup({ trusted: false });
  const denied = {
    code: 'untrusted_workspace',
    error: 'Report writes are not allowed',
  };
  await prepare().expect(403, denied);
  await confirm('pub').expect(403, denied);
  expect(register).not.toHaveBeenCalled();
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
  authorize.mockReturnValue(ossGrant);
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
  authorize.mockReturnValue(ossGrant);
  const first = await prepare().expect(200);
  authorize.mockReturnValue({ ...ossGrant, acl: 'public-read' });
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

const ossGrant = {
  target: 'oss',
  writable: true,
  trustedHost: true,
  bucket: 'fixture',
  endpoint: 'oss-cn-hangzhou.aliyuncs.com',
  acl: 'private',
} as const;

it.each([
  ['endpoint', { endpoint: 'attacker.example.com' }],
  ['bucket', { bucket: 'UPPER' }],
  ['acl', { acl: 'public' }],
  ['extra', { extra: true }],
])('rejects out-of-grammar OSS grant field %s', async (_name, patch) => {
  const { authorize, prepare } = await setup();
  authorize.mockReturnValue({ ...ossGrant, ...patch } as never);
  const put = vi.fn<typeof fetch>().mockResolvedValue(new Response(null));
  vi.stubGlobal('fetch', put);
  const response = await prepare().expect(403);
  expect(response.body.code).toBe('report_publication_forbidden');
  expect(put).not.toHaveBeenCalled();
});

it('uses only the live owner workspace for OSS delivery and registration', async () => {
  const {
    api,
    authorize,
    secondary,
    secondaryUrl,
    register,
    secondaryRegister,
  } = await setup({ secondary: true });
  authorize.mockReturnValue(ossGrant);
  const put = vi.fn<typeof fetch>().mockResolvedValue(new Response(null));
  vi.stubGlobal('fetch', put);
  vi.stubEnv('OSS_ACCESS_KEY_ID', 'parent');
  vi.stubEnv('OSS_ACCESS_KEY_SECRET', 'parent');
  Object.assign(secondary!.env, { mode: 'runtime-overlay' });
  const post = (action: string, body: object) =>
    api.post(`${secondaryUrl}/${action}`).set(headers).send(body);
  const prepare = () => post('prepare', { expectedRevision: 1 }).expect(200);
  const confirm = (publicationId: string) =>
    post('publish', { publicationId, revision: 1, confirmed: true });
  const missing = await prepare();
  await confirm(missing.body.publicationId).expect(500);
  expect(put).not.toHaveBeenCalled();
  Object.assign(secondary!.env, {
    effectiveEnv: {
      OSS_ACCESS_KEY_ID: 'secondary',
      OSS_ACCESS_KEY_SECRET: 'secondary',
    },
  });
  const ready = await prepare();
  const { body } = await confirm(ready.body.publicationId).expect(200);
  expect(body.artifactId).toBe('secondary-artifact');
  expect(put).toHaveBeenCalledExactlyOnceWith(
    body.url,
    expect.objectContaining({
      headers: expect.objectContaining({
        Authorization: expect.stringMatching(/^OSS secondary:/),
      }),
    }),
  );
  expect(secondaryRegister).toHaveBeenCalledExactlyOnceWith(
    body.url,
    document.title,
  );
  expect(register).not.toHaveBeenCalled();
});

it.each([403, 408, 503])(
  'distinguishes OSS refusal from uncertainty for HTTP %i',
  async (status) => {
    const { authorize, prepare, confirm, register } = await setup();
    authorize.mockReturnValue(ossGrant);
    vi.stubEnv('OSS_ACCESS_KEY_ID', 'fixture');
    vi.stubEnv('OSS_ACCESS_KEY_SECRET', 'fixture');
    const put = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(null, { status }));
    vi.stubGlobal('fetch', put);
    const {
      body: { publicationId },
    } = await prepare().expect(200);
    if (status === 403) {
      await confirm(publicationId).expect(500, {
        code: 'report_destination_unavailable',
        error: 'report_destination_unavailable',
      });
    } else {
      await confirm(publicationId).expect(200, {
        publicationId,
        status: 'unknown',
      });
    }
    await confirm(publicationId).expect(409);
    expect(put).toHaveBeenCalledTimes(1);
    expect(register).not.toHaveBeenCalled();
  },
);

it('stops before local delivery when permission changes during draft release', async () => {
  const { authorize, prepare, confirm, register, artifacts } = await setup();
  const { body } = await prepare().expect(200);
  const lockDraft = storage.lockDraft;
  vi.spyOn(storage, 'lockDraft').mockImplementationOnce(async (file) => {
    const lock = await lockDraft(file);
    return {
      ...lock,
      async release() {
        await lock.release();
        authorize.mockReturnValue(undefined);
      },
    };
  });
  await confirm(body.publicationId).expect(403);
  expect(register).not.toHaveBeenCalled();
  await expect(stat(artifacts)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('removes incomplete local output and reports a definite write failure', async () => {
  const { prepare, confirm, register, artifacts } = await setup();
  const { body } = await prepare().expect(200);
  vi.spyOn(LocalPublisher.prototype, 'publish').mockImplementationOnce(
    async ({ id }) => {
      await writeFile(path.join(artifacts, id, 'index.html'), 'incomplete');
      throw new Error('write failed');
    },
  );
  const failed = await confirm(body.publicationId).expect(500);
  expect(failed.body.code).toBe('report_destination_unavailable');
  expect(await readdir(artifacts)).toEqual([]);
  expect(register).not.toHaveBeenCalled();
});

it.each(['missing', 'deleted'])(
  'returns 404 for a %s draft before delivery',
  async (state) => {
    const { api, prepare, confirm, register, artifacts, draftFile } =
      await setup();
    const { body } = await prepare().expect(200);
    if (state === 'deleted') {
      await api
        .delete(url)
        .set(headers)
        .send({ expectedRevision: 1 })
        .expect(200);
    } else {
      await rm(path.dirname(draftFile), { recursive: true });
    }
    const missing = { code: 'report_not_found', error: 'report_not_found' };
    await prepare().expect(404, missing);
    await confirm(body.publicationId).expect(404, missing);
    expect(register).not.toHaveBeenCalled();
    await expect(stat(artifacts)).rejects.toMatchObject({ code: 'ENOENT' });
  },
);

it('reports unsupported chart metadata separately from credential warnings', async () => {
  const { prepare } = await setup();
  const preflight = vi.spyOn(ReportPublicationPreflight.prototype, 'prepare');
  preflight.mockImplementationOnce(() => {
    throw new ReportValidationError('invalid-image', 'PNG metadata');
  });
  await prepare().expect(422, {
    code: 'report_image_metadata',
    error: 'report_image_metadata',
  });
  preflight.mockImplementationOnce(() => {
    throw new ReportValidationError('invalid-image', 'PNG');
  });
  await prepare().expect(400, {
    code: 'invalid-image',
    error: 'Invalid report (invalid-image): PNG',
  });
});

it('answers a definite destination error before an OSS upload without credentials', async () => {
  const { authorize, prepare, confirm, register } = await setup();
  authorize.mockReturnValue(ossGrant);
  for (const name of [
    'OSS_ACCESS_KEY_ID',
    'OSS_ACCESS_KEY_SECRET',
    'OSS_SESSION_TOKEN',
    'ALIBABA_CLOUD_ACCESS_KEY_ID',
    'ALIBABA_CLOUD_ACCESS_KEY_SECRET',
  ])
    vi.stubEnv(name, '');
  const put = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', put);
  const { body } = await prepare().expect(200);
  await confirm(body.publicationId).expect(500, {
    code: 'report_destination_unavailable',
    error: 'report_destination_unavailable',
  });
  expect(put).not.toHaveBeenCalled();
  expect(register).not.toHaveBeenCalled();
});

it('returns the replacement envelope for a saved legacy draft', async () => {
  const { draftFile, post } = await setup();
  await writeFile(
    draftFile,
    JSON.stringify({
      revision: 7,
      document: { ...document, revision: 7, title: '\u200b' },
    }),
  );
  await post('prepare', { expectedRevision: 7 }).expect(422, {
    code: 'report_replacement_required',
    error: 'Saved report requires replacement',
    revision: 7,
  });
});

it.skipIf(process.platform === 'win32')(
  'leaves an unusable local destination untouched during prepare',
  async () => {
    const { artifacts, prepare } = await setup();
    await mkdir(artifacts, { recursive: true });
    await chmod(artifacts, 0o755);
    await prepare().expect(422, {
      code: 'report_destination_unavailable',
      error: 'report_destination_unavailable',
    });
    expect((await stat(artifacts)).mode & 0o777).toBe(0o755);
    expect(await readdir(artifacts)).toEqual([]);
  },
);

it.skipIf(process.platform === 'win32')(
  're-checks the local destination mode before publish',
  async () => {
    const { artifacts, prepare, confirm, register } = await setup();
    const { body } = await prepare().expect(200);
    await mkdir(artifacts, { recursive: true });
    await chmod(artifacts, 0o755);
    await confirm(body.publicationId).expect(403);
    expect(register).not.toHaveBeenCalled();
  },
);

it('maps credential rejection to 422 and stale revisions to 409', async () => {
  const { api, post } = await setup();
  await post('prepare', { expectedRevision: 0 }).expect(409, {
    code: 'report_revision_conflict',
    error: 'report_revision_conflict',
  });
  await api
    .put(url)
    .set(headers)
    .send({
      expectedRevision: 1,
      document: {
        ...document,
        blocks: [{ ...document.blocks[0], text: 'password=fixture' }],
      },
    })
    .expect(200);
  await post('prepare', { expectedRevision: 2 }).expect(422, {
    code: 'report_credential',
    error: 'report_credential',
  });
});

it('rejects expired OAuth sessions before preparing a publication', async () => {
  const { auth, prepare } = await setup();
  auth.mockReturnValue({ ...browser, expiresAt: Date.now() - 1 });
  await prepare().expect(403);
  auth.mockReturnValue({ ...browser, idleExpiresAt: Date.now() - 1 });
  await prepare().expect(403);
});

it('omits the publication capability and fails closed without the host hook', async () => {
  const disabled = await setup({ authorize: false });
  const disabledCaps = await disabled.api
    .get('/capabilities')
    .set(headers)
    .expect(200);
  expect(disabledCaps.body.features).not.toContain('report_publication');
  await disabled.prepare().expect(403, {
    code: 'report_publication_forbidden',
    error: 'Publication unavailable',
  });
  disabled.auth.mockRestore();
  await rm(root, { recursive: true, force: true });
  root = await mkdtemp(path.join(os.tmpdir(), 'report-publish-'));
  const enabled = await setup();
  const enabledCaps = await enabled.api
    .get('/capabilities')
    .set(headers)
    .expect(200);
  expect(enabledCaps.body.features).toContain('report_publication');
});

it('reports registration failure when the owner changes during upload', async () => {
  const { authorize, prepare, confirm, register, owner } = await setup();
  authorize.mockReturnValue(ossGrant);
  vi.stubEnv('OSS_ACCESS_KEY_ID', 'fixture');
  vi.stubEnv('OSS_ACCESS_KEY_SECRET', 'fixture');
  let resolvePut!: (value: globalThis.Response) => void;
  const pendingPut = new Promise<globalThis.Response>((resolve) => {
    resolvePut = resolve;
  });
  const put = vi.fn<typeof fetch>(() => pendingPut);
  vi.stubGlobal('fetch', put);
  const { body } = await prepare().expect(200);
  const pending = confirm(body.publicationId).then((response) => response);
  await vi.waitFor(() => expect(put).toHaveBeenCalledTimes(1));
  owner.generation = 'replacement';
  resolvePut(new Response(null));
  const response = await pending;
  expect(response.status).toBe(200);
  expect(response.body).toMatchObject({
    status: 'published',
    registration: 'failed',
  });
  expect(register).not.toHaveBeenCalled();
});

it('threads the publishing client id into report registration', async () => {
  const { api, prepare, register } = await setup();
  const { body } = await prepare().expect(200);
  const result = await api
    .post(`${url}/publish`)
    .set(headers)
    .set('X-Qwen-Client-Id', 'client-a')
    .send({
      publicationId: body.publicationId,
      revision: 1,
      confirmed: true,
    })
    .expect(200);
  expect(register).toHaveBeenCalledWith(
    result.body.url,
    document.title,
    'client-a',
  );
});

it('releases the shared archive guard before uploading a publication', async () => {
  const { authorize, prepare, confirm, coordinator } = await setup();
  authorize.mockReturnValue(ossGrant);
  vi.stubEnv('OSS_ACCESS_KEY_ID', 'fixture');
  vi.stubEnv('OSS_ACCESS_KEY_SECRET', 'fixture');
  let resolvePut!: (value: globalThis.Response) => void;
  const pendingPut = new Promise<globalThis.Response>((resolve) => {
    resolvePut = resolve;
  });
  const put = vi.fn<typeof fetch>(() => pendingPut);
  vi.stubGlobal('fetch', put);
  const { body } = await prepare().expect(200);
  const pending = confirm(body.publicationId).then((response) => response);
  await vi.waitFor(() => expect(put).toHaveBeenCalledTimes(1));
  await expect(
    coordinator.runExclusiveMany([id], async () => 'ok'),
  ).resolves.toBe('ok');
  resolvePut(new Response(null));
  await expect(pending).resolves.toMatchObject({ status: 200 });
});

it('keeps publication preflight budgets separate per workspace runtime', async () => {
  const { api, post, secondaryUrl } = await setup({ secondary: true });
  vi.spyOn(storage, 'lockDraft').mockImplementation(async () => ({
    assertHeld() {},
    async release() {},
  }));
  for (let i = 0; i < 256; i++)
    await post('prepare', { expectedRevision: 1 }).expect(200);
  await post('prepare', { expectedRevision: 1 }).expect(429, {
    code: 'report_publication_busy',
    error: 'report_publication_busy',
  });
  await api
    .post(`${secondaryUrl}/prepare`)
    .set(headers)
    .send({ expectedRevision: 1 })
    .expect(200);
});

it('releases the preflight entry when a prepare handoff is discarded', async () => {
  const { prepare } = await setup();
  const lockDraft = vi.spyOn(storage, 'lockDraft');
  const failing = async () => ({
    assertHeld() {},
    async release() {
      throw new Error('private draft path');
    },
  });
  for (let i = 0; i < 256; i++) {
    lockDraft.mockImplementationOnce(failing);
    await prepare().expect(500);
  }
  await prepare().expect(200);
});

it('aborts an in-flight upload when the response closes', async () => {
  const { authorize, runtime, guard } = await setup();
  authorize.mockReturnValue(ossGrant);
  vi.stubEnv('OSS_ACCESS_KEY_ID', 'fixture');
  vi.stubEnv('OSS_ACCESS_KEY_SECRET', 'fixture');
  const put = vi.fn<typeof fetch>(
    ((_url, init) =>
      new Promise((_resolve, reject) => {
        const abort = () => reject(new Error('aborted'));
        if (init?.signal?.aborted) abort();
        else init?.signal?.addEventListener('abort', abort, { once: true });
      })) as typeof fetch,
  );
  vi.stubGlobal('fetch', put);
  const preflight = new ReportPublicationPreflight();
  const service = createWorkspaceRuntimeSessionService(runtime);
  const res = Object.assign(new EventEmitter(), {
    destroyed: false,
    writableEnded: false,
  }) as unknown as Response;
  const common = {
    res,
    id,
    service,
    runtime,
    workspaceGeneration: '1',
    runtimeGeneration: guard.id ?? 'guard',
    guard,
    authorize,
    preflight,
    assertCurrent() {},
  };
  const prepared = await handlePublication({
    ...common,
    req: { body: { expectedRevision: 1 } } as unknown as Request,
    action: 'prepare',
  });
  expect(prepared.status).toBe(200);
  const publicationId = (prepared.body as { publicationId: string })
    .publicationId;
  const pending = handlePublication({
    ...common,
    req: {
      body: { publicationId, revision: 1, confirmed: true },
    } as unknown as Request,
    action: 'publish',
  });
  await vi.waitFor(() => expect(put).toHaveBeenCalledTimes(1));
  (res as unknown as EventEmitter).emit('close');
  await vi.waitFor(
    () => expect(put.mock.calls[0]?.[1]?.signal?.aborted).toBe(true),
    { timeout: 200 },
  );
  const result = await pending;
  expect(result).toMatchObject({
    status: 200,
    body: { publicationId, status: 'unknown' },
  });
});
