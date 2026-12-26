/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express, { type Request } from 'express';
import request from 'supertest';
import { beforeEach, expect, it, vi } from 'vitest';
import { createMutationGate } from '../auth.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  canDiagnoseCodex,
  registerCodexDiagnostics,
} from './codex-diagnostics.js';
import { diagnoseCodex } from '../session-agents/codex-diagnostics.js';
vi.mock('../session-agents/codex-diagnostics.js', () => ({
  diagnoseCodex: vi.fn(async () => ({ status: 'missing' })),
}));

beforeEach(() => {
  vi.clearAllMocks();
});

function setupFixture(
  overrides: Partial<WorkspaceRuntime> = {},
  trusted = true,
  allowedOverride?: (req: Request, runtime: WorkspaceRuntime) => boolean,
) {
  const app = express();
  const base = {
    workspaceId: 'first',
    workspaceCwd: '/first',
    sessionRuntimeBaseDir: '/first',
    primary: true,
    trusted: true,
    bridge: { permissionPolicy: 'first-responder' },
    routeFileSystemFactory: {},
    env: { mode: 'parent-process', overlayKeys: [] },
  } as unknown as WorkspaceRuntime;
  const selected = {
    ...base,
    primary: false,
    workspaceId: 'second',
    workspaceCwd: '/second',
    env: {
      mode: 'runtime-overlay',
      effectiveEnv: { PATH: '/selected' },
      overlayKeys: [],
    },
    ...overrides,
  } as WorkspaceRuntime;
  const registry = createWorkspaceRegistry([base, selected]);
  registerCodexDiagnostics(app, {
    workspaceRegistry: registry,
    daemonEnv: { PATH: '/first' },
    mutate: createMutationGate({
      tokenConfigured: false,
      requireAuth: false,
      trustedLoopbackMode: trusted,
    }),
    allowed:
      allowedOverride ??
      ((req, runtime) => canDiagnoseCodex(req, runtime, trusted)),
  });
  return {
    client: request(app),
    registry,
    runtime: registry.getByWorkspaceId('second')!,
  };
}

function fixture(overrides: Partial<WorkspaceRuntime> = {}, trusted = true) {
  return setupFixture(overrides, trusted).client;
}
const route = '/workspaces/second/codex/diagnostics';
it('checks only the selected runtime and does not mount collaboration', async () => {
  const client = fixture();
  await client.get('/workspaces/second/agent/agents').expect(404);
  await client
    .post(route)
    .send({ command: 'ignored' })
    .expect(200, { status: 'missing' });
  expect(diagnoseCodex).toHaveBeenCalledWith(
    '/second',
    { PATH: '/selected' },
    expect.any(Function),
  );
});
it('requires operator authority, same origin and a known workspace', async () => {
  await fixture({}, false).post(route).expect(401);
  await fixture().post(route).set('Origin', 'https://example.org').expect(403);
  await fixture().post('/workspaces/missing/codex/diagnostics').expect(400);
  expect(diagnoseCodex).not.toHaveBeenCalled();
});
it.each([
  { trusted: false },
  { bridge: { permissionPolicy: 'consensus' } },
  { routeFileSystemFactory: { sshWorkspace: {} } },
  { generationGuard: { closed: true, id: 'closed' } },
])('rejects %j', async (overrides) => {
  await fixture(overrides as Partial<WorkspaceRuntime>)
    .post(route)
    .expect(403);
  expect(diagnoseCodex).not.toHaveBeenCalled();
});

it('falls back to daemonEnv for a parent-process workspace', async () => {
  await fixture()
    .post('/workspaces/first/codex/diagnostics')
    .expect(200, { status: 'missing' });
  expect(diagnoseCodex).toHaveBeenCalledWith(
    '/first',
    { PATH: '/first' },
    expect.any(Function),
  );
});

it('returns 409 when the workspace generation closes while probing', async () => {
  const guard = createWorkspaceGenerationGuard();
  const { client } = setupFixture({ generationGuard: guard });
  let resolveProbe!: (value: { status: string }) => void;
  const probe = new Promise<{ status: string }>((resolve) => {
    resolveProbe = resolve;
  });
  vi.mocked(diagnoseCodex).mockReturnValueOnce(probe as never);
  const pending = client
    .post(route)
    .send({})
    .then((response) => response);
  await vi.waitFor(() => expect(diagnoseCodex).toHaveBeenCalledTimes(1));
  guard.close();
  resolveProbe({ status: 'missing' });
  const response = await pending;
  expect(response.status).toBe(409);
  expect(response.body).toEqual({ error: 'workspace_changed' });
});

it('returns 409 when the workspace runtime is replaced while probing', async () => {
  const { client, registry, runtime } = setupFixture({}, true, () => true);
  let resolveProbe!: (value: { status: string }) => void;
  const probe = new Promise<{ status: string }>((resolve) => {
    resolveProbe = resolve;
  });
  vi.mocked(diagnoseCodex).mockReturnValueOnce(probe as never);
  const pending = client
    .post(route)
    .send({})
    .then((response) => response);
  await vi.waitFor(() => expect(diagnoseCodex).toHaveBeenCalledTimes(1));
  expect(registry.beginDrain(runtime)).toBe(true);
  registry.completeDrain(runtime);
  resolveProbe({ status: 'missing' });
  const response = await pending;
  expect(response.status).toBe(409);
  expect(response.body).toEqual({ error: 'workspace_changed' });
});
