/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import {
  mkdtemp,
  link,
  rm,
  readFile,
  readdir,
  writeFile,
  mkdir,
  stat,
} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { crc32, deflateSync } from 'node:zlib';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { lockDraft } from '@qwen-code/qwen-code-core/services/session-report-storage.js';
import {
  REPORT_LIMITS,
  renderReportHtml,
  type ReportDocumentV1,
} from '@qwen-code/web-templates';
import {
  baseOpts,
  nonTrustedEmbedOpts,
  request,
  createServeApp,
  fakeBridge,
  makeWorkspaceRuntimeForTest,
  WS_BOUND,
  WS_DIFFERENT,
} from './__tests__/server-test-fixture.js';
import { SessionNotFoundError } from './acp-session-bridge.js';
import * as telemetry from './server/telemetry.js';
import {
  createWorkspaceRegistry,
  createWorkspaceGenerationGuard,
} from './workspace-registry.js';

const id = '22222222-2222-4222-a222-222222222222';
const url = `/session/${id}/report`;
const headers = {
  Host: `127.0.0.1:${baseOpts.port}`,
  Authorization: 'Bearer test-report',
};
const time = '2026-12-01T00:00:00Z';
const document: ReportDocumentV1 = {
  schemaVersion: 1,
  id: 'doc',
  revision: 0,
  createdAt: time,
  updatedAt: time,
  title: 'Marker <draft>',
  description: '',
  blocks: [{ id: 'a', title: 'Text', type: 'text', text: 'frozen' }],
};
const save = { expectedRevision: 0, document };

const scope = {
  sourceType: 'CSV',
  selection: 'A1',
  capturedAt: time,
  actualRows: 1,
  actualColumns: 1,
  availableRows: 1,
  availableColumns: 1,
  sampled: false,
  truncated: false,
};
const chart = {
  id: 'chart',
  title: 'Chart',
  type: 'chart',
  scope,
  alt: '',
  image: {
    kind: 'png-data-uri',
    dataUri:
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  },
};

// Exercise recovery even when this layer is built with the original v1 validator.
vi.mock('@qwen-code/web-templates', async (importOriginal) => {
  const templates =
    await importOriginal<typeof import('@qwen-code/web-templates')>();
  return {
    ...templates,
    assertReportDocument(value: unknown, options?: { maxDraftBytes?: number }) {
      const doc = templates.assertReportDocument(value, options);
      if (
        doc.title === '\u200b' ||
        doc.blocks.some(
          (block) =>
            (block.type === 'chart' && !block.alt) ||
            (block.type === 'table' &&
              block.columns.some((column) => !column.label.trim())),
        )
      )
        throw new templates.ReportValidationError(
          'invalid-field',
          'visible text',
        );
      return doc;
    },
  };
});
let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'report-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function setup({
  trusted = true,
  live = true,
  ambiguous = false,
  primaryTrusted = true,
} = {}) {
  const guard = createWorkspaceGenerationGuard();
  const owner = fakeBridge({
    summaryImpl: (sessionId) => {
      if (!live || sessionId !== id) throw new SessionNotFoundError(sessionId);
      return {
        sessionId,
        workspaceCwd: WS_DIFFERENT,
        createdAt: time,
        clientCount: 1,
        hasActivePrompt: false,
      };
    },
  });
  const base = path.join(root, 'secondary');
  const primaryRuntime = makeWorkspaceRuntimeForTest({
    workspaceId: 'primary',
    workspaceCwd: WS_BOUND,
    primary: true,
    sessionRuntimeBaseDir: path.join(root, 'primary'),
    bridge: ambiguous ? owner : fakeBridge(),
    trusted: primaryTrusted,
  });
  const secondary = makeWorkspaceRuntimeForTest({
    workspaceId: 'secondary',
    workspaceCwd: WS_DIFFERENT,
    primary: false,
    sessionRuntimeBaseDir: base,
    bridge: owner,
    trusted,
    generationGuard: guard,
  });
  const write = vi.fn();
  secondary.routeFileSystemFactory.assertCanWrite = write;
  const workspaceRegistry = createWorkspaceRegistry([
    primaryRuntime,
    secondary,
  ]);
  const app = createServeApp(
    { ...baseOpts, workspace: WS_BOUND, token: 'test-report' },
    undefined,
    { workspaceRegistry },
  );
  const project = new Storage(WS_DIFFERENT, base).getProjectDir();
  const file = path.join(project, 'report-drafts', `${id}.json`);
  return {
    api: request(app),
    project,
    file,
    guard,
    write,
    registry: workspaceRegistry,
    primaryRuntime,
    primary: new Storage(
      WS_BOUND,
      primaryRuntime.sessionRuntimeBaseDir,
    ).getProjectDir(),
  };
}

