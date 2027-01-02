/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  PROTOCOL_VERSION,
  type InitializeResponse,
} from '@agentclientprotocol/sdk';
import {
  ACTIVE_WORK_ALLOW_SHELL_ONLY_HOLDS_PARAM,
  ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM,
  ACTIVE_WORK_HEARTBEAT_INTERVAL_MS,
  ACTIVE_WORK_HEARTBEAT_META_KEY,
  ACTIVE_WORK_HEARTBEAT_VERSION,
  ACTIVE_WORK_HOLD_CATEGORIES,
  ACTIVE_WORK_NOTIFICATION_METHOD,
} from './bridgeTypes.js';
import { SERVE_CONTROL_EXT_METHODS } from './status.js';
import {
  SUB_SESSION_SOURCE_TYPE,
  WORKSPACE_SEND_SOURCE_TYPE,
} from './session/session-source.js';
import { WS_A, makeBridge, makeChannel } from './internal/testUtils.js';

type ExtNotificationFn = (
  method: string,
  params: Record<string, unknown>,
) => Promise<void>;

async function sendActiveWorkSnapshot(
  handle: { agentConnection: { extNotification: ExtNotificationFn } },
  seq: number,
  sessions: Array<{
    sessionId: string;
    holds: Array<{ category: string; id: string }>;
    hasRunningBackgroundTasks?: boolean;
    finishedBackgroundTurnId?: string;
  }>,
): Promise<void> {
  await handle.agentConnection.extNotification(
    ACTIVE_WORK_NOTIFICATION_METHOD,
    {
      v: ACTIVE_WORK_HEARTBEAT_VERSION,
      seq,
      sessions,
    },
  );
}

const activeWorkCloseImpl = async (method: string) =>
  method === SERVE_CONTROL_EXT_METHODS.sessionClose
    ? { closed: true, holds: [] }
    : {};

function activeWorkInitializeResponse(
  overrides: Record<string, unknown> = {},
): InitializeResponse {
  return {
    protocolVersion: PROTOCOL_VERSION,
    agentInfo: { name: 'active-work-agent', version: '0' },
    authMethods: [],
    agentCapabilities: {},
    _meta: {
      [ACTIVE_WORK_HEARTBEAT_META_KEY]: {
        v: ACTIVE_WORK_HEARTBEAT_VERSION,
        intervalMs: ACTIVE_WORK_HEARTBEAT_INTERVAL_MS,
        categories: [...ACTIVE_WORK_HOLD_CATEGORIES],
        ...overrides,
      },
    },
  };
}

