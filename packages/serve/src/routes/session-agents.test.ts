/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import type { RequestHandler } from 'express';
import request from 'supertest';
import { listenForRouteTest } from './loopback.test-helper.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  resolveSseAdmissionCaps,
  type SseAdmissionCaps,
} from '../daemon-status.js';
import { getSseOccupancy } from '../sse-occupancy.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  disposeSessionAgentOrchestrator,
  SessionAgentError,
} from '../session-agents/orchestrator.js';
import { getSessionAgentEventHub } from '../session-agents/events.js';
import {
  canRunLocalCodex,
  registerSessionAgentRoutes,
  registerSessionAgentSendRoute,
  sessionSendPath,
} from './session-agents.js';

const {
  orchestrator,
  getOrchestrator,
  ensureOrchestrator,
  disposeAllSessionAgentOrchestrators,
} = vi.hoisted(() => {
  const orchestrator = {
    ready: vi.fn<() => Promise<void>>(async () => {}),
    snapshot: vi.fn<(...args: unknown[]) => Promise<unknown[]>>(),
    mention: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
    cancel: vi.fn<(...args: unknown[]) => Promise<boolean>>(),
    retry: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
    stopAll: vi.fn<(...args: unknown[]) => Promise<string[]>>(),
    resolvePermission: vi.fn<(...args: unknown[]) => void>(),
    postFromAgent: vi.fn<(...args: unknown[]) => Promise<void>>(),
    hasLiveBuiltinRuns: vi.fn<() => boolean>(() => false),
    hasPausedWakes: vi.fn<() => boolean>(() => false),
    stopCollaborationRuns: vi.fn<() => Promise<void>>(async () => {}),
  };
  return {
    orchestrator,
    getOrchestrator: vi.fn<() => typeof orchestrator | undefined>(),
    ensureOrchestrator: vi.fn<(...args: unknown[]) => typeof orchestrator>(),
    disposeAllSessionAgentOrchestrators: vi.fn<() => Promise<void>>(
      async () => {},
    ),
  };
});

vi.mock('../session-agents/orchestrator.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../session-agents/orchestrator.js')
  >()),
  getSessionAgentOrchestrator: getOrchestrator,
  ensureSessionAgentOrchestrator: ensureOrchestrator,
  disposeSessionAgentOrchestrator: vi.fn(async () => {}),
  disposeAllSessionAgentOrchestrators,
}));

vi.mock('../workspace-route-runtime.js', () => ({
  resolveWorkspaceRuntimeFromParam: (
    registry: WorkspaceRegistry,
    req: express.Request,
    res: express.Response,
  ) => {
    const runtime = registry
      .list()
      .find((candidate) => candidate.workspaceId === req.params['workspace']);
    if (!runtime) {
      res.status(404).json({ error: 'workspace_not_found' });
      return null;
    }
    return runtime;
  },
  requireTrustedWorkspaceRuntime: (
    runtime: WorkspaceRuntime,
    res: express.Response,
  ) => {
    if (runtime.trusted) return true;
    res.status(403).json({ code: 'untrusted_workspace' });
    return false;
  },
}));

const SESSION = '0f8fad5b-d9cb-469f-a165-70867728950e';
const BASE = `/workspaces/ws/agent/sessions/${SESSION}`;

let apps: express.Application[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  getOrchestrator.mockReturnValue(orchestrator);
  ensureOrchestrator.mockReturnValue(orchestrator);
});

afterEach(() => {
  for (const app of apps) {
    (
      app.locals['stopSessionAgentOrchestrators'] as (() => void) | undefined
    )?.();
  }
  apps = [];
});

function createApp(
  options: {
    enabled?: boolean;
    trusted?: boolean;
    caps?: SseAdmissionCaps;
    local?: boolean;
    worktree?: string;
    currentCwd?: string;
    env?: Record<string, string>;
    envFileReadFailed?: boolean;
    sshWorkspace?: unknown;
  } = {},
) {
  const runtime = {
    workspaceId: 'ws',
    workspaceCwd: '/work/ws',
    trusted: options.trusted ?? true,
    env: {
      effectiveEnv: options.env ?? {},
      ...(options.envFileReadFailed ? { envFileReadFailed: true } : {}),
    },
    bridge: {
      getSessionSummary: () => ({
        workspaceCwd: '/work/ws',
        worktree: options.worktree ? { path: options.worktree } : undefined,
      }),
      getSessionCurrentCwd: () =>
        options.currentCwd ?? options.worktree ?? '/work/ws',
    },
    ...(options.sshWorkspace
      ? { routeFileSystemFactory: { sshWorkspace: options.sshWorkspace } }
      : {}),
  } as unknown as WorkspaceRuntime;
  const registry = {
    list: () => [runtime],
    resolveLiveSessionOwner: (id: string) =>
      id === SESSION ? { kind: 'found', runtime } : { kind: 'not_found' },
  } as unknown as WorkspaceRegistry;
  const enabled = () => options.enabled ?? true;
  const mutate: () => RequestHandler = () => (_req, _res, next) => next();
  const app = express();
  registerSessionAgentSendRoute(app, {
    workspaceRegistry: registry,
    isAgentCollaborationEnabledFor: enabled,
  });
  app.use(express.json());
  registerSessionAgentRoutes(app, {
    workspaceRegistry: registry,
    mutate,
    isAgentCollaborationEnabledFor: enabled,
    daemonLoopbackBaseUrl: () => 'http://127.0.0.1:4170/',
    sseAdmissionCaps: options.caps,
    allowLocalCodex: options.local,
    trustedLoopbackMode: options.local,
  });
  apps.push(app);
  return app;
}

