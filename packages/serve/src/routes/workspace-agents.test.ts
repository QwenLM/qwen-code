/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import express, { type RequestHandler } from 'express';
import request from 'supertest';
import { listenForRouteTest } from './loopback.test-helper.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  enrollAgentHost,
  heartbeatAgentHost,
  issueAgentHostEnrollment,
  getAgentHostsFilePath,
  getAgentsDir,
  readAgentHosts,
  readWorkspaceAgents,
  updateWorkspaceAgents,
} from '@qwen-code/qwen-code-core/agents/workspace-agents/store.js';
import { createSquad } from '@qwen-code/qwen-code-core/agents/session-agents/squad-store.js';
import type { SessionAgentLiveRunSummary } from '../session-agents/orchestrator.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { registerWorkspaceAgentRoutes } from './workspace-agents.js';

const liveRuns = vi.hoisted(() => ({
  value: undefined as SessionAgentLiveRunSummary[] | undefined,
  ready: vi.fn(async () => {}),
  endRunsForRemovedHost: vi.fn(async () => 0),
  hasPendingCollaborationRecovery: vi.fn(() => false),
  hasGlobalCollaborationRecovery: vi.fn(() => false),
  hasActiveCollaborationRecovery: vi.fn(() => false),
}));

vi.mock('../session-agents/orchestrator.js', () => ({
  getSessionAgentOrchestrator: () =>
    liveRuns.value === undefined
      ? undefined
      : {
          liveRuns: async () => {
            await liveRuns.ready();
            return liveRuns.value;
          },
          ready: liveRuns.ready,
          endRunsForRemovedHost: liveRuns.endRunsForRemovedHost,
          hasPendingCollaborationRecovery:
            liveRuns.hasPendingCollaborationRecovery,
          hasGlobalCollaborationRecovery:
            liveRuns.hasGlobalCollaborationRecovery,
          hasActiveCollaborationRecovery:
            liveRuns.hasActiveCollaborationRecovery,
        },
}));

// The orchestrator a roster change has to create for itself when this daemon
// has not made one yet (the state right after a restart).
const ensuring = vi.hoisted(() => ({
  orchestrator: undefined as
    | { liveRuns: () => Promise<SessionAgentLiveRunSummary[]> }
    | undefined,
}));

vi.mock('./session-agents.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./session-agents.js')>()),
  ensureSessionAgentOrchestratorForRuntime: () => ensuring.orchestrator,
}));

// The real probe runs `claude --version` and friends; the route only needs
// its answer.
vi.mock('../session-agents/program-probe.js', () => ({
  probeAgentPrograms: async () => [
    { program: 'qwen', available: true },
    { program: 'claude', available: true, version: '2.1.0' },
    { program: 'codex', available: false, reason: 'not found' },
  ],
}));

let runtimeDir: string;

function bridgeStub(sessions: Array<Record<string, string>> = []) {
  return {
    closeSession: vi.fn().mockResolvedValue(undefined),
    cancelSession: vi.fn().mockResolvedValue(undefined),
    listWorkspaceSessions: vi.fn(() => sessions),
  } as unknown as WorkspaceRuntime['bridge'];
}

function appFor(runtime: WorkspaceRuntime) {
  const app = express();
  app.use(express.json());
  registerWorkspaceAgentRoutes(app, {
    workspaceRegistry: createWorkspaceRegistry([runtime]),
    mutate: () => ((_req, _res, next) => next()) as RequestHandler,
    isAgentCollaborationEnabledFor: () => true,
  });
  return listenForRouteTest(app);
}

function runtimeAt(workspaceCwd: string, bridge = bridgeStub()) {
  return {
    workspaceId: 'workspace',
    workspaceCwd,
    primary: true,
    trusted: true,
    bridge,
  } as WorkspaceRuntime;
}

beforeEach(async () => {
  runtimeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-route-'));
  Storage.setRuntimeBaseDir(runtimeDir);
  liveRuns.value = undefined;
  liveRuns.hasPendingCollaborationRecovery.mockReturnValue(false);
  liveRuns.hasGlobalCollaborationRecovery.mockReturnValue(false);
  liveRuns.hasActiveCollaborationRecovery.mockReturnValue(false);
  ensuring.orchestrator = undefined;
});

afterEach(async () => {
  Storage.setRuntimeBaseDir(null);
  await fs.rm(runtimeDir, { recursive: true, force: true });
});