it('rejects unauthenticated report writes before parsing JSON', async () => {
  const app = createServeApp(nonTrustedEmbedOpts, undefined, {
    bridge: fakeBridge(),
  });
  const response = await request(app)
    .put(url)
    .set('Host', `0.0.0.0:${baseOpts.port}`)
    .set('Content-Type', 'application/json')
    .send('{');
  expect(response.status).toBe(401);
  expect(response.body.code).toBe('token_required');
});

it('serializes writers and preserves deletion revisions across recovery', async () => {
  const { api, file, primary } = setup();
  await api.get(url).set(headers).expect(200, { revision: 0, document: null });
  await expect(stat(path.dirname(file))).rejects.toMatchObject({
    code: 'ENOENT',
  });
  const results = await Promise.all(
    [1, 2].map(() => api.put(url).set(headers).send(save)),
  );
  expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  const saved = { revision: 1, document: { ...document, revision: 1 } };
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(saved);
  await expect(stat(path.join(primary, 'report-drafts'))).rejects.toMatchObject(
    { code: 'ENOENT' },
  );
  const cold = setup({ live: false });
  const chats = path.join(cold.project, 'chats');
  await mkdir(chats, { recursive: true });
  const transcript = path.join(chats, `${id}.jsonl`);
  const history =
    JSON.stringify({
      uuid: 'row',
      sessionId: id,
      cwd: WS_DIFFERENT,
      timestamp: time,
      type: 'user',
      message: { role: 'user', parts: [{ text: 'hello' }] },
    }) + '\n';
  await writeFile(transcript, history);
  await cold.api.get(url).set(headers).expect(200, saved);
  await cold.api
    .post(url + '/preview')
    .set(headers)
    .send({ expectedRevision: 1 })
    .expect(200);
  expect(await readFile(transcript, 'utf8')).toBe(history);
  await api.delete(url).set(headers).send({ expectedRevision: 0 }).expect(409);
  await api
    .delete(url)
    .set(headers)
    .send({ expectedRevision: 1 })
    .expect(200, { revision: 2, document: null });
  expect(await readFile(file, 'utf8')).not.toContain('Marker');
  await setup().api.put(url).set(headers).send(save).expect(409);
  await api
    .put(url)
    .set(headers)
    .send({ ...save, expectedRevision: 2 })
    .expect(200);
  await api
    .put(url)
    .set(headers)
    .send({ ...save, expectedRevision: 1 })
    .expect(409);
  await api
    .get(url)
    .set(headers)
    .expect(200, { revision: 3, document: { ...document, revision: 3 } });
});

it('previews only the saved version without writing and rejects read-only mutations', async () => {
  const { api, file, write } = setup();
  await api
    .post(url + '/preview')
    .set(headers)
    .send({ expectedRevision: 0 })
    .expect(404);
  await api.put(url).set(headers).send(save).expect(200);
  await api
    .post(url + '/preview')
    .set(headers)
    .send({ ...save, expectedRevision: 1 })
    .expect(400);
  const before = await stat(file);
  write.mockImplementation(() => {
    throw new Error('read only');
  });
  await api
    .post(url + '/preview')
    .set(headers)
    .send({ expectedRevision: 0 })
    .expect(409);
  await api
    .post(url + '/preview')
    .set(headers)
    .send({ expectedRevision: 1 })
    .expect(200, {
      revision: 1,
      html: renderReportHtml({ ...document, revision: 1 }),
    });
  await api
    .put(url)
    .set(headers)
    .send({ ...save, expectedRevision: 1 })
    .expect(403);
  await api.delete(url).set(headers).send({ expectedRevision: 1 }).expect(403);
  expect((await stat(file)).mtimeMs).toBe(before.mtimeMs);
});

