/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import request from 'supertest';
import { listenForRouteTest } from './loopback.test-helper.js';
import { beforeEach, expect, it, vi } from 'vitest';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import { registerAgentHostTransportRoutes } from './agent-hosts.js';

const {
  heartbeat,
  authenticate,
  enroll,
  orchestrator,
  getOrchestrator,
  ensure,
} = vi.hoisted(() => {
  const orchestrator = {
    pickupForHost: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
    renewLease: vi.fn<
      (...args: unknown[]) => {
        ok: boolean;
        reason?: string;
        cancelled?: boolean;
      }
    >(),
    acceptHostEvents: vi.fn<(...args: unknown[]) => unknown>(),
    completeHostTurn: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
    decisionsForHost: vi.fn<(...args: unknown[]) => unknown[]>(),
    releaseHostAssignment: vi.fn<(...args: unknown[]) => boolean>(),
    ready: vi.fn(async () => {}),
    hasPendingCollaborationRecovery: vi.fn(() => false),
    hasPendingCollaborationRecoveryForSession: vi.fn(
      (_sessionId: string) => false,
    ),
    hasUnrecoveredSession: vi.fn((_sessionId: string) => false),
  };
  return {
    heartbeat: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
    authenticate: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
    enroll: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
    orchestrator,
    getOrchestrator: vi.fn<() => typeof orchestrator | undefined>(),
    ensure: vi.fn<(...args: unknown[]) => Promise<unknown[]>>(),
  };
});

vi.mock(
  '@qwen-code/qwen-code-core/agents/workspace-agents/store.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/qwen-code-core/agents/workspace-agents/store.js')
    >()),
    authenticateAgentHost: authenticate,
    heartbeatAgentHost: heartbeat,
    enrollAgentHost: enroll,
  }),
);
vi.mock('../session-agents/orchestrator.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../session-agents/orchestrator.js')
  >()),
  getSessionAgentOrchestrator: getOrchestrator,
}));
vi.mock('./session-agents.js', () => ({
  ensureSessionAgentOrchestratorForRuntime: () => undefined,
}));
vi.mock('../agent-host-program-agents.js', () => ({
  createHostProgramAgentEnsurer: () => ensure,
}));

const SECRET = 'a'.repeat(32);
const HOST = {
  id: 'host',
  name: 'mac',
  workspaceCwd: '/remote',
  providers: ['qwen', 'claude'],
  programs: [
    { program: 'qwen', available: true },
    { program: 'claude', available: true, version: '2.1.0' },
    { program: 'codex', available: false, reason: 'not installed' },
  ],
  protocol: 2,
  createdAt: 1,
};
const LEASE = {
  sessionId: 'session-1',
  runId: 'run-1',
  attempt: 1,
  leaseId: 'lease-1',
};

beforeEach(() => {
  vi.clearAllMocks();
  for (const fn of Object.values(orchestrator)) fn.mockReset();
  authenticate.mockResolvedValue(HOST);
  heartbeat.mockResolvedValue(HOST);
  getOrchestrator.mockReturnValue(orchestrator);
  orchestrator.decisionsForHost.mockReturnValue([]);
  ensure.mockResolvedValue([]);
});

async function setup() {
  const runtime = {
    workspaceId: 'workspace',
    workspaceCwd: '/work/selected',
    primary: false,
    trusted: true,
  } as WorkspaceRuntime;
  const registry = {
    list: () => [runtime],
  } as unknown as WorkspaceRegistry;
  const app = express();
  registerAgentHostTransportRoutes(app, registry, undefined, () => true);
  const server = await listenForRouteTest(app);
  const post = (route: string, input: unknown) =>
    request(server)
      .post(`/agent-hosts/workspace/host/${route}`)
      .set('Authorization', `AgentHost ${SECRET}`)
      .send(input as object);
  return {
    beat: (input: Record<string, unknown>) => post('heartbeat', input),
    events: (input: Record<string, unknown>) => post('events', input),
    result: (input: Record<string, unknown>) => post('result', input),
  };
}

