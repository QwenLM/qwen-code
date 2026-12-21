/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import { describe, expect, it, vi } from 'vitest';
import request from 'supertest';

vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', () => ({
  writeStderrLine: vi.fn(),
}));

import type {
  BridgeSessionGoal,
  BridgeSessionSummary,
} from '@qwen-code/acp-bridge';
import { writeStderrLine } from '@qwen-code/serve/support/utils/stdioHelpers.js';
import {
  createWorkspaceGenerationGuard,
  type WorkspaceRegistry,
} from '../workspace-registry.js';
import { ConversationRuntimeActivityGate } from '../conversations/conversation-runtime-activity.js';
import {
  registerGoalsRoutes,
  registerWorkspaceQualifiedGoalsRoutes,
  type GoalsSessionBridge,
  type RegisterGoalsRoutesDeps,
} from './goals.js';

const WORKSPACE = '/w';

const summary = (
  sessionId: string,
  overrides: Partial<BridgeSessionSummary> = {},
): BridgeSessionSummary => ({
  sessionId,
  workspaceCwd: WORKSPACE,
  createdAt: new Date(0).toISOString(),
  clientCount: 1,
  hasActivePrompt: false,
  ...overrides,
});

const activeGoal = (
  condition: string,
  overrides: Partial<NonNullable<BridgeSessionGoal['active']>> = {},
): BridgeSessionGoal => {
  const active = { condition, iterations: 0, setAt: 1000, ...overrides };
  return {
    snapshot: {
      v: 2,
      activity: 'idle',
      goal: {
        goalId: 'goal-1',
        revision: 1,
        objective: active.condition,
        status: 'active',
        evidenceCursor: { recordId: 'cursor-1' },
        turnCount: active.iterations,
        activeTimeMs: 0,
        tokensUsed: 0,
        createdAt: active.setAt,
        updatedAt: active.setAt,
        ...(active.lastReason ? { lastReason: active.lastReason } : {}),
      },
    },
    active,
  };
};

const goalWithStatus = (
  condition: string,
  status: 'paused' | 'blocked' | 'usage_limited' | 'complete',
): BridgeSessionGoal => {
  const base = activeGoal(condition);
  return {
    ...base,
    snapshot: {
      ...base.snapshot,
      goal: { ...base.snapshot.goal!, status },
    },
  };
};

const noGoal: BridgeSessionGoal = {
  snapshot: { v: 2, activity: 'idle', goal: null },
  active: null,
};

function makeApp(
  bridge: GoalsSessionBridge,
  overrides: Partial<RegisterGoalsRoutesDeps> = {},
) {
  const app = express();
  registerGoalsRoutes(app, { boundWorkspace: WORKSPACE, bridge, ...overrides });
  return app;
}

