/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import express, { type Request, type Response } from 'express';
import request from 'supertest';
import {
  registerWorkspaceLifecycleRoutes,
  registerWorkspaceQualifiedLifecycleRoutes,
} from './workspace-lifecycle.js';
import {
  createSingleWorkspaceRegistry,
  createWorkspaceGenerationGuard,
  type WorkspaceRuntime,
} from '../workspace-registry.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function createTestRuntime(overrides?: {
  initWorkspace?: ReturnType<typeof vi.fn>;
  reload?: ReturnType<typeof vi.fn>;
}) {
  const initWorkspace =
    overrides?.initWorkspace ??
    vi.fn().mockResolvedValue({ action: 'created' });
  const reload =
    overrides?.reload ?? vi.fn().mockResolvedValue({ reloaded: true });
  return {
    runtime: {
      workspaceId: 'workspace-id',
      workspaceCwd: '/workspace',
      primary: true,
      trusted: true,
      removable: false,
      bridge: {},
      workspaceService: { initWorkspace, reload },
    } as unknown as WorkspaceRuntime,
    initWorkspace,
    reload,
  };
}

function createTestApp(
  runtime: WorkspaceRuntime,
  workspaceRegistry = createSingleWorkspaceRegistry(runtime),
  invalidateServeFeaturesCache = vi.fn(),
  isWorkspaceTrusted?: () => boolean,
) {
  const app = express();
  app.use(express.json());
  registerWorkspaceQualifiedLifecycleRoutes(app, {
    workspaceRegistry,
    mutate: () => (_req: Request, _res: Response, next: () => void) => next(),
    safeBody: (req) => (req.body ?? {}) as Record<string, unknown>,
    sendBridgeError: (res, error) => {
      res.status(500).json({ error: String(error) });
    },
    invalidateServeFeaturesCache,
  });
  registerWorkspaceLifecycleRoutes(app, {
    workspaceRegistry,
    workspace: runtime.workspaceService,
    boundWorkspace: runtime.workspaceCwd,
    mutate: () => (_req, _res, next) => next(),
    safeBody: () => ({}),
    sendBridgeError: (res, error) =>
      res.status(500).json({ error: String(error) }),
    parseAndValidateClientId: () => undefined,
    invalidateServeFeaturesCache,
    isWorkspaceTrusted,
  });
  return app;
}

it('rejects primary reload when the trust check overrides a trusted runtime', async () => {
  const { runtime, reload } = createTestRuntime();
  const invalidate = vi.fn();
  const app = createTestApp(runtime, undefined, invalidate, () => false);

  const response = await request(app).post('/workspace/reload').send({});

  expect(response.status).toBe(403);
  expect(response.body.code).toBe('untrusted_workspace');
  expect(reload).not.toHaveBeenCalled();
  expect(invalidate).not.toHaveBeenCalled();
});

describe.each(['/workspace/reload', '/workspaces/workspace-id/reload'])(
  '%s',
  (route) => {
    it('waits for a same-revision rebuild and reloads the replacement once', async () => {
      const original = createTestRuntime();
      const replacement = createTestRuntime();
      const registry = createSingleWorkspaceRegistry(original.runtime);
      const entry = registry.primaryEntry;
      registry.blockReplacement(entry, 'runtime_rebuild_failed');
      const invalidate = vi.fn();
      const app = createTestApp(original.runtime, registry, invalidate);
      app.locals['requestTrustReconcile'] = async () => {
        await Promise.resolve();
        registry.beginReplacement(entry, entry.configuredRevision);
        registry.activateReplacement(
          entry,
          replacement.runtime,
          entry.configuredRevision,
        );
      };
      const response = await request(app).post(route).send({});
      expect(response.status).toBe(200);
      expect(response.body).toEqual({ reloaded: true });
      expect(original.reload).not.toHaveBeenCalled();
      expect(replacement.reload).toHaveBeenCalledOnce();
      expect(invalidate).toHaveBeenCalledOnce();
    });

    it('checks trust on the replacement before calling its service', async () => {
      const { runtime, reload } = createTestRuntime();
      const registry = createSingleWorkspaceRegistry(runtime);
      const app = createTestApp(runtime, registry);
      app.locals['requestTrustReconcile'] = async () => {
        await Promise.resolve();
        registry.beginReplacement(registry.primaryEntry, 'revoked');
        registry.activateReplacement(
          registry.primaryEntry,
          { ...runtime, trusted: false },
          'revoked',
        );
      };
      const response = await request(app).post(route).send({});
      expect(response.status).toBe(403);
      expect(reload).not.toHaveBeenCalled();
    });

    it('bounds the wait and never dispatches a late reload', async () => {
      const { runtime, reload } = createTestRuntime();
      const app = createTestApp(runtime);
      const started = deferred();
      const pending = deferred();
      app.locals['requestTrustReconcile'] = () => {
        started.resolve();
        return pending.promise;
      };
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const response = request(app)
          .post(route)
          .send({})
          .then((r) => r);
        await started.promise;
        await vi.advanceTimersByTimeAsync(5_000);
        const result = await response;
        expect(result.status).toBe(503);
        expect(result.headers['retry-after']).toBe('1');
        pending.resolve();
        await vi.advanceTimersByTimeAsync(0);
        expect(reload).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });
  },
);