it('denies invalid identities, unavailable generations, unknown and ambiguous owners', async () => {
  const { api, guard } = setup();
  await api.get(url).set('Host', headers.Host).expect(401);
  await api
    .get(url)
    .set(headers)
    .set('X-Qwen-Client-Id', 'bad client')
    .expect(400);
  await api.get('/session/invalid/report').set(headers).expect(400);
  await setup({ live: false }).api.get(url).set(headers).expect(404);
  await setup({ trusted: false }).api.get(url).set(headers).expect(403);
  const ambiguous = await setup({ ambiguous: true })
    .api.get(url)
    .set(headers)
    .expect(500);
  expect(ambiguous.body.code).toBe('ambiguous_session_owner');
  guard.close();
  await api.get(url).set(headers).expect(503);
});

it('allows reads in an untrusted primary workspace while closing writes', async () => {
  const { api, primary } = setup({ live: false, primaryTrusted: false });
  const chats = path.join(primary, 'chats');
  await mkdir(chats, { recursive: true });
  await writeFile(
    path.join(chats, `${id}.jsonl`),
    JSON.stringify({
      uuid: 'row',
      sessionId: id,
      cwd: WS_BOUND,
      timestamp: time,
      type: 'user',
      message: { role: 'user', parts: [{ text: 'hello' }] },
    }) + '\n',
  );
  const get = await api
    .get(url)
    .set(headers)
    .expect(200, { revision: 0, document: null });
  expect(get.headers['cache-control']).toBe('no-store');
  const write = await api.put(url).set(headers).send(save);
  expect(write.status).toBe(403);
  expect(write.body.code).toBe('untrusted_workspace');
});

it('sets Cache-Control: no-store on report responses', async () => {
  const { api } = setup();
  const get = await api.get(url).set(headers).expect(200);
  expect(get.headers['cache-control']).toBe('no-store');
  const put = await api.put(url).set(headers).send(save).expect(200);
  expect(put.headers['cache-control']).toBe('no-store');
  const preview = await api
    .post(url + '/preview')
    .set(headers)
    .send({ expectedRevision: 1 })
    .expect(200);
  expect(preview.headers['cache-control']).toBe('no-store');
  const remove = await api
    .delete(url)
    .set(headers)
    .send({ expectedRevision: 1 })
    .expect(200);
  expect(remove.headers['cache-control']).toBe('no-store');
});

it('does not leave an empty draft directory after a rejected write', async () => {
  const { api, file } = setup();
  await api.put(url).set(headers).send({}).expect(400);
  await expect(stat(path.dirname(file))).rejects.toMatchObject({
    code: 'ENOENT',
  });
  await api.delete(url).set(headers).send({}).expect(400);
  await expect(stat(path.dirname(file))).rejects.toMatchObject({
    code: 'ENOENT',
  });
});

it('rejects writes if the owner runtime changes after resolution', async () => {
  const { api, file, primary, registry, primaryRuntime, write } = setup();
  await api.put(url).set(headers).send(save).expect(200);
  const previous = await readFile(file, 'utf8');
  let transferred = false;
  write.mockImplementation(() => {
    transferred ||= fs
      .readdirSync(path.dirname(file))
      .some((name) => name.endsWith('.tmp'));
  });
  const real = registry.resolveLiveSessionOwner.bind(registry);
  const spy = vi
    .spyOn(registry, 'resolveLiveSessionOwner')
    .mockImplementation((sessionId) =>
      transferred
        ? { kind: 'found', runtime: primaryRuntime }
        : real(sessionId),
    );
  try {
    await api
      .put(url)
      .set(headers)
      .send({ ...save, expectedRevision: 1 })
      .expect(503);
  } finally {
    spy.mockRestore();
  }
  expect(transferred).toBe(true);
  expect(await readFile(file, 'utf8')).toBe(previous);
  await expect(stat(path.join(primary, 'report-drafts'))).rejects.toMatchObject(
    { code: 'ENOENT' },
  );
});

it('keeps the saved revision and removes temp files when runtime closes during commit', async () => {
  const { api, file, guard, write } = setup();
  await api.put(url).set(headers).send(save).expect(200);
  const previous = await readFile(file, 'utf8');
  let staged = false;
  write.mockImplementation(() => {
    staged = fs
      .readdirSync(path.dirname(file))
      .some((name) => name.endsWith('.tmp'));
    if (staged) {
      guard.close();
      guard.assertOpen();
    }
  });
  await api
    .put(url)
    .set(headers)
    .send({ ...save, expectedRevision: 1 })
    .expect(503);
  expect(staged).toBe(true);
  expect(await readFile(file, 'utf8')).toBe(previous);
  expect(
    (await readdir(path.dirname(file))).filter((name) => name.endsWith('.tmp')),
  ).toEqual([]);
});