describe('GET /goals', () => {
  it('returns an empty list when no session has a goal', async () => {
    const app = makeApp({
      listWorkspaceSessions: () => [summary('s1'), summary('s2')],
      getSessionGoal: async () => noGoal,
    });

    const res = await request(app).get('/goals');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ v: 1, goals: [], droppedCount: 0 });
  });

  it('does not probe or expose the hidden agent host', async () => {
    const getSessionGoal = vi.fn(async () => noGoal);
    const app = makeApp({
      listWorkspaceSessions: () => [
        summary('visible'),
        summary('agent-host', { sourceType: 'agent-host' }),
      ],
      getSessionGoal,
    });

    const res = await request(app).get('/goals');

    expect(res.status).toBe(200);
    expect(getSessionGoal).toHaveBeenCalledOnce();
    expect(getSessionGoal).toHaveBeenCalledWith('visible');
    expect(res.body).toEqual({ v: 1, goals: [], droppedCount: 0 });
  });

  it('rejects reads when the live primary workspace is untrusted', async () => {
    const listWorkspaceSessions = vi.fn(() => []);
    const app = makeApp(
      {
        listWorkspaceSessions,
        getSessionGoal: async () => noGoal,
      },
      { isWorkspaceTrusted: () => false },
    );

    const res = await request(app).get('/goals');

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('untrusted_workspace');
    expect(listWorkspaceSessions).not.toHaveBeenCalled();
  });

  it('does not return goals after the captured generation closes', async () => {
    let releaseGoal!: (goal: BridgeSessionGoal) => void;
    const pendingGoal = new Promise<BridgeSessionGoal>((resolve) => {
      releaseGoal = resolve;
    });
    const generationGuard = createWorkspaceGenerationGuard();
    const getSessionGoal = vi.fn(() => pendingGoal);
    const app = makeApp(
      {
        listWorkspaceSessions: () => [summary('s1')],
        getSessionGoal,
      },
      {
        captureGenerationAssertion: () => () => generationGuard.assertOpen(),
      },
    );

    const response = request(app)
      .get('/goals')
      .then((result) => result);
    await vi.waitFor(() => expect(getSessionGoal).toHaveBeenCalledOnce());
    generationGuard.close();
    releaseGoal(activeGoal('stale goal'));
    const res = await response;

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('workspace_runtime_unavailable');
  });

  it('projects each active goal onto its session, newest first', async () => {
    const goals: Record<string, BridgeSessionGoal> = {
      s1: activeGoal('fix flaky tests', {
        iterations: 3,
        setAt: 1000,
        lastReason: 'two tests still fail',
      }),
      s2: activeGoal('raise coverage', { setAt: 2000 }),
    };
    const app = makeApp({
      listWorkspaceSessions: () => [
        summary('s1', { displayName: 'fix-ci' }),
        summary('s2', { hasActivePrompt: true }),
      ],
      getSessionGoal: async (id) => goals[id],
    });

    const res = await request(app).get('/goals');

    expect(res.status).toBe(200);
    expect(res.body.goals).toEqual([
      {
        sessionId: 's2',
        displayName: null,
        condition: 'raise coverage',
        iterations: 0,
        setAt: 2000,
        hasActivePrompt: true,
        snapshot: goals['s2'].snapshot,
      },
      {
        sessionId: 's1',
        displayName: 'fix-ci',
        condition: 'fix flaky tests',
        iterations: 3,
        setAt: 1000,
        lastReason: 'two tests still fail',
        hasActivePrompt: false,
        snapshot: goals['s1'].snapshot,
      },
    ]);
  });

  it.each(['paused', 'blocked', 'usage_limited'] as const)(
    'lists a %s goal so its controls stay reachable',
    async (status) => {
      // A stopped goal is exactly the one the user needs to find in order to
      // resume it; listing only active goals hides it from the Goals page.
      const goals: Record<string, BridgeSessionGoal> = {
        s1: goalWithStatus('resume me', status),
      };
      const app = makeApp({
        listWorkspaceSessions: () => [summary('s1')],
        getSessionGoal: async (id) => goals[id],
      });

      const res = await request(app).get('/goals');

      expect(res.status).toBe(200);
      expect(res.body.goals).toHaveLength(1);
      expect(res.body.goals[0]).toMatchObject({
        sessionId: 's1',
        condition: 'resume me',
      });
    },
  );

  it('filters out a completed goal', async () => {
    // Without the exclusion a finished goal is listed forever.
    const goals: Record<string, BridgeSessionGoal> = {
      s1: goalWithStatus('already done', 'complete'),
      s2: activeGoal('still running'),
    };
    const app = makeApp({
      listWorkspaceSessions: () => [summary('s1'), summary('s2')],
      getSessionGoal: async (id) => goals[id],
    });

    const res = await request(app).get('/goals');

    expect(res.status).toBe(200);
    expect(
      res.body.goals.map((goal: { sessionId: string }) => goal.sessionId),
    ).toEqual(['s2']);
  });

  it('drops a session whose probe rejects rather than failing the whole list', async () => {
    vi.mocked(writeStderrLine).mockClear();
    const app = makeApp({
      listWorkspaceSessions: () => [summary('dead'), summary('alive')],
      getSessionGoal: async (id) => {
        if (id === 'dead') throw new Error('Session not found: dead');
        return activeGoal('keep going');
      },
    });

    const res = await request(app).get('/goals');

    expect(res.status).toBe(200);
    expect(res.body.goals).toEqual([
      {
        sessionId: 'alive',
        displayName: null,
        condition: 'keep going',
        iterations: 0,
        setAt: 1000,
        hasActivePrompt: false,
        snapshot: activeGoal('keep going').snapshot,
      },
    ]);

    // An empty page and a page whose probes all failed look identical to the
    // client, so the drop must not be silent.
    expect(res.body.droppedCount).toBe(1);
    const logged = vi.mocked(writeStderrLine).mock.calls.map((c) => c[0]);
    expect(logged.join('\n')).toContain('could not probe 1 of 2 session(s)');
    expect(logged.join('\n')).toContain('dead: Session not found: dead');
  });

  it('reports a total brownout as dropped rather than as an empty workspace', async () => {
    // Without droppedCount the client cannot tell "no goals" from "we could not
    // ask", and users re-create goals that are already running.
    const app = makeApp({
      listWorkspaceSessions: () => [summary('a'), summary('b')],
      getSessionGoal: async () => {
        throw new Error('agent channel closed');
      },
    });

    const res = await request(app).get('/goals');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ v: 1, goals: [], droppedCount: 2 });
  });

  it('does not log when every probe succeeds', async () => {
    vi.mocked(writeStderrLine).mockClear();
    const app = makeApp({
      listWorkspaceSessions: () => [summary('s1')],
      getSessionGoal: async () => noGoal,
    });

    await request(app).get('/goals');

    expect(writeStderrLine).not.toHaveBeenCalled();
  });

  it('probes the live sessions concurrently, one call each', async () => {
    const getSessionGoal = vi.fn(async (_sessionId: string) => noGoal);
    const app = makeApp({
      listWorkspaceSessions: () => [
        summary('s1'),
        summary('s2'),
        summary('s3'),
      ],
      getSessionGoal,
    });

    await request(app).get('/goals');

    expect(getSessionGoal).toHaveBeenCalledTimes(3);
    expect(getSessionGoal.mock.calls.map((c) => c[0])).toEqual([
      's1',
      's2',
      's3',
    ]);
  });

  it('scopes the listing to the bound workspace', async () => {
    const listWorkspaceSessions = vi.fn(() => []);
    const app = makeApp({
      listWorkspaceSessions,
      getSessionGoal: async () => noGoal,
    });

    await request(app).get('/goals');

    expect(listWorkspaceSessions).toHaveBeenCalledWith(WORKSPACE);
  });

  it('returns 500 when enumerating sessions throws', async () => {
    const app = makeApp({
      listWorkspaceSessions: () => {
        throw new Error('bridge is shutting down');
      },
      getSessionGoal: async () => noGoal,
    });

    const res = await request(app).get('/goals');

    expect(res.status).toBe(500);
    expect(res.body.code).toBe('goals_read_failed');
  });

  it('caps how many sessions it probes at once', async () => {
    // Every probe is an IPC round-trip to a separate child process. A
    // workspace with many live sessions would otherwise open one per session
    // on every 10s poll from the Goals page.
    const sessions = Array.from({ length: 25 }, (_, i) => summary(`s${i}`));
    let inFlight = 0;
    let peak = 0;

    const app = makeApp({
      listWorkspaceSessions: () => sessions,
      getSessionGoal: async (id) => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        // Yield so every probe the pool started is counted as concurrent.
        await new Promise((resolve) => setTimeout(resolve, 1));
        inFlight--;
        return activeGoal(`goal ${id}`);
      },
    });

    const res = await request(app).get('/goals');

    expect(res.status).toBe(200);
    // All 25 are still probed — the cap bounds the burst, not the coverage.
    expect(res.body.goals).toHaveLength(25);
    expect(peak).toBe(10);
  });

  it('keeps a rejection attributed to the session that caused it', async () => {
    // Index alignment is what lets the drop log name the bad session. A
    // concurrency-limited fan-out that collects results out of order would
    // silently misattribute them.
    const sessions = [summary('good-1'), summary('bad'), summary('good-2')];
    const app = makeApp({
      listWorkspaceSessions: () => sessions,
      getSessionGoal: async (id) => {
        if (id === 'bad') throw new Error('child is wedged');
        return activeGoal(`goal ${id}`);
      },
    });

    const res = await request(app).get('/goals');

    expect(res.status).toBe(200);
    expect(res.body.droppedCount).toBe(1);
    expect(
      res.body.goals.map((g: { sessionId: string }) => g.sessionId),
    ).toEqual(expect.arrayContaining(['good-1', 'good-2']));
    expect(res.body.goals).toHaveLength(2);
  });
});

