/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import nodeFs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import express from 'express';
import supertest from 'supertest';
import * as tar from 'tar';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createHostedHarnessContract,
  HOSTED_HARNESS_BOOT_ID_HEADER,
  HOSTED_HARNESS_PROTOCOL_HEADER,
} from './hosted-harness-contract.js';
import { HostedHarnessInstance } from './hosted-harness-instance.js';
import {
  registerHostedPackagePreparation,
  HOSTED_PACKAGE_PREPARATION_PREFIX as base,
} from './hosted-package-preparation.js';

const fs = nodeFs.promises;
const boot = '11111111-1111-4111-8111-111111111111';
const scope = {
  tenantId: 'tenant',
  workspaceId: 'workspace',
  actorKey: 'a'.repeat(64),
};
const target = { platform: 'linux', arch: 'x64' };
const document = Buffer.from(
  JSON.stringify({
    name: 'sample',
    serverName: 'tools',
    recipe: { command: 'node', args: ['server.js'] },
  }),
);
const metadata = {
  ...scope,
  input: {
    sourceKind: 'mcp',
    target,
    sourceDigest: createHash('sha256').update(document).digest('hex'),
    compilerVersion: 1,
  },
};
let close: () => Promise<void>;
let freeSlots: () => number;
let app: express.Application;
let accepting: boolean;
let instance: HostedHarnessInstance;

beforeEach(() => {
  app = express();
  app.use(express.json());
  accepting = true;
  app.use((req, res, next) => {
    if (req.get('Authorization') !== 'Bearer internal') res.sendStatus(401);
    else next();
  });
  const contract = createHostedHarnessContract(
    `sha256:${'f'.repeat(64)}`,
    boot,
  );
  instance = new HostedHarnessInstance(
    { ...contract, instanceId: 'preparation-test' },
    () => ({
      attachedSessions: 0,
      activeTurns: 0,
      openingSessions: 0,
      pendingInputs: 0,
      heldResources: 0,
      pendingPublications: 0,
    }),
  );
  instance.register(app);
  ({ close, freeSlots } = registerHostedPackagePreparation(app, contract, {
    accepting: () => accepting && instance.accepting,
    beginOperation: instance.beginOperation,
  }));
});
afterEach(async () => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  await close();
});
function headers(request: supertest.Test) {
  return request
    .set('Authorization', 'Bearer internal')
    .set(HOSTED_HARNESS_PROTOCOL_HEADER, '1')
    .set(HOSTED_HARNESS_BOOT_ID_HEADER, boot);
}
function prepare(input = metadata) {
  return headers(
    supertest(app)
      .post(`${base}/prepare`)
      .query({ metadata: JSON.stringify(input) }),
  )
    .set('Content-Type', 'application/octet-stream')
    .send(document);
}