it('keeps the previous draft if the report lock is lost at rename', async () => {
  const { api, file, write } = setup();
  await api.put(url).set(headers).send(save).expect(200);
  const previous = await readFile(file, 'utf8');
  write.mockImplementation(() => {
    if (
      fs.readdirSync(path.dirname(file)).some((name) => name.endsWith('.tmp'))
    )
      fs.rmdirSync(`${file}.lock`);
  });
  await api
    .put(url)
    .set(headers)
    .send({ ...save, expectedRevision: 1 })
    .expect(500);
  expect(await readFile(file, 'utf8')).toBe(previous);
  expect(
    (await readdir(path.dirname(file))).filter((name) => name.endsWith('.tmp')),
  ).toEqual([]);
});

it('reports a held writer lock as a retryable conflict', async () => {
  const { api, file } = setup();
  const lock = await lockDraft(file);
  try {
    const busy = await api.put(url).set(headers).send(save).expect(409);
    expect(busy.body.code).toBe('report_busy');
  } finally {
    await lock.release();
  }
  await api.put(url).set(headers).send(save).expect(200);
});

it('attributes report requests to their owning workspace', async () => {
  const { api } = setup();
  const attributed = vi.spyOn(telemetry, 'setDaemonTelemetryWorkspace');
  try {
    await api.get(url).set(headers).expect(200);
    await api.put(url).set(headers).send(save).expect(200);
    await api
      .post(url + '/preview')
      .set(headers)
      .send({ expectedRevision: 1 })
      .expect(200);
    await api
      .delete(url)
      .set(headers)
      .send({ expectedRevision: 1 })
      .expect(200);
    expect(attributed.mock.calls.map(([, cwd]) => cwd)).toEqual(
      Array(4).fill(WS_DIFFERENT),
    );
  } finally {
    attributed.mockRestore();
  }
});

it('advances an exhausted revision without accepting the old token', async () => {
  const { api, file } = setup();
  const revision = Number.MAX_SAFE_INTEGER;
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(
    file,
    JSON.stringify({ revision, document: { ...document, revision } }),
  );
  await api
    .get(url)
    .set(headers)
    .expect(200, { revision, document: { ...document, revision } });
  const cleared = await api
    .delete(url)
    .set(headers)
    .send({ expectedRevision: revision })
    .expect(200);
  expect(Number.isSafeInteger(cleared.body.revision)).toBe(true);
  expect(cleared.body).toMatchObject({ document: null });
  expect(cleared.body.revision).not.toBe(revision);
  await api
    .put(url)
    .set(headers)
    .send({ ...save, expectedRevision: revision })
    .expect(409);
  await api
    .put(url)
    .set(headers)
    .send({ ...save, expectedRevision: cleared.body.revision })
    .expect(200);
});

it('keeps the saved revision when the runtime closes before commit', async () => {
  const { api, file, guard, write } = setup();
  await api.put(url).set(headers).send(save).expect(200);
  const previous = await readFile(file, 'utf8');
  write.mockImplementationOnce(() => guard.close());
  await api.delete(url).set(headers).send({ expectedRevision: 1 }).expect(503);
  expect(await readFile(file, 'utf8')).toBe(previous);
});

it('does not read a linked draft from another session', async () => {
  const { api, file } = setup();
  await api.put(url).set(headers).send(save).expect(200);
  const alias = path.join(root, 'another.json');
  await link(file, alias);
  const response = await api.get(url).set(headers).expect(500);
  expect(response.text).not.toContain(document.title);
  const discard = await api
    .delete(url)
    .set(headers)
    .send({ discard: true })
    .expect(200);
  expect(discard.body).toEqual({
    revision: expect.any(Number),
    document: null,
  });
  expect(discard.body.revision).toBeGreaterThan(1);
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(discard.body);
  expect(JSON.parse(await readFile(alias, 'utf8'))).toMatchObject({
    revision: 1,
  });
});