it('answers 404 for a workspace whose settings have not opted in', async () => {
  const on = {
    workspaceId: 'on',
    workspaceCwd: path.join(runtimeDir, 'on'),
    primary: true,
    trusted: true,
    bridge: bridgeStub(),
  } as WorkspaceRuntime;
  const off = {
    workspaceId: 'off',
    workspaceCwd: path.join(runtimeDir, 'off'),
    primary: false,
    trusted: true,
    bridge: bridgeStub(),
  } as WorkspaceRuntime;
  const app = express();
  registerWorkspaceAgentRoutes(app, {
    workspaceRegistry: createWorkspaceRegistry([on, off]),
    mutate: () => ((_req, _res, next) => next()) as RequestHandler,
    isAgentCollaborationEnabledFor: (cwd) => cwd === on.workspaceCwd,
  });

  const server = await listenForRouteTest(app);
  await request(server)
    .get('/workspaces/off/agent/agents')
    .expect(404, { error: 'agent_collaboration_disabled' });
  // The enabled workspace answers the same route normally.
  await request(server).get('/workspaces/on/agent/agents').expect(200);

  // Nothing is written into the opted-out workspace.
  await expect(fs.stat(getAgentsDir(off.workspaceCwd))).rejects.toThrow();
});

it('reports local programs and agent status from the live session-agent runs', async () => {
  const workspaceCwd = path.join(runtimeDir, 'status');
  await updateWorkspaceAgents(workspaceCwd, () => [
    { id: 'ag_alice', name: 'alice', createdAt: 1 },
    { id: 'ag_bob', name: 'bob', createdAt: 2 },
    {
      id: 'ag_codex',
      name: 'coder',
      createdAt: 3,
      execution: { mode: 'local', provider: 'codex' },
    },
  ]);
  liveRuns.value = [
    {
      sessionId: 's1',
      runId: 'r1',
      agentId: 'ag_alice',
      status: 'running',
    },
    { sessionId: 's1', runId: 'r2', agentId: 'ag_bob', status: 'queued' },
  ];

  const response = await request(await appFor(runtimeAt(workspaceCwd)))
    .get('/workspaces/workspace/agent/agents')
    .expect(200);

  expect(response.body.runtime).toMatchObject({
    id: 'local',
    programs: ['qwen', 'claude'],
    runningTaskCount: 1,
    queuedTaskCount: 1,
  });
  expect(response.body.capabilities).toBeUndefined();
  const byId = Object.fromEntries(
    (response.body.agents as Array<{ id: string }>).map((agent) => [
      agent.id,
      agent,
    ]),
  );
  expect(byId['ag_alice']).toMatchObject({ status: 'working', waiting: 0 });
  expect(byId['ag_bob']).toMatchObject({ status: 'idle', waiting: 1 });
  // Codex is not installed here, so the agent cannot run.
  expect(byId['ag_codex']).toMatchObject({ status: 'offline' });
});

it('refuses to retire an agent while it has a live run', async () => {
  const workspaceCwd = path.join(runtimeDir, 'retire-live');
  await updateWorkspaceAgents(workspaceCwd, () => [
    { id: 'ag_alice', name: 'alice', createdAt: 1 },
  ]);
  liveRuns.value = [
    { sessionId: 's1', runId: 'r1', agentId: 'ag_alice', status: 'queued' },
  ];
  const app = await appFor(runtimeAt(workspaceCwd));

  await request(app)
    .delete('/workspaces/workspace/agent/agents/ag_alice')
    .expect(409, { error: 'agent_has_live_work' });
  expect((await readWorkspaceAgents(workspaceCwd))[0]?.retiredAt).toBe(
    undefined,
  );

  liveRuns.value = [];
  await request(app)
    .delete('/workspaces/workspace/agent/agents/ag_alice')
    .expect(200);
  expect((await readWorkspaceAgents(workspaceCwd))[0]?.retiredAt).toEqual(
    expect.any(Number),
  );
});

it('refuses to move an agent while it has a live session-agent run', async () => {
  const workspaceCwd = path.join(runtimeDir, 'move-live');
  await updateWorkspaceAgents(workspaceCwd, () => [
    { id: 'ag_alice', name: 'alice', createdAt: 1 },
  ]);
  liveRuns.value = [
    { sessionId: 's1', runId: 'r1', agentId: 'ag_alice', status: 'running' },
  ];

  await request(await appFor(runtimeAt(workspaceCwd)))
    .patch('/workspaces/workspace/agent/agents/ag_alice')
    .send({ execution: { mode: 'local', provider: 'claude' } })
    .expect(409, { error: 'agent_has_live_work' });
  expect(
    (await readWorkspaceAgents(workspaceCwd))[0]?.execution,
  ).toBeUndefined();
});

