/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import {
  PROTOCOL_VERSION,
  type InitializeResponse,
} from '@agentclientprotocol/sdk';
import { createChannelHarness } from './channel-harness.js';
import type { HarnessChannel } from './channel-lifecycle.js';
import { createSessionControlPlane } from './session-control-plane.js';
import { SERVE_CONTROL_EXT_METHODS } from './status.js';
import {
  ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM,
  ACTIVE_WORK_HEARTBEAT_META_KEY,
  ACTIVE_WORK_HEARTBEAT_VERSION,
  ACTIVE_WORK_NOTIFICATION_METHOD,
  ACTIVE_WORK_HOLD_CATEGORIES,
  ACTIVE_WORK_HEARTBEAT_INTERVAL_MS,
} from './bridgeTypes.js';
import { makeBridge, makeChannel, WS_A, WS_B } from './internal/testUtils.js';

function activeWorkInitialize(): InitializeResponse {
  return {
    protocolVersion: PROTOCOL_VERSION,
    authMethods: [],
    agentCapabilities: {},
    _meta: {
      [ACTIVE_WORK_HEARTBEAT_META_KEY]: {
        v: ACTIVE_WORK_HEARTBEAT_VERSION,
        intervalMs: ACTIVE_WORK_HEARTBEAT_INTERVAL_MS,
        categories: [...ACTIVE_WORK_HOLD_CATEGORIES],
      },
    },
  };
}

const sample = { kind: 'foreground', runtimeMs: 4200, silentMs: 3800 };

it('only exposes fresh owner samples on opted-in workspace lists and strips arbitrary data', async () => {
  vi.useFakeTimers();
  const handle = makeChannel({
    initializeImpl: () => activeWorkInitialize(),
  });
  const bridge = makeBridge({
    channelFactory: async () => handle.channel,
    sessionReapIntervalMs: 0,
  });
  try {
    const { sessionId } = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const read = () =>
      bridge.listWorkspaceSessions(WS_A, { includeRunningCommands: true })[0]
        ?.runningCommands;
    const sendSnapshot = async (seq: number, sessions: unknown[]) => {
      await handle.agentConnection.extNotification(
        ACTIVE_WORK_NOTIFICATION_METHOD,
        {
          v: ACTIVE_WORK_HEARTBEAT_VERSION,
          seq,
          sessions,
        },
      );
      await vi.advanceTimersByTimeAsync(1);
    };
    const send = async (
      seq: number,
      runningCommands: unknown[],
      holds: Array<{ category: 'shell'; id: string }> = [],
    ) =>
      sendSnapshot(seq, [
        {
          sessionId,
          holds,
          runningCommands,
          hasRunningBackgroundTasks: true,
        },
      ]);
    await send(2, [{ ...sample, command: 'secret', label: 'secret' }]);
    expect(read()).toEqual([sample]);
    expect(
      bridge.listWorkspaceSessions(WS_A)[0]?.runningCommands,
    ).toBeUndefined();
    expect(
      bridge.listWorkspaceSessions(WS_B, { includeRunningCommands: true }),
    ).toEqual([]);
    await send(1, []);
    expect(read()).toEqual([sample]);
    await vi.advanceTimersByTimeAsync(ACTIVE_WORK_HEARTBEAT_INTERVAL_MS * 10);
    expect(read()).toBeUndefined();
    let seq = 3;
    await send(seq++, [{ kind: 'background', runtimeMs: 4200 }]);
    expect(read()).toStrictEqual([{ kind: 'background', runtimeMs: 4200 }]);
    expect(read()?.[0]).not.toHaveProperty('silentMs');
    const holds = [{ category: 'shell' as const, id: 'job' }];
    for (const invalid of [
      [{ ...sample, kind: 'secret' }],
      [{ ...sample, silentMs: -1 }],
      [{ kind: 'foreground', runtimeMs: -1 }],
      [{ kind: 'foreground', runtimeMs: 1.5 }],
      [{ kind: 'foreground', runtimeMs: 50, silentMs: 100 }],
      [{ ...sample, silentMs: '1' }],
      Array(17).fill(sample),
      [],
    ]) {
      await send(seq++, [sample]);
      expect(read()).toEqual([sample]);
      await send(seq++, invalid, holds);
      expect(read()).toBeUndefined();
      const summary = bridge.getSessionSummary(sessionId);
      expect(summary.hasRunningBackgroundTasks).toBe(true);
      expect(summary.activeWorkState).toBe('active');
    }
    await send(seq++, [sample], holds);
    expect(read()).toEqual([sample]);
    await sendSnapshot(seq++, []);
    expect(read()).toBeUndefined();
    expect(
      bridge
        .listWorkspaceSessions(WS_A, { includeRunningCommands: true })
        .some((session) => session.sessionId === sessionId),
    ).toBe(true);
  } finally {
    await bridge.shutdown();
    vi.useRealTimers();
  }
});