it('discards unreadable drafts only with the explicit DELETE signal', async () => {
  const { api, file } = setup();
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, '{');
  const temp = `${file}.0123456789ab.tmp`;
  await writeFile(temp, 'partial secret');
  await api.delete(url).set(headers).send({ expectedRevision: 1 }).expect(500);
  await api
    .delete(url)
    .set(headers)
    .send({ expectedRevision: 1, discard: true })
    .expect(400);
  await api.put(url).set(headers).send(save).expect(500);
  expect(await readFile(file, 'utf8')).toBe('{');
  const discard = await api
    .delete(url)
    .set(headers)
    .send({ discard: true })
    .expect(200);
  const revision: number = discard.body.revision;
  expect(Number.isSafeInteger(revision)).toBe(true);
  expect(revision).toBeGreaterThan(1);
  expect(discard.body.document).toBeNull();
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(discard.body);
  await expect(stat(temp)).rejects.toMatchObject({ code: 'ENOENT' });
  await api.delete(url).set(headers).send({ discard: true }).expect(409);
  await api.get(url).set(headers).expect(200, discard.body);
  await api.put(url).set(headers).send(save).expect(409);
  const replacement = await api
    .put(url)
    .set(headers)
    .send({ ...save, expectedRevision: revision })
    .expect(200);
  expect(replacement.body.revision).toBe(revision + 1);
});

it.each([0, 1])(
  'advances a known revision on discard and rejects a stale tab after replacement (envelope revision %s)',
  async (envelopeRevision) => {
    const { api, file } = setup();
    const original = await api.put(url).set(headers).send(save).expect(200);
    await writeFile(
      file,
      JSON.stringify({
        revision: envelopeRevision,
        document: { ...original.body.document, title: '' },
      }),
    );
    await api.delete(url).set(headers).send({ discard: true }).expect(200, {
      revision: 2,
      document: null,
    });
    const replacement = await api
      .put(url)
      .set(headers)
      .send({
        expectedRevision: 2,
        document: { ...document, title: 'Replacement draft' },
      })
      .expect(200);
    expect(replacement.body.revision).toBe(3);
    await api
      .put(url)
      .set(headers)
      .send({ ...save, expectedRevision: 1 })
      .expect(409);
    await api.get(url).set(headers).expect(200, replacement.body);
  },
);

it('does not discard readable, deleted or future-schema drafts', async () => {
  const { api, file } = setup();
  await api.put(url).set(headers).send(save).expect(200);
  await api.delete(url).set(headers).send({ discard: true }).expect(409, {
    code: 'report_revision_conflict',
    error: 'Report revision changed',
    revision: 1,
  });
  expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({
    revision: 1,
  });
  await api
    .delete(url)
    .set(headers)
    .send({ expectedRevision: 1 })
    .expect(200, { revision: 2, document: null });
  await api.delete(url).set(headers).send({ discard: true }).expect(409, {
    code: 'report_revision_conflict',
    error: 'Report revision changed',
    revision: 2,
  });
  for (const future of [
    JSON.stringify({
      revision: 1,
      document: { ...document, revision: 1, schemaVersion: 2 },
    }),
    JSON.stringify({
      revision: 1,
      schemaVersion: 2,
      document: { ...document, revision: 1, schemaVersion: 2 },
    }),
    JSON.stringify({
      revision: 1,
      document: { ...document, revision: 2, schemaVersion: 2 },
    }),
  ]) {
    await writeFile(file, future);
    await api.delete(url).set(headers).send({ discard: true }).expect(500);
    expect(await readFile(file, 'utf8')).toBe(future);
  }
  const oversizedFuture = JSON.stringify({
    revision: 1,
    document: { ...document, revision: 1, schemaVersion: 2 },
  }).padEnd(REPORT_LIMITS.maxDraftBytes + 129, ' ');
  await writeFile(file, oversizedFuture);
  await api.get(url).set(headers).expect(500);
  await api.delete(url).set(headers).send({ discard: true }).expect(500);
  expect(await readFile(file, 'utf8')).toBe(oversizedFuture);
});

function pngChunk(name: string, data = Buffer.alloc(0)) {
  const result = Buffer.alloc(data.length + 12);
  result.writeUInt32BE(data.length);
  result.write(name, 4);
  data.copy(result, 8);
  result.writeUInt32BE(crc32(result.subarray(4, -4)), result.length - 4);
  return result;
}