describe('unattached sub-session shell lifetime (#19252)', () => {
  it('(a) keeps an unattached sub-session background shell alive across turns while its parent session remains open', async () => {
    const closeCalls: Array<Record<string, unknown>> = [];
    const handle = makeChannel({
      initializeImpl: () => activeWorkInitializeResponse(),
      extMethodImpl: async (method, params) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
          closeCalls.push(params);
          return { closed: true, holds: [] };
        }
        return {};
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      sessionPromptSettledCloseGraceMs: 0,
    });
    const parent = await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'thread',
    });
    const child = await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'thread',
      parentSessionId: parent.sessionId,
    });

    await bridge.sendPrompt(
      child.sessionId,
      {
        sessionId: child.sessionId,
        prompt: [{ type: 'text', text: 'start dev server in background' }],
      },
      undefined,
      { clientId: child.clientId },
    );
    await sendActiveWorkSnapshot(handle, 1, [
      {
        sessionId: child.sessionId,
        holds: [{ category: 'shell', id: 'background-shells' }],
        hasRunningBackgroundTasks: true,
      },
    ]);
    await bridge.detachClient(child.sessionId, child.clientId);
    await new Promise((r) => setTimeout(r, 40));

    expect(
      bridge
        .listWorkspaceSessions(WS_A)
        .some((s) => s.sessionId === child.sessionId),
    ).toBe(true);
    expect(closeCalls).toEqual([]);
    await bridge.shutdown();
  });

  it('(b) cascades conditional close with the launcher still registered', async () => {
    const closeCalls: Array<Record<string, unknown>> = [];
    const handle = makeChannel({
      initializeImpl: () => activeWorkInitializeResponse(),
      extMethodImpl: async (method, params) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
          closeCalls.push(params);
          return { closed: true, holds: [] };
        }
        return {};
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      sessionPromptSettledCloseGraceMs: 60_000,
    });
    const parent = await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'thread',
    });
    const child = await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'thread',
      parentSessionId: parent.sessionId,
    });

    await sendActiveWorkSnapshot(handle, 1, [
      {
        sessionId: child.sessionId,
        holds: [{ category: 'shell', id: 'background-shells' }],
        hasRunningBackgroundTasks: true,
      },
    ]);
    await bridge.closeSession(parent.sessionId);
    await vi.waitFor(() =>
      expect(
        bridge
          .listWorkspaceSessions(WS_A)
          .some((s) => s.sessionId === child.sessionId),
      ).toBe(false),
    );
    expect(closeCalls).toContainEqual(
      expect.objectContaining({
        sessionId: child.sessionId,
        [ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM]: true,
        [ACTIVE_WORK_ALLOW_SHELL_ONLY_HOLDS_PARAM]: true,
      }),
    );
    await bridge.shutdown();
  });

  it('(c) defers parent-close cleanup when the child refuses for a queued shell notification, then reaps once it settles', async () => {
    let refuseForShellNotification = true;
    let childSessionId = '';
    const closeCalls: Array<Record<string, unknown>> = [];
    const handle = makeChannel({
      initializeImpl: () => activeWorkInitializeResponse(),
      extMethodImpl: async (method, params) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
          closeCalls.push(params);
          if (
            params['sessionId'] === childSessionId &&
            refuseForShellNotification
          ) {
            return {
              closed: false,
              holds: [{ category: 'shell', id: 'background-shells' }],
            };
          }
          return { closed: true, holds: [] };
        }
        return {};
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      sessionPromptSettledCloseGraceMs: 0,
    });
    const parent = await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'thread',
    });
    const child = await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'thread',
      parentSessionId: parent.sessionId,
    });
    childSessionId = child.sessionId;

    await sendActiveWorkSnapshot(handle, 1, [
      {
        sessionId: child.sessionId,
        holds: [{ category: 'shell', id: 'background-shells' }],
        hasRunningBackgroundTasks: true,
      },
    ]);
    // Parent closes while child has a queued shell notification -> child refuses.
    await bridge.closeSession(parent.sessionId);
    await vi.waitFor(() =>
      expect(
        closeCalls.some(
          (call) =>
            call['sessionId'] === child.sessionId &&
            call[ACTIVE_WORK_ALLOW_SHELL_ONLY_HOLDS_PARAM] === true,
        ),
      ).toBe(true),
    );
    expect(
      bridge
        .listWorkspaceSessions(WS_A)
        .some((s) => s.sessionId === child.sessionId),
    ).toBe(true);

    // Once the continuation notification settles (e.g. snapshot transitions from
    // non-shell hold back to shell-only), the remembered closed parent reaps it.
    await sendActiveWorkSnapshot(handle, 2, [
      {
        sessionId: child.sessionId,
        holds: [
          { category: 'session', id: 'session:active-turn' },
          { category: 'shell', id: 'background-shells' },
        ],
        hasRunningBackgroundTasks: true,
      },
    ]);
    refuseForShellNotification = false;
    await sendActiveWorkSnapshot(handle, 3, [
      {
        sessionId: child.sessionId,
        holds: [{ category: 'shell', id: 'background-shells' }],
        hasRunningBackgroundTasks: true,
      },
    ]);
    await vi.waitFor(() =>
      expect(
        bridge
          .listWorkspaceSessions(WS_A)
          .some((s) => s.sessionId === child.sessionId),
      ).toBe(false),
    );
    await bridge.shutdown();
  });

  it('(d) preserves an interactively attached child across parent close, then reaps once the last attached client detaches', async () => {
    const handle = makeChannel({
      initializeImpl: () => activeWorkInitializeResponse(),
      extMethodImpl: activeWorkCloseImpl,
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      sessionPromptSettledCloseGraceMs: 0,
    });
    const parent = await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'thread',
    });
    const child = await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'thread',
      parentSessionId: parent.sessionId,
    });
    await bridge.sendPrompt(
      child.sessionId,
      {
        sessionId: child.sessionId,
        prompt: [{ type: 'text', text: 'complete initial turn' }],
      },
      undefined,
      { clientId: child.clientId },
    );
    await sendActiveWorkSnapshot(handle, 1, [
      {
        sessionId: child.sessionId,
        holds: [{ category: 'shell', id: 'background-shells' }],
        hasRunningBackgroundTasks: true,
      },
    ]);
    const attached = await bridge.resumeSession({
      sessionId: child.sessionId,
      workspaceCwd: WS_A,
    });

    await bridge.closeSession(parent.sessionId);
    await new Promise((r) => setTimeout(r, 40));
    expect(
      bridge
        .listWorkspaceSessions(WS_A)
        .some((s) => s.sessionId === child.sessionId),
    ).toBe(true);

    await bridge.detachClient(child.sessionId, attached.clientId);
    await vi.waitFor(() =>
      expect(
        bridge
          .listWorkspaceSessions(WS_A)
          .some((s) => s.sessionId === child.sessionId),
      ).toBe(false),
    );
    await bridge.shutdown();
  });

  it('(e) keeps a shell-only child past the idle timeout while its parent is open', async () => {
    const closeCalls: Array<Record<string, unknown>> = [];
    const handle = makeChannel({
      initializeImpl: () => activeWorkInitializeResponse(),
      extMethodImpl: async (method, params) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
          closeCalls.push(params);
          return { closed: true, holds: [] };
        }
        return {};
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      sessionReapIntervalMs: 25,
      sessionIdleTimeoutMs: 40,
      sessionPromptSettledCloseGraceMs: 0,
    });
    const parent = await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'thread',
    });
    const child = await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'thread',
      parentSessionId: parent.sessionId,
    });

    await sendActiveWorkSnapshot(handle, 1, [
      {
        sessionId: parent.sessionId,
        holds: [{ category: 'shell', id: 'background-shells' }],
        hasRunningBackgroundTasks: true,
      },
      {
        sessionId: child.sessionId,
        holds: [{ category: 'shell', id: 'background-shells' }],
        hasRunningBackgroundTasks: true,
      },
    ]);
    await bridge.detachClient(child.sessionId, child.clientId);

    try {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const sessions = bridge.listWorkspaceSessions(WS_A);
      expect(sessions.map((s) => s.sessionId)).toEqual(
        expect.arrayContaining([parent.sessionId, child.sessionId]),
      );
      expect(closeCalls).toEqual([]);
    } finally {
      await bridge.shutdown();
    }
  });

  it('(f) keeps workspace sends and scheduled runs alive while closing model children on parent close', async () => {
    const closeCalls: Array<Record<string, unknown>> = [];
    const handle = makeChannel({
      initializeImpl: () => activeWorkInitializeResponse(),
      extMethodImpl: async (method, params) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
          closeCalls.push(params);
          return { closed: true, holds: [] };
        }
        return {};
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      sessionReapIntervalMs: 0,
      sessionIdleTimeoutMs: 0,
      sessionPromptSettledCloseGraceMs: 0,
    });
    const parent = await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'thread',
    });
    const personSent = await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'thread',
      parentSessionId: parent.sessionId,
      sourceType: WORKSPACE_SEND_SOURCE_TYPE,
    });
    const scheduledRun = await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'thread',
      parentSessionId: parent.sessionId,
      sourceType: 'default',
      sourceId: 'scheduled_task_run:task-1',
    });
    const modelChild = await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'thread',
      parentSessionId: parent.sessionId,
      sourceType: SUB_SESSION_SOURCE_TYPE,
    });

    await sendActiveWorkSnapshot(handle, 1, [
      {
        sessionId: personSent.sessionId,
        holds: [{ category: 'shell', id: 'background-shells' }],
        hasRunningBackgroundTasks: true,
      },
      {
        sessionId: scheduledRun.sessionId,
        holds: [{ category: 'shell', id: 'background-shells' }],
        hasRunningBackgroundTasks: true,
      },
      {
        sessionId: modelChild.sessionId,
        holds: [{ category: 'shell', id: 'background-shells' }],
        hasRunningBackgroundTasks: true,
      },
    ]);
    await bridge.detachClient(personSent.sessionId, personSent.clientId);
    await bridge.detachClient(modelChild.sessionId, modelChild.clientId);

    try {
      await bridge.closeSession(parent.sessionId);
      await vi.waitFor(() => {
        const ids = bridge.listWorkspaceSessions(WS_A).map((s) => s.sessionId);
        expect(ids).not.toContain(modelChild.sessionId);
      });
      const remaining = bridge
        .listWorkspaceSessions(WS_A)
        .map((s) => s.sessionId);
      expect(remaining).toContain(personSent.sessionId);
      expect(remaining).toContain(scheduledRun.sessionId);
      expect(closeCalls.map((c) => c['sessionId'])).not.toContain(
        scheduledRun.sessionId,
      );
      expect(closeCalls.map((c) => c['sessionId'])).toContain(
        modelChild.sessionId,
      );
      expect(closeCalls.map((c) => c['sessionId'])).not.toContain(
        personSent.sessionId,
      );
    } finally {
      await bridge.shutdown();
    }
  });

  it('(g) preserves a cold restore initiator across parent close until it detaches', async () => {
    const closeCalls: Array<Record<string, unknown>> = [];
    const handle = makeChannel({
      initializeImpl: () => activeWorkInitializeResponse(),
      extMethodImpl: async (method, params) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
          closeCalls.push(params);
          return { closed: true, holds: [] };
        }
        return {};
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      sessionPromptSettledCloseGraceMs: 0,
    });
    const parent = await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'thread',
    });
    const child = await bridge.resumeSession({
      sessionId: 'restored-child',
      workspaceCwd: WS_A,
      parentSessionId: parent.sessionId,
    });

    await sendActiveWorkSnapshot(handle, 1, [
      {
        sessionId: child.sessionId,
        holds: [{ category: 'shell', id: 'background-shells' }],
        hasRunningBackgroundTasks: true,
      },
    ]);

    try {
      await bridge.closeSession(parent.sessionId);
      await new Promise((r) => setTimeout(r, 40));
      expect(
        bridge
          .listWorkspaceSessions(WS_A)
          .some((s) => s.sessionId === child.sessionId),
      ).toBe(true);
      expect(
        closeCalls.some((call) => call['sessionId'] === child.sessionId),
      ).toBe(false);

      await bridge.detachClient(child.sessionId, child.clientId);
      await vi.waitFor(() =>
        expect(
          bridge
            .listWorkspaceSessions(WS_A)
            .some((s) => s.sessionId === child.sessionId),
        ).toBe(false),
      );
      expect(closeCalls).toContainEqual(
        expect.objectContaining({
          sessionId: child.sessionId,
          [ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM]: true,
          [ACTIVE_WORK_ALLOW_SHELL_ONLY_HOLDS_PARAM]: true,
        }),
      );
    } finally {
      await bridge.shutdown();
    }
  });

  it('(h) retries a refused close at idle TTL with the launcher still registered and background tasks running', async () => {
    let childSessionId = '';
    const childCloseCalls: Array<Record<string, unknown>> = [];
    const handle = makeChannel({
      initializeImpl: () => activeWorkInitializeResponse(),
      extMethodImpl: async (method, params) => {
        if (method !== SERVE_CONTROL_EXT_METHODS.sessionClose) return {};
        if (params['sessionId'] === childSessionId) {
          childCloseCalls.push(params);
          if (childCloseCalls.length === 1) {
            return {
              closed: false,
              holds: [{ category: 'shell', id: 'background-shells' }],
            };
          }
        }
        return { closed: true, holds: [] };
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      sessionReapIntervalMs: 25,
      sessionIdleTimeoutMs: 150,
      sessionPromptSettledCloseGraceMs: 0,
    });
    const parent = await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'thread',
    });
    const child = await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'thread',
      parentSessionId: parent.sessionId,
    });
    childSessionId = child.sessionId;

    await sendActiveWorkSnapshot(handle, 1, [
      {
        sessionId: child.sessionId,
        holds: [{ category: 'shell', id: 'background-shells' }],
        hasRunningBackgroundTasks: true,
      },
    ]);
    try {
      await bridge.closeSession(parent.sessionId);
      await vi.waitFor(() => expect(childCloseCalls).toHaveLength(1));
      expect(
        bridge
          .listWorkspaceSessions(WS_A)
          .some((s) => s.sessionId === child.sessionId),
      ).toBe(true);

      await vi.waitFor(() =>
        expect(
          bridge
            .listWorkspaceSessions(WS_A)
            .some((s) => s.sessionId === child.sessionId),
        ).toBe(false),
      );
      const probes = childCloseCalls.filter(
        (call) => call[ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM] === true,
      );
      expect(probes.length).toBeGreaterThanOrEqual(2);
      expect(probes.at(-1)).toEqual(
        expect.objectContaining({
          sessionId: child.sessionId,
          [ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM]: true,
          [ACTIVE_WORK_ALLOW_SHELL_ONLY_HOLDS_PARAM]: true,
        }),
      );
    } finally {
      await bridge.shutdown();
    }
  });

  it('remembers parent closure while the child spawn is in flight', async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const close = vi.fn(activeWorkCloseImpl);
    const handle = makeChannel({
      initializeImpl: () => activeWorkInitializeResponse(),
      newSessionImpl: async (_, agent) => {
        if (agent.newSessionCalls.length === 1) return { sessionId: 'parent' };
        await pending;
        return { sessionId: 'child' };
      },
      extMethodImpl: close,
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      sessionReapIntervalMs: 0,
    });
    const opts = { workspaceCwd: WS_A, sessionScope: 'thread' as const };
    try {
      const parent = await bridge.spawnOrAttach(opts);
      const spawning = bridge.spawnOrAttach({
        ...opts,
        parentSessionId: parent.sessionId,
      });
      await vi.waitFor(() =>
        expect(handle.agent.newSessionCalls).toHaveLength(2),
      );
      await bridge.closeSession(parent.sessionId);
      release();
      const child = await spawning;
      await sendActiveWorkSnapshot(handle, 1, [
        {
          sessionId: child.sessionId,
          holds: [{ category: 'shell', id: 'background-shells' }],
          hasRunningBackgroundTasks: true,
        },
      ]);
      await bridge.detachClient(child.sessionId, child.clientId);
      expect(close).toHaveBeenCalledWith(
        SERVE_CONTROL_EXT_METHODS.sessionClose,
        expect.objectContaining({
          sessionId: child.sessionId,
          [ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM]: true,
          [ACTIVE_WORK_ALLOW_SHELL_ONLY_HOLDS_PARAM]: true,
        }),
        expect.anything(),
      );
      expect(bridge.listWorkspaceSessions(WS_A)).toHaveLength(0);
    } finally {
      release();
      await bridge.shutdown();
    }
  });
});