it('refuses to disable an agent whose queued run would be stranded', async () => {
  const workspaceCwd = path.join(runtimeDir, 'disable-queued');
  await updateWorkspaceAgents(workspaceCwd, () => [
    { id: 'ag_alice', name: 'alice', createdAt: 1 },
  ]);
  const app = await appFor(runtimeAt(workspaceCwd));
  liveRuns.value = [
    { sessionId: 's1', runId: 'r1', agentId: 'ag_alice', status: 'queued' },
  ];

  // A disabled agent is not addressable, so that run can never start and
  // nothing settles it: the agent could then neither run nor be retired.
  await request(app)
    .patch('/workspaces/workspace/agent/agents/ag_alice')
    .send({ enabled: false })
    .expect(409, { error: 'agent_has_live_work' });
  expect((await readWorkspaceAgents(workspaceCwd))[0]?.enabled).not.toBe(false);

  // A run already executing does not block the disable: it finishes.
  liveRuns.value = [
    { sessionId: 's1', runId: 'r1', agentId: 'ag_alice', status: 'running' },
  ];
  await request(app)
    .patch('/workspaces/workspace/agent/agents/ag_alice')
    .send({ enabled: false })
    .expect(200);
  expect((await readWorkspaceAgents(workspaceCwd))[0]?.enabled).toBe(false);
});

it('sees a run an earlier daemon left queued before a roster change', async () => {
  const workspaceCwd = path.join(runtimeDir, 'restart-live');
  await updateWorkspaceAgents(workspaceCwd, () => [
    { id: 'ag_alice', name: 'alice', createdAt: 1 },
  ]);
  // This daemon has not created the workspace's orchestrator yet, so the
  // roster routes have to create one — its startup recovery is what adopts
  // that run — instead of reading "no live runs" and retiring over it.
  ensuring.orchestrator = {
    liveRuns: async () => [
      {
        sessionId: 's1',
        runId: 'run_persisted_1',
        agentId: 'ag_alice',
        status: 'queued',
      },
    ],
  };

  await request(await appFor(runtimeAt(workspaceCwd)))
    .delete('/workspaces/workspace/agent/agents/ag_alice')
    .expect(409, { error: 'agent_has_live_work' });
  expect(
    (await readWorkspaceAgents(workspaceCwd))[0]?.retiredAt,
  ).toBeUndefined();

  ensuring.orchestrator = undefined;
  await request(await appFor(runtimeAt(workspaceCwd)))
    .delete('/workspaces/workspace/agent/agents/ag_alice')
    .expect(200);
});

it('disables an agent and reports it offline', async () => {
  const workspaceCwd = path.join(runtimeDir, 'disable-agent');
  await updateWorkspaceAgents(workspaceCwd, () => [
    { id: 'ag_alice', name: 'alice', createdAt: 1 },
  ]);
  const app = await appFor(runtimeAt(workspaceCwd));

  await request(app)
    .patch('/workspaces/workspace/agent/agents/ag_alice')
    .send({ enabled: false })
    .expect(200, { id: 'ag_alice', enabled: false, updated: true });

  // The 200 echoes the patch; the roster proves it was written (the store
  // answers 'updated' even when nothing was).
  expect((await readWorkspaceAgents(workspaceCwd))[0]?.enabled).toBe(false);

  const listed = await request(app)
    .get('/workspaces/workspace/agent/agents')
    .expect(200);
  expect(listed.body.agents[0]).toMatchObject({
    id: 'ag_alice',
    enabled: false,
    status: 'offline',
  });
});

it('removes a Host even when recovery fails, then cleans up its runs', async () => {
  const workspaceCwd = path.join(runtimeDir, 'remove-host-busy');
  const { token } = await issueAgentHostEnrollment(workspaceCwd);
  const { host } = await enrollAgentHost(workspaceCwd, {
    token,
    name: 'busy',
    workspaceCwd: '/remote/busy',
    providers: ['Qwen Code ACP'],
  });
  await updateWorkspaceAgents(workspaceCwd, () => [
    {
      id: 'ag_alice',
      name: 'alice',
      createdAt: 1,
      execution: { mode: 'managed-host', hostIds: [host.id] },
    },
  ]);
  liveRuns.value = [];
  liveRuns.ready.mockClear();
  liveRuns.endRunsForRemovedHost.mockClear();
  liveRuns.ready.mockRejectedValueOnce(
    new Error('Lock file is already being held'),
  );
  const app = await appFor(runtimeAt(workspaceCwd));
  await request(app)
    .delete(`/workspaces/workspace/agent/hosts/${host.id}`)
    .expect(200, { agentsMadeLocal: ['ag_alice'] });
  expect(liveRuns.endRunsForRemovedHost).toHaveBeenCalledWith(host.id, [
    'ag_alice',
  ]);
  expect(
    (await readAgentHosts(workspaceCwd)).some(
      (candidate) => candidate.id === host.id,
    ),
  ).toBe(false);
});