function pngOfLength(bytes?: number) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1);
  header.writeUInt32BE(1, 4);
  header[8] = 8;
  header[9] = 2;
  const parts = [
    Buffer.from('89504e470d0a1a0a', 'hex'),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(Buffer.alloc(4))),
    pngChunk('IEND'),
  ];
  if (bytes) {
    parts.splice(
      2,
      0,
      pngChunk('paDd', Buffer.alloc(bytes - Buffer.concat(parts).length - 12)),
    );
  }
  return Buffer.concat(parts);
}

it('recovers a legacy draft whose probe exceeds the 5 MiB limit', async () => {
  const { api, file } = setup();
  const basePng = pngOfLength();
  const baseQ = Math.ceil((basePng.length + 12) / 3);
  const buildDocument = (q: number, extras: number[]) => {
    const dataUri = `data:image/png;base64,${pngOfLength(3 * q).toString('base64')}`;
    return {
      schemaVersion: 1,
      id: 'doc',
      revision: 7,
      title: 'x',
      description: '',
      createdAt: time,
      updatedAt: time,
      blocks: Array.from({ length: 8 }, (_, index) => ({
        id: String.fromCharCode(97 + index),
        title: 'x',
        type: 'chart',
        alt: '',
        image: { kind: 'png-data-uri', dataUri },
        scope: {
          sourceType: 'x',
          selection: 'x',
          capturedAt: time,
          actualRows: 1,
          actualColumns: 1,
          availableRows: extras[index] ?? 1,
          availableColumns: 1,
          sampled: false,
          truncated: false,
        },
      })),
    };
  };
  const baseLength = Buffer.byteLength(
    JSON.stringify(buildDocument(baseQ, [])),
  );
  const q = baseQ + Math.floor((REPORT_LIMITS.maxDraftBytes - baseLength) / 32);
  expect(3 * q).toBeLessThanOrEqual(REPORT_LIMITS.maxChartBytes);
  const extras = Array.from({ length: 8 }, () => 1);
  let remainder =
    REPORT_LIMITS.maxDraftBytes -
    Buffer.byteLength(JSON.stringify(buildDocument(q, extras)));
  for (let index = 0; remainder > 0; index++) {
    const digits = Math.min(remainder, 15);
    extras[index] = 10 ** digits;
    remainder -= digits;
  }
  const document = buildDocument(q, extras);
  const raw = JSON.stringify({ revision: 7, document });
  expect(Buffer.byteLength(JSON.stringify(document))).toBe(
    REPORT_LIMITS.maxDraftBytes,
  );
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, raw);
  await api.get(url).set(headers).expect(422, {
    code: 'report_replacement_required',
    error: 'Saved report requires replacement',
    revision: 7,
  });
  await api
    .delete(url)
    .set(headers)
    .send({ expectedRevision: 7 })
    .expect(200, { revision: 8, document: null });
});