describe('workspace-qualified lifecycle routes', () => {
  it('reconciles trust on reload but not on init', async () => {
    const { runtime } = createTestRuntime();
    const app = createTestApp(runtime);
    const requestTrustReconcile = vi.fn().mockResolvedValue(undefined);
    app.locals['requestTrustReconcile'] = requestTrustReconcile;

    const init = await request(app)
      .post('/workspaces/workspace-id/init')
      .send({});
    expect(init.status).toBe(200);
    expect(requestTrustReconcile).not.toHaveBeenCalled();

    const reloadResponse = await request(app)
      .post('/workspaces/workspace-id/reload')
      .send({});
    expect(reloadResponse.status).toBe(200);
    expect(requestTrustReconcile).toHaveBeenCalledOnce();
  });

  it('does not report successful model reload after its runtime generation closes', async () => {
    const { runtime } = createTestRuntime();
    const generationGuard = createWorkspaceGenerationGuard();
    const reloadModelProviders = vi.fn(async () => {
      generationGuard.close();
      return { status: 'applied' as const };
    });
    const app = createTestApp({
      ...runtime,
      generationGuard,
      workspaceService: { ...runtime.workspaceService, reloadModelProviders },
    });
    const result = await request(app)
      .post('/workspaces/workspace-id/models/reload')
      .send({});
    expect(reloadModelProviders).toHaveBeenCalledOnce();
    expect(result.status).toBe(500);
    expect(result.body.error).toContain('generation is no longer active');
  });

  it('forwards explicit model discovery only to the resolved runtime', async () => {
    const { runtime } = createTestRuntime();
    const reloadModelProviders = vi
      .fn()
      .mockResolvedValue({ status: 'applied' });
    const app = createTestApp({
      ...runtime,
      workspaceService: { ...runtime.workspaceService, reloadModelProviders },
    });
    const ordinary = await request(app)
      .post('/workspaces/workspace-id/models/reload')
      .send({});
    const fresh = await request(app)
      .post('/workspaces/workspace-id/models/reload')
      .send({ refreshModels: true });
    expect(ordinary.status).toBe(200);
    expect(fresh.status).toBe(200);
    expect(reloadModelProviders.mock.calls[0]?.[1]).toBeUndefined();
    expect(reloadModelProviders.mock.calls[1]?.[1]).toEqual({
      refreshModels: true,
    });
    const invalid = await request(app)
      .post('/workspaces/workspace-id/models/reload')
      .send({ refreshModels: 'true' });
    const unknown = await request(app)
      .post('/workspaces/%2Fmissing/models/reload')
      .send({ refreshModels: true });
    expect(invalid.status).toBe(400);
    expect(unknown.status).toBe(400);
    expect(unknown.body.code).toBe('workspace_mismatch');
    expect(reloadModelProviders).toHaveBeenCalledTimes(2);
  });

  it('reload succeeds even when trust reconciliation rejects', async () => {
    const { runtime, reload } = createTestRuntime();
    const app = createTestApp(runtime);
    const requestTrustReconcile = vi
      .fn()
      .mockRejectedValue(new Error('policy read failure'));
    app.locals['requestTrustReconcile'] = requestTrustReconcile;

    const reloadResponse = await request(app)
      .post('/workspaces/workspace-id/reload')
      .send({});
    expect(reloadResponse.status).toBe(200);
    expect(reloadResponse.body).toEqual({ reloaded: true });
    expect(requestTrustReconcile).toHaveBeenCalledOnce();
    expect(reload).toHaveBeenCalledOnce();
  });
});
