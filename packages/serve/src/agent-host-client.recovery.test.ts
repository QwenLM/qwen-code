/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type {
  AgentAdapter,
  HostTurnAssignment,
  HostTurnResult,
} from '@qwen-code/qwen-code-core/agents/session-agents/contract.js';
import type { AcpSessionBridge } from './acp-session-bridge.js';
import {
  startAgentHostConnection,
  stopAgentHostConnection,
} from './agent-host-client.js';

const { getAdapter, openRelay } = vi.hoisted(() => ({
  getAdapter: vi.fn<(...args: unknown[]) => AgentAdapter>(),
  openRelay: vi.fn<(...args: unknown[]) => unknown>(),
}));

vi.mock('./agent-host-programs.js', () => ({
  getHostProgramProbe: async () => [
    { program: 'claude', available: true, version: '2.1.0' },
  ],
  availablePrograms: (probes: Array<{ program: string; available: boolean }>) =>
    probes.filter((probe) => probe.available).map((probe) => probe.program),
}));
vi.mock('./session-agents/adapters/index.js', () => ({ getAdapter }));
vi.mock('./agent-host-relay.js', () => ({
  openAgentHostRelayRun: openRelay,
  hasAgentHostRelay: () => true,
}));
vi.mock(
  '@qwen-code/qwen-code-core/agents/session-agents/binding-store.js',
  () => ({ updateSessionAgents: vi.fn(async () => ({})) }),
);

function assignment(runId: string): HostTurnAssignment {
  return {
    protocol: 2,
    sessionId: 'chat-1',
    runId,
    attempt: 1,
    leaseId: `lease-${runId}`,
    leaseExpiresAt: Date.now() + 60_000,
    agent: { agentId: 'ag_claude', name: 'claude-mac', program: 'claude' },
    program: 'claude',
    prompt: 'Look at the bug.',
  };
}

it('keeps retrying a result across a heartbeat that omits a recovering lease', async () => {
  const heartbeats: Array<Record<string, unknown>> = [];
  const resultAttempts: HostTurnResult[] = [];
  const results: HostTurnResult[] = [];
  const queue: HostTurnAssignment[] = [assignment('run-1')];
  let busyResults = 3;
  let pendingLeases = new Set(['run-1']);
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(init.body as string) : {};
    if (url.endsWith('/enroll')) {
      return Response.json({ host: { id: 'host-1' }, secret: 's'.repeat(43) });
    }
    if (url.endsWith('/heartbeat')) {
      heartbeats.push(body);
      return Response.json({
        host: { id: 'host-1' },
        leases: (body.runs ?? [])
          .filter((run: { runId: string }) => !pendingLeases.has(run.runId))
          .map((run: { runId: string }) => ({ runId: run.runId, ok: true })),
        decisions: [],
      });
    }
    if (url.endsWith('/decisions')) {
      return Response.json({ decisions: [] });
    }
    if (url.endsWith('/pickup')) {
      const next = queue.shift();
      if (next) return Response.json({ assignment: next });
      await new Promise((resolve) => setTimeout(resolve, 20));
      return new Response(null, { status: 204 });
    }
    if (url.endsWith('/events')) {
      return Response.json({ ok: true, decisions: [] });
    }
    if (url.endsWith('/result')) {
      resultAttempts.push(body);
      if (busyResults > 0) {
        busyResults--;
        return Response.json(
          { error: 'Agent Host result not applied.' },
          { status: 503 },
        );
      }
      results.push(body);
      pendingLeases = new Set();
      return Response.json({ ok: true });
    }
    return Response.json({ error: 'unexpected' }, { status: 500 });
  });

  const qwenHome = await fs.mkdtemp(path.join(os.tmpdir(), 'host-recover-'));
  vi.stubEnv('QWEN_HOME', qwenHome);
  vi.stubGlobal('fetch', fetchMock);
  const target = {
    serverUrl: 'http://127.0.0.1:18590',
    workspaceId: 'ws-test',
    workspaceCwd: qwenHome,
  };
  openRelay.mockReturnValue({
    url: 'http://127.0.0.1:1/agent-host-relay/runs/run-1/send',
    token: 'tok',
    close: () => {},
  });
  getAdapter.mockReturnValue({
    program: 'claude',
    async runTurn() {
      return { status: 'completed', outputText: 'done' };
    },
  });
  try {
    await startAgentHostConnection({
      ...target,
      bridge: {} as AcpSessionBridge,
      enrollmentToken: 'join-token',
    });
    await vi.waitFor(
      () => {
        expect(resultAttempts.length).toBeGreaterThanOrEqual(4);
        expect(heartbeats.length).toBeGreaterThanOrEqual(2);
        expect(results).toHaveLength(1);
      },
      { timeout: 12_000 },
    );
    expect(results[0]?.result).toMatchObject({
      status: 'completed',
      outputText: 'done',
    });
  } finally {
    stopAgentHostConnection(target);
    getAdapter.mockReset();
    openRelay.mockReset();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await fs.rm(qwenHome, { recursive: true, force: true });
  }
}, 15_000);