it('cleans orphan temp files during saves, deletes and discard', async () => {
  const { api, file } = setup();
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.0123456789ab.tmp`;
  const discardedTemp = `${file}.abcdef012345.tmp`;
  await writeFile(temp, 'partial save');
  await api.put(url).set(headers).send(save).expect(200);
  await expect(stat(temp)).rejects.toMatchObject({ code: 'ENOENT' });
  await writeFile(temp, 'partial delete');
  await api
    .delete(url)
    .set(headers)
    .send({ expectedRevision: 1 })
    .expect(200, { revision: 2, document: null });
  await expect(stat(temp)).rejects.toMatchObject({ code: 'ENOENT' });
  await writeFile(discardedTemp, 'partial discard');
  await api.delete(url).set(headers).send({ discard: true }).expect(409);
  await expect(stat(discardedTemp)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({
    revision: 2,
    document: null,
  });
});

it('resolves a legacy uppercase transcript spelling for draft access', async () => {
  const { api, project } = setup({ live: false });
  const stored = id.toUpperCase();
  const transcript = path.join(project, 'chats', `${stored}.jsonl`);
  await mkdir(path.dirname(transcript), { recursive: true });
  await writeFile(
    transcript,
    JSON.stringify({
      uuid: 'row',
      sessionId: stored,
      cwd: WS_DIFFERENT,
      timestamp: time,
      type: 'user',
      message: { role: 'user', parts: [{ text: 'hello' }] },
    }) + '\n',
  );
  await api.get(url).set(headers).expect(200, {
    revision: 0,
    document: null,
  });
  await api.put(url).set(headers).send(save).expect(200);
});

it('returns session_conflict when active and archived transcripts both exist', async () => {
  const { api, project } = setup({ live: false });
  const active = path.join(project, 'chats', `${id}.jsonl`);
  const archived = path.join(project, 'chats', 'archive', `${id}.jsonl`);
  const row =
    JSON.stringify({
      uuid: 'row',
      sessionId: id,
      cwd: WS_DIFFERENT,
      timestamp: time,
      type: 'user',
      message: { role: 'user', parts: [{ text: 'hello' }] },
    }) + '\n';
  await mkdir(path.dirname(archived), { recursive: true });
  await writeFile(active, row);
  await writeFile(archived, row);
  const response = await api.get(url).set(headers).expect(409);
  expect(response.body.code).toBe('session_conflict');
});

it.each([
  {
    title: '\u200b',
    blocks: ['x', '\u200b'].map((id) => ({ ...document.blocks[0], id })),
  },
  { blocks: [chart] },
  {
    blocks: [
      {
        id: 'table',
        title: 'Table',
        type: 'table',
        scope,
        columns: [{ key: 'internal-only', label: ' ' }],
        rows: [[1]],
      },
    ],
  },
])(
  'exposes only the revision for legacy text %# and requires explicit CAS',
  async (fields) => {
    const { api, file } = setup();
    const legacy = { ...document, ...fields, revision: 7 };
    await api
      .put(url)
      .set(headers)
      .send({ ...save, document: legacy })
      .expect(400);
    const raw = JSON.stringify({ revision: 7, document: legacy });
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, raw);
    const error = {
      code: 'report_replacement_required',
      error: 'Saved report requires replacement',
      revision: 7,
    };
    const match = { expectedRevision: 7 };
    await api.get(url).set(headers).expect(422, error);
    await api
      .post(url + '/preview')
      .set(headers)
      .send(match)
      .expect(422, error);
    await api.put(url).set(headers).send(save).expect(409);
    await api
      .delete(url)
      .set(headers)
      .send({ expectedRevision: 6 })
      .expect(409);
    await api
      .put(url)
      .set(headers)
      .send({ ...match, document: legacy })
      .expect(400);
    expect(await readFile(file, 'utf8')).toBe(raw);
    await api
      .put(url)
      .set(headers)
      .send({ ...match, document })
      .expect(200, { revision: 8, document: { ...document, revision: 8 } });
    await writeFile(file, raw);
    await api
      .delete(url)
      .set(headers)
      .send(match)
      .expect(200, { revision: 8, document: null });
  },
);

it('does not recover corruption hidden behind legacy text', async () => {
  const { api, file } = setup();
  await mkdir(path.dirname(file), { recursive: true });
  for (const fields of [
    { revision: 2 },
    { blocks: [...document.blocks, ...document.blocks] },
    { title: ' ' },
    { description: 'x'.repeat(4001) },
    { blocks: [{ ...chart, image: { ...chart.image, dataUri: 'bad' } }] },
    { schemaVersion: 2 },
    { extra: true },
  ]) {
    const raw = JSON.stringify({
      revision: 1,
      document: { ...document, revision: 1, title: '\u200b', ...fields },
    });
    await writeFile(file, raw);
    await api
      .delete(url)
      .set(headers)
      .send({ expectedRevision: 1 })
      .expect(500);
    expect(await readFile(file, 'utf8')).toBe(raw);
  }
});

it('fails closed on invalid inputs, capacity and corrupt storage', async () => {
  const { api, file } = setup();
  await api.put(url).set(headers).send({ document }).expect(400);
  await api
    .put(url)
    .set(headers)
    .send({ ...save, document: { ...document, html: 'extra' } })
    .expect(400);
  await api
    .put(url)
    .set(headers)
    .send({ ...save, document: { ...document, description: 'x'.repeat(4001) } })
    .expect(413);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, '{');
  await api.put(url).set(headers).send(save).expect(500);
  expect(await readFile(file, 'utf8')).toBe('{');
});
