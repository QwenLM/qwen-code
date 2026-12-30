/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RequestError, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ACTIVE_WORK_HEARTBEAT_META_KEY,
  ACTIVE_WORK_HEARTBEAT_VERSION,
  ACTIVE_WORK_HEARTBEAT_INTERVAL_MS,
  ACTIVE_WORK_HOLD_CATEGORIES,
  ACTIVE_WORK_NOTIFICATION_METHOD,
} from '../bridgeTypes.js';
import { SESSION_EXECUTION_ENGINE_META_KEY } from '../bridgeOptions.js';
import { InvalidClientIdError, SessionNotFoundError } from '../bridgeErrors.js';
import { makeBridge, makeChannel, WS_A } from '../internal/testUtils.js';
import { SESSION_CONTEXT_CACHE_TTL_MS } from './session-status-read-cache.js';
import {
  BridgeTimeoutError,
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
} from '../status.js';

function activeWorkInitialize() {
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
      },
    },
  };
}

function contextPayload(sessionId: string, modelId: string) {
  return {
    v: 1,
    sessionId,
    workspaceCwd: WS_A,
    state: { models: { currentModelId: modelId, availableModels: [] } },
  };
}

describe('session status cache invalidation boundaries', () => {
  // The keep-warm and no-invalidation cases here must fail on a missed hook
  // rather than pass on a TTL expiry, so the clock is frozen. The arming case
  // below advances it past the TTL on purpose, to force a real fetch.
  const realNow = Date.now.bind(Date);
  let clock = 0;
  const advance = (ms: number) => {
    clock += ms;
  };
  beforeEach(() => {
    clock = realNow();
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps the context snapshot across hold-less heartbeats and drops it on a hold release', async () => {
    let model = 'qwen-max';
    const handle = makeChannel({
      initializeImpl: () => activeWorkInitialize(),
      extMethodImpl: async (method, params) => {
        if (method === SERVE_STATUS_EXT_METHODS.sessionContext) {
          return contextPayload(String(params['sessionId']), model);
        }
        return {};
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      sessionReapIntervalMs: 0,
    });
    const contextCalls = () =>
      handle.agent.extMethodCalls.filter(
        (c) => c.method === SERVE_STATUS_EXT_METHODS.sessionContext,
      ).length;
    const report = (
      sessionId: string,
      seq: number,
      holds: Array<{ category: string; id: string }>,
    ) =>
      handle.agentConnection.extNotification(ACTIVE_WORK_NOTIFICATION_METHOD, {
        v: ACTIVE_WORK_HEARTBEAT_VERSION,
        seq,
        sessions: [{ sessionId, holds }],
      });

    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await bridge.getSessionContextStatus(session.sessionId);
      expect(contextCalls()).toBe(1);

      // The first report for a session establishes the baseline once.
      await report(session.sessionId, 1, []);
      await bridge.getSessionContextStatus(session.sessionId);
      expect(contextCalls()).toBe(2);

      // Steady idle: repeated cadence reports must not evict the snapshot, or
      // a wedged child loses its only fallback every interval.
      for (const seq of [2, 3, 4]) {
        await report(session.sessionId, seq, []);
        await bridge.getSessionContextStatus(session.sessionId);
        expect({ heartbeat: seq, contextCalls: contextCalls() }).toEqual({
          heartbeat: seq,
          contextCalls: 2,
        });
      }

      // Positive control: the session takes work and then releases it. That
      // transition is the event the context payload actually changes on.
      await report(session.sessionId, 5, [{ category: 'agent', id: 'a1' }]);
      await report(session.sessionId, 6, []);
      model = 'qwen-plus';
      const afterRelease = await bridge.getSessionContextStatus(
        session.sessionId,
      );
      expect(contextCalls()).toBe(3);
      expect(
        (afterRelease.state.models as { currentModelId: string })
          .currentModelId,
      ).toBe('qwen-plus');
    } finally {
      await bridge.shutdown();
    }
  });

  it('arms the fallback for in-flight side work that owns no prompt flag', async () => {
    let releaseModRow!: () => void;
    const gate = new Promise<void>((r) => {
      releaseModRow = r;
    });
    let hangContext = false;
    const handle = makeChannel({
      extMethodImpl: async (method, params) => {
        if (method === SERVE_STATUS_EXT_METHODS.sessionContext) {
          if (hangContext) await new Promise(() => {});
          return contextPayload(String(params['sessionId']), 'qwen-max');
        }
        if (method === SERVE_CONTROL_EXT_METHODS.sessionModRow) {
          await gate;
          return { accepted: true };
        }
        return {};
      },
    });
    // The hanging read never answers, so any finite deadline trips it; keep
    // the value generous enough that session setup cannot flake on a slow
    // runner.
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      initializeTimeoutMs: 1_000,
    });
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const warm = await bridge.getSessionContextStatus(session.sessionId);

      // A side request loads the same child pipe but owns no promptActive /
      // goalTurnActive / backgroundTurn flag.
      const side = bridge.askSessionModRow(
        session.sessionId,
        { component: 'probe', props: {} },
        { clientId: session.clientId },
      );
      await vi.waitFor(() => {
        expect(
          handle.agent.extMethodCalls.some(
            (c) => c.method === SERVE_CONTROL_EXT_METHODS.sessionModRow,
          ),
        ).toBe(true);
      });
      // Expire the snapshot so the read below must reach the child and fail;
      // otherwise a warm TTL hit would satisfy this without any fallback.
      advance(SESSION_CONTEXT_CACHE_TTL_MS);
      hangContext = true;
      await expect(
        bridge.getSessionContextStatus(session.sessionId),
      ).resolves.toEqual(warm);

      releaseModRow();
      await side;
    } finally {
      releaseModRow();
      await bridge.shutdown();
    }
  });

  it('arms the fallback for an in-flight MCP app call', async () => {
    let hangContext = false;
    let releaseApp!: () => void;
    const appGate = new Promise<void>((r) => {
      releaseApp = r;
    });
    const handle = makeChannel({
      extMethodImpl: async (method, params) => {
        if (method === SERVE_STATUS_EXT_METHODS.sessionContext) {
          if (hangContext) await new Promise(() => {});
          return contextPayload(String(params['sessionId']), 'qwen-max');
        }
        if (method === 'qwen/session/mcp-app/call') {
          await appGate;
          return { content: [] };
        }
        return {};
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      initializeTimeoutMs: 1_000,
    });
    const controller = new AbortController();
    let pending: Promise<unknown> | undefined;
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const warm = await bridge.getSessionContextStatus(session.sessionId);

      // An MCP app call loads the same child pipe and owns no prompt flag.
      pending = bridge.callMcpAppTool(
        session.sessionId,
        {
          serverName: 'app',
          resourceUri: 'ui://app',
          name: 'probe',
          arguments: {},
        },
        controller.signal,
        { clientId: session.clientId! },
      );
      await vi.waitFor(() => {
        expect(
          handle.agent.extMethodCalls.some(
            (c) => c.method === 'qwen/session/mcp-app/call',
          ),
        ).toBe(true);
      });
      advance(SESSION_CONTEXT_CACHE_TTL_MS);
      hangContext = true;
      await expect(
        bridge.getSessionContextStatus(session.sessionId),
      ).resolves.toEqual(warm);
    } finally {
      releaseApp();
      controller.abort();
      await pending?.catch(() => {});
      await bridge.shutdown();
    }
  });

  it('fails closed for a negotiated-but-silent child with no daemon-owned work', async () => {
    let hangContext = false;
    const handle = makeChannel({
      initializeImpl: () => activeWorkInitialize(),
      extMethodImpl: async (method, params) => {
        if (method === SERVE_STATUS_EXT_METHODS.sessionContext) {
          if (hangContext) await new Promise(() => {});
          return contextPayload(String(params['sessionId']), 'qwen-max');
        }
        return {};
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      initializeTimeoutMs: 1_000,
      sessionReapIntervalMs: 0,
    });
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await bridge.getSessionContextStatus(session.sessionId);
      // No report ever arrives, so the child's hold state is unknown. The
      // health-surface predicate reads that as busy; the fallback must not,
      // or a wedged idle child would arm its own stale answer.
      advance(SESSION_CONTEXT_CACHE_TTL_MS);
      hangContext = true;
      await expect(
        bridge.getSessionContextStatus(session.sessionId),
      ).rejects.toBeInstanceOf(BridgeTimeoutError);
    } finally {
      await bridge.shutdown();
    }
  });

  it('keeps snapshots when the child refuses the kill and the session stays live', async () => {
    const handle = makeChannel({
      extMethodImpl: async (method, params) => {
        if (method === SERVE_STATUS_EXT_METHODS.sessionContext) {
          return contextPayload(String(params['sessionId']), 'qwen-max');
        }
        if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
          // A definitive refusal: the child is alive and kept the session.
          throw new RequestError(-32602, 'session close gate held');
        }
        return {};
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const contextCalls = () =>
      handle.agent.extMethodCalls.filter(
        (c) => c.method === SERVE_STATUS_EXT_METHODS.sessionContext,
      ).length;
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await bridge.getSessionContextStatus(session.sessionId);
      expect(contextCalls()).toBe(1);

      await expect(bridge.killSession(session.sessionId)).resolves.toBe(false);

      // The session survived, so its last clean read is still current.
      expect(bridge.hasSessionOrPendingRegistration(session.sessionId)).toBe(
        true,
      );
      await bridge.getSessionContextStatus(session.sessionId);
      expect(contextCalls()).toBe(1);
    } finally {
      await bridge.shutdown();
    }
  });

  it('keeps snapshots when the child refuses a normal close and the session stays live', async () => {
    const handle = makeChannel({
      extMethodImpl: async (method, params) => {
        if (method === SERVE_STATUS_EXT_METHODS.sessionContext) {
          return contextPayload(String(params['sessionId']), 'qwen-max');
        }
        if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
          throw new RequestError(-32602, 'session close gate held');
        }
        return {};
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const contextCalls = () =>
      handle.agent.extMethodCalls.filter(
        (c) => c.method === SERVE_STATUS_EXT_METHODS.sessionContext,
      ).length;
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await bridge.getSessionContextStatus(session.sessionId);
      expect(contextCalls()).toBe(1);

      await expect(
        bridge.closeSession(session.sessionId, { clientId: session.clientId }),
      ).rejects.toBeDefined();

      expect(bridge.hasSessionOrPendingRegistration(session.sessionId)).toBe(
        true,
      );
      await bridge.getSessionContextStatus(session.sessionId);
      expect(contextCalls()).toBe(1);
    } finally {
      await bridge.shutdown();
    }
  });

  it('drops a sibling session context before the runtime MCP removal RPC is dispatched', async () => {
    let removalStarted!: () => void;
    let releaseRemoval!: () => void;
    const started = new Promise<void>((r) => {
      removalStarted = r;
    });
    const gate = new Promise<void>((r) => {
      releaseRemoval = r;
    });
    const handle = makeChannel({
      extMethodImpl: async (method, params) => {
        if (method === SERVE_STATUS_EXT_METHODS.sessionContext) {
          return contextPayload(String(params['sessionId']), 'qwen-max');
        }
        if (method === SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeRemove) {
          removalStarted();
          await gate;
          return { removed: true, name: 'srv' };
        }
        return {};
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      sessionScope: 'thread',
    });
    const contextCalls = (sessionId: string) =>
      handle.agent.extMethodCalls.filter(
        (c) =>
          c.method === SERVE_STATUS_EXT_METHODS.sessionContext &&
          c.params['sessionId'] === sessionId,
      ).length;
    try {
      const a = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const b = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await bridge.getSessionContextStatus(b.sessionId);
      expect(contextCalls(b.sessionId)).toBe(1);

      const removal = bridge.removeRuntimeMcpServer('srv');
      await started;
      // The write is still in flight. A read now must not be served the
      // pre-removal snapshot: the wrapper invalidates before dispatch, which
      // the completion-time `mcp_server_removed` event cannot do.
      await bridge.getSessionContextStatus(b.sessionId);
      expect(contextCalls(b.sessionId)).toBe(2);

      releaseRemoval();
      await removal;
      await bridge.getSessionContextStatus(a.sessionId);
      expect(contextCalls(a.sessionId)).toBe(1);
    } finally {
      releaseRemoval();
      await bridge.shutdown();
    }
  });

  it('drops every cached kind when a sibling session on the same channel is torn down', async () => {
    const handle = makeChannel({
      extMethodImpl: async (method, params) => {
        const sid = String(params['sessionId'] ?? '');
        if (method === SERVE_STATUS_EXT_METHODS.sessionContext) {
          return contextPayload(sid, 'qwen-max');
        }
        if (method === SERVE_STATUS_EXT_METHODS.sessionStats) {
          return { v: 1, sessionId: sid, promptCount: 1 };
        }
        if (method === 'qwen/session/sources/list') {
          return { revision: 1, sources: [] };
        }
        if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
          return { closed: true };
        }
        return {};
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      sessionScope: 'thread',
    });
    const callsFor = (method: string, sessionId: string) =>
      handle.agent.extMethodCalls.filter(
        (c) => c.method === method && c.params['sessionId'] === sessionId,
      ).length;
    try {
      const dying = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const survivor = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const ctx = { clientId: dying.clientId };
      await bridge.getSessionContextStatus(dying.sessionId);
      await bridge.getSessionStatsStatus(dying.sessionId);
      await bridge.getSessionSources(dying.sessionId, ctx);
      await bridge.getSessionContextStatus(survivor.sessionId);

      await bridge.closeSession(dying.sessionId, ctx);

      // The lookup refuses before the cache, so assert on the cache itself:
      // the survivor shares the channel and must keep its own snapshot.
      await expect(
        bridge.getSessionContextStatus(dying.sessionId),
      ).rejects.toBeInstanceOf(SessionNotFoundError);
      await bridge.getSessionContextStatus(survivor.sessionId);
      expect(
        callsFor(SERVE_STATUS_EXT_METHODS.sessionContext, survivor.sessionId),
      ).toBe(1);

      // A recreated session with the same id must not inherit the old slots.
      const recreated = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await bridge.getSessionContextStatus(recreated.sessionId);
      expect(
        callsFor(SERVE_STATUS_EXT_METHODS.sessionContext, recreated.sessionId),
      ).toBe(1);
    } finally {
      await bridge.shutdown();
    }
  });

  it('refuses an untrusted client id on a cold sources cache without issuing an RPC', async () => {
    const handle = makeChannel({
      extMethodImpl: async (method) =>
        method === 'qwen/session/sources/list'
          ? { revision: 1, sources: [] }
          : {},
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      // Cold cache: nothing has warmed this session's sources slot, so a
      // cache-first implementation would reach the child before refusing.
      const listCalls = () =>
        handle.agent.extMethodCalls.filter(
          (c) => c.method === 'qwen/session/sources/list',
        ).length;
      expect(listCalls()).toBe(0);
      await expect(
        bridge.getSessionSources(session.sessionId, { clientId: 'foreign' }),
      ).rejects.toBeInstanceOf(InvalidClientIdError);
      expect(listCalls()).toBe(0);
    } finally {
      await bridge.shutdown();
    }
  });

  it('drops managed-session context before the workspace change is acknowledged', async () => {
    let changeStarted!: () => void;
    let releaseChange!: () => void;
    const started = new Promise<void>((r) => {
      changeStarted = r;
    });
    const gate = new Promise<void>((r) => {
      releaseChange = r;
    });
    let revision = 0;
    const managed = makeChannel({
      newSessionImpl: () => ({
        sessionId: 'managed-1',
        _meta: { [SESSION_EXECUTION_ENGINE_META_KEY]: 'managed' },
      }),
      loadSessionImpl: () => ({
        _meta: { [SESSION_EXECUTION_ENGINE_META_KEY]: 'managed' },
      }),
      resumeSessionImpl: () => ({
        _meta: { [SESSION_EXECUTION_ENGINE_META_KEY]: 'managed' },
      }),
      extMethodImpl: async (method, params) => {
        if (method === SERVE_STATUS_EXT_METHODS.sessionContext) {
          return contextPayload(String(params['sessionId']), 'qwen-max');
        }
        if (method === SERVE_CONTROL_EXT_METHODS.workspaceChange) {
          revision = Number(params['revision']);
          changeStarted();
          await gate;
          return { v: 1, revision, acknowledged: true };
        }
        return {};
      },
    });
    const legacy = makeChannel();
    const bridge = makeBridge({
      sessionScope: 'thread',
      executionEngines: {
        legacy: async () => legacy.channel,
        managed: async () => managed.channel,
        select: () => 'managed',
      },
    });
    const contextCalls = () =>
      managed.agent.extMethodCalls.filter(
        (c) => c.method === SERVE_STATUS_EXT_METHODS.sessionContext,
      ).length;
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await bridge.getSessionContextStatus(session.sessionId);
      expect(contextCalls()).toBe(1);

      // This harness has no live workspace-control channel, so the command
      // itself reports that; the managed propagation under test still runs.
      const command = bridge
        .invokeWorkspaceCommand(
          SERVE_CONTROL_EXT_METHODS.workspaceSessionWorkflow,
          { enabled: true },
        )
        .then(
          () => 'resolved',
          (error: unknown) => error,
        );
      await started;
      // No `settings_changed` event exists on this success path, so the
      // wrapper is the only invalidation: a read racing the unacknowledged
      // change must not be served the pre-change snapshot.
      await bridge.getSessionContextStatus(session.sessionId);
      expect(contextCalls()).toBe(2);

      releaseChange();
      expect(await command).toBeInstanceOf(SessionNotFoundError);
      // The acknowledgement was accepted, so the change reached the child.
      expect(
        managed.agent.extMethodCalls.filter(
          (c) => c.method === SERVE_CONTROL_EXT_METHODS.workspaceChange,
        ),
      ).toHaveLength(1);
    } finally {
      releaseChange();
      await bridge.shutdown();
    }
  });

  it('leaves untouched shards cached when a workspace command reaches no sibling', async () => {
    const shard = (id: string) =>
      makeChannel({
        newSessionImpl: () => ({ sessionId: id }),
        extMethodImpl: async (method, params) =>
          method === SERVE_STATUS_EXT_METHODS.sessionContext
            ? contextPayload(String(params['sessionId']), 'qwen-max')
            : {},
      });
    const first = shard('shard-a');
    const second = shard('shard-b');
    const channels = [first, second];
    let index = 0;
    const bridge = makeBridge({
      sessionScope: 'thread',
      maxSessionsPerChild: 1,
      channelFactory: async () => channels[index++]!.channel,
    });
    try {
      const a = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const b = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      expect(a.sessionId).not.toBe(b.sessionId);
      const siblingCalls = () =>
        second.agent.extMethodCalls.filter(
          (c) => c.method === SERVE_STATUS_EXT_METHODS.sessionContext,
        ).length;
      await bridge.getSessionContextStatus(b.sessionId);
      expect(siblingCalls()).toBe(1);

      // Not a fan-out method: the command never contacts the sibling shard,
      // so its warm snapshot must survive.
      await bridge.invokeWorkspaceCommand(
        SERVE_CONTROL_EXT_METHODS.workspaceMemoryImportPlan,
        { scope: 'project', sources: [], existing: [] },
      );
      await bridge.getSessionContextStatus(b.sessionId);
      expect(siblingCalls()).toBe(1);

      // Positive control: a real fan-out method does invalidate the sibling.
      await bridge.invokeWorkspaceCommand(
        SERVE_CONTROL_EXT_METHODS.workspaceReload,
        { cwd: WS_A },
      );
      await bridge.getSessionContextStatus(b.sessionId);
      expect(siblingCalls()).toBe(2);
    } finally {
      await bridge.shutdown();
    }
  });

  it.each(['goal', 'background_notification'] as const)(
    'drops pre-turn context and stats when a %s turn is admitted',
    async (source) => {
      const handle = makeChannel({
        extMethodImpl: async (method, params) => {
          const sid = String(params['sessionId'] ?? '');
          if (method === SERVE_STATUS_EXT_METHODS.sessionContext) {
            return contextPayload(sid, 'qwen-max');
          }
          if (method === SERVE_STATUS_EXT_METHODS.sessionStats) {
            return { v: 1, sessionId: sid, promptCount: 1 };
          }
          return {};
        },
      });
      const bridge = makeBridge({ channelFactory: async () => handle.channel });
      const calls = (method: string) =>
        handle.agent.extMethodCalls.filter((c) => c.method === method).length;
      try {
        const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
        await bridge.getSessionContextStatus(session.sessionId);
        await bridge.getSessionStatsStatus(session.sessionId);
        expect(calls(SERVE_STATUS_EXT_METHODS.sessionContext)).toBe(1);
        expect(calls(SERVE_STATUS_EXT_METHODS.sessionStats)).toBe(1);

        const params = {
          sessionId: session.sessionId,
          source,
          turnId: 'turn-1',
          taskId: 'task-1',
          kind: 'agent',
          startedAt: Date.now(),
        };
        if (source === 'goal') {
          await handle.agentConnection.extNotification(
            '_qwencode/start_turn',
            params,
          );
        } else {
          await expect(
            handle.agentConnection.extMethod('_qwencode/start_turn', params),
          ).resolves.toMatchObject({ accepted: true });
        }

        // A turn that owns no prompt slot still supersedes the previous
        // snapshot; otherwise the UI keeps pre-turn context for the TTL.
        await bridge.getSessionContextStatus(session.sessionId);
        await bridge.getSessionStatsStatus(session.sessionId);
        expect(calls(SERVE_STATUS_EXT_METHODS.sessionContext)).toBe(2);
        expect(calls(SERVE_STATUS_EXT_METHODS.sessionStats)).toBe(2);
      } finally {
        await bridge.shutdown();
      }
    },
  );
});
