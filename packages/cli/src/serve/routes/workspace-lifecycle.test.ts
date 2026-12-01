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

function createTestApp(runtime: WorkspaceRuntime) {
  const app = express();
  app.use(express.json());
  const deps = {
    mutate: () => (_req: Request, _res: Response, next: () => void) => next(),
    safeBody: (req: Request) => (req.body ?? {}) as Record<string, unknown>,
    sendBridgeError: (res: Response, error: unknown) => {
      res.status(500).json({ error: String(error) });
    },
    invalidateServeFeaturesCache: vi.fn(),
  };
  registerWorkspaceLifecycleRoutes(app, {
    ...deps,
    boundWorkspace: runtime.workspaceCwd,
    workspace: runtime.workspaceService,
    parseAndValidateClientId: () => undefined,
  });
  registerWorkspaceQualifiedLifecycleRoutes(app, {
    ...deps,
    workspaceRegistry: createSingleWorkspaceRegistry(runtime),
  });
  return app;
}

it.each(['/workspace/reload', '/workspaces/workspace-id/reload'])(
  'preserves restart guidance and partial reload details at %s',
  async (route) => {
    const result = {
      env: { updatedKeys: [], removedKeys: [] },
      changedKeys: ['experimental'],
      childReloaded: true,
      sessionsSkipped: ['session-1'],
      childError: 'Another child did not acknowledge the reload',
      restartRequired: true,
    };
    const { runtime } = createTestRuntime({
      reload: vi.fn().mockResolvedValue(result),
    });
    const response = await request(createTestApp(runtime)).post(route).send({});
    expect(response.status).toBe(200);
    expect(response.body).toEqual(result);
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