it('omits unresolved recovering leases from heartbeat but keeps refusals', async () => {
  orchestrator.hasPendingCollaborationRecovery.mockReturnValue(true);
  orchestrator.renewLease
    .mockReturnValueOnce({ ok: false, reason: 'unknown_run' })
    .mockReturnValueOnce({ ok: false, reason: 'cancelled', cancelled: true })
    .mockReturnValueOnce({ ok: false, reason: 'lease_mismatch' });

  const { beat } = await setup();
  const response = await beat({
    workspaceCwd: '/remote',
    protocol: 2,
    providers: ['qwen'],
    runs: [
      { runId: 'run-1', attempt: 1, leaseId: 'lease-1' },
      { runId: 'run-2', attempt: 1, leaseId: 'lease-2' },
      { runId: 'run-3', attempt: 1, leaseId: 'lease-3' },
    ],
  });

  expect(response.status).toBe(200);
  expect(response.body.leases).toEqual([
    { runId: 'run-2', ok: false, cancelled: true },
    { runId: 'run-3', ok: false },
  ]);
});

it('keeps heartbeat successful while recovery is still failing', async () => {
  orchestrator.ready.mockRejectedValueOnce(
    new Error('Lock file is already being held'),
  );
  orchestrator.renewLease.mockReturnValue({
    ok: false,
    reason: 'unknown_run',
  });

  const { beat } = await setup();
  const response = await beat({
    workspaceCwd: '/remote',
    protocol: 2,
    providers: ['qwen'],
    runs: [{ runId: 'run-1', attempt: 1, leaseId: 'lease-1' }],
  });

  expect(response.status).toBe(200);
  expect(response.body.leases).toEqual([]);
  expect(orchestrator.renewLease).toHaveBeenCalledOnce();
});

it('does not confirm lease renewals while recovery fails the write path', async () => {
  orchestrator.ready.mockRejectedValueOnce(
    new Error('Lock file is already being held'),
  );
  orchestrator.renewLease.mockReturnValue({
    ok: true,
  });
  const { beat } = await setup();
  const response = await beat({
    workspaceCwd: '/remote',
    protocol: 2,
    providers: ['qwen'],
    runs: [
      {
        runId: 'run-1',
        attempt: 1,
        leaseId: 'lease-1',
        sessionId: '0f8fad5b-d9cb-469f-a165-70867728950e',
      },
    ],
  });
  expect(response.status).toBe(200);
  expect(response.body.leases).toEqual([]);
});

it('suppresses unresolved leases only for their unrecovered session', async () => {
  orchestrator.hasPendingCollaborationRecovery.mockReturnValue(true);
  orchestrator.hasPendingCollaborationRecoveryForSession.mockImplementation(
    (sessionId) => sessionId === '0f8fad5b-d9cb-469f-a165-70867728950e',
  );
  orchestrator.renewLease.mockReturnValue({
    ok: false,
    reason: 'unknown_run',
  });
  const { beat } = await setup();
  const response = await beat({
    workspaceCwd: '/remote',
    protocol: 2,
    providers: ['qwen'],
    runs: [
      {
        runId: 'run-1',
        attempt: 1,
        leaseId: 'lease-1',
        sessionId: '0f8fad5b-d9cb-469f-a165-70867728950e',
      },
      {
        runId: 'run-2',
        attempt: 1,
        leaseId: 'lease-2',
        sessionId: '1f8fad5b-d9cb-469f-a165-70867728950e',
      },
    ],
  });
  expect(response.status).toBe(200);
  expect(response.body.leases).toEqual([{ runId: 'run-2', ok: false }]);
});

