/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import request from 'supertest';
import { beforeEach, expect, it, vi } from 'vitest';
import { createMutationGate } from '../auth.js';
import {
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

function fixture(overrides: Partial<WorkspaceRuntime> = {}, trusted = true) {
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
    allowed: (req, runtime) => canDiagnoseCodex(req, runtime, trusted),
  });
  return request(app);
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