interface QualifiedGoalsRuntime {
  workspaceId: string;
  workspaceCwd: string;
  trusted: boolean;
  bridge: GoalsSessionBridge;
  provenance?: 'live-conversation';
  generationGuard?: ReturnType<typeof createWorkspaceGenerationGuard>;
  state?: 'active' | 'draining';
}

/** Both surfaces on one app, as in the real server: the primary behind
 * `/goals`, every registered workspace behind the qualified route. */
function makeQualifiedApp(
  runtimes: QualifiedGoalsRuntime[],
  options?: { conversationRuntimeActivity?: ConversationRuntimeActivityGate },
) {
  const entries = runtimes.map((runtime, index) => ({
    workspaceId: runtime.workspaceId,
    workspaceCwd: runtime.workspaceCwd,
    primary: index === 0,
    get internal() {
      return runtime.provenance === 'live-conversation';
    },
    state: runtime.state ?? ('active' as const),
    current: { runtime },
  }));
  const workspaceRegistry = {
    listEntries: () => entries.filter((entry) => !entry.internal),
    // The real registry hides internal entries from the plain accessors;
    // only the managed pair sees them (workspace-registry.ts).
    getEntryByWorkspaceId: (id: string) =>
      entries.find((entry) => entry.workspaceId === id && !entry.internal),
    getEntryByWorkspaceCwd: (cwd: string) =>
      entries.find((entry) => entry.workspaceCwd === cwd && !entry.internal),
    getManagedEntryByWorkspaceId: (id: string) =>
      entries.find((entry) => entry.workspaceId === id),
    getManagedEntryByWorkspaceCwd: (cwd: string) =>
      entries.find((entry) => entry.workspaceCwd === cwd),
  } as unknown as WorkspaceRegistry;
  const app = express();
  registerGoalsRoutes(app, {
    boundWorkspace: runtimes[0]!.workspaceCwd,
    bridge: runtimes[0]!.bridge,
  });
  registerWorkspaceQualifiedGoalsRoutes(app, {
    workspaceRegistry,
    ...(options?.conversationRuntimeActivity
      ? { conversationRuntimeActivity: options.conversationRuntimeActivity }
      : {}),
  });
  return app;
}