it('bounds omitted recovering leases to one Host lease term', async () => {
  let now = 1_000_000;
  const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    orchestrator.hasPendingCollaborationRecoveryForSession.mockReturnValue(
      true,
    );
    orchestrator.renewLease.mockReturnValue({
      ok: false,
      reason: 'unknown_run',
    });
    const { beat } = await setup();
    const input = {
      workspaceCwd: '/remote',
      protocol: 2,
      providers: ['qwen'],
      runs: [
        {
          runId: 'run-1',
          attempt: 1,
          leaseId: 'lease-1',
          sessionId: '0f8fad5b-d9cb-469f-a165-70867728950e',
        },
      ],
    };
    const first = await beat(input);
    expect(first.status).toBe(200);
    expect(first.body.leases).toEqual([]);
    now += 59_999;
    const during = await beat(input);
    expect(during.body.leases).toEqual([]);
    now += 1;
    const expired = await beat(input);
    expect(expired.body.leases).toEqual([{ runId: 'run-1', ok: false }]);
  } finally {
    nowSpy.mockRestore();
  }
});

it('keeps unknown results and events retryable for sessions pending recovery', async () => {
  const { result, events } = await setup();
  orchestrator.hasPendingCollaborationRecoveryForSession.mockImplementation(
    (sessionId) => sessionId === LEASE.sessionId,
  );
  orchestrator.completeHostTurn.mockResolvedValueOnce({
    ok: false,
    reason: 'unknown_run',
  });
  const input = {
    ...LEASE,
    result: { status: 'completed', outputText: 'answer' },
  };
  expect((await result(input)).status).toBe(503);

  orchestrator.acceptHostEvents.mockReturnValueOnce({
    ok: false,
    reason: 'unknown_run',
  });
  expect(
    (
      await events({
        ...LEASE,
        sequence: 1,
        events: [{ type: 'text_delta', text: 'hello' }],
      })
    ).status,
  ).toBe(503);

  orchestrator.hasPendingCollaborationRecoveryForSession.mockReturnValue(false);
  orchestrator.completeHostTurn.mockResolvedValueOnce({
    ok: false,
    reason: 'unknown_run',
  });
  expect((await result(input)).status).toBe(409);
});

it('treats workspace-global recovery as retryable for unknown events and results', async () => {
  const { result, events } = await setup();
  orchestrator.hasPendingCollaborationRecoveryForSession.mockReturnValue(true);
  orchestrator.hasUnrecoveredSession.mockReturnValue(false);
  orchestrator.completeHostTurn.mockResolvedValueOnce({
    ok: false,
    reason: 'unknown_run',
  });
  const input = {
    ...LEASE,
    result: { status: 'completed', outputText: 'answer' },
  };
  expect((await result(input)).status).toBe(503);
  orchestrator.acceptHostEvents.mockReturnValueOnce({
    ok: false,
    reason: 'unknown_run',
  });
  expect(
    (
      await events({
        ...LEASE,
        sequence: 1,
        events: [{ type: 'text_delta', text: 'hello' }],
      })
    ).status,
  ).toBe(503);
});

it('falls back to workspace-global recovery for an older orchestrator', async () => {
  const { result } = await setup();
  const scoped = orchestrator.hasPendingCollaborationRecoveryForSession;
  (
    orchestrator as {
      hasPendingCollaborationRecoveryForSession?: typeof scoped;
    }
  ).hasPendingCollaborationRecoveryForSession = undefined;
  try {
    orchestrator.hasPendingCollaborationRecovery.mockReturnValue(true);
    orchestrator.completeHostTurn.mockResolvedValueOnce({
      ok: false,
      reason: 'unknown_run',
    });
    const input = {
      ...LEASE,
      result: { status: 'completed', outputText: 'answer' },
    };
    expect((await result(input)).status).toBe(503);
    expect(orchestrator.hasPendingCollaborationRecovery).toHaveBeenCalledTimes(
      1,
    );
  } finally {
    orchestrator.hasPendingCollaborationRecoveryForSession = scoped;
  }
});