it('waits for orchestrator recovery before removing a Host', async () => {
  const workspaceCwd = path.join(runtimeDir, 'remove-host-ready');
  const { token } = await issueAgentHostEnrollment(workspaceCwd);
  const { host } = await enrollAgentHost(workspaceCwd, {
    token,
    name: 'gone',
    workspaceCwd: '/remote/gone',
    providers: ['Qwen Code ACP'],
  });
  await updateWorkspaceAgents(workspaceCwd, () => [
    {
      id: 'ag_alice',
      name: 'alice',
      createdAt: 1,
      execution: { mode: 'managed-host', hostIds: [host.id] },
    },
  ]);
  liveRuns.value = [];
  const order: string[] = [];
  liveRuns.ready.mockImplementationOnce(async () => {
    expect(
      (await readAgentHosts(workspaceCwd)).some(
        (candidate) => candidate.id === host.id,
      ),
    ).toBe(true);
    order.push('ready');
  });
  liveRuns.endRunsForRemovedHost.mockImplementationOnce(async () => {
    expect(
      (await readAgentHosts(workspaceCwd)).some(
        (candidate) => candidate.id === host.id,
      ),
    ).toBe(false);
    order.push('end');
    return 1;
  });

  await request(await appFor(runtimeAt(workspaceCwd)))
    .delete(`/workspaces/workspace/agent/hosts/${host.id}`)
    .expect(200, { agentsMadeLocal: ['ag_alice'] });
  expect(order).toEqual(['ready', 'end']);
});

it('refuses to remove a Host while collaboration recovery is incomplete', async () => {
  const workspaceCwd = path.join(runtimeDir, 'remove-host-recovering');
  const { token } = await issueAgentHostEnrollment(workspaceCwd);
  const { host } = await enrollAgentHost(workspaceCwd, {
    token,
    name: 'recovering',
    workspaceCwd: '/remote/recovering',
    providers: ['Qwen Code ACP'],
  });
  liveRuns.value = [];
  liveRuns.hasPendingCollaborationRecovery.mockReturnValue(true);
  liveRuns.hasActiveCollaborationRecovery.mockReturnValue(true);
  liveRuns.endRunsForRemovedHost.mockClear();
  const response = await request(await appFor(runtimeAt(workspaceCwd))).delete(
    `/workspaces/workspace/agent/hosts/${host.id}`,
  );
  expect(response.status).toBe(503);
  expect(response.headers['retry-after']).toBe('11');
  expect(response.body).toEqual({ error: 'session_agents_recovering' });
  expect(liveRuns.endRunsForRemovedHost).not.toHaveBeenCalled();
  expect(
    (await readAgentHosts(workspaceCwd)).some(
      (candidate) => candidate.id === host.id,
    ),
  ).toBe(true);
});

it('revokes a Host while an unrelated session stays unreadable', async () => {
  const workspaceCwd = path.join(runtimeDir, 'remove-host-unreadable');
  const { token } = await issueAgentHostEnrollment(workspaceCwd);
  const { host } = await enrollAgentHost(workspaceCwd, {
    token,
    name: 'unreadable',
    workspaceCwd: '/remote/unreadable',
    providers: ['Qwen Code ACP'],
  });
  liveRuns.value = [];
  liveRuns.hasPendingCollaborationRecovery.mockReturnValue(true);
  liveRuns.hasActiveCollaborationRecovery.mockReturnValue(false);
  liveRuns.endRunsForRemovedHost.mockClear();
  await request(await appFor(runtimeAt(workspaceCwd)))
    .delete(`/workspaces/workspace/agent/hosts/${host.id}`)
    .expect(200);
  expect(
    (await readAgentHosts(workspaceCwd)).some(
      (candidate) => candidate.id === host.id,
    ),
  ).toBe(false);
});

it('answers 409 when replacing a missing Agent Host', async () => {
  const workspaceCwd = path.join(runtimeDir, 'replace-missing');
  const response = await request(await appFor(runtimeAt(workspaceCwd)))
    .post('/workspaces/workspace/agent/hosts/enrollment')
    .send({ supersedesHostId: 'missing-host' });
  expect(response.status).toBe(409);
  expect(response.body).toEqual({
    error: 'Agent Host to replace not found.',
  });
});