function setup(options?: Parameters<typeof createApp>[0]) {
  return listenForRouteTest(createApp(options));
}

describe('session agent routes', () => {
  it('returns the disposal promise from app teardown', async () => {
    let release!: () => void;
    disposeAllSessionAgentOrchestrators.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const app = createApp();
    const stop = app.locals['stopSessionAgentOrchestrators'] as
      | (() => Promise<void>)
      | undefined;
    let settled = false;
    const pending = stop?.().then(() => {
      settled = true;
    });
    expect(pending).toBeInstanceOf(Promise);
    await vi.waitFor(() =>
      expect(disposeAllSessionAgentOrchestrators).toHaveBeenCalledOnce(),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settled).toBe(false);
    release();
    await pending;
    expect(settled).toBe(true);
  });

  it('brings up recovery for the local-only surface before any request', () => {
    createApp({ enabled: false, local: true });
    expect(ensureOrchestrator).toHaveBeenCalledTimes(1);
    expect(ensureOrchestrator.mock.calls[0]![0]).toMatchObject({
      workspaceCwd: '/work/ws',
    });
    ensureOrchestrator.mockClear();
    createApp({ enabled: false, local: true, trusted: false });
    expect(ensureOrchestrator).not.toHaveBeenCalled();
  });
  it('recovers a local Codex workspace while another workspace keeps collaboration on', () => {
    const a = {
      workspaceId: 'a',
      workspaceCwd: '/work/a',
      trusted: true,
      bridge: {},
    };
    const b = {
      workspaceId: 'b',
      workspaceCwd: '/work/b',
      trusted: true,
      bridge: {},
    };
    const app = express();
    registerSessionAgentRoutes(app, {
      workspaceRegistry: {
        list: () => [
          a as unknown as WorkspaceRuntime,
          b as unknown as WorkspaceRuntime,
        ],
      } as unknown as WorkspaceRegistry,
      mutate: () => (_req, _res, next) => next(),
      isAgentCollaborationEnabledFor: (cwd) => cwd === '/work/a',
      allowLocalCodex: true,
    });
    apps.push(app);
    expect(ensureOrchestrator).toHaveBeenCalledTimes(2);
    expect(
      ensureOrchestrator.mock.calls.map(
        ([options]) => (options as { workspaceCwd: string }).workspaceCwd,
      ),
    ).toEqual(['/work/a', '/work/b']);
    const collaborationFlags = ensureOrchestrator.mock.calls.map(([options]) =>
      (
        options as { collaborationEnabled?: () => boolean }
      ).collaborationEnabled?.(),
    );
    expect(collaborationFlags).toEqual([true, false]);
  });
  it('answers workspace_busy with Retry-After when recovery is locked', async () => {
    const app = await setup({ enabled: true, local: true });
    const busy = new Error('Lock file is already being held');
    orchestrator.snapshot.mockRejectedValueOnce(busy);
    orchestrator.stopAll.mockRejectedValueOnce(busy);
    orchestrator.cancel.mockRejectedValueOnce(busy);
    const runs = await request(app).get(`${BASE}/runs`);
    expect(runs.status).toBe(503);
    expect(runs.headers['retry-after']).toBe('11');
    expect(runs.body).toEqual({ error: 'workspace_busy' });
    const stop = await request(app).post(`${BASE}/stop`).send({});
    expect(stop.status).toBe(503);
    expect(stop.headers['retry-after']).toBe('11');
    expect(stop.body).toEqual({ error: 'workspace_busy' });
    const cancel = await request(app)
      .post(`${BASE}/runs/sr_remote_1/cancel`)
      .send({});
    expect(cancel.status).toBe(503);
    expect(cancel.headers['retry-after']).toBe('11');
    expect(cancel.body).toEqual({ error: 'workspace_busy' });
  });
  it('probes and dispatches only installed Codex for an owned live session', async () => {
    const app = await setup({ local: true, enabled: false });
    const input = { text: '@codex hi', clientMessageId: 'abc', codexOffset: 0 };
    const diagnostics = await import('../session-agents/codex-diagnostics.js');
    const resolve = vi
      .spyOn(diagnostics, 'localCodex')
      .mockReturnValue(undefined);
    const probe = vi
      .spyOn(diagnostics, 'probeLocalCodex')
      .mockResolvedValue({ program: 'codex', available: true });
    try {
      expect((await request(app).get(`${BASE}/codex`)).body).toEqual({
        available: false,
      });
      expect(
        (await request(app).post(`${BASE}/codex`).send(input)).status,
      ).toBe(409);
      expect(orchestrator.mention).not.toHaveBeenCalled();
      expect(resolve).toHaveBeenCalledWith('/work/ws', {});
      const program = {
        executable: '/work/ws/bin/codex',
        env: { PATH: '/work/ws/bin' },
      };
      resolve.mockReturnValue(program);
      expect((await request(app).get(`${BASE}/codex`)).body.available).toBe(
        true,
      );
      expect(probe).not.toHaveBeenCalled();
      probe.mockResolvedValueOnce({ program: 'codex', available: false });
      expect(
        (await request(app).post(`${BASE}/codex`).send(input)).status,
      ).toBe(409);
      expect(probe).toHaveBeenCalledWith('/work/ws', program);
      expect(
        (
          await request(app)
            .post(`${BASE.slice(0, -1)}a/codex`)
            .send(input)
        ).status,
      ).toBe(403);
      orchestrator.mention.mockResolvedValueOnce({ recordId: 'one', runs: [] });
      expect(
        (await request(app).post(`${BASE}/codex`).send(input)).status,
      ).toBe(202);
      expect(orchestrator.mention).toHaveBeenCalledExactlyOnceWith(SESSION, {
        ...input,
        builtinCodex: true,
      });
    } finally {
      resolve.mockRestore();
      probe.mockRestore();
    }
  });
  it('probes Codex before retrying a built-in run', async () => {
    const app = await setup({ local: true, enabled: false });
    const diagnostics = await import('../session-agents/codex-diagnostics.js');
    const program = {
      executable: '/work/ws/bin/codex',
      env: { PATH: '/work/ws/bin' },
    };
    const resolve = vi
      .spyOn(diagnostics, 'localCodex')
      .mockReturnValue(program);
    const probe = vi
      .spyOn(diagnostics, 'probeLocalCodex')
      .mockResolvedValue({ program: 'codex', available: false });
    try {
      const refused = await request(app).post(
        `${BASE}/runs/sr_codex_old/retry`,
      );
      expect(refused.status).toBe(409);
      expect(refused.body).toMatchObject({ error: 'codex_unavailable' });
      expect(probe).toHaveBeenCalledWith('/work/ws', program);
      expect(orchestrator.retry).not.toHaveBeenCalled();

      probe.mockResolvedValueOnce({ program: 'codex', available: true });
      orchestrator.retry.mockResolvedValueOnce({
        runId: 'sr_codex_new',
        agentId: 'builtin:codex',
        status: 'queued',
      });
      const retried = await request(app).post(
        `${BASE}/runs/sr_codex_old/retry`,
      );
      expect(retried.status).toBe(202);
      expect(retried.body).toMatchObject({ runId: 'sr_codex_new' });
      expect(orchestrator.retry).toHaveBeenCalledWith(SESSION, 'sr_codex_old');
    } finally {
      resolve.mockRestore();
      probe.mockRestore();
    }
  });
  it('keeps other roles inaccessible on the local-only surface', async () => {
    const app = await setup({ enabled: false, local: true });
    const codex = {
      type: 'run',
      author: { agentId: 'builtin:codex' },
      runId: 'sr_codex_1',
    };
    orchestrator.snapshot.mockResolvedValueOnce([
      codex,
      { type: 'run', author: { agentId: 'ag_other' } },
    ]);
    expect((await request(app).get(`${BASE}/runs`)).body.frames).toEqual([
      codex,
    ]);
    for (const path of [
      'mentions',
      'runs/r1/retry',
      'runs/r1/cancel',
      'runs/r1/permission/p',
    ])
      expect((await request(app).post(`${BASE}/${path}`)).status).toBe(404);
    expect(
      (await request(await setup({ local: false })).post(`${BASE}/codex`))
        .status,
    ).toBe(404);
    expect(
      (
        await request(await setup({ local: true, trusted: false })).post(
          `${BASE}/codex`,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await request(
          await setup({ local: true, worktree: process.cwd() }),
        ).post(`${BASE}/codex`)
      ).status,
    ).toBe(409);
    vi.stubEnv('QWEN_CODE_SAFE_MODE', '1');
    try {
      expect((await request(app).post(`${BASE}/codex`)).status).toBe(403);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(orchestrator.mention).not.toHaveBeenCalled();
  });
  it('answers codex_cwd_changed when the session worktree is missing', async () => {
    const app = await setup({
      enabled: false,
      local: true,
      worktree: '/nonexistent-verify-probe',
      currentCwd: '/nonexistent-verify-probe',
    });
    const response = await request(app).get(`${BASE}/codex`);
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ error: 'codex_cwd_changed' });
  });
  it('refuses Codex admission from workspace safe mode and unreadable env files', async () => {
    for (const app of [
      await setup({
        enabled: false,
        local: true,
        env: { QWEN_CODE_SAFE_MODE: '1' },
      }),
      await setup({ enabled: false, local: true, envFileReadFailed: true }),
    ]) {
      const response = await request(app)
        .post(`${BASE}/codex`)
        .send({ text: '@codex hi', clientMessageId: 'm1' });
      expect(response.status).toBe(403);
      expect(response.body).toMatchObject({ error: 'codex_not_allowed' });
    }
  });
  it('filters Codex runs from a roster-only view and stops only roster runs', async () => {
    const app = await setup({ local: false, enabled: true });
    const codex = {
      type: 'run',
      author: { agentId: 'builtin:codex' },
      runId: 'sr_codex_1',
    };
    const named = { type: 'run', author: { agentId: 'ag_1' }, runId: 'sr_1' };
    orchestrator.snapshot.mockResolvedValueOnce([codex, named]);
    expect((await request(app).get(`${BASE}/runs`)).body.frames).toEqual([
      named,
    ]);
    orchestrator.stopAll.mockResolvedValueOnce(['sr_1']);
    expect((await request(app).post(`${BASE}/stop`)).body).toEqual({
      stopped: ['sr_1'],
    });
    expect(orchestrator.stopAll).toHaveBeenCalledWith(SESSION, 'roster');
  });
  it('stops all runs for a local collaboration request', async () => {
    const app = await setup({ local: true, enabled: true });
    orchestrator.stopAll.mockResolvedValueOnce(['sr_1', 'sr_codex_1']);
    expect((await request(app).post(`${BASE}/stop`)).body).toEqual({
      stopped: ['sr_1', 'sr_codex_1'],
    });
    expect(orchestrator.stopAll).toHaveBeenCalledWith(SESSION, 'all');
  });
  it('refuses local Codex admission in safe mode or with an unreadable env file', () => {
    const localReq = {
      socket: { remoteAddress: '127.0.0.1' },
    } as unknown as express.Request;
    const remoteReq = {
      socket: { remoteAddress: '10.0.0.1' },
    } as unknown as express.Request;
    const runtime = {
      trusted: true,
      env: { effectiveEnv: {} },
    } as unknown as WorkspaceRuntime;
    expect(canRunLocalCodex(localReq, runtime, true, true)).toBe(true);
    expect(canRunLocalCodex(remoteReq, runtime, true, true)).toBe(false);
    expect(
      canRunLocalCodex(
        localReq,
        { ...runtime, trusted: false } as unknown as WorkspaceRuntime,
        true,
        true,
      ),
    ).toBe(false);
    expect(
      canRunLocalCodex(
        localReq,
        {
          ...runtime,
          env: { effectiveEnv: {}, envFileReadFailed: true },
        } as unknown as WorkspaceRuntime,
        true,
        true,
      ),
    ).toBe(false);
    expect(
      canRunLocalCodex(
        localReq,
        {
          ...runtime,
          env: { effectiveEnv: { QWEN_CODE_SAFE_MODE: 'true' } },
        } as unknown as WorkspaceRuntime,
        true,
        true,
      ),
    ).toBe(false);
    vi.stubEnv('QWEN_CODE_SAFE_MODE', '1');
    try {
      expect(canRunLocalCodex(localReq, runtime, true, true)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
    const args = process.argv;
    process.argv = [...args, '--safe-mode'];
    try {
      expect(canRunLocalCodex(localReq, runtime, true, true)).toBe(false);
    } finally {
      process.argv = args;
    }
    expect(
      canRunLocalCodex(
        localReq,
        {
          ...runtime,
          routeFileSystemFactory: {
            sshWorkspace: { host: 'remote', directory: '/srv/project' },
          },
        } as unknown as WorkspaceRuntime,
        true,
        true,
      ),
    ).toBe(false);
  });
  it('refuses local Codex admission for SSH workspaces', async () => {
    const app = await setup({
      enabled: false,
      local: true,
      sshWorkspace: { host: 'remote', directory: '/srv/project' },
    });
    const info = await request(app).get(`${BASE}/codex`);
    expect(info.status).toBe(403);
    expect(info.body).toMatchObject({ error: 'codex_not_allowed' });
    const submitted = await request(app)
      .post(`${BASE}/codex`)
      .send({ text: '@codex hi', clientMessageId: 'm1' });
    expect(submitted.status).toBe(403);
    expect(submitted.body).toMatchObject({ error: 'codex_not_allowed' });
    expect(orchestrator.mention).not.toHaveBeenCalled();
  });
  it('keeps Codex controls usable after the session leaves the project root', async () => {
    const app = await setup({
      enabled: false,
      local: true,
      currentCwd: '/work/ws/sub',
    });
    const codex = {
      type: 'run',
      author: { agentId: 'builtin:codex' },
      runId: 'sr_codex_1',
    };
    orchestrator.snapshot.mockResolvedValueOnce([codex]);
    expect((await request(app).get(`${BASE}/runs`)).body.frames).toEqual([
      codex,
    ]);
    orchestrator.cancel.mockResolvedValueOnce(true);
    expect(
      (await request(app).post(`${BASE}/runs/sr_codex_1/cancel`)).status,
    ).toBe(200);
    orchestrator.stopAll.mockResolvedValueOnce(['sr_codex_1']);
    expect((await request(app).post(`${BASE}/stop`)).body).toEqual({
      stopped: ['sr_codex_1'],
    });
    const vote = await request(app)
      .post(`${BASE}/runs/sr_codex_1/permission/p1`)
      .send({ optionId: 'yes' });
    expect(vote.status).toBe(200);
    expect(orchestrator.stopAll).toHaveBeenCalledWith(SESSION, 'codex');
    expect(orchestrator.resolvePermission).toHaveBeenCalledWith(
      SESSION,
      'sr_codex_1',
      'p1',
      'yes',
      { fromLoopback: true },
    );
    // Starting or discovering Codex still requires the project root.
    expect((await request(app).post(`${BASE}/codex`)).status).toBe(409);
    expect((await request(app).get(`${BASE}/codex`)).status).toBe(409);
  });
  it('returns the run snapshot', async () => {
    orchestrator.snapshot.mockResolvedValue([{ type: 'run', runId: 'r1' }]);
    const res = await request(await setup()).get(`${BASE}/runs`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      frames: [{ type: 'run', runId: 'r1' }],
      authoritative: true,
    });
    expect(orchestrator.snapshot).toHaveBeenCalledWith(SESSION);
  });

  it('distinguishes a missing orchestrator from a recovered empty snapshot', async () => {
    const app = await setup();
    getOrchestrator.mockReturnValueOnce(undefined);
    expect((await request(app).get(`${BASE}/runs`)).body).toEqual({
      frames: [],
      authoritative: false,
    });
    orchestrator.snapshot.mockResolvedValue([]);
    expect((await request(app).get(`${BASE}/runs`)).body).toEqual({
      frames: [],
      authoritative: true,
    });
  });

  it('refuses when collaboration is off, the workspace untrusted, or the id bad', async () => {
    expect(
      (await request(await setup({ enabled: false })).get(`${BASE}/runs`)).body,
    ).toEqual({ error: 'agent_collaboration_disabled' });
    expect(
      (await request(await setup({ trusted: false })).get(`${BASE}/runs`))
        .status,
    ).toBe(403);
    const bad = await request(await setup()).get(
      '/workspaces/ws/agent/sessions/not-a-session/runs',
    );
    expect(bad.status).toBe(400);
    expect(bad.body).toEqual({ error: 'invalid_session_id' });
  });

  it('posts a mention and maps orchestrator refusals', async () => {
    const app = await setup();
    orchestrator.mention.mockResolvedValue({ recordId: 'rec-1', runs: [] });
    const ok = await request(app)
      .post(`${BASE}/mentions`)
      .send({ text: '@a hi', clientMessageId: 'm1' });
    expect(ok.status).toBe(202);
    expect(ok.body).toEqual({ recordId: 'rec-1', runs: [] });
    expect(orchestrator.mention).toHaveBeenCalledWith(SESSION, {
      text: '@a hi',
      clientMessageId: 'm1',
    });
    // The orchestrator handed to the route is told how to reach the
    // binding's `session_send` endpoint on loopback.
    const options = ensureOrchestrator.mock.calls.at(-1)![0] as {
      sessionSendUrl(sessionId: string, agentId: string): string;
    };
    expect(options).not.toHaveProperty('restoreSession');
    expect(options.sessionSendUrl(SESSION, 'ag_1')).toBe(
      `http://127.0.0.1:4170${sessionSendPath('ws', SESSION, 'ag_1')}`,
    );

    orchestrator.mention.mockRejectedValue(
      new SessionAgentError(400, 'no_agents_mentioned', 'No agents.', {
        unknown: ['x'],
      }),
    );
    const refused = await request(app)
      .post(`${BASE}/mentions`)
      .send({ text: 'hi', clientMessageId: 'm2' });
    expect(refused.status).toBe(400);
    expect(refused.body).toEqual({
      error: 'no_agents_mentioned',
      message: 'No agents.',
      unknown: ['x'],
    });
  });

  it('cancels, retries, stops and answers permissions', async () => {
    const app = await setup();
    orchestrator.cancel.mockResolvedValueOnce(true);
    expect((await request(app).post(`${BASE}/runs/r1/cancel`)).body).toEqual({
      cancelled: true,
    });
    orchestrator.cancel.mockResolvedValueOnce(false);
    expect((await request(app).post(`${BASE}/runs/r2/cancel`)).status).toBe(
      404,
    );

    orchestrator.retry.mockResolvedValueOnce({
      runId: 'r9',
      agentId: 'ag_1',
      status: 'queued',
    });
    const retried = await request(app).post(`${BASE}/runs/r1/retry`);
    expect(retried.status).toBe(202);
    expect(retried.body).toEqual({
      runId: 'r9',
      agentId: 'ag_1',
      status: 'queued',
    });
    expect(orchestrator.retry).toHaveBeenCalledWith(SESSION, 'r1');
    orchestrator.retry.mockRejectedValueOnce(
      new SessionAgentError(409, 'run_already_retried', 'Already.'),
    );
    const again = await request(app).post(`${BASE}/runs/r1/retry`);
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ error: 'run_already_retried' });

    orchestrator.stopAll.mockResolvedValueOnce(['r1', 'r2']);
    expect((await request(app).post(`${BASE}/stop`)).body).toEqual({
      stopped: ['r1', 'r2'],
    });

    const vote = await request(app)
      .post(`${BASE}/runs/r1/permission/p1`)
      .send({ optionId: 'yes' });
    expect(vote.status).toBe(200);
    expect(orchestrator.resolvePermission).toHaveBeenCalledWith(
      SESSION,
      'r1',
      'p1',
      'yes',
      { fromLoopback: true },
    );
  });

  it('authenticates session_send by the binding token on loopback', async () => {
    const app = await setup();
    const path = sessionSendPath('ws', SESSION, 'ag_1');
    const token = 'a'.repeat(64);

    const missing = await request(app).post(path).send({ text: 'hi' });
    expect(missing.status).toBe(401);
    expect(orchestrator.postFromAgent).not.toHaveBeenCalled();

    const sent = await request(app)
      .post(path)
      .set('Authorization', `Bearer ${token}`)
      .send({ text: 'hi' });
    expect(sent.status).toBe(200);
    expect(sent.body).toEqual({ sent: true });
    expect(orchestrator.postFromAgent).toHaveBeenCalledWith(
      SESSION,
      'ag_1',
      token,
      'hi',
    );

    orchestrator.postFromAgent.mockRejectedValueOnce(
      new SessionAgentError(409, 'run_not_running', 'Not running.'),
    );
    const idle = await request(app)
      .post(path)
      .set('Authorization', `Bearer ${token}`)
      .send({ text: 'hi' });
    expect(idle.status).toBe(409);
    expect(idle.body).toMatchObject({ error: 'run_not_running' });

    getOrchestrator.mockReturnValueOnce(undefined);
    const none = await request(app)
      .post(path)
      .set('Authorization', `Bearer ${token}`)
      .send({ text: 'hi' });
    expect(none.status).toBe(401);
  });

  it('does not expose paths when session_send fails unexpectedly', async () => {
    const app = await setup();
    const token = 'a'.repeat(64);
    orchestrator.postFromAgent.mockRejectedValueOnce(
      new Error("EACCES: permission denied, scandir '/srv/secret/agent-host'"),
    );
    const response = await request(app)
      .post(sessionSendPath('ws', SESSION, 'ag_1'))
      .set('Authorization', `Bearer ${token}`)
      .send({ text: 'hi' });
    expect(response.status).toBe(500);
    expect(response.body).toEqual({
      error: 'Session agents request failed.',
    });
    expect(response.text).not.toContain('/srv/secret');
  });

  it('tells the orchestrator why it is torn down', () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      let enabled = true;
      const runtime = {
        workspaceId: 'ws',
        workspaceCwd: '/work/ws',
        trusted: true,
        bridge: {},
      };
      const app = express();
      registerSessionAgentRoutes(app, {
        workspaceRegistry: {
          list: () => [runtime as unknown as WorkspaceRuntime],
        } as unknown as WorkspaceRegistry,
        mutate: () => (_req, _res, next) => next(),
        isAgentCollaborationEnabledFor: () => enabled,
      });
      apps.push(app);
      // Brought up at registration.
      expect(ensureOrchestrator).toHaveBeenCalledTimes(1);

      enabled = false;
      vi.advanceTimersByTime(5_000);
      expect(disposeSessionAgentOrchestrator).toHaveBeenCalledTimes(1);
      expect(disposeSessionAgentOrchestrator).toHaveBeenCalledWith(
        '/work/ws',
        'collaboration_disabled',
      );

      enabled = true;
      vi.advanceTimersByTime(5_000);
      expect(ensureOrchestrator).toHaveBeenCalledTimes(2);
      runtime.trusted = false;
      vi.advanceTimersByTime(5_000);
      expect(disposeSessionAgentOrchestrator).toHaveBeenCalledTimes(2);
      expect(disposeSessionAgentOrchestrator).toHaveBeenLastCalledWith(
        '/work/ws',
        'workspace_untrusted',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('advances paused wakes on an enabled teardown tick', () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const runtime = {
        workspaceId: 'ws',
        workspaceCwd: '/work/ws',
        trusted: true,
        bridge: {},
      };
      const app = express();
      registerSessionAgentRoutes(app, {
        workspaceRegistry: {
          list: () => [runtime as unknown as WorkspaceRuntime],
        } as unknown as WorkspaceRegistry,
        mutate: () => (_req, _res, next) => next(),
        isAgentCollaborationEnabledFor: () => true,
      });
      apps.push(app);
      orchestrator.ready.mockClear();
      orchestrator.hasPausedWakes.mockReturnValueOnce(true);
      vi.advanceTimersByTime(5_000);
      expect(orchestrator.ready).toHaveBeenCalledTimes(1);
    } finally {
      orchestrator.hasPausedWakes.mockReturnValue(false);
      vi.useRealTimers();
    }
  });

  it('keeps built-in Codex work when collaboration is turned off', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const diagnostics = await import('../session-agents/codex-diagnostics.js');
    const resolve = vi.spyOn(diagnostics, 'localCodex').mockReturnValue({
      executable: '/work/ws/bin/codex',
      env: { PATH: '/work/ws/bin' },
    });
    const probe = vi
      .spyOn(diagnostics, 'probeLocalCodex')
      .mockResolvedValue({ program: 'codex', available: true });
    try {
      let enabled = true;
      const bridge = {
        listWorkspaceSessions: vi.fn(() => [
          { sessionId: 'agent-session', sourceType: 'agent' },
          { sessionId: 'chat-session', sourceType: 'default' },
        ]),
        cancelSession: vi.fn(async () => {}),
        closeSession: vi.fn(async () => {}),
        getSessionSummary: () => ({ workspaceCwd: '/work/ws' }),
        getSessionCurrentCwd: () => '/work/ws',
      };
      const runtime = {
        workspaceId: 'ws',
        workspaceCwd: '/work/ws',
        trusted: true,
        env: { effectiveEnv: {} },
        bridge,
      };
      const registry = {
        list: () => [runtime],
        resolveLiveSessionOwner: (id: string) =>
          id === SESSION ? { kind: 'found', runtime } : { kind: 'not_found' },
      };
      const app = express();
      app.use(express.json());
      registerSessionAgentRoutes(app, {
        workspaceRegistry: registry as unknown as WorkspaceRegistry,
        mutate: () => (_req, _res, next) => next(),
        isAgentCollaborationEnabledFor: () => enabled,
        allowLocalCodex: true,
        trustedLoopbackMode: true,
      });
      apps.push(app);
      orchestrator.mention.mockResolvedValueOnce({ recordId: 'r', runs: [] });

      enabled = false;
      const accepted = await request(await listenForRouteTest(app))
        .post(`${BASE}/codex`)
        .send({ text: '@codex hi', clientMessageId: 'm1' });
      expect(accepted.status).toBe(202);
      expect(orchestrator.mention).toHaveBeenCalledWith(SESSION, {
        text: '@codex hi',
        clientMessageId: 'm1',
        builtinCodex: true,
      });

      orchestrator.hasLiveBuiltinRuns.mockReturnValue(true);
      vi.advanceTimersByTime(5_000);
      expect(disposeSessionAgentOrchestrator).not.toHaveBeenCalled();
      expect(orchestrator.stopCollaborationRuns).toHaveBeenCalledTimes(1);
      await vi.waitFor(() =>
        expect(bridge.closeSession).toHaveBeenCalledWith('agent-session'),
      );
    } finally {
      orchestrator.hasLiveBuiltinRuns.mockReturnValue(false);
      resolve.mockRestore();
      probe.mockRestore();
      vi.useRealTimers();
    }
  });

  it("closes the agents' hidden sessions when collaboration is turned off", async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      let enabled = true;
      const bridge = {
        listWorkspaceSessions: vi.fn(() => [
          { sessionId: 'agent-session', sourceType: 'agent' },
          { sessionId: 'chat-session', sourceType: 'default' },
        ]),
        cancelSession: vi.fn(async () => {}),
        closeSession: vi.fn(async () => {}),
      };
      const runtime = {
        workspaceId: 'ws',
        workspaceCwd: '/work/ws',
        trusted: true,
        bridge,
      };
      const app = express();
      registerSessionAgentRoutes(app, {
        workspaceRegistry: {
          list: () => [runtime as unknown as WorkspaceRuntime],
        } as unknown as WorkspaceRegistry,
        mutate: () => (_req, _res, next) => next(),
        isAgentCollaborationEnabledFor: () => enabled,
      });
      apps.push(app);

      enabled = false;
      vi.advanceTimersByTime(5_000);
      await new Promise((resolve) => setImmediate(resolve));
      expect(bridge.cancelSession).toHaveBeenCalledWith('agent-session');
      expect(bridge.closeSession).toHaveBeenCalledWith('agent-session');
      expect(bridge.closeSession).not.toHaveBeenCalledWith('chat-session');
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves the agent sessions alone when agents stop for any other reason', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const bridge = {
        listWorkspaceSessions: vi.fn(() => [
          { sessionId: 'agent-session', sourceType: 'agent' },
        ]),
        cancelSession: vi.fn(async () => {}),
        closeSession: vi.fn(async () => {}),
      };
      const runtime = {
        workspaceId: 'ws',
        workspaceCwd: '/work/ws-untrusted',
        trusted: true,
        bridge,
      };
      const app = express();
      registerSessionAgentRoutes(app, {
        workspaceRegistry: {
          list: () => [runtime as unknown as WorkspaceRuntime],
        } as unknown as WorkspaceRegistry,
        mutate: () => (_req, _res, next) => next(),
        isAgentCollaborationEnabledFor: () => true,
      });
      apps.push(app);

      // Torn down for a reason other than opting out: sessions a person may
      // still reach are not the agents' to close.
      runtime.trusted = false;
      vi.advanceTimersByTime(5_000);
      await new Promise((resolve) => setImmediate(resolve));

      expect(disposeSessionAgentOrchestrator).toHaveBeenCalledWith(
        '/work/ws-untrusted',
        'workspace_untrusted',
      );
      expect(bridge.cancelSession).not.toHaveBeenCalled();
      expect(bridge.closeSession).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not expose filesystem paths when a request fails unexpectedly', async () => {
    const app = await setup();
    orchestrator.snapshot.mockRejectedValueOnce(
      new Error(
        "EACCES: permission denied, scandir '/srv/daemon/agent-host/sessions'",
      ),
    );

    const response = await request(app).get(`${BASE}/runs`);

    expect(response.status).toBe(500);
    expect(response.body).toEqual({
      error: 'Session agents request failed.',
    });
    expect(response.text).not.toContain('/srv/daemon');
  });

  it('logs unexpected failures to stderr when no daemon logger is attached', async () => {
    const stdio = await import('../support/utils/stdioHelpers.js');
    const write = vi
      .spyOn(stdio, 'writeStderrLine')
      .mockImplementation(() => {});
    try {
      const app = await setup();
      orchestrator.snapshot.mockRejectedValueOnce(
        new Error(
          "EACCES: permission denied, scandir '/srv/daemon/agent-host'",
        ),
      );
      const response = await request(app).get(`${BASE}/runs`);
      expect(response.status).toBe(500);
      expect(write).toHaveBeenCalledWith(
        expect.stringContaining('session agent request failed'),
      );
    } finally {
      write.mockRestore();
    }
  });
});