const qualified = (id: string) => `/workspaces/${id}/goals`;

describe('GET /workspaces/:workspace/goals', () => {
  const primaryBridge = (): GoalsSessionBridge => ({
    listWorkspaceSessions: vi.fn(() => [summary('p1')]),
    getSessionGoal: async () => activeGoal('primary goal'),
  });
  const secondaryBridge = (): GoalsSessionBridge => ({
    listWorkspaceSessions: vi.fn(() => [
      summary('s1', { workspaceCwd: '/w-secondary' }),
    ]),
    getSessionGoal: async () => activeGoal('secondary goal'),
  });

  it('lists the targeted workspace goals, not the primary ones', async () => {
    const secondary = secondaryBridge();
    const app = makeQualifiedApp([
      {
        workspaceId: 'id-primary',
        workspaceCwd: WORKSPACE,
        trusted: true,
        bridge: primaryBridge(),
      },
      {
        workspaceId: 'id-secondary',
        workspaceCwd: '/w-secondary',
        trusted: true,
        bridge: secondary,
      },
    ]);

    const res = await request(app).get(qualified('id-secondary'));

    expect(res.status).toBe(200);
    expect(res.body.goals).toHaveLength(1);
    expect(res.body.goals[0]).toMatchObject({
      sessionId: 's1',
      condition: 'secondary goal',
    });
    expect(res.body.droppedCount).toBe(0);
    // The real bridge returns [] for any cwd but its own, so a wrong cwd
    // would silently list nothing — pin the cwd the route hands over.
    expect(secondary.listWorkspaceSessions).toHaveBeenCalledWith(
      '/w-secondary',
    );
  });

  it('keeps the primary surface scoped to the primary workspace', async () => {
    const primary = primaryBridge();
    const app = makeQualifiedApp([
      {
        workspaceId: 'id-primary',
        workspaceCwd: WORKSPACE,
        trusted: true,
        bridge: primary,
      },
      {
        workspaceId: 'id-secondary',
        workspaceCwd: '/w-secondary',
        trusted: true,
        bridge: secondaryBridge(),
      },
    ]);

    const res = await request(app).get('/goals');

    expect(res.status).toBe(200);
    expect(res.body.goals).toHaveLength(1);
    expect(res.body.goals[0].condition).toBe('primary goal');
    // Pin the scoping decision itself: the primary route must enumerate the
    // primary cwd, not the secondary's (the real bridge returns [] otherwise).
    expect(primary.listWorkspaceSessions).toHaveBeenCalledWith(WORKSPACE);
  });

  it('resolves the primary workspace by id too', async () => {
    const app = makeQualifiedApp([
      {
        workspaceId: 'id-primary',
        workspaceCwd: WORKSPACE,
        trusted: true,
        bridge: primaryBridge(),
      },
    ]);

    const res = await request(app).get(qualified('id-primary'));

    expect(res.status).toBe(200);
    expect(res.body.goals[0].condition).toBe('primary goal');
  });

  it('resolves a workspace by absolute path selector', async () => {
    const secondary = secondaryBridge();
    const app = makeQualifiedApp([
      {
        workspaceId: 'id-primary',
        workspaceCwd: WORKSPACE,
        trusted: true,
        bridge: primaryBridge(),
      },
      {
        workspaceId: 'id-secondary',
        workspaceCwd: '/w-secondary',
        trusted: true,
        bridge: secondary,
      },
    ]);

    const res = await request(app).get(
      `/workspaces/${encodeURIComponent('/w-secondary')}/goals`,
    );

    expect(res.status).toBe(200);
    expect(res.body.goals[0].condition).toBe('secondary goal');
    expect(secondary.listWorkspaceSessions).toHaveBeenCalledWith(
      '/w-secondary',
    );
  });

  it('rejects an unregistered selector with workspace_mismatch', async () => {
    const app = makeQualifiedApp([
      {
        workspaceId: 'id-primary',
        workspaceCwd: WORKSPACE,
        trusted: true,
        bridge: primaryBridge(),
      },
    ]);

    const res = await request(app).get(qualified('not-registered'));

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('workspace_mismatch');
  });

  it('rejects an untrusted workspace without probing its sessions', async () => {
    const listWorkspaceSessions = vi.fn(() => []);
    const app = makeQualifiedApp([
      {
        workspaceId: 'id-primary',
        workspaceCwd: WORKSPACE,
        trusted: true,
        bridge: primaryBridge(),
      },
      {
        workspaceId: 'id-untrusted',
        workspaceCwd: '/w-untrusted',
        trusted: false,
        bridge: {
          listWorkspaceSessions,
          getSessionGoal: async () => noGoal,
        },
      },
    ]);

    const res = await request(app).get(qualified('id-untrusted'));

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('untrusted_workspace');
    expect(listWorkspaceSessions).not.toHaveBeenCalled();
  });

  it('answers 503 when the targeted runtime is not active', async () => {
    const app = makeQualifiedApp([
      {
        workspaceId: 'id-primary',
        workspaceCwd: WORKSPACE,
        trusted: true,
        bridge: primaryBridge(),
      },
      {
        workspaceId: 'id-draining',
        workspaceCwd: '/w-draining',
        trusted: true,
        state: 'draining',
        bridge: secondaryBridge(),
      },
    ]);

    const res = await request(app).get(qualified('id-draining'));

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('workspace_runtime_unavailable');
  });

  it('does not return goals after the runtime generation closes', async () => {
    let releaseGoal!: (goal: BridgeSessionGoal) => void;
    const pendingGoal = new Promise<BridgeSessionGoal>((resolve) => {
      releaseGoal = resolve;
    });
    const generationGuard = createWorkspaceGenerationGuard();
    const getSessionGoal = vi.fn(() => pendingGoal);
    const app = makeQualifiedApp([
      {
        workspaceId: 'id-primary',
        workspaceCwd: WORKSPACE,
        trusted: true,
        bridge: primaryBridge(),
      },
      {
        workspaceId: 'id-secondary',
        workspaceCwd: '/w-secondary',
        trusted: true,
        generationGuard,
        bridge: {
          listWorkspaceSessions: () => [
            summary('s1', { workspaceCwd: '/w-secondary' }),
          ],
          getSessionGoal,
        },
      },
    ]);

    const response = request(app)
      .get(qualified('id-secondary'))
      .then((result) => result);
    await vi.waitFor(() => expect(getSessionGoal).toHaveBeenCalledOnce());
    generationGuard.close();
    releaseGoal(activeGoal('stale goal'));
    const res = await response;

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('workspace_runtime_unavailable');
  });

  it('filters the hidden agent host on the qualified surface too', async () => {
    const getSessionGoal = vi.fn(async () => noGoal);
    const app = makeQualifiedApp([
      {
        workspaceId: 'id-primary',
        workspaceCwd: WORKSPACE,
        trusted: true,
        bridge: primaryBridge(),
      },
      {
        workspaceId: 'id-secondary',
        workspaceCwd: '/w-secondary',
        trusted: true,
        bridge: {
          listWorkspaceSessions: () => [
            summary('visible', { workspaceCwd: '/w-secondary' }),
            summary('agent-host', {
              workspaceCwd: '/w-secondary',
              sourceType: 'agent-host',
            }),
          ],
          getSessionGoal,
        },
      },
    ]);

    const res = await request(app).get(qualified('id-secondary'));

    expect(res.status).toBe(200);
    expect(getSessionGoal).toHaveBeenCalledOnce();
    expect(getSessionGoal).toHaveBeenCalledWith('visible');
  });

  it('drops failed probes and attributes the log to the qualified route', async () => {
    vi.mocked(writeStderrLine).mockClear();
    const app = makeQualifiedApp([
      {
        workspaceId: 'id-primary',
        workspaceCwd: WORKSPACE,
        trusted: true,
        bridge: primaryBridge(),
      },
      {
        workspaceId: 'id-secondary',
        workspaceCwd: '/w-secondary',
        trusted: true,
        bridge: {
          listWorkspaceSessions: () => [
            summary('dead', { workspaceCwd: '/w-secondary' }),
            summary('alive', { workspaceCwd: '/w-secondary' }),
          ],
          getSessionGoal: async (id) => {
            if (id === 'dead') throw new Error('Session not found: dead');
            return activeGoal('keep going');
          },
        },
      },
    ]);

    const res = await request(app).get(qualified('id-secondary'));

    expect(res.status).toBe(200);
    expect(res.body.droppedCount).toBe(1);
    expect(res.body.goals).toHaveLength(1);
    const logged = vi.mocked(writeStderrLine).mock.calls.map((c) => c[0]);
    // The label carries the resolved workspace id so an operator can tell
    // which project's listing dropped probes.
    expect(logged.join('\n')).toContain(
      'GET /workspaces/id-secondary/goals could not probe 1 of 2 session(s)',
    );
  });

  it('lists a live-conversation workspace read-only', async () => {
    const app = makeQualifiedApp(
      [
        {
          workspaceId: 'id-primary',
          workspaceCwd: WORKSPACE,
          trusted: true,
          bridge: primaryBridge(),
        },
        {
          workspaceId: 'id-conversations',
          workspaceCwd: '/w-conversations',
          trusted: true,
          provenance: 'live-conversation',
          bridge: {
            listWorkspaceSessions: () => [
              summary('live-1', { workspaceCwd: '/w-conversations' }),
            ],
            getSessionGoal: async () => activeGoal('conversation goal'),
          },
        },
      ],
      { conversationRuntimeActivity: new ConversationRuntimeActivityGate() },
    );

    const res = await request(app).get(qualified('id-conversations'));

    expect(res.status).toBe(200);
    expect(res.body.goals[0].condition).toBe('conversation goal');
  });

  it('answers 503 daemon_draining for a live-conversation listing once the gate is sealed', async () => {
    // The listing must run INSIDE the gate: a drain that seals the gate
    // refuses new work with the declared 503 instead of shutting the bridge
    // down under an in-flight probe fan-out (a partial 200 page). Removing
    // the gate.run() wrap reds this case.
    const gate = new ConversationRuntimeActivityGate();
    const app = makeQualifiedApp(
      [
        {
          workspaceId: 'id-primary',
          workspaceCwd: WORKSPACE,
          trusted: true,
          bridge: primaryBridge(),
        },
        {
          workspaceId: 'id-conversations',
          workspaceCwd: '/w-conversations',
          trusted: true,
          provenance: 'live-conversation',
          bridge: {
            listWorkspaceSessions: () => [
              summary('live-1', { workspaceCwd: '/w-conversations' }),
            ],
            getSessionGoal: async () => activeGoal('conversation goal'),
          },
        },
      ],
      { conversationRuntimeActivity: gate },
    );
    await gate.sealAndWait();

    const res = await request(app).get(qualified('id-conversations'));

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('daemon_draining');
  });

  it('makes a drain wait for an in-flight live-conversation listing', async () => {
    // The sealed-before case proves refusal; this one proves the drain
    // actually COUNTS the listing: sealAndWait() must stay pending while a
    // probe is in flight, then the listing completes with a full page.
    // Without the gate.run() wrap the seal resolves immediately (active 0)
    // and this case reds.
    const gate = new ConversationRuntimeActivityGate();
    let inFlight = false;
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const app = makeQualifiedApp(
      [
        {
          workspaceId: 'id-primary',
          workspaceCwd: WORKSPACE,
          trusted: true,
          bridge: primaryBridge(),
        },
        {
          workspaceId: 'id-conversations',
          workspaceCwd: '/w-conversations',
          trusted: true,
          provenance: 'live-conversation',
          bridge: {
            listWorkspaceSessions: () => [
              summary('live-1', { workspaceCwd: '/w-conversations' }),
            ],
            getSessionGoal: async () => {
              inFlight = true;
              await blocked;
              return activeGoal('conversation goal');
            },
          },
        },
      ],
      { conversationRuntimeActivity: gate },
    );

    // supertest is a thenable: attach immediately so the request fires.
    const listing = request(app)
      .get(qualified('id-conversations'))
      .then((res) => res);
    await vi.waitFor(() => expect(inFlight).toBe(true));

    let sealed = false;
    const drain = gate.sealAndWait().then(() => {
      sealed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(sealed).toBe(false);

    release();
    const res = await listing;
    await drain;

    expect(res.status).toBe(200);
    expect(res.body.goals).toHaveLength(1);
    expect(res.body.goals[0].condition).toBe('conversation goal');
    expect(res.body.droppedCount).toBe(0);
  });

  it('answers 503 conversation_runtime_unavailable for a live-conversation listing without a gate', async () => {
    // Mirrors the qualified scheduled-tasks surface: an active Conversations
    // runtime cannot be listed when the daemon wired no activity gate.
    const app = makeQualifiedApp([
      {
        workspaceId: 'id-primary',
        workspaceCwd: WORKSPACE,
        trusted: true,
        bridge: primaryBridge(),
      },
      {
        workspaceId: 'id-conversations',
        workspaceCwd: '/w-conversations',
        trusted: true,
        provenance: 'live-conversation',
        bridge: {
          listWorkspaceSessions: () => [],
          getSessionGoal: async () => noGoal,
        },
      },
    ]);

    const res = await request(app).get(qualified('id-conversations'));

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('conversation_runtime_unavailable');
  });

  it('answers 503 conversation_runtime_unavailable when the Conversations runtime is not active', async () => {
    const app = makeQualifiedApp([
      {
        workspaceId: 'id-primary',
        workspaceCwd: WORKSPACE,
        trusted: true,
        bridge: primaryBridge(),
      },
      {
        workspaceId: 'id-conversations',
        workspaceCwd: '/w-conversations',
        trusted: true,
        provenance: 'live-conversation',
        state: 'draining',
        bridge: {
          listWorkspaceSessions: () => [],
          getSessionGoal: async () => noGoal,
        },
      },
    ]);

    const res = await request(app).get(qualified('id-conversations'));

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('conversation_runtime_unavailable');
  });
});