it('answers 409 with retry guidance for a staged Host replacement', async () => {
  const workspaceCwd = path.join(runtimeDir, 'replace-pending');
  const first = await issueAgentHostEnrollment(workspaceCwd);
  const old = await enrollAgentHost(workspaceCwd, {
    token: first.token,
    name: 'old-host',
    workspaceCwd: '/remote/old',
    providers: ['Qwen Code ACP'],
  });
  const second = await issueAgentHostEnrollment(workspaceCwd);
  const replacement = await enrollAgentHost(workspaceCwd, {
    token: second.token,
    name: 'staged-host',
    workspaceCwd: '/remote/staged',
    providers: ['Qwen Code ACP'],
  });
  await issueAgentHostEnrollment(workspaceCwd, old.host.id);
  const hostsFile = getAgentHostsFilePath(workspaceCwd);
  const raw = JSON.parse(await fs.readFile(hostsFile, 'utf8'));
  raw.enrollment.replacementHostId = replacement.host.id;
  await fs.writeFile(hostsFile, JSON.stringify(raw));
  const response = await request(await appFor(runtimeAt(workspaceCwd)))
    .post('/workspaces/workspace/agent/hosts/enrollment')
    .send({});
  expect(response.status).toBe(409);
  expect(response.body).toMatchObject({
    error: expect.stringContaining(
      'Retry the pending Agent Host replacement first',
    ),
  });
  for (const hostId of [old.host.id, replacement.host.id]) {
    const removal = await request(await appFor(runtimeAt(workspaceCwd))).delete(
      `/workspaces/workspace/agent/hosts/${hostId}`,
    );
    expect(removal.status).toBe(409);
    expect(removal.body).toMatchObject({
      error: expect.stringContaining(
        'Retry the pending Agent Host replacement first',
      ),
    });
    expect(
      (await readAgentHosts(workspaceCwd)).some((host) => host.id === hostId),
    ).toBe(true);
  }
});

it('revokes a Host while recovery is unavailable without leaking details', async () => {
  const workspaceCwd = path.join(runtimeDir, 'remove-host-recovering-error');
  const { token } = await issueAgentHostEnrollment(workspaceCwd);
  const { host } = await enrollAgentHost(workspaceCwd, {
    token,
    name: 'recovering-error',
    workspaceCwd: '/remote/recovering-error',
    providers: ['Qwen Code ACP'],
  });
  liveRuns.value = [];
  liveRuns.endRunsForRemovedHost.mockClear();
  liveRuns.ready.mockRejectedValueOnce(
    Object.assign(
      new Error('Session agent state is still recovering; retry shortly.'),
      { status: 503, code: 'session_agents_recovering' },
    ),
  );
  const response = await request(await appFor(runtimeAt(workspaceCwd))).delete(
    `/workspaces/workspace/agent/hosts/${host.id}`,
  );
  expect(response.status).toBe(200);
  expect(response.body).toEqual({ agentsMadeLocal: [] });
  expect(response.text).not.toContain('still recovering');
  expect(liveRuns.endRunsForRemovedHost).toHaveBeenCalledWith(host.id, []);
  expect(
    (await readAgentHosts(workspaceCwd)).some(
      (candidate) => candidate.id === host.id,
    ),
  ).toBe(false);
});

it('refuses roster changes while collaboration recovery is incomplete', async () => {
  const workspaceCwd = path.join(runtimeDir, 'roster-recovering');
  await updateWorkspaceAgents(workspaceCwd, () => [
    { id: 'ag_alice', name: 'alice', createdAt: 1 },
  ]);
  liveRuns.value = [];
  liveRuns.hasPendingCollaborationRecovery.mockReturnValue(true);
  liveRuns.hasGlobalCollaborationRecovery.mockReturnValue(true);
  const response = await request(await appFor(runtimeAt(workspaceCwd))).delete(
    '/workspaces/workspace/agent/agents/ag_alice',
  );
  expect(response.status).toBe(503);
  expect(response.headers['retry-after']).toBe('11');
  expect(response.body).toEqual({ error: 'session_agents_recovering' });
  expect(
    (await readWorkspaceAgents(workspaceCwd))[0]?.retiredAt,
  ).toBeUndefined();
});

