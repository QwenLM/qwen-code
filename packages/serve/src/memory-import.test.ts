/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { MemoryImportService } from './support/memory-import/service.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from './workspace-registry.js';
import { mountMemoryImportRoutes } from './memory-import.js';
import { resetServeHost, setServeHost } from './host.js';
import { mountLazyRoutes } from './server/lazy-route.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { getAutoMemoryRoot } from '@qwen-code/qwen-code-core/memory/paths.js';
import { previewSource } from './support/memory-import/source.js';
const source = {
  version: 1,
  source: 'codex',
  files: [
    {
      path: 'MEMORY.md',
      content:
        '# Remote client source\ncwd: /client-only/project\nValidate rollback paths.',
    },
  ],
};
const document =
  '---\nname: Rollback checks\ndescription: Validate rollback paths\ntype: project\ncategory: testing_standard\nkeywords: [schema rollback, migration tests]\nusage_scenarios: [Reviewing schema changes]\n---\nValidate rollback paths.\n';
let root: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'import-http-'));
  for (const key of [
    'QWEN_CODE_MEMORY_BASE_DIR',
    'QWEN_CODE_MEMORY_LOCAL',
    'QWEN_CODE_MEMORY_PROJECT_SCOPE',
  ])
    vi.stubEnv(key, undefined);
});
afterEach(async () => {
  resetServeHost();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});