it('gives up a result upload after a full lease term of coordinator errors', async () => {
  const realNow = Date.now.bind(Date);
  let offset = 0;
  const nowSpy = vi
    .spyOn(Date, 'now')
    .mockImplementation(() => realNow() + offset);
  const queue: HostTurnAssignment[] = [assignment('run-1')];
  let resultAttempts = 0;
  const heartbeatsAfterResult: Array<Record<string, unknown>> = [];
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(init.body as string) : {};
    if (url.endsWith('/enroll')) {
      return Response.json({ host: { id: 'host-1' }, secret: 's'.repeat(43) });
    }
    if (url.endsWith('/heartbeat')) {
      if (resultAttempts > 0) heartbeatsAfterResult.push(body);
      return Response.json({
        host: { id: 'host-1' },
        leases: (body.runs ?? []).map((run: { runId: string }) => ({
          runId: run.runId,
          ok: true,
        })),
        decisions: [],
      });
    }
    if (url.endsWith('/decisions')) {
      return Response.json({ decisions: [] });
    }
    if (url.endsWith('/pickup')) {
      const next = queue.shift();
      if (next) return Response.json({ assignment: next });
      await new Promise((resolve) => setTimeout(resolve, 20));
      return new Response(null, { status: 204 });
    }
    if (url.endsWith('/events')) {
      return Response.json({ ok: true, decisions: [] });
    }
    if (url.endsWith('/result')) {
      resultAttempts++;
      return Response.json(
        { error: 'Agent Host result not applied.' },
        { status: 503 },
      );
    }
    return Response.json({ error: 'unexpected' }, { status: 500 });
  });

  const qwenHome = await fs.mkdtemp(path.join(os.tmpdir(), 'host-result-'));
  vi.stubEnv('QWEN_HOME', qwenHome);
  vi.stubGlobal('fetch', fetchMock);
  const target = {
    serverUrl: 'http://127.0.0.1:18590',
    workspaceId: 'ws-test',
    workspaceCwd: qwenHome,
  };
  openRelay.mockReturnValue({
    url: 'http://127.0.0.1:1/agent-host-relay/runs/run-1/send',
    token: 'tok',
    close: () => {},
  });
  getAdapter.mockReturnValue({
    program: 'claude',
    async runTurn() {
      return { status: 'completed', outputText: 'done' };
    },
  });
  try {
    await startAgentHostConnection({
      ...target,
      bridge: {} as AcpSessionBridge,
      enrollmentToken: 'join-token',
    });
    await vi.waitFor(() => expect(resultAttempts).toBeGreaterThanOrEqual(1), {
      timeout: 8_000,
    });
    offset = 90_000;
    await vi.waitFor(
      () =>
        expect(
          heartbeatsAfterResult.some(
            (body) =>
              !(body['runs'] as Array<{ runId: string }> | undefined)?.some(
                (run) => run.runId === 'run-1',
              ),
          ),
        ).toBe(true),
      { timeout: 12_000 },
    );
    const attempts = resultAttempts;
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(resultAttempts).toBe(attempts);
  } finally {
    stopAgentHostConnection(target);
    nowSpy.mockRestore();
    getAdapter.mockReset();
    openRelay.mockReset();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await fs.rm(qwenHome, { recursive: true, force: true });
  }
}, 20_000);

it('stops a turn when successful heartbeats stop renewing its lease', async () => {
  const realNow = Date.now.bind(Date);
  let offset = 0;
  const nowSpy = vi
    .spyOn(Date, 'now')
    .mockImplementation(() => realNow() + offset);
  let started = false;
  let aborted = false;
  const queue: HostTurnAssignment[] = [assignment('run-1')];
  const pendingLeases = new Set(['run-1']);
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(init.body as string) : {};
    if (url.endsWith('/enroll')) {
      return Response.json({ host: { id: 'host-1' }, secret: 's'.repeat(43) });
    }
    if (url.endsWith('/heartbeat')) {
      return Response.json({
        host: { id: 'host-1' },
        leases: (body.runs ?? [])
          .filter((run: { runId: string }) => !pendingLeases.has(run.runId))
          .map((run: { runId: string }) => ({ runId: run.runId, ok: true })),
        decisions: [],
      });
    }
    if (url.endsWith('/decisions')) {
      return Response.json({ decisions: [] });
    }
    if (url.endsWith('/pickup')) {
      const next = queue.shift();
      if (next) return Response.json({ assignment: next });
      await new Promise((resolve) => setTimeout(resolve, 20));
      return new Response(null, { status: 204 });
    }
    if (url.endsWith('/events')) {
      return Response.json({ ok: true, decisions: [] });
    }
    if (url.endsWith('/result')) {
      return Response.json(
        { error: 'Agent Host result not applied.' },
        { status: 503 },
      );
    }
    return Response.json({ error: 'unexpected' }, { status: 500 });
  });

  const qwenHome = await fs.mkdtemp(path.join(os.tmpdir(), 'host-expire-'));
  vi.stubEnv('QWEN_HOME', qwenHome);
  vi.stubGlobal('fetch', fetchMock);
  const target = {
    serverUrl: 'http://127.0.0.1:18590',
    workspaceId: 'ws-test',
    workspaceCwd: qwenHome,
  };
  openRelay.mockReturnValue({
    url: 'http://127.0.0.1:1/agent-host-relay/runs/run-1/send',
    token: 'tok',
    close: () => {},
  });
  getAdapter.mockReturnValue({
    program: 'claude',
    runTurn(input) {
      started = true;
      return new Promise((resolve) => {
        input.signal.addEventListener(
          'abort',
          () => {
            aborted = true;
            resolve({ status: 'cancelled', outputText: '' });
          },
          { once: true },
        );
      });
    },
  });
  try {
    await startAgentHostConnection({
      ...target,
      bridge: {} as AcpSessionBridge,
      enrollmentToken: 'join-token',
    });
    await vi.waitFor(() => expect(started).toBe(true), { timeout: 6_000 });
    offset = 90_000;
    await vi.waitFor(() => expect(aborted).toBe(true), { timeout: 9_000 });
  } finally {
    stopAgentHostConnection(target);
    nowSpy.mockRestore();
    getAdapter.mockReset();
    openRelay.mockReset();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await fs.rm(qwenHome, { recursive: true, force: true });
  }
}, 20_000);