it('waits for recovery before refusing a roster change', async () => {
  const workspaceCwd = path.join(runtimeDir, 'roster-waits');
  await updateWorkspaceAgents(workspaceCwd, () => [
    { id: 'ag_alice', name: 'alice', createdAt: 1 },
  ]);
  liveRuns.value = [];
  liveRuns.hasPendingCollaborationRecovery.mockReturnValue(true);
  liveRuns.hasGlobalCollaborationRecovery.mockReturnValue(true);
  liveRuns.ready.mockImplementationOnce(async () => {
    liveRuns.hasPendingCollaborationRecovery.mockReturnValue(false);
    liveRuns.hasGlobalCollaborationRecovery.mockReturnValue(false);
  });
  const response = await request(await appFor(runtimeAt(workspaceCwd))).delete(
    '/workspaces/workspace/agent/agents/ag_alice',
  );
  expect(response.status).toBe(200);
  expect(liveRuns.ready).toHaveBeenCalled();
  expect((await readWorkspaceAgents(workspaceCwd))[0]?.retiredAt).toBeTypeOf(
    'number',
  );
});

it('allows roster changes when only another session is still unrecovered', async () => {
  const workspaceCwd = path.join(runtimeDir, 'roster-session-unrecovered');
  await updateWorkspaceAgents(workspaceCwd, () => [
    { id: 'ag_alice', name: 'alice', createdAt: 1 },
  ]);
  liveRuns.value = [];
  liveRuns.hasPendingCollaborationRecovery.mockReturnValue(true);
  liveRuns.hasGlobalCollaborationRecovery.mockReturnValue(false);
  const response = await request(await appFor(runtimeAt(workspaceCwd))).delete(
    '/workspaces/workspace/agent/agents/ag_alice',
  );
  expect(response.status).toBe(200);
  expect((await readWorkspaceAgents(workspaceCwd))[0]?.retiredAt).toBeTypeOf(
    'number',
  );
});

it('maps a failing recovery scan on roster changes to a retryable 503', async () => {
  const workspaceCwd = path.join(runtimeDir, 'roster-scan-fails');
  await updateWorkspaceAgents(workspaceCwd, () => [
    { id: 'ag_alice', name: 'alice', createdAt: 1 },
  ]);
  liveRuns.value = [];
  liveRuns.ready.mockRejectedValueOnce(
    Object.assign(
      new Error('Session agent state is still recovering; retry shortly.'),
      { status: 503, code: 'session_agents_recovering' },
    ),
  );
  const response = await request(await appFor(runtimeAt(workspaceCwd))).delete(
    '/workspaces/workspace/agent/agents/ag_alice',
  );
  expect(response.status).toBe(503);
  expect(response.headers['retry-after']).toBe('11');
  expect(response.body).toEqual({ error: 'session_agents_recovering' });
  expect(response.text).not.toContain('/agent-host');
  expect(
    (await readWorkspaceAgents(workspaceCwd))[0]?.retiredAt,
  ).toBeUndefined();
});

it('hides unexpected errors from roster writes', async () => {
  const workspaceCwd = path.join(runtimeDir, 'roster-generic-error');
  await updateWorkspaceAgents(workspaceCwd, () => [
    { id: 'ag_alice', name: 'alice', createdAt: 1 },
  ]);
  liveRuns.value = [];
  liveRuns.ready.mockRejectedValueOnce(
    new Error("EACCES: permission denied, scandir '/srv/secret/agent-host'"),
  );
  const response = await request(await appFor(runtimeAt(workspaceCwd))).delete(
    '/workspaces/workspace/agent/agents/ag_alice',
  );
  expect(response.status).toBe(500);
  expect(response.body).toEqual({ error: 'Workspace agent request failed.' });
  expect(response.text).not.toContain('/srv/secret');
});

it('ends the runs a removed Host leaves stranded', async () => {
  const workspaceCwd = path.join(runtimeDir, 'remove-host');
  const { token } = await issueAgentHostEnrollment(workspaceCwd);
  const { host } = await enrollAgentHost(workspaceCwd, {
    token,
    name: 'gone',
    workspaceCwd: '/remote/gone',
    providers: ['Qwen Code ACP'],
  });
  await updateWorkspaceAgents(workspaceCwd, () => [
    {
      id: 'ag_alice',
      name: 'alice',
      createdAt: 1,
      execution: { mode: 'managed-host', hostIds: [host.id] },
    },
  ]);
  liveRuns.value = [];

  await request(await appFor(runtimeAt(workspaceCwd)))
    .delete(`/workspaces/workspace/agent/hosts/${host.id}`)
    .expect(200, { agentsMadeLocal: ['ag_alice'] });
  expect(liveRuns.endRunsForRemovedHost).toHaveBeenCalledWith(host.id, [
    'ag_alice',
  ]);
});