async function setup(nested = false) {
  if (nested) {
    await fs.mkdir(path.join(root, 'repository'));
    await fs.mkdir(path.join(root, 'repository', '.git'));
  }
  const create = async (id: string, primary: boolean) => {
    const cwd =
      nested && !primary
        ? path.join(root, 'repository', id)
        : path.join(root, id);
    await fs.mkdir(cwd);
    const invoke = vi.fn(
      async (_method: string, input: { sources: Array<{ id: string }> }) => ({
        items: input.sources.map(({ id }) => ({
          id,
          decision: 'new',
          reason: 'durable',
          documents: [document],
        })),
      }),
    );
    return {
      workspaceId: id,
      workspaceCwd: cwd,
      sessionRuntimeBaseDir: path.join(root, `${id}-runtime`),
      primary,
      trusted: true,
      env: {
        mode: 'parent-process',
        overlayKeys: [],
        effectiveEnv: {},
      },
      bridge: {
        invokeWorkspaceCommand: invoke,
        isWorkspaceMemoryRememberAvailable: vi.fn(async () => true),
      },
      routeFileSystemFactory: {},
      generationGuard: createWorkspaceGenerationGuard(),
    } as unknown as WorkspaceRuntime;
  };
  const primary = await create('primary', true);
  const secondary = await create('secondary', false);
  const registry = createWorkspaceRegistry([primary]);
  registry.add(secondary);
  const app = express();
  app.use(express.json());
  mountMemoryImportRoutes(app, {
    workspaceRegistry: registry,
    mutate: () => (req, res, next) => {
      if (req.header('x-confirm') !== 'yes') {
        res.status(403).json({ error: 'mutation authorization required' });
        return;
      }
      next();
    },
  });
  return { app, primary, secondary, registry };
}
const selection = () => [
  { id: previewSource(source).sections[0].id, scope: 'project' },
];
async function terminal(app: express.Application, base: string, id: string) {
  let value: Record<string, unknown> | undefined;
  await vi.waitFor(
    async () => {
      const response = await request(app).get(`${base}/batches/${id}`);
      expect(response.status).toBe(200);
      value = response.body;
      expect(['completed', 'partial', 'cancelled']).toContain(
        response.body.status,
      );
    },
    { timeout: 5000, interval: 20 },
  );
  return value!;
}
describe('selected-workspace memory import HTTP', () => {
  it('previews client contents with no local source access or model call', async () => {
    const h = await setup();
    const response = await request(h.app)
      .post('/workspaces/secondary/memory/import/preview')
      .set('x-confirm', 'yes')
      .send(source);
    expect(response.status).toBe(200);
    expect(response.body.kind).toBe('preview');
    expect(h.secondary.bridge.invokeWorkspaceCommand).not.toHaveBeenCalled();
    await expect(
      fs.stat(h.secondary.sessionRuntimeBaseDir),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('retries failed startup recovery and resumes a queued task', async () => {
    const h = await setup();
    const invoke = vi.mocked(h.secondary.bridge.invokeWorkspaceCommand);
    const originalModel = invoke.getMockImplementation()!;
    invoke.mockRejectedValueOnce(new Error('Synthetic model interruption'));
    const base = '/workspaces/secondary/memory/import';
    const submitted = await request(h.app)
      .post(`${base}/batches`)
      .set('x-confirm', 'yes')
      .send({ source, selection: selection(), idempotencyKey: 'restart' });
    expect((await terminal(h.app, base, submitted.body.id))['status']).toBe(
      'partial',
    );
    const owner = createHash('sha256')
      .update(path.resolve(h.secondary.workspaceCwd))
      .digest('hex');
    const taskPath = path.join(
      h.secondary.sessionRuntimeBaseDir,
      'memory-import',
      'batches',
      owner,
      submitted.body.id,
      'task.json',
    );
    const task = JSON.parse(await fs.readFile(taskPath, 'utf8'));
    task.status = 'queued';
    task.items[0].status = 'pending';
    await fs.writeFile(taskPath, JSON.stringify(task));
    invoke.mockImplementation(originalModel);
    invoke.mockClear();
    const originalRecover = MemoryImportService.prototype.recover;
    const attempted = new Set<MemoryImportService>();
    const recover = vi
      .spyOn(MemoryImportService.prototype, 'recover')
      .mockImplementation(async function (this: MemoryImportService) {
        if (!attempted.has(this)) {
          attempted.add(this);
          throw Object.assign(new Error('Synthetic root I/O failure'), {
            code: 'EIO',
          });
        }
        return originalRecover.call(this);
      });
    const app = express();
    app.use(express.json());
    mountMemoryImportRoutes(app, {
      workspaceRegistry: h.registry,
      mutate: () => (_req, _res, next) => next(),
    });
    await vi.waitFor(() => expect(recover).toHaveBeenCalledTimes(2));
    expect((await terminal(app, base, submitted.body.id))['status']).toBe(
      'completed',
    );
    expect(invoke).toHaveBeenCalledOnce();
    expect(recover).toHaveBeenCalledTimes(3);
    await request(app).get(`${base}/batches`);
    expect(recover).toHaveBeenCalledTimes(3);
    expect(h.primary.bridge.invokeWorkspaceCommand).not.toHaveBeenCalled();
  });
  it('reports recovery failure without returning stale status or affecting preview', async () => {
    const recover = vi
      .spyOn(MemoryImportService.prototype, 'recover')
      .mockRejectedValue(
        Object.assign(new Error('Synthetic recovery I/O failure'), {
          code: 'EIO',
        }),
      );
    const h = await setup();
    await vi.waitFor(() => expect(recover).toHaveBeenCalledTimes(2));
    const base = '/workspaces/secondary/memory/import';
    const preview = await request(h.app)
      .post(`${base}/preview`)
      .set('x-confirm', 'yes')
      .send(source);
    expect(preview.status).toBe(200);
    expect(recover).toHaveBeenCalledTimes(2);
    for (const suffix of ['/batches', `/batches/${'a'.repeat(64)}`]) {
      const response = await request(h.app).get(base + suffix);
      expect(response.status).toBe(503);
      expect(response.headers['retry-after']).toBe('1');
      expect(response.body.code).toBe('memory_import_recovery_unavailable');
      expect(response.body).not.toHaveProperty('status');
    }
    expect(recover).toHaveBeenCalledTimes(4);
    expect(h.secondary.bridge.invokeWorkspaceCommand).not.toHaveBeenCalled();
    await expect(
      fs.stat(h.secondary.sessionRuntimeBaseDir),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('shares an in-flight recovery and does not rescan after success', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const recover = vi
      .spyOn(MemoryImportService.prototype, 'recover')
      .mockReturnValue(gate);
    const h = await setup();
    const list = vi.spyOn(MemoryImportService.prototype, 'list');
    let completed = 0;
    const requests = [0, 1].map(() =>
      request(h.app)
        .get('/workspaces/secondary/memory/import/batches')
        .then((response) => {
          completed++;
          return response;
        }),
    );
    try {
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(completed).toBe(0);
      expect(list).not.toHaveBeenCalled();
      expect(recover).toHaveBeenCalledTimes(2);
    } finally {
      release();
    }
    expect(
      (await Promise.all(requests)).map((response) => response.status),
    ).toEqual([200, 200]);
    await request(h.app).get('/workspaces/secondary/memory/import/batches');
    expect(recover).toHaveBeenCalledTimes(2);
  });
  it('reports a closed generation as retryable runtime unavailability', async () => {
    const h = await setup();
    h.secondary.generationGuard!.close();
    const response = await request(h.app).get(
      '/workspaces/secondary/memory/import/batches',
    );
    expect(response.status).toBe(503);
    expect(response.headers['retry-after']).toBe('1');
    expect(response.body.code).toBe('workspace_runtime_unavailable');
    expect(h.secondary.bridge.invokeWorkspaceCommand).not.toHaveBeenCalled();
  });
  it('rejects direct HTTP requests after stop resolves', async () => {
    const h = await setup();
    const app = express();
    app.use(express.json());
    const stop = mountMemoryImportRoutes(app, {
      workspaceRegistry: h.registry,
      mutate: () => (_req, _res, next) => next(),
    });
    await stop();

    const response = await request(app)
      .post('/workspaces/secondary/memory/import/preview')
      .send(source);
    expect(response.status).toBe(503);
    expect(response.body.code).toBe('workspace_runtime_unavailable');
  });
  it('skips startup runtime enumeration when direct mounting is already stopped', async () => {
    const h = await setup();
    const list = vi.spyOn(h.registry, 'list');
    const stopped = new AbortController();
    stopped.abort();
    const app = express();
    const stop = mountMemoryImportRoutes(app, {
      workspaceRegistry: h.registry,
      mutate: () => (_req, _res, next) => next(),
      stopSignal: stopped.signal,
    });

    expect(list).not.toHaveBeenCalled();
    await stop();
  });
  it.each(['EIO', 'ENOENT'])(
    'reports collection storage %s as server failure',
    async (code) => {
      const h = await setup();
      vi.spyOn(MemoryImportService.prototype, 'list').mockRejectedValue(
        Object.assign(new Error('Private storage details'), { code }),
      );
      const response = await request(h.app).get(
        '/workspaces/secondary/memory/import/batches',
      );
      expect(response.status).toBe(500);
      expect(response.body.code).toBe('memory_import_failed');
      expect(JSON.stringify(response.body)).not.toContain(
        'Private storage details',
      );
    },
  );
  it('keeps client validation separate from an explicitly missing batch', async () => {
    const h = await setup();
    const base = '/workspaces/secondary/memory/import';
    for (const body of [
      { source: {}, selection: selection(), idempotencyKey: 'invalid-source' },
      { source, selection: [], idempotencyKey: 'invalid-selection' },
    ]) {
      const response = await request(h.app)
        .post(`${base}/batches`)
        .set('x-confirm', 'yes')
        .send(body);
      expect(response.status).toBe(400);
      expect(response.body.code).toBe('memory_import_rejected');
    }
    const missing = await request(h.app).get(
      `${base}/batches/${'a'.repeat(64)}`,
    );
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('memory_import_not_found');
    expect((await request(h.app).get(`${base}/batches/invalid`)).status).toBe(
      400,
    );
    expect(h.secondary.bridge.invokeWorkspaceCommand).not.toHaveBeenCalled();
  });
  it('refuses admission and retry while managed memory is unavailable', async () => {
    const h = await setup();
    const base = '/workspaces/secondary/memory/import';
    const submitted = await request(h.app)
      .post(`${base}/batches`)
      .set('x-confirm', 'yes')
      .send({ source, selection: selection(), idempotencyKey: 'available' });
    expect(submitted.status).toBe(202);
    expect((await terminal(h.app, base, submitted.body.id))['status']).toBe(
      'completed',
    );
    expect(h.secondary.bridge.invokeWorkspaceCommand).toHaveBeenCalledTimes(1);

    vi.mocked(
      h.secondary.bridge.isWorkspaceMemoryRememberAvailable,
    ).mockResolvedValue(false);
    const refused = await request(h.app)
      .post(`${base}/batches`)
      .set('x-confirm', 'yes')
      .send({ source, selection: selection(), idempotencyKey: 'refused' });
    expect(refused.status).toBe(400);
    expect(refused.body.code).toBe('memory_import_rejected');
    expect(refused.body.error).toContain('unavailable');
    const retried = await request(h.app)
      .post(`${base}/batches/${submitted.body.id}/retry`)
      .set('x-confirm', 'yes')
      .send({});
    expect(retried.status).toBe(400);
    expect(retried.body.code).toBe('memory_import_rejected');
    expect(h.secondary.bridge.invokeWorkspaceCommand).toHaveBeenCalledTimes(1);
  });
  it.each(['submit', 'retry'] as const)(
    'returns the durable %s receipt if the runtime drains after admission',
    async (method) => {
      const h = await setup();
      const base = '/workspaces/secondary/memory/import';
      const original = MemoryImportService.prototype[method];
      const owner = createHash('sha256')
        .update(path.resolve(h.secondary.workspaceCwd))
        .digest('hex');
      const batchRoot = path.join(
        h.secondary.sessionRuntimeBaseDir,
        'memory-import',
        'batches',
        owner,
      );
      let id: string | undefined;
      if (method === 'retry') {
        vi.mocked(
          h.secondary.bridge.invokeWorkspaceCommand,
        ).mockRejectedValueOnce(new Error('Synthetic model failure'));
        const seed = await request(h.app)
          .post(`${base}/batches`)
          .set('x-confirm', 'yes')
          .send({
            source,
            selection: selection(),
            idempotencyKey: 'durable-receipt',
          });
        id = seed.body.id;
        expect((await terminal(h.app, base, id!))['status']).toBe('partial');
      }
      let admitted!: Awaited<ReturnType<MemoryImportService['submit']>>;
      let settle!: () => Promise<unknown>;
      vi.spyOn(MemoryImportService.prototype, method).mockImplementation(
        async function (
          this: MemoryImportService,
          ...args:
            | Parameters<MemoryImportService['submit']>
            | Parameters<MemoryImportService['retry']>
        ) {
          const task =
            method === 'submit'
              ? await (original as MemoryImportService['submit']).apply(
                  this,
                  args as Parameters<MemoryImportService['submit']>,
                )
              : await (original as MemoryImportService['retry']).apply(
                  this,
                  args as Parameters<MemoryImportService['retry']>,
                );
          admitted = task;
          settle = this.idle.bind(this, task.id);
          h.registry.beginDrain(h.secondary);
          return task;
        },
      );
      const response = await request(h.app)
        .post(id ? `${base}/batches/${id}/retry` : `${base}/batches`)
        .set('x-confirm', 'yes')
        .send(
          id
            ? {}
            : {
                source,
                selection: selection(),
                idempotencyKey: 'durable-receipt',
              },
        );
      expect(response.status).toBe(202);
      expect(response.body.id).toBe(admitted.id);
      await expect(settle()).rejects.toThrow(
        'Workspace memory import is unavailable.',
      );
      const saved = JSON.parse(
        await fs.readFile(
          path.join(batchRoot, admitted.id, 'task.json'),
          'utf8',
        ),
      );
      expect(saved.id).toBe(admitted.id);
      expect(
        saved.items.some((item: { status: string }) => item.status === 'added'),
      ).toBe(false);
      expect(h.primary.bridge.invokeWorkspaceCommand).not.toHaveBeenCalled();
    },
  );
  it.each(['close', 'untrust'] as const)(
    'does not return retained source after runtime %s',
    async (change) => {
      const h = await setup();
      const base = '/workspaces/secondary/memory/import';
      const submitted = await request(h.app)
        .post(`${base}/batches`)
        .set('x-confirm', 'yes')
        .send({
          source,
          selection: selection(),
          idempotencyKey: 'protected-source',
        });
      await terminal(h.app, base, submitted.body.id);
      const original = MemoryImportService.prototype.source;
      vi.spyOn(MemoryImportService.prototype, 'source').mockImplementation(
        async function (this: MemoryImportService, ...args) {
          const retained = await original.apply(this, args);
          if (change === 'close') h.secondary.generationGuard!.close();
          else Object.assign(h.secondary, { trusted: false });
          return retained;
        },
      );
      const response = await request(h.app).get(
        `${base}/batches/${submitted.body.id}/sources/${selection()[0].id}`,
      );
      expect(response.status).toBe(503);
      expect(response.body).not.toHaveProperty('content');
      expect(JSON.stringify(response.body)).not.toContain(
        'Validate rollback paths',
      );
    },
  );
  it('uses secondary model/storage and exposes only selected retained sources', async () => {
    const h = await setup();
    const base = '/workspaces/secondary/memory/import';
    const response = await request(h.app)
      .post(`${base}/batches`)
      .set('x-confirm', 'yes')
      .send({ source, selection: selection(), idempotencyKey: 'client-batch' });
    expect(response.status).toBe(202);
    const result = await terminal(h.app, base, response.body.id);
    expect(result['status']).toBe('completed');
    expect(h.secondary.bridge.invokeWorkspaceCommand).toHaveBeenCalledOnce();
    expect(h.primary.bridge.invokeWorkspaceCommand).not.toHaveBeenCalled();
    await expect(
      fs.stat(h.primary.sessionRuntimeBaseDir),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    const retained = await request(h.app).get(
      `${base}/batches/${response.body.id}/sources/${selection()[0].id}`,
    );
    expect(retained.body.content).toContain('rollback');
    expect(
      (
        await request(h.app).get(
          `/workspaces/primary/memory/import/batches/${response.body.id}`,
        )
      ).status,
    ).toBe(404);
  });
  it('reads the selected workspace without reading its parent repository memory', async () => {
    const h = await setup(true);
    vi.stubEnv('QWEN_CODE_MEMORY_PROJECT_SCOPE', 'git-root');
    await Storage.runWithResolvedRuntimeBaseDir(
      h.secondary.sessionRuntimeBaseDir,
      async () => {
        for (const [cwd, content] of [
          [h.secondary.workspaceCwd, 'SELECTED_WORKSPACE_ONLY'],
          [path.dirname(h.secondary.workspaceCwd), 'PARENT_REPOSITORY'],
        ] as const) {
          const directory = getAutoMemoryRoot(cwd);
          await fs.mkdir(directory, { recursive: true });
          await fs.writeFile(
            path.join(directory, 'existing.md'),
            document.replace('Validate rollback paths.', content),
          );
        }
      },
    );
    const base = '/workspaces/secondary/memory/import';
    const response = await request(h.app)
      .post(`${base}/batches`)
      .set('x-confirm', 'yes')
      .send({ source, selection: selection(), idempotencyKey: 'scope' });
    expect(response.status).toBe(202);
    await terminal(h.app, base, response.body.id);
    const input = vi.mocked(h.secondary.bridge.invokeWorkspaceCommand).mock
      .calls[0][1];
    expect(JSON.stringify(input)).toContain('SELECTED_WORKSPACE_ONLY');
    expect(JSON.stringify(input)).not.toContain('PARENT_REPOSITORY');
  });
  it.each(['QWEN_CODE_MEMORY_BASE_DIR', 'QWEN_CODE_MEMORY_LOCAL'])(
    'rejects legacy process override %s even when the runtime overlay clears it',
    async (key) => {
      const h = await setup();
      vi.stubEnv(
        key,
        key === 'QWEN_CODE_MEMORY_LOCAL'
          ? '1'
          : path.join(root, 'other-runtime'),
      );
      Object.assign(h.secondary.env, {
        effectiveEnv: {
          [key]: '',
          QWEN_CODE_MEMORY_PROJECT_SCOPE: 'workspace',
        },
      });
      const response = await request(h.app)
        .post('/workspaces/secondary/memory/import/batches')
        .set('x-confirm', 'yes')
        .send({
          source,
          selection: selection(),
          idempotencyKey: 'legacy-override',
        });
      expect(response.status).toBe(400);
      expect(h.secondary.bridge.invokeWorkspaceCommand).not.toHaveBeenCalled();
      await expect(
        fs.stat(h.secondary.sessionRuntimeBaseDir),
      ).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(
        fs.stat(path.join(root, 'other-runtime')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    },
  );
  it('preserves mutation protection and rejects missing or untrusted workspace without fallback', async () => {
    const h = await setup();
    expect(
      (
        await request(h.app)
          .post('/workspaces/secondary/memory/import/preview')
          .send(source)
      ).status,
    ).toBe(403);
    expect(
      (
        await request(h.app)
          .post('/workspaces/missing/memory/import/preview')
          .set('x-confirm', 'yes')
          .send(source)
      ).status,
    ).toBe(400);
    Object.assign(h.secondary, { trusted: false });
    expect(
      (
        await request(h.app)
          .post('/workspaces/secondary/memory/import/preview')
          .set('x-confirm', 'yes')
          .send(source)
      ).status,
    ).toBe(403);
    expect(h.primary.bridge.invokeWorkspaceCommand).not.toHaveBeenCalled();
  });
  it('stops publication when the selected generation closes during model work', async () => {
    const h = await setup();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    vi.mocked(h.secondary.bridge.invokeWorkspaceCommand).mockImplementation(
      async () => {
        await gate;
        return {
          decision: 'new',
          reason: 'new',
          documents: [document],
        } as never;
      },
    );
    const base = '/workspaces/secondary/memory/import';
    const response = await request(h.app)
      .post(`${base}/batches`)
      .set('x-confirm', 'yes')
      .send({ source, selection: selection(), idempotencyKey: 'drain' });
    await vi.waitFor(() =>
      expect(h.secondary.bridge.invokeWorkspaceCommand).toHaveBeenCalled(),
    );
    h.registry.beginDrain(h.secondary);
    release();
    expect(
      (await request(h.app).get(`${base}/batches/${response.body.id}`)).status,
    ).toBe(503);
    await vi.waitFor(async () => {
      const batchRoot = path.join(
        h.secondary.sessionRuntimeBaseDir,
        'memory-import',
        'batches',
      );
      const owners = await fs.readdir(batchRoot);
      const task = JSON.parse(
        await fs.readFile(
          path.join(batchRoot, owners[0], response.body.id, 'task.json'),
          'utf8',
        ),
      );
      expect(task.status).toBe('partial');
    });
    await expect(
      fs.stat(
        path.join(h.secondary.sessionRuntimeBaseDir, 'imported-project-memory'),
      ),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('suppresses startup recovery when lazy mount stops during load without corrupting queued batches', async () => {
    const h = await setup();
    const invoke = vi.mocked(h.secondary.bridge.invokeWorkspaceCommand);
    const originalModel = invoke.getMockImplementation()!;
    invoke.mockRejectedValueOnce(new Error('Synthetic interruption'));
    const base = '/workspaces/secondary/memory/import';
    const submitted = await request(h.app)
      .post(`${base}/batches`)
      .set('x-confirm', 'yes')
      .send({
        source,
        selection: selection(),
        idempotencyKey: 'stop-during-load',
      });
    expect((await terminal(h.app, base, submitted.body.id))['status']).toBe(
      'partial',
    );
    const owner = createHash('sha256')
      .update(path.resolve(h.secondary.workspaceCwd))
      .digest('hex');
    const taskPath = path.join(
      h.secondary.sessionRuntimeBaseDir,
      'memory-import',
      'batches',
      owner,
      submitted.body.id,
      'task.json',
    );
    const queued = JSON.parse(await fs.readFile(taskPath, 'utf8'));
    queued.status = 'queued';
    queued.items[0].status = 'pending';
    delete queued.items[0].reason;
    await fs.writeFile(taskPath, JSON.stringify(queued));
    invoke.mockImplementation(originalModel);
    invoke.mockClear();

    let releaseLoad!: () => void;
    const loadGate = new Promise<void>((resolve) => {
      releaseLoad = resolve;
    });
    const app = express();
    const handle = mountLazyRoutes(app, {
      match: (req) =>
        /^\/workspaces\/[^/]+\/memory\/import(?:\/|$)/i.test(req.path),
      register: async (r) => {
        await loadGate;
        return mountMemoryImportRoutes(r, {
          workspaceRegistry: h.registry,
          mutate: () => (_req, _res, next) => next(),
        });
      },
    });
    const loadPromise = handle.ensureLoaded();
    const stopPromise = handle.stop();
    releaseLoad();
    await Promise.all([loadPromise, stopPromise]);

    expect(invoke).not.toHaveBeenCalled();
    const persisted = JSON.parse(await fs.readFile(taskPath, 'utf8'));
    expect(persisted.status).toBe('queued');
    expect(persisted.items[0].status).toBe('pending');
  });
  it('aborts and drains an in-flight startup recovery on stop while keeping the batch resumable', async () => {
    const h = await setup();
    const invoke = vi.mocked(h.secondary.bridge.invokeWorkspaceCommand);
    const originalModel = invoke.getMockImplementation()!;
    invoke.mockRejectedValueOnce(new Error('Synthetic interruption'));
    const base = '/workspaces/secondary/memory/import';
    const submitted = await request(h.app)
      .post(`${base}/batches`)
      .set('x-confirm', 'yes')
      .send({
        source,
        selection: selection(),
        idempotencyKey: 'stop-in-flight',
      });
    expect((await terminal(h.app, base, submitted.body.id))['status']).toBe(
      'partial',
    );
    const owner = createHash('sha256')
      .update(path.resolve(h.secondary.workspaceCwd))
      .digest('hex');
    const taskPath = path.join(
      h.secondary.sessionRuntimeBaseDir,
      'memory-import',
      'batches',
      owner,
      submitted.body.id,
      'task.json',
    );
    const queued = JSON.parse(await fs.readFile(taskPath, 'utf8'));
    queued.status = 'queued';
    queued.items[0].status = 'pending';
    delete queued.items[0].reason;
    await fs.writeFile(taskPath, JSON.stringify(queued));

    let enteredModel!: () => void;
    const modelEntered = new Promise<void>((resolve) => {
      enteredModel = resolve;
    });
    const stuckModel = new Promise<never>(() => {});
    invoke.mockClear();
    invoke.mockImplementationOnce(async () => {
      enteredModel();
      return stuckModel;
    });

    const app = express();
    const stop = mountMemoryImportRoutes(app, {
      workspaceRegistry: h.registry,
      mutate: () => (_req, _res, next) => next(),
    });
    await modelEntered;
    await stop();

    const persisted = JSON.parse(await fs.readFile(taskPath, 'utf8'));
    expect(persisted.status).toBe('running');
    expect(persisted.items[0].status).toBe('pending');

    invoke.mockImplementation(originalModel);
    const resumedApp = express();
    const stopResumed = mountMemoryImportRoutes(resumedApp, {
      workspaceRegistry: h.registry,
      mutate: () => (_req, _res, next) => next(),
    });
    try {
      expect(
        (await terminal(resumedApp, base, submitted.body.id))['status'],
      ).toBe('completed');
    } finally {
      await stopResumed();
    }
  });
  it('shares a single stopSignal across mountLazyRoutes and MemoryImportService without marking items failed during stop()', async () => {
    const h = await setup();
    const invoke = vi.mocked(h.secondary.bridge.invokeWorkspaceCommand);
    const originalModel = invoke.getMockImplementation()!;
    invoke.mockRejectedValueOnce(new Error('Synthetic interruption'));
    const base = '/workspaces/secondary/memory/import';
    const submitted = await request(h.app)
      .post(`${base}/batches`)
      .set('x-confirm', 'yes')
      .send({
        source,
        selection: selection(),
        idempotencyKey: 'unified-stop-signal',
      });
    expect((await terminal(h.app, base, submitted.body.id))['status']).toBe(
      'partial',
    );
    const owner = createHash('sha256')
      .update(path.resolve(h.secondary.workspaceCwd))
      .digest('hex');
    const taskPath = path.join(
      h.secondary.sessionRuntimeBaseDir,
      'memory-import',
      'batches',
      owner,
      submitted.body.id,
      'task.json',
    );
    const queued = JSON.parse(await fs.readFile(taskPath, 'utf8'));
    queued.status = 'queued';
    queued.items[0].status = 'pending';
    delete queued.items[0].reason;
    await fs.writeFile(taskPath, JSON.stringify(queued));
    invoke.mockImplementation(originalModel);
    invoke.mockClear();

    const app = express();
    const handle = mountLazyRoutes(app, {
      match: (req) =>
        /^\/workspaces\/[^/]+\/memory\/import(?:\/|$)/i.test(req.path),
      register: async (r, stopSignal) =>
        mountMemoryImportRoutes(r, {
          workspaceRegistry: h.registry,
          mutate: () => (_req, _res, next) => next(),
          stopSignal,
        }),
    });
    await handle.ensureLoaded();
    await handle.stop();

    const persisted = JSON.parse(await fs.readFile(taskPath, 'utf8'));
    expect(persisted.status).not.toBe('partial');
    expect(persisted.status).not.toBe('cancelled');
    expect(persisted.items[0].status).not.toBe('failed');
  });
  it('drains concurrent HTTP submit and retry locks before stop() resolves', async () => {
    const h = await setup();
    const base = '/workspaces/secondary/memory/import';
    const app = express();
    app.use(express.json());
    const stop = mountMemoryImportRoutes(app, {
      workspaceRegistry: h.registry,
      mutate: () => (_req, _res, next) => next(),
    });

    const originalSubmit = MemoryImportService.prototype.submit;
    let enteredSubmit!: () => void;
    const submitEntered = new Promise<void>((resolve) => {
      enteredSubmit = resolve;
    });
    let releaseSubmit!: () => void;
    const submitGate = new Promise<void>((resolve) => {
      releaseSubmit = resolve;
    });
    const submitSpy = vi
      .spyOn(MemoryImportService.prototype, 'submit')
      .mockImplementationOnce(async function (
        this: MemoryImportService,
        ...args
      ) {
        enteredSubmit();
        await submitGate;
        return originalSubmit.apply(this, args);
      });

    const httpReq = request(app)
      .post(`${base}/batches`)
      .send({
        source,
        selection: selection(),
        idempotencyKey: 'concurrent-http-stop',
      })
      .then((res) => res);
    await submitEntered;

    let stopResolved = false;
    const stopPromise = stop().then(() => {
      stopResolved = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(stopResolved).toBe(false);

    releaseSubmit();
    const [httpRes] = await Promise.all([httpReq, stopPromise]);
    expect(stopResolved).toBe(true);
    expect(submitSpy).toHaveBeenCalledTimes(1);
    expect(httpRes.status).toBe(503);
  });

  it('threads runtime.env.effectiveEnv into resolveMemoryImportTarget so harness imports stay inside the workspace config home', async () => {
    const h = await setup();
    const workspaceConfigHome = path.join(root, 'workspace-config-home');
    const secondary =
      h.registry.getEntryByWorkspaceId('secondary')!.current!.runtime;
    Object.assign(secondary.env.effectiveEnv!, {
      QWEN_CONFIG_DIR: workspaceConfigHome,
    });

    const resolveMemoryImportTarget = vi.fn(
      (_projectRoot: string, env?: NodeJS.ProcessEnv) => {
        const anchor =
          env?.['QWEN_CONFIG_DIR'] ?? path.join(root, 'daemon-home');
        return {
          layout: 'harness' as const,
          userDir: path.join(anchor, 'memory'),
          projectDir: path.join(anchor, 'projects', 'secondary', 'memory'),
          anchorDir: anchor,
        };
      },
    );
    setServeHost({
      getVersion: async () => '0.0.0-test',
      resolveMemoryImportTarget,
    });

    const app = express();
    app.use(express.json());
    const stop = mountMemoryImportRoutes(app, {
      workspaceRegistry: h.registry,
      mutate: () => (_req, _res, next) => next(),
    });
    try {
      const base = '/workspaces/secondary/memory/import';
      const submitted = await request(app).post(`${base}/batches`).send({
        source,
        selection: selection(),
        idempotencyKey: 'runtime-env-overlay',
      });
      expect(submitted.status).toBe(202);
      const taskId = submitted.body.id as string;

      let status = submitted.body.status as string;
      for (let i = 0; i < 40 && status !== 'completed'; i++) {
        await new Promise((r) => setTimeout(r, 25));
        const poll = await request(app).get(`${base}/batches/${taskId}`);
        status = poll.body.status as string;
      }
      expect(status).toBe('completed');
      expect(resolveMemoryImportTarget).toHaveBeenCalledWith(
        secondary.workspaceCwd,
        expect.objectContaining({ QWEN_CONFIG_DIR: workspaceConfigHome }),
      );
      const index = await fs.readFile(
        path.join(
          workspaceConfigHome,
          'projects',
          'secondary',
          'memory',
          'MEMORY.md',
        ),
        'utf8',
      );
      expect(index).toContain('Rollback checks');
    } finally {
      await stop();
    }
  });
});