describe('session-events SSE admission (issue #17554)', () => {
  it('counts the agent event stream and refuses at the shared cap', async () => {
    const app = createApp({
      caps: resolveSseAdmissionCaps({
        maxConnections: 10,
        maxSseConnections: 1,
      }),
    });
    const server = createServer(app);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const port = (server.address() as AddressInfo).port;
    const url = `http://127.0.0.1:${port}/workspaces/ws/agent/session-events?sessionId=${SESSION}`;
    const before = getSseOccupancy();
    const controller = new AbortController();
    try {
      const first = await fetch(url, { signal: controller.signal });
      expect(first.status).toBe(200);
      expect(first.headers.get('content-type')).toContain('text/event-stream');
      await vi.waitFor(
        () => {
          expect(getSseOccupancy().bySurface.agentEvents).toBe(
            before.bySurface.agentEvents + 1,
          );
        },
        { timeout: 5_000 },
      );

      const second = await fetch(url, { signal: controller.signal });
      expect(second.status).toBe(503);
      expect(second.headers.get('retry-after')).toBe('5');
      expect(await second.json()).toEqual({
        error:
          'Daemon SSE connection limit reached (1/1). ' +
          'Retry after the Retry-After interval.',
        code: 'sse_connection_limit_exceeded',
        limit: 1,
        active: 1,
        scope: 'daemon',
      });
    } finally {
      controller.abort();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await vi.waitFor(
      () => {
        expect(getSseOccupancy().total).toBe(before.total);
      },
      { timeout: 5_000 },
    );
  });

  it('starts delivering collaborator frames when collaboration turns on', async () => {
    let enabled = false;
    const runtime = {
      workspaceId: 'ws',
      workspaceCwd: '/work/ws',
      trusted: true,
      env: { effectiveEnv: {} },
      bridge: {
        getSessionSummary: () => ({ workspaceCwd: '/work/ws' }),
        getSessionCurrentCwd: () => '/work/ws',
      },
    } as unknown as WorkspaceRuntime;
    const registry = {
      list: () => [runtime],
      resolveLiveSessionOwner: (id: string) =>
        id === SESSION ? { kind: 'found', runtime } : { kind: 'not_found' },
    } as unknown as WorkspaceRegistry;
    const app = express();
    registerSessionAgentRoutes(app, {
      workspaceRegistry: registry,
      mutate: () => (_req, _res, next) => next(),
      isAgentCollaborationEnabledFor: () => enabled,
      allowLocalCodex: true,
      trustedLoopbackMode: true,
    });
    apps.push(app);
    orchestrator.snapshot.mockResolvedValue([]);
    const server = createServer(app);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const port = (server.address() as AddressInfo).port;
    const url = `http://127.0.0.1:${port}/workspaces/ws/agent/session-events?sessionId=${SESSION}`;
    const controller = new AbortController();
    try {
      const response = await fetch(url, { signal: controller.signal });
      expect(response.status).toBe(200);
      await new Promise((resolve) => setTimeout(resolve, 20));
      enabled = true;
      getSessionAgentEventHub('/work/ws').publish({
        type: 'run',
        sessionId: SESSION,
        runId: 'r1',
        author: { agentId: 'ag_alice', name: 'alice' },
        status: 'queued',
        activityAt: 1,
      } as never);
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let received = '';
      const deadline = Date.now() + 2_000;
      while (!received.includes('"runId":"r1"') && Date.now() < deadline) {
        const chunk = await Promise.race([
          reader.read(),
          new Promise<'timeout'>((resolve) =>
            setTimeout(() => resolve('timeout'), 200),
          ),
        ]);
        if (chunk === 'timeout' || chunk.done) break;
        received += decoder.decode(chunk.value, { stream: true });
      }
      expect(received).toContain('"runId":"r1"');
      await reader.cancel();
    } finally {
      controller.abort();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