it('answers a committed host removal even when ending its runs fails', async () => {
  const workspaceCwd = path.join(runtimeDir, 'remove-host-dirty-sessions');
  const { token } = await issueAgentHostEnrollment(workspaceCwd);
  const { host } = await enrollAgentHost(workspaceCwd, {
    token,
    name: 'gone',
    workspaceCwd: '/remote/gone',
    providers: ['Qwen Code ACP'],
  });
  await updateWorkspaceAgents(workspaceCwd, () => [
    {
      id: 'ag_alice',
      name: 'alice',
      createdAt: 1,
      execution: { mode: 'managed-host', hostIds: [host.id] },
    },
  ]);
  liveRuns.value = [];
  // The post-commit cleanup stumbles on a damaged session-agents file.
  liveRuns.endRunsForRemovedHost.mockRejectedValueOnce(
    new Error('Malformed JSON in sessions/s1.json'),
  );
  // The route logs the cleanup failure to stderr instead of answering 5xx.
  const stderr = vi
    .spyOn(process.stderr, 'write')
    .mockImplementation(() => true);

  try {
    await request(await appFor(runtimeAt(workspaceCwd)))
      .delete(`/workspaces/workspace/agent/hosts/${host.id}`)
      .expect(200, { agentsMadeLocal: ['ag_alice'] });

    expect(
      stderr.mock.calls.some(([chunk]) =>
        String(chunk).includes('Malformed JSON in sessions/s1.json'),
      ),
    ).toBe(true);
  } finally {
    stderr.mockRestore();
  }

  expect(
    (await readAgentHosts(workspaceCwd)).some(
      (candidate) => candidate.id === host.id,
    ),
  ).toBe(false);
});

it("closes only the retired agent's hidden sessions", async () => {
  const workspaceCwd = path.join(runtimeDir, 'retire-sessions');
  const bridge = bridgeStub([
    { sessionId: 'alice-session', sourceType: 'agent', sourceId: 'ag_alice' },
    { sessionId: 'bob-session', sourceType: 'agent', sourceId: 'ag_bob' },
  ]);
  await updateWorkspaceAgents(workspaceCwd, () => [
    { id: 'ag_alice', name: 'alice', createdAt: 1 },
    { id: 'ag_bob', name: 'bob', createdAt: 2 },
  ]);

  await request(await appFor(runtimeAt(workspaceCwd, bridge)))
    .delete('/workspaces/workspace/agent/agents/ag_bob')
    .expect(200);

  expect(bridge.closeSession).toHaveBeenCalledWith('bob-session');
  expect(bridge.closeSession).not.toHaveBeenCalledWith('alice-session');
});

it('refuses a local program this machine does not have', async () => {
  const workspaceCwd = path.join(runtimeDir, 'local-program');
  const app = await appFor(runtimeAt(workspaceCwd));

  await request(app)
    .post('/workspaces/workspace/agent/agents')
    .send({ name: 'coder', execution: { mode: 'local', provider: 'codex' } })
    .expect(400, { error: 'program_unavailable' });
  await request(app)
    .post('/workspaces/workspace/agent/agents')
    .send({ name: 'claude', execution: { mode: 'local', provider: 'claude' } })
    .expect(200);
  expect((await readWorkspaceAgents(workspaceCwd))[0]?.execution).toEqual({
    mode: 'local',
    provider: 'claude',
  });
});

it('refuses an agent named like a squad', async () => {
  const workspaceCwd = path.join(runtimeDir, 'squad-name');
  await updateWorkspaceAgents(workspaceCwd, () => [
    { id: 'ag_lead', name: 'lead', createdAt: 1 },
  ]);
  await createSquad(workspaceCwd, { name: 'crew', leaderAgentId: 'ag_lead' });

  await request(await appFor(runtimeAt(workspaceCwd)))
    .post('/workspaces/workspace/agent/agents')
    .send({ name: 'Crew' })
    .expect(409, { error: 'A squad named "Crew" already exists.' });
  expect(
    (await readWorkspaceAgents(workspaceCwd)).map((agent) => agent.name),
  ).toEqual(['lead']);
});