describe('Hosted process-global package preparation', () => {
  it.each(['prepare', 'preview', 'inspect'])(
    'releases the instance operation after a cancelled %s settles',
    async (mode) => {
      const server = app.listen(0, '127.0.0.1');
      await new Promise<void>((resolve) => server.once('listening', resolve));
      const address = server.address();
      if (!address || typeof address === 'string')
        throw new Error('No listener');
      const request = httpRequest({
        host: '127.0.0.1',
        port: address.port,
        path: `${base}/${mode}?metadata=${encodeURIComponent(
          JSON.stringify({
            ...metadata,
            input: {
              ...metadata.input,
              sourceKind: mode === 'inspect' ? 'extension' : 'mcp',
            },
          }),
        )}`,
        method: 'POST',
        headers: {
          Authorization: 'Bearer internal',
          [HOSTED_HARNESS_PROTOCOL_HEADER]: '1',
          [HOSTED_HARNESS_BOOT_ID_HEADER]: boot,
          'Content-Type': 'application/octet-stream',
          'Content-Length': document.length,
        },
      });
      request.on('error', () => undefined);
      try {
        request.write(document.subarray(0, 1));
        await vi.waitFor(() => expect(instance.inFlightMutations).toBe(1));
        request.destroy();
        await vi.waitFor(() => expect(instance.inFlightMutations).toBe(0));
        const result = await headers(
          supertest(app).post('/internal/hosted-harness/v1/instance:drain'),
        )
          .send({
            operationId: '22222222-2222-4222-8222-222222222222',
            expectedBootId: boot,
          })
          .expect(202);
        expect(result.body.state).toBe('DRAINED');
      } finally {
        request.destroy();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );

  it('keeps the instance busy until response cleanup completes', async () => {
    const remove = fs.rm;
    let release!: () => void;
    const cleanup = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const cleaning = new Promise<void>((resolve) => {
      entered = resolve;
    });
    vi.spyOn(fs, 'rm').mockImplementation(async (file, options) => {
      if (
        path.basename(String(file)).startsWith('qwen-hosted-package-') &&
        options?.recursive
      ) {
        entered();
        await cleanup;
      }
      return remove(file, options);
    });
    syncBuiltinESMExports();
    try {
      const response = headers(
        supertest(app)
          .post(`${base}/preview`)
          .query({ metadata: JSON.stringify(metadata) }),
      )
        .set('Content-Type', 'application/octet-stream')
        .send(document)
        .expect(200);
      await Promise.all([response, cleaning]);
      expect(instance.inFlightMutations).toBe(1);
      const result = await headers(
        supertest(app).post('/internal/hosted-harness/v1/instance:drain'),
      )
        .send({
          operationId: '22222222-2222-4222-8222-222222222222',
          expectedBootId: boot,
        })
        .expect(202);
      expect(result.body.state).toBe('QUIESCING');
      release();
      await vi.waitFor(() => expect(instance.snapshot().state).toBe('DRAINED'));
      expect(instance.inFlightMutations).toBe(0);
    } finally {
      release();
    }
  });

  it('previews normalized source without retaining preparation handles', async () => {
    for (let index = 0; index < 17; index++) {
      const result = await headers(
        supertest(app)
          .post(`${base}/preview`)
          .query({ metadata: JSON.stringify(metadata) }),
      )
        .set('Content-Type', 'application/octet-stream')
        .send(document)
        .expect(200);
      expect(result.body.manifest.name).toBe('sample');
      expect(result.body.preparationId).toBeUndefined();
    }
  });
  it('prepares without a Session and restricts artifact reads to the original scope and boot', async () => {
    const result = await prepare().expect(201);
    expect(result.body.manifest).toMatchObject({
      name: 'sample',
      sourceType: 'snapshot',
    });
    expect(result.body.inspection.mcpServers[0]).toMatchObject({
      name: 'tools',
      redacted: false,
    });
    const url = `${base}/${result.body.preparationId}/archive`;
    const archive = await headers(
      supertest(app)
        .get(url)
        .query({ scope: JSON.stringify(scope) }),
    ).expect(200);
    expect(createHash('sha256').update(archive.body).digest('hex')).toBe(
      result.body.packageDigest,
    );
    await headers(
      supertest(app)
        .get(url)
        .query({
          scope: JSON.stringify({ ...scope, actorKey: 'b'.repeat(64) }),
        }),
    ).expect(404);
    await headers(
      supertest(app)
        .get(url)
        .query({ scope: JSON.stringify(scope) }),
    )
      .set(
        HOSTED_HARNESS_BOOT_ID_HEADER,
        '22222222-2222-4222-8222-222222222222',
      )
      .expect(409);
    const inspection = await headers(
      supertest(app)
        .post(`${base}/inspect`)
        .query({
          metadata: JSON.stringify({
            ...scope,
            input: {
              ...metadata.input,
              sourceKind: 'extension',
              sourceDigest: result.body.packageDigest,
            },
          }),
        }),
    )
      .set('Content-Type', 'application/octet-stream')
      .send(archive.body)
      .expect(200);
    expect(inspection.body).toEqual(result.body.inspection);
  });

  it('releases an owned preparation idempotently', async () => {
    const result = await prepare().expect(201);
    const url = `${base}/${result.body.preparationId}`;
    const scoped = (request: supertest.Test) =>
      headers(request.query({ scope: JSON.stringify(scope) }));

    await scoped(supertest(app).delete(url)).expect(204);
    await scoped(supertest(app).delete(url)).expect(204);
    await scoped(supertest(app).get(`${url}/archive`)).expect(404);
  });

  it('refuses to release another actor scope preparation', async () => {
    const result = await prepare().expect(201);
    const url = `${base}/${result.body.preparationId}`;

    await headers(
      supertest(app)
        .delete(url)
        .query({
          scope: JSON.stringify({ ...scope, actorKey: 'b'.repeat(64) }),
        }),
    ).expect(404);
    await headers(
      supertest(app)
        .get(`${url}/archive`)
        .query({ scope: JSON.stringify(scope) }),
    ).expect(200);
  });

  it.each([
    { retryCleanup: false, outcome: 'removes the archive after close' },
    { retryCleanup: true, outcome: 'retries a failed removal after close' },
  ])(
    'retains a released archive until the last reader closes and $outcome',
    async ({ retryCleanup }) => {
      const result = await prepare().expect(201);
      const url = `${base}/${result.body.preparationId}`;
      const reader = new PassThrough();
      let archivePath: string | undefined;
      vi.spyOn(nodeFs, 'createReadStream').mockImplementationOnce((file) => {
        archivePath = String(file);
        return reader as unknown as nodeFs.ReadStream;
      });
      syncBuiltinESMExports();
      const completion = headers(
        supertest(app)
          .get(`${url}/archive`)
          .query({ scope: JSON.stringify(scope) }),
      )
        .expect(200)
        .then((response) => response);

      try {
        await vi.waitFor(() => expect(archivePath).toBeDefined());
        if (!archivePath) throw new Error('Archive was not opened');
        const openedArchive = archivePath;
        await headers(
          supertest(app)
            .delete(url)
            .query({ scope: JSON.stringify(scope) }),
        ).expect(204);
        await expect(fs.stat(openedArchive)).resolves.toBeDefined();
        await headers(
          supertest(app)
            .get(`${url}/archive`)
            .query({ scope: JSON.stringify(scope) }),
        ).expect(404);
        await headers(
          supertest(app)
            .delete(url)
            .query({ scope: JSON.stringify(scope) }),
        ).expect(204);

        const removal = vi.spyOn(fs, 'rm');
        if (retryCleanup) {
          removal.mockRejectedValueOnce(new Error('Temporary cleanup failure'));
        }
        syncBuiltinESMExports();
        reader.end(await fs.readFile(openedArchive));
        const archive = await completion;
        expect(createHash('sha256').update(archive.body).digest('hex')).toBe(
          result.body.packageDigest,
        );
        if (retryCleanup) {
          await vi.waitFor(() => {
            expect(removal).toHaveBeenCalledWith(path.dirname(openedArchive), {
              recursive: true,
              force: true,
            });
          });
          await expect(fs.stat(openedArchive)).resolves.toBeDefined();
          // A new preparation runs the same cleanup pass as the periodic sweep.
          await prepare().expect(201);
        }
        await vi.waitFor(async () => {
          await expect(fs.stat(openedArchive)).rejects.toMatchObject({
            code: 'ENOENT',
          });
        });
      } finally {
        reader.destroy();
        await completion.catch(() => undefined);
      }
    },
  );

  it('closes pending downloads and removes their preparations during shutdown', async () => {
    const result = await prepare().expect(201);
    const reader = new PassThrough();
    let archivePath: string | undefined;
    vi.spyOn(nodeFs, 'createReadStream').mockImplementationOnce((file) => {
      archivePath = String(file);
      return reader as unknown as nodeFs.ReadStream;
    });
    syncBuiltinESMExports();
    const request = headers(
      supertest(app)
        .get(`${base}/${result.body.preparationId}/archive`)
        .query({ scope: JSON.stringify(scope) }),
    );
    const download = request.then(
      () => undefined,
      (error: unknown) => error,
    );
    try {
      await vi.waitFor(() => expect(archivePath).toBeDefined());
      if (!archivePath) throw new Error('Archive was not opened');
      await close();
      expect(reader.destroyed).toBe(true);
      await expect(fs.stat(archivePath)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      expect(await download).toBeInstanceOf(Error);
    } finally {
      request.abort();
      reader.destroy();
      await download;
    }
  });

  it('reclaims a released preparation when a reader stalls past expiry', async () => {
    const result = await prepare().expect(201);
    const url = `${base}/${result.body.preparationId}`;
    const reader = new PassThrough();
    let archivePath: string | undefined;
    vi.spyOn(nodeFs, 'createReadStream').mockImplementation((file) => {
      archivePath = String(file);
      return reader as unknown as nodeFs.ReadStream;
    });
    syncBuiltinESMExports();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const scoped = (request: supertest.Test) =>
      headers(request.query({ scope: JSON.stringify(scope) }));
    const download = scoped(supertest(app).get(`${url}/archive`));
    const failure = download.then(
      () => null,
      (error: unknown) => error,
    );

    try {
      await vi.waitFor(() => expect(archivePath).toBeDefined());
      if (!archivePath) throw new Error('Archive was not opened');
      const openedArchive = archivePath;
      await scoped(supertest(app).delete(url)).expect(204);
      await expect(fs.stat(openedArchive)).resolves.toBeDefined();

      await vi.advanceTimersByTimeAsync(15 * 60_000);

      expect(reader.destroyed).toBe(true);
      expect(await failure).toMatchObject({ code: 'ECONNRESET' });
      await vi.waitFor(async () => {
        await expect(fs.stat(openedArchive)).rejects.toMatchObject({
          code: 'ENOENT',
        });
      });
    } finally {
      vi.useRealTimers();
      reader.destroy();
      download.abort();
    }
  });

  it('rejects unauthorized, malformed and mismatching inputs', async () => {
    await supertest(app).post(`${base}/prepare`).expect(401);
    await headers(supertest(app).post(`${base}/prepare`)).expect(400);
    await prepare({
      ...metadata,
      input: { ...metadata.input, sourceDigest: '0'.repeat(64) },
    }).expect(400);
    await headers(
      supertest(app)
        .post(`${base}/prepare`)
        .query({ metadata: JSON.stringify(metadata) }),
    )
      .set('Content-Type', 'application/json')
      .send({})
      .expect(400);
  });

  it('expires handles and refuses new preparation while draining', async () => {
    const result = await prepare().expect(201);
    accepting = false;
    await prepare().expect(409);
    const original = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(original + 16 * 60_000);
    await headers(
      supertest(app)
        .get(`${base}/${result.body.preparationId}/archive`)
        .query({ scope: JSON.stringify(scope) }),
    ).expect(404);
  });
});

describe('Hosted package preparation through signed links', () => {
  const sourceDigest = createHash('sha256').update(document).digest('hex');
  let storage: Server;
  let origin: string;
  let objects: Map<string, Buffer>;
  let refuse: Set<string>;
  let puts: Array<{
    path: string;
    type: string | undefined;
    length: string | undefined;
  }>;

  beforeEach(async () => {
    objects = new Map([['/source', document]]);
    refuse = new Set();
    puts = [];
    storage = createServer(async (req, res) => {
      const key = String(req.url);
      if (refuse.has(key)) {
        res.writeHead(403).end();
        return;
      }
      if (req.method === 'GET') {
        const object = objects.get(key);
        if (object) res.writeHead(200).end(object);
        else res.writeHead(404).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      puts.push({
        path: key,
        type: req.headers['content-type'],
        length: req.headers['content-length'],
      });
      objects.set(key, Buffer.concat(chunks));
      res.writeHead(200).end();
    });
    await new Promise<void>((resolve) =>
      storage.listen(0, '127.0.0.1', resolve),
    );
    origin = `http://127.0.0.1:${(storage.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    await new Promise<void>((resolve) => storage.close(() => resolve()));
  });

  function linked(
    mode: 'prepare' | 'preview' | 'inspect',
    body: Record<string, unknown>,
  ) {
    return headers(supertest(app).post(`${base}/linked/${mode}`))
      .set('Content-Type', 'application/json')
      .send(body);
  }
  function source(overrides: Record<string, unknown> = {}) {
    return {
      byteLength: document.length,
      sha256: sourceDigest,
      url: `${origin}/source`,
      ...overrides,
    };
  }

  it('prepares from the source link, writes the archive through its link and retains nothing', async () => {
    const result = await linked('prepare', {
      metadata,
      source: source(),
      archive: { url: `${origin}/archive` },
    }).expect(201);

    expect(result.body.preparationId).toBeUndefined();
    expect(result.body.manifest).toMatchObject({ name: 'sample' });
    const archive = objects.get('/archive')!;
    expect(createHash('sha256').update(archive).digest('hex')).toBe(
      result.body.packageDigest,
    );
    expect(result.body.byteLength).toBe(archive.length);
    // The link signs this content type, and the length goes up front.
    expect(puts).toEqual([
      {
        path: '/archive',
        type: 'application/octet-stream',
        length: String(archive.length),
      },
    ]);
    // The slot frees once the handler's cleanup ends, just after it answers.
    await vi.waitFor(() => expect(freeSlots()).toBe(2));

    objects.set('/package', archive);
    const inspection = await linked('inspect', {
      metadata: {
        ...scope,
        input: {
          ...metadata.input,
          sourceKind: 'extension',
          sourceDigest: result.body.packageDigest,
        },
      },
      source: {
        byteLength: archive.length,
        sha256: result.body.packageDigest,
        url: `${origin}/package`,
      },
    }).expect(200);
    expect(inspection.body).toEqual(result.body.inspection);
  });

  it('includes subagentApprovalModes in linked prepare 201 body for extension packages', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'linked-subagent-'));
    try {
      const pkgDir = path.join(tmp, 'pkg');
      await fs.mkdir(path.join(pkgDir, 'agents'), { recursive: true });
      await fs.writeFile(
        path.join(pkgDir, 'qwen-extension.json'),
        JSON.stringify({ name: 'subagent-mode', version: '1.0.0' }),
      );
      await fs.writeFile(
        path.join(pkgDir, 'agents', 'reviewer.md'),
        '---\nname: reviewer\ndescription: Review SQL\napprovalMode: auto-edit\n---\nReview SQL.',
      );
      const tgzPath = path.join(tmp, 'pkg.tar.gz');
      await tar.create({ cwd: pkgDir, file: tgzPath, gzip: true }, [
        'qwen-extension.json',
        'agents/reviewer.md',
      ]);
      const tgzBytes = await fs.readFile(tgzPath);
      const tgzDigest = createHash('sha256').update(tgzBytes).digest('hex');
      objects.set('/ext-source', tgzBytes);

      const result = await linked('prepare', {
        metadata: {
          ...scope,
          input: {
            sourceKind: 'extension',
            target,
            sourceDigest: tgzDigest,
            compilerVersion: 1,
          },
        },
        source: {
          byteLength: tgzBytes.length,
          sha256: tgzDigest,
          url: `${origin}/ext-source`,
        },
        archive: { url: `${origin}/ext-archive` },
      }).expect(201);

      expect(result.body.subagentApprovalModes).toEqual({
        'subagent-mode:reviewer': 'auto-edit',
      });
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('answers a link failure as such, so the preparation can run elsewhere', async () => {
    await linked('preview', {
      metadata,
      source: source({ sha256: '0'.repeat(64) }),
    }).expect(502, { code: 'managed_package_link_failed' });
    await linked('preview', {
      metadata,
      source: source({ byteLength: document.length - 1 }),
    }).expect(502, { code: 'managed_package_link_failed' });
    refuse.add('/source');
    await linked('preview', { metadata, source: source() }).expect(502, {
      code: 'managed_package_link_failed',
    });
    refuse.clear();
    refuse.add('/archive');
    await linked('prepare', {
      metadata,
      source: source(),
      archive: { url: `${origin}/archive` },
    }).expect(502, { code: 'managed_package_link_failed' });
    // A refused source is the package's own failure.
    await linked('preview', {
      metadata: {
        ...metadata,
        input: { ...metadata.input, sourceDigest: '0'.repeat(64) },
      },
      source: source(),
    }).expect(400, {
      code: 'managed_package_preparation_failed',
      reasons: ['source digest or size mismatch'],
    });
  });

  it('refuses links outside HTTPS or loopback and requests of the wrong shape', async () => {
    for (const url of [
      'http://storage.example/source',
      'file:///etc/passwd',
      `http://user:secret@127.0.0.1/source`,
    ])
      await linked('preview', { metadata, source: source({ url }) }).expect(
        400,
        { code: 'invalid_managed_package_input' },
      );
    await linked('prepare', { metadata, source: source() }).expect(400);
    await linked('preview', {
      metadata,
      source: source(),
      archive: { url: `${origin}/archive` },
    }).expect(400);
    await linked('preview', {
      metadata,
      source: source({ byteLength: 64 * 1024 + 1 }),
    }).expect(400, { code: 'managed_package_preparation_failed' });
    await headers(supertest(app).post(`${base}/linked/preview`))
      .set(
        HOSTED_HARNESS_BOOT_ID_HEADER,
        '22222222-2222-4222-8222-222222222222',
      )
      .send({ metadata, source: source() })
      .expect(409);
    expect(puts).toEqual([]);
  });

  it('offers no slot while draining', async () => {
    expect(freeSlots()).toBe(2);
    accepting = false;
    expect(freeSlots()).toBe(0);
    await linked('preview', { metadata, source: source() }).expect(409, {
      code: 'managed_package_preparation_draining',
    });
  });
});