it('clears samples when the child refuses a close-if-unheld probe', async () => {
  const handle = makeChannel({
    initializeImpl: () => activeWorkInitialize(),
    extMethodImpl: (method, params) => {
      if (method !== SERVE_CONTROL_EXT_METHODS.sessionClose) return {};
      return params[ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM] === true
        ? { closed: false, holds: [{ id: 'job', category: 'shell' }] }
        : { closed: true };
    },
  });
  const bridge = makeBridge({
    channelFactory: async () => handle.channel,
    sessionReapIntervalMs: 0,
  });
  try {
    const { sessionId } = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const read = () =>
      bridge.listWorkspaceSessions(WS_A, { includeRunningCommands: true })[0]
        ?.runningCommands;
    await handle.agentConnection.extNotification(
      ACTIVE_WORK_NOTIFICATION_METHOD,
      {
        v: ACTIVE_WORK_HEARTBEAT_VERSION,
        seq: 2,
        sessions: [
          {
            sessionId,
            holds: [],
            runningCommands: [sample],
            hasRunningBackgroundTasks: false,
          },
        ],
      },
    );
    await vi.waitFor(() => expect(read()).toEqual([sample]));
    await bridge.closeSession(sessionId, undefined, {
      closeIfUnheld: true,
      reason: 'scheduled_task_deleted',
    });
    expect(read()).toBeUndefined();
    expect(bridge.getSessionSummary(sessionId).activeWorkState).toBe('active');
  } finally {
    await bridge.shutdown();
  }
});

it('hides samples from a dying owner', async () => {
  const handle = makeChannel({
    initializeImpl: () => activeWorkInitialize(),
  });
  const infos: HarnessChannel[] = [];
  const bridge = createSessionControlPlane(
    {
      boundWorkspace: WS_A,
      channelFactory: async () => handle.channel,
      sessionReapIntervalMs: 0,
    },
    (options) =>
      createChannelHarness({
        ...options,
        constructHarnessChannel(channel, id) {
          const info = options.constructHarnessChannel(channel, id);
          infos.push(info);
          return info;
        },
      }),
  );
  try {
    const { sessionId } = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const read = () =>
      bridge.listWorkspaceSessions(WS_A, { includeRunningCommands: true })[0]
        ?.runningCommands;
    await handle.agentConnection.extNotification(
      ACTIVE_WORK_NOTIFICATION_METHOD,
      {
        v: ACTIVE_WORK_HEARTBEAT_VERSION,
        seq: 2,
        sessions: [
          {
            sessionId,
            holds: [],
            runningCommands: [sample],
            hasRunningBackgroundTasks: false,
          },
        ],
      },
    );
    await vi.waitFor(() => expect(read()).toEqual([sample]));
    expect(infos).toHaveLength(1);
    infos[0]!.isDying = true;
    expect(read()).toBeUndefined();
    infos[0]!.isDying = false;
    expect(read()).toEqual([sample]);
  } finally {
    await bridge.shutdown();
  }
});

it('uses the owning channel active-work capability in a sharded bridge', async () => {
  const owner = makeChannel({
    initializeImpl: () => activeWorkInitialize(),
    sessionIdPrefix: 'owner',
  });
  const sibling = makeChannel({
    initializeImpl: () => ({
      protocolVersion: PROTOCOL_VERSION,
      authMethods: [],
      agentCapabilities: {},
    }),
    sessionIdPrefix: 'sibling',
  });
  const handles = [owner, sibling];
  let index = 0;
  const infos: HarnessChannel[] = [];
  const bridge = createSessionControlPlane(
    {
      boundWorkspace: WS_A,
      sessionScope: 'thread',
      maxSessionsPerChild: 1,
      channelFactory: async () => handles[index++]!.channel,
      sessionReapIntervalMs: 0,
    },
    (options) =>
      createChannelHarness({
        ...options,
        constructHarnessChannel(channel, id) {
          const info = options.constructHarnessChannel(channel, id);
          infos.push(info);
          return info;
        },
      }),
  );
  try {
    const first = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const second = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    expect(infos).toHaveLength(2);
    expect(first.sessionId).not.toBe(second.sessionId);
    await owner.agentConnection.extNotification(
      ACTIVE_WORK_NOTIFICATION_METHOD,
      {
        v: ACTIVE_WORK_HEARTBEAT_VERSION,
        seq: 2,
        sessions: [
          {
            sessionId: first.sessionId,
            holds: [],
            runningCommands: [sample],
            hasRunningBackgroundTasks: false,
          },
        ],
      },
    );
    await vi.waitFor(() => {
      const list = bridge.listWorkspaceSessions(WS_A, {
        includeRunningCommands: true,
      });
      expect(
        list.find((session) => session.sessionId === first.sessionId)
          ?.runningCommands,
      ).toEqual([sample]);
      expect(
        list.find((session) => session.sessionId === second.sessionId)
          ?.runningCommands,
      ).toBeUndefined();
    });
  } finally {
    await bridge.shutdown();
  }
});