it('shows an online host offering the bound program when the first host is offline', async () => {
  const workspaceCwd = path.join(runtimeDir, 'multi-host');
  const hosts: Array<{ id: string }> = [];
  for (const [name, providers] of [
    ['offline', ['Qwen Code ACP']],
    ['wrong-program', ['Codex']],
    ['available', ['Qwen Code ACP']],
  ] as const) {
    const { token } = await issueAgentHostEnrollment(workspaceCwd);
    const enrolled = await enrollAgentHost(workspaceCwd, {
      token,
      name,
      workspaceCwd: `/remote/${name}`,
      providers: [...providers],
    });
    hosts.push(enrolled.host);
    if (name !== 'offline') {
      await heartbeatAgentHost(
        workspaceCwd,
        enrolled.host.id,
        enrolled.secret,
        {
          workspaceCwd: `/remote/${name}`,
          providers: [...providers],
          protocol: 2,
        },
      );
    }
  }
  await updateWorkspaceAgents(workspaceCwd, () => [
    {
      id: 'ag_remote',
      name: 'remote',
      createdAt: 1,
      execution: {
        mode: 'managed-host',
        hostIds: hosts.map((host) => host.id),
        provider: 'qwen',
      },
    },
  ]);
  const runtime = {
    workspaceId: 'workspace',
    workspaceCwd,
    primary: true,
    trusted: true,
    bridge: bridgeStub(),
  } as WorkspaceRuntime;
  const app = express();
  registerWorkspaceAgentRoutes(app, {
    workspaceRegistry: createWorkspaceRegistry([runtime]),
    mutate: () => (_req, _res, next) => next(),
    isAgentCollaborationEnabledFor: () => true,
  });
  const response = await request(await listenForRouteTest(app))
    .get('/workspaces/workspace/agent/agents')
    .expect(200);
  expect(response.body.agents[0]).toMatchObject({
    status: 'idle',
    runtime: { id: hosts[2]!.id, label: 'available', status: 'online' },
  });
});

it.each([undefined, 1])(
  'does not advertise or bind a Host with legacy protocol %s',
  async (protocol) => {
    const workspaceCwd = path.join(runtimeDir, 'legacy-host');
    const { token } = await issueAgentHostEnrollment(workspaceCwd);
    const enrolled = await enrollAgentHost(workspaceCwd, {
      token,
      name: 'legacy',
      workspaceCwd: '/remote/legacy',
      providers: ['Qwen Code ACP'],
    });
    await heartbeatAgentHost(workspaceCwd, enrolled.host.id, enrolled.secret, {
      workspaceCwd: '/remote/legacy',
      providers: ['Qwen Code ACP'],
      ...(protocol !== undefined ? { protocol } : {}),
    });
    await updateWorkspaceAgents(workspaceCwd, () => [
      { id: 'ag_local', name: 'local', createdAt: 1 },
    ]);
    const app = await appFor(runtimeAt(workspaceCwd));
    const response = await request(app)
      .get('/workspaces/workspace/agent/agents')
      .expect(200);
    expect(response.body.runtimes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: enrolled.host.id,
          programs: [],
          status: 'offline',
        }),
      ]),
    );
    const execution = {
      mode: 'managed-host',
      hostIds: [enrolled.host.id],
    };
    await request(app)
      .post('/workspaces/workspace/agent/agents')
      .send({ name: 'remote', execution })
      .expect(400, { error: 'program_unavailable' });
    await request(app)
      .patch('/workspaces/workspace/agent/agents/ag_local')
      .send({ execution: { ...execution, provider: 'qwen' } })
      .expect(400, { error: 'program_unavailable' });
    expect(await readWorkspaceAgents(workspaceCwd)).toEqual([
      { id: 'ag_local', name: 'local', createdAt: 1 },
    ]);
  },
);

it.each(['qwen', 'claude'])(
  'allows inheriting an offline protocol-v2 Host program: %s',
  async (program) => {
    const workspaceCwd = path.join(runtimeDir, 'offline-v2-host');
    const { token } = await issueAgentHostEnrollment(workspaceCwd);
    const enrolled = await enrollAgentHost(workspaceCwd, {
      token,
      name: 'offline',
      workspaceCwd: '/remote/offline',
      providers: [program],
    });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1);
    try {
      await heartbeatAgentHost(
        workspaceCwd,
        enrolled.host.id,
        enrolled.secret,
        {
          workspaceCwd: '/remote/offline',
          providers: [program],
          protocol: 2,
        },
      );
    } finally {
      clock.mockRestore();
    }
    const app = await appFor(runtimeAt(workspaceCwd));
    const response = await request(app)
      .get('/workspaces/workspace/agent/agents')
      .expect(200);
    expect(response.body.runtimes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: enrolled.host.id,
          programs: [program],
          status: 'offline',
        }),
      ]),
    );
    const execution = { mode: 'managed-host', hostIds: [enrolled.host.id] };
    const created = await request(app)
      .post('/workspaces/workspace/agent/agents')
      .send({ name: 'remote', execution })
      .expect(200);
    await request(app)
      .patch(`/workspaces/workspace/agent/agents/${created.body.id}`)
      .send({ execution: { ...execution, provider: program } })
      .expect(200);
  },
);
