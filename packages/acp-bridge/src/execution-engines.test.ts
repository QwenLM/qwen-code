/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PROTOCOL_VERSION,
  RequestError,
  type NewSessionResponse,
  type PromptResponse,
} from '@agentclientprotocol/sdk';
import type {
  BridgeExecutionEngine,
  BridgeOptions,
  BridgeTelemetry,
} from './bridgeOptions.js';
import { SESSION_EXECUTION_ENGINE_META_KEY } from './bridgeOptions.js';
import {
  ACTIVE_WORK_CLOSE_TIMEOUT_MS,
  ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM,
  ACTIVE_WORK_HEARTBEAT_INTERVAL_MS,
  ACTIVE_WORK_HEARTBEAT_META_KEY,
  ACTIVE_WORK_HEARTBEAT_VERSION,
  ACTIVE_WORK_HOLD_CATEGORIES,
  ACTIVE_WORK_NOTIFICATION_METHOD,
  MID_TURN_QUEUE_DRAIN_METHOD,
  PROMPT_CANCEL_REASON_META_KEY,
  REQUESTED_SESSION_ID_META_KEY,
  type AcpSessionBridge,
  type BridgeRuntimeStopRequest,
} from './bridgeTypes.js';
import {
  makeBridge,
  makeChannel,
  WS_A,
  type FakeAgentOpts,
} from './internal/testUtils.js';
import {
  ManagedSessionBranchUnsupportedError,
  RequestedSessionIdRejectedError,
  RestoreInProgressError,
  SessionLimitExceededError,
  SessionNotFoundError,
  WorkspaceChangePartiallyAppliedError,
  WorkspaceDrainingError,
} from './bridgeErrors.js';
import {
  BridgeTimeoutError,
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
} from './status.js';
import { SessionAttachmentStore } from './sessionAttachments.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const receipt = (engine: BridgeExecutionEngine) => ({
  _meta: { [SESSION_EXECUTION_ENGINE_META_KEY]: engine },
});

function engineChannel(
  engine: BridgeExecutionEngine,
  opts: FakeAgentOpts = {},
) {
  return makeChannel({
    newSessionImpl: (request, agent) => ({
      sessionId:
        typeof request._meta?.[REQUESTED_SESSION_ID_META_KEY] === 'string'
          ? request._meta[REQUESTED_SESSION_ID_META_KEY]
          : `${engine}-${agent.newSessionCalls.length}`,
      ...receipt(engine),
    }),
    loadSessionImpl: () => receipt(engine),
    resumeSessionImpl: () => receipt(engine),
    extMethodImpl: (method) =>
      method === SERVE_CONTROL_EXT_METHODS.sessionClose ? { closed: true } : {},
    ...opts,
  });
}

/** The error a call throws synchronously, if any. */
function refusal(call: () => unknown): unknown {
  try {
    call();
  } catch (error) {
    return error;
  }
  return undefined;
}

/** The synchronous admission refusal of a new prompt, if any. */
function promptRefusal(
  bridge: AcpSessionBridge,
  sessionId: string,
  text: string,
): unknown {
  try {
    void bridge
      .sendPrompt(sessionId, {
        sessionId,
        prompt: [{ type: 'text', text }],
      })
      .catch(() => undefined);
  } catch (error) {
    return error;
  }
  return undefined;
}

const bridges: AcpSessionBridge[] = [];
function paired(
  options: Partial<BridgeOptions> = {},
  legacy = engineChannel('legacy'),
  managed = engineChannel('managed'),
) {
  let selected: BridgeExecutionEngine = 'managed';
  const legacyFactory = vi.fn(async () => legacy.channel);
  const managedFactory = vi.fn(async () => managed.channel);
  const select = vi.fn<
    NonNullable<BridgeOptions['executionEngines']>['select']
  >(() => selected);
  const bridge = makeBridge({
    sessionScope: 'thread',
    channelIdleTimeoutMs: 60_000,
    executionEngines: {
      legacy: legacyFactory,
      managed: managedFactory,
      select,
    },
    ...options,
  });
  bridges.push(bridge);
  return {
    bridge,
    legacy,
    managed,
    select,
    legacyFactory,
    managedFactory,
    choose: (engine: BridgeExecutionEngine) => {
      selected = engine;
    },
  };
}

// Every start gets a new child whose registry release follows its exit.
function restartable(
  options: Partial<BridgeOptions> = {},
  agents: Partial<Record<BridgeExecutionEngine, FakeAgentOpts>> = {},
) {
  let selected: BridgeExecutionEngine = 'managed';
  const channels: Record<
    BridgeExecutionEngine,
    Array<ReturnType<typeof engineChannel>>
  > = { legacy: [], managed: [] };
  const start = (engine: BridgeExecutionEngine) => async () => {
    const handle = engineChannel(engine, agents[engine]);
    handle.channel.registryReleased = handle.channel.exited.then(
      () => undefined,
    );
    channels[engine].push(handle);
    return handle.channel;
  };
  const bridge = makeBridge({
    sessionScope: 'thread',
    channelIdleTimeoutMs: 60_000,
    executionEngines: {
      legacy: start('legacy'),
      managed: start('managed'),
      select: () => selected,
    },
    ...options,
  });
  bridges.push(bridge);
  return {
    bridge,
    channels,
    choose: (engine: BridgeExecutionEngine) => {
      selected = engine;
    },
  };
}

function stopConfirmation(bridge: AcpSessionBridge): BridgeRuntimeStopRequest {
  const snapshot = bridge.getRuntimeStopSnapshot!();
  return {
    confirmInterruptions: true,
    expectedChannelId: snapshot.channelId!,
    expectedRuntimeEpoch: snapshot.runtimeEpoch,
    expectedStopToken: snapshot.stopToken,
    expectedSessionIds: snapshot.sessions.map((s) => s.sessionId),
  };
}

afterEach(async () => {
  await Promise.all(bridges.splice(0).map((bridge) => bridge.shutdown()));
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('ACP Bridge execution engines', () => {
  it.each(['prototype', 'stateful object'] as const)(
    'preserves the receiver of a %s selector',
    async (kind) => {
      const legacy = engineChannel('legacy');
      const managed = engineChannel('managed');
      class Router {
        legacy = vi.fn(async () => legacy.channel);
        managed = vi.fn(async () => managed.channel);
        calls = 0;
        #engine = 'managed' as const;
        select() {
          this.calls++;
          return this.#engine;
        }
      }
      const router =
        kind === 'prototype'
          ? new Router()
          : {
              legacy: vi.fn(async () => legacy.channel),
              managed: vi.fn(async () => managed.channel),
              calls: 0,
              select() {
                this.calls++;
                return 'managed' as const;
              },
            };
      const p = paired({ executionEngines: router });
      await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await p.bridge.loadSession({
        workspaceCwd: WS_A,
        sessionId: 'persisted',
      });
      expect(router.calls).toBe(2);
      expect(managed.agent.newSessionCalls).toHaveLength(1);
      expect(managed.agent.loadSessionCalls).toHaveLength(1);
      expect(router.legacy).not.toHaveBeenCalled();
    },
  );

  it.each(['', 'trailing ', 'control\u0001id', 'x'.repeat(513)])(
    'rejects an unaddressable requested ID before dispatch: %j',
    async (sessionId) => {
      const p = paired();
      const live = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const error = await p.bridge
        .spawnOrAttach({ workspaceCwd: WS_A, sessionId })
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(RequestedSessionIdRejectedError);
      expect(error).toBeInstanceOf(RequestError);
      expect(error).toMatchObject({
        code: -32602,
        errorKind: 'invalid_session_id',
        sessionId: undefined,
        message: 'Invalid params: Requested session ID is invalid',
      });
      expect((error as RequestError).data).toEqual({
        errorKind: 'invalid_session_id',
      });
      expect(p.managed.agent.newSessionCalls).toHaveLength(1);
      expect(p.managed.agent.extMethodCalls).toHaveLength(0);
      await expect(
        p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).resolves.toMatchObject({ sessionId: 'managed-2' });
      expect(p.bridge.getSessionSummary(live.sessionId)).toBeDefined();
    },
  );

  it('rejects an already live requested ID before selecting another engine', async () => {
    const p = paired();
    p.choose('legacy');
    const source = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    p.choose('managed');
    const conflict = p.bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionId: source.sessionId,
    });
    await expect(conflict).rejects.toBeInstanceOf(
      RequestedSessionIdRejectedError,
    );
    await expect(conflict).rejects.toMatchObject({
      code: -32602,
      errorKind: 'session_id_conflict',
      sessionId: source.sessionId,
      data: { errorKind: 'session_id_conflict', sessionId: source.sessionId },
    });
    expect(p.select).toHaveBeenCalledTimes(1);
    expect(p.managedFactory).not.toHaveBeenCalled();
    expect(p.legacy.agent.extMethodCalls).toHaveLength(0);
    expect(p.bridge.sessionCount).toBe(1);
  });

  it.each(['hot', 'coalesced'] as const)(
    'rejects a branch restored by another engine through %s attach',
    async (mode) => {
      const root = await mkdtemp(path.join(os.tmpdir(), 'qwen-branch-engine-'));
      const copying = deferred<void>();
      const copied = deferred<Record<string, unknown>>();
      const loaded = deferred<ReturnType<typeof receipt>>();
      const legacy = engineChannel('legacy', {
        extMethodImpl: (method) => {
          if (method === SERVE_CONTROL_EXT_METHODS.sessionBranch)
            return { newSessionId: 'legacy-branch' };
          if (method === 'qwen/session/sources/copy') {
            copying.resolve();
            return copied.promise;
          }
          return { closed: true };
        },
      });
      const managed = engineChannel('managed', {
        loadSessionImpl: () => loaded.promise,
      });
      const p = paired({ sessionAttachmentsRoot: root }, legacy, managed);
      try {
        p.choose('legacy');
        const source = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
        p.choose('managed');
        const branch = Promise.allSettled([
          p.bridge.branchSession(source.sessionId, {}),
        ]);
        await copying.promise;
        const load = p.bridge.loadSession({
          workspaceCwd: WS_A,
          sessionId: 'legacy-branch',
        });
        await vi.waitFor(() =>
          expect(managed.agent.loadSessionCalls).toHaveLength(1),
        );
        if (mode === 'hot') {
          loaded.resolve(receipt('managed'));
          await load;
        }
        copied.resolve({ warnings: [] });
        if (mode === 'coalesced') {
          await new Promise<void>((resolve) => setImmediate(resolve));
          loaded.resolve(receipt('managed'));
        }
        await load;
        expect(await branch).toMatchObject([
          {
            status: 'rejected',
            reason: {
              message:
                'Branched session execution engine differs from its source',
            },
          },
        ]);
        expect(
          p.bridge
            .getDaemonStatusSnapshot()
            .sessions.find((entry) => entry.sessionId === 'legacy-branch')
            ?.attachCount,
        ).toBe(0);
        expect(managed.agent.extMethodCalls).toHaveLength(0);
        expect(legacy.agent.loadSessionCalls).toHaveLength(0);
      } finally {
        copied.resolve({});
        loaded.resolve(receipt('managed'));
        await p.bridge.shutdown();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.each([0, 100])(
    'protects a spawn during slow selection with idle %i',
    async (channelIdleTimeoutMs) => {
      vi.useFakeTimers();
      const p = paired({ channelIdleTimeoutMs });
      p.choose('legacy');
      const first = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const selection = deferred<BridgeExecutionEngine>();
      p.select.mockImplementation(() => selection.promise);
      const spawn = p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await p.bridge.closeSession(first.sessionId);
      await vi.advanceTimersByTimeAsync(150);
      expect(p.legacy.killed).toBe(false);
      selection.resolve('legacy');
      await expect(spawn).resolves.toMatchObject({ sessionId: 'legacy-2' });
      expect(p.legacyFactory).toHaveBeenCalledTimes(1);
      await p.bridge.closeSession('legacy-2');
      await vi.advanceTimersByTimeAsync(100);
      expect(p.legacy.killed).toBe(true);
    },
  );

  it.each(['success', 'rejection', 'timeout'] as const)(
    'rearms consumed idle timers after spawn selection ends in %s',
    async (outcome) => {
      vi.useFakeTimers();
      const p = paired({ channelIdleTimeoutMs: 100, initializeTimeoutMs: 200 });
      p.choose('legacy');
      const session = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await p.bridge.closeSession(session.sessionId);
      const selection = deferred<BridgeExecutionEngine>();
      p.select.mockImplementation(() => selection.promise);
      const spawn = Promise.allSettled([
        p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ]);
      await vi.advanceTimersByTimeAsync(150);
      expect(p.legacy.killed).toBe(false);
      if (outcome === 'success') selection.resolve('managed');
      else if (outcome === 'rejection')
        selection.reject(new Error('selection failed'));
      else await vi.advanceTimersByTimeAsync(50);
      expect(await spawn).toMatchObject([
        { status: outcome === 'success' ? 'fulfilled' : 'rejected' },
      ]);
      await vi.advanceTimersByTimeAsync(100);
      expect(p.legacy.killed).toBe(true);
      if (outcome !== 'success') {
        selection.resolve('managed');
        await vi.advanceTimersByTimeAsync(0);
        expect(p.managedFactory).not.toHaveBeenCalled();
      }
    },
  );

  describe.each(['load', 'resume'] as const)(
    '%s failure idle settlement',
    (operation) => {
      it.each(['missing', 'failure'] as const)(
        'reclaims a failed cold channel after another selector releases it: %s',
        async (outcome) => {
          vi.useFakeTimers();
          const selection = deferred<BridgeExecutionEngine>();
          const failed = deferred<ReturnType<typeof receipt>>();
          const legacy = engineChannel('legacy', {
            loadSessionImpl: () => failed.promise,
            resumeSessionImpl: () => failed.promise,
          });
          const p = paired({ channelIdleTimeoutMs: 100 }, legacy);
          p.choose('legacy');
          const request = { workspaceCwd: WS_A, sessionId: 'failed' };
          const restore = Promise.allSettled([
            operation === 'load'
              ? p.bridge.loadSession(request)
              : p.bridge.resumeSession(request),
          ]);
          await vi.advanceTimersByTimeAsync(0);
          p.select.mockImplementation(() => selection.promise);
          const other = p.bridge.loadSession({
            workspaceCwd: WS_A,
            sessionId: 'managed',
          });
          failed.reject(
            outcome === 'missing'
              ? RequestError.resourceNotFound('session:failed')
              : new Error('restore failed'),
          );
          expect(await restore).toMatchObject([{ status: 'rejected' }]);
          await vi.advanceTimersByTimeAsync(150);
          expect(legacy.killed).toBe(false);
          selection.resolve('managed');
          await other;
          await vi.advanceTimersByTimeAsync(100);
          expect(legacy.killed).toBe(true);
          expect(p.managed.killed).toBe(false);
        },
      );
    },
  );

  it.each(['restore', 'rejected create'] as const)(
    'preserves bare Legacy preheat during a Managed %s',
    async (operation) => {
      const response = deferred<ReturnType<typeof receipt>>();
      const managed = engineChannel('managed', {
        loadSessionImpl: () => response.promise,
        ...(operation === 'rejected create'
          ? { newSessionImpl: () => ({ sessionId: 'rejected' }) }
          : {}),
      });
      const p = paired(
        { channelIdleTimeoutMs: 0 },
        engineChannel('legacy'),
        managed,
      );
      await p.bridge.preheat();
      if (operation === 'restore') {
        const restore = p.bridge.loadSession({
          workspaceCwd: WS_A,
          sessionId: 'restored',
        });
        await vi.waitFor(() =>
          expect(managed.agent.loadSessionCalls).toHaveLength(1),
        );
        expect(p.legacy.killed).toBe(false);
        response.resolve(receipt('managed'));
        await restore;
      } else {
        await expect(
          p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
        ).rejects.toThrow('receipt');
        await vi.waitFor(() => expect(managed.killed).toBe(true));
      }
      expect(p.legacy.killed).toBe(false);
      p.choose('legacy');
      await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      expect(p.legacyFactory).toHaveBeenCalledTimes(1);
    },
  );

  describe.each([
    {
      label: 'late success without an ID',
      result: receipt('managed'),
      late: true,
    },
    { label: 'late null success', result: null, late: true },
    { label: 'null success', result: null, late: false },
  ])('$label', ({ result, late }) => {
    it.each([2, 3])(
      'retains admission with capacity %i',
      async (maxSessions) => {
        vi.useFakeTimers();
        const response = deferred<NewSessionResponse>();
        const running = deferred<PromptResponse>();
        const released = vi.fn();
        const managed = engineChannel('managed', {
          newSessionImpl: (_request, agent) =>
            agent.newSessionCalls.length === 2
              ? response.promise
              : {
                  sessionId: `managed-${agent.newSessionCalls.length}`,
                  ...receipt('managed'),
                },
          promptImpl: () => running.promise,
        });
        const p = paired(
          {
            maxSessions,
            initializeTimeoutMs: 30,
            freshSessionAdmission: () => ({ release: released }),
          },
          engineChannel('legacy'),
          managed,
        );
        await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
        expect(released).toHaveBeenCalledTimes(1);
        // A running turn keeps the live session, and so the quarantined
        // channel, in place until it settles.
        const turn = p.bridge.sendPrompt('managed-1', {
          sessionId: 'managed-1',
          prompt: [{ type: 'text', text: 'still live' }],
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(managed.agent.promptCalls).toHaveLength(1);
        const spawn = Promise.allSettled([
          p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
        ]);
        if (late) {
          await vi.advanceTimersByTimeAsync(30);
          expect(await spawn).toMatchObject([
            { status: 'rejected', reason: { name: 'BridgeTimeoutError' } },
          ]);
        }
        response.resolve(result as unknown as NewSessionResponse);
        await vi.advanceTimersByTimeAsync(0);
        await expect(
          p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
        ).rejects.toMatchObject(
          maxSessions === 2
            ? { name: 'SessionLimitExceededError' }
            : { reason: 'new_session_cleanup_failed' },
        );
        if (!late) {
          expect(await spawn).toMatchObject([
            {
              status: 'rejected',
              reason: {
                message:
                  'ACP returned an invalid or already reserved session ID',
              },
            },
          ]);
        }
        expect(managed.agent.newSessionCalls).toHaveLength(2);
        expect(managed.killed).toBe(false);
        expect(managed.agent.extMethodCalls).toHaveLength(0);
        expect(promptRefusal(p.bridge, 'managed-1', 'refused')).toMatchObject({
          reason: 'new_session_cleanup_failed',
        });
        expect(managed.agent.promptCalls).toHaveLength(1);
        // A rejected third attempt can reserve and release at capacity 3.
        expect(released).toHaveBeenCalledTimes(maxSessions === 2 ? 1 : 2);
        running.resolve({ stopReason: 'end_turn' });
        await expect(turn).resolves.toMatchObject({ stopReason: 'end_turn' });
        await flushWithoutTime();
        expect(managed.killed).toBe(true);
        expect(released).toHaveBeenCalledTimes(maxSessions === 2 ? 2 : 3);
      },
    );
  });

  it.each([false, true])(
    'preserves single-factory null-response cleanup with a live sibling: %s',
    async (sibling) => {
      const legacy = engineChannel('legacy', {
        newSessionImpl: (_request, agent) =>
          agent.newSessionCalls.length === (sibling ? 2 : 1)
            ? (null as unknown as NewSessionResponse)
            : { sessionId: `legacy-${agent.newSessionCalls.length}` },
      });
      const bridge = makeBridge({
        channelFactory: async () => legacy.channel,
        sessionScope: 'thread',
      });
      bridges.push(bridge);
      if (sibling) await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await expect(
        bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).rejects.toThrow();
      expect(legacy.killed).toBe(!sibling);
      if (sibling) {
        await expect(
          bridge.spawnOrAttach({ workspaceCwd: WS_A }),
        ).resolves.toMatchObject({ sessionId: 'legacy-3' });
      }
    },
  );

  it('rejects ambiguous construction before starting a channel', () => {
    const factory = vi.fn();
    expect(() =>
      makeBridge({
        channelFactory: factory,
        executionEngines: {
          legacy: factory,
          managed: factory,
          select: () => 'legacy',
        },
      }),
    ).toThrow('mutually exclusive');
    expect(factory).not.toHaveBeenCalled();
  });

  it.each(['legacy', 'managed'] as const)(
    'applies startup configuration only to a fresh session on %s',
    async (engine) => {
      const p = paired({ sessionScope: 'single' });
      p.choose(engine === 'legacy' ? 'managed' : 'legacy');
      const existing = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const startupConfig = {
        modelServiceId: 'configured-model',
        reasoningEffort: 'high' as const,
      };
      const setters = {
        legacy: vi.spyOn(p.legacy.agent, 'setSessionConfigOption'),
        managed: vi.spyOn(p.managed.agent, 'setSessionConfigOption'),
      };
      setters[engine].mockResolvedValue({
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            type: 'select',
            currentValue: startupConfig.modelServiceId,
            options: [{ value: 'configured-model', name: 'Configured' }],
          },
          {
            id: 'reasoning_effort',
            name: 'Reasoning',
            type: 'select',
            currentValue: 'high',
            options: [{ value: 'high', name: 'High' }],
          },
        ],
      });
      p.choose(engine);
      const session = await p.bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        startupConfig,
      });
      expect(session).toMatchObject({
        sessionId: `${engine}-1`,
        attached: false,
        startupConfigApplied: {
          ...startupConfig,
          effectiveReasoning: { state: 'enabled', effort: 'high' },
        },
      });
      expect(setters[engine].mock.calls.map(([request]) => request)).toEqual([
        {
          sessionId: session.sessionId,
          configId: 'model',
          value: startupConfig.modelServiceId,
        },
        {
          sessionId: session.sessionId,
          configId: 'reasoning_effort',
          value: 'high',
        },
      ]);
      expect(
        setters[engine === 'legacy' ? 'managed' : 'legacy'],
      ).not.toHaveBeenCalled();
      expect(p.bridge.getSessionSummary(existing.sessionId)).toBeDefined();
    },
  );

  it('coalesces each engine independently and routes prompts through the bound channel', async () => {
    const p = paired();
    const managed = await Promise.all([
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ]);
    p.choose('legacy');
    const legacy = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    for (const session of [...managed, legacy]) {
      await p.bridge.sendPrompt(session.sessionId, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'hello' }],
      });
    }
    expect(p.managedFactory).toHaveBeenCalledTimes(1);
    expect(p.legacyFactory).toHaveBeenCalledTimes(1);
    expect(p.managed.agent.promptCalls.map((call) => call.sessionId)).toEqual(
      managed.map((s) => s.sessionId),
    );
    expect(p.legacy.agent.promptCalls.map((call) => call.sessionId)).toEqual([
      legacy.sessionId,
    ]);
    expect(p.bridge.sessionCount).toBe(3);
    await p.bridge.shutdown();
    expect(p.legacy.killed).toBe(true);
    expect(p.managed.killed).toBe(true);
  });

  it('keeps hot attach on its existing owner after the selector changes', async () => {
    const p = paired({ sessionScope: 'single' });
    const first = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    p.choose('legacy');
    const attached = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const restored = await p.bridge.loadSession({
      workspaceCwd: WS_A,
      sessionId: first.sessionId,
    });
    expect(attached.sessionId).toBe(first.sessionId);
    expect(restored.attached).toBe(true);
    expect(p.select).toHaveBeenCalledTimes(1);
    expect(p.legacyFactory).not.toHaveBeenCalled();
  });

  it.each(['load', 'resume'] as const)(
    'uses the server-selected durable owner for cold %s',
    async (operation) => {
      const p = paired();
      const request = { workspaceCwd: WS_A, sessionId: 'persisted-managed' };
      const session =
        operation === 'load'
          ? await p.bridge.loadSession(request)
          : await p.bridge.resumeSession(request);
      expect(p.select).toHaveBeenCalledWith({
        operation,
        request,
        daemonOwnedStandalone: false,
      });
      expect(session.sessionId).toBe(request.sessionId);
      expect(
        p.managed.agent[
          operation === 'load' ? 'loadSessionCalls' : 'resumeSessionCalls'
        ],
      ).toHaveLength(1);
      expect(p.legacyFactory).not.toHaveBeenCalled();
    },
  );

  it.each([undefined, 'Managed'])(
    'rejects invalid selector result %j without starting either engine',
    async (selected) => {
      const p = paired();
      p.select.mockReturnValue(selected as BridgeExecutionEngine);
      await expect(
        p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).rejects.toThrow('Invalid execution engine selection');
      expect(p.legacyFactory).not.toHaveBeenCalled();
      expect(p.managedFactory).not.toHaveBeenCalled();
    },
  );

  it.each(['load', 'resume'] as const)(
    'isolates pending %s replay from the other engine',
    async (operation) => {
      const restored = deferred<ReturnType<typeof receipt>>();
      const managed = engineChannel('managed', {
        loadSessionImpl: () => restored.promise,
        resumeSessionImpl: () => restored.promise,
      });
      const p = paired({}, engineChannel('legacy'), managed);
      p.choose('legacy');
      await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      p.choose('managed');
      const sessionId = 'persisted-managed';
      const loading =
        operation === 'load'
          ? p.bridge.loadSession({ workspaceCwd: WS_A, sessionId })
          : p.bridge.resumeSession({ workspaceCwd: WS_A, sessionId });
      await vi.waitFor(() =>
        expect(
          managed.agent[
            operation === 'load' ? 'loadSessionCalls' : 'resumeSessionCalls'
          ],
        ).toHaveLength(1),
      );
      try {
        for (const [channel, text] of [
          [p.legacy, 'foreign replay'],
          [managed, 'owner replay'],
        ] as const) {
          await channel.agentConnection.sessionUpdate({
            sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text },
            },
          });
        }
      } finally {
        restored.resolve(receipt('managed'));
      }
      await loading;
      const iterator = p.bridge
        .subscribeEvents(sessionId, { lastEventId: 0 })
        [Symbol.asyncIterator]();
      try {
        expect((await iterator.next()).value).toMatchObject({
          type: 'session_update',
          data: { update: { content: { text: 'owner replay' } } },
        });
        expect(p.bridge.getSessionLastEventId(sessionId)).toBe(1);
      } finally {
        await iterator.return?.();
      }
    },
  );

  it.each(['generateSessionContent', 'generateSessionBtwStream'] as const)(
    '%s ignores generation events from a foreign connection',
    async (method) => {
      const completion = deferred<Record<string, unknown>>();
      const managed = engineChannel('managed', {
        extMethodImpl: () => completion.promise,
      });
      const p = paired({}, engineChannel('legacy'), managed);
      const session = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      p.choose('legacy');
      await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const stream = p.bridge[method]!(
        session.sessionId,
        'generate',
        new AbortController().signal,
      );
      await vi.waitFor(() =>
        expect(managed.agent.extMethodCalls).toHaveLength(1),
      );
      const requestId = managed.agent.extMethodCalls[0].params['requestId'];
      expect(managed.agent.extMethodCalls[0]).toEqual({
        method: SERVE_CONTROL_EXT_METHODS.sessionGenerationStart,
        params: {
          sessionId: session.sessionId,
          requestId,
          prompt: 'generate',
          ...(method === 'generateSessionBtwStream' ? { purpose: 'btw' } : {}),
        },
      });
      try {
        for (const [channel, model] of [
          [p.legacy, 'foreign model'],
          [managed, 'owner model'],
        ] as const) {
          await channel.agentConnection.extNotification(
            'qwen/notify/session/generation/event',
            {
              v: 1,
              sessionId: session.sessionId,
              requestId,
              event: { type: 'started', model, modelSource: 'main' },
            },
          );
        }
      } finally {
        completion.resolve({ model: 'owner model', modelSource: 'main' });
      }
      const events = [];
      for await (const event of stream) events.push(event);
      expect(events).toEqual([
        {
          type: 'started',
          requestId,
          model: 'owner model',
          modelSource: 'main',
        },
        { type: 'done', requestId, model: 'owner model', modelSource: 'main' },
      ]);
    },
  );

  it('authorizes the BTW stream before dispatching to the session owner', async () => {
    const p = paired();
    const session = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });

    expect(() =>
      p.bridge.generateSessionBtwStream!(
        session.sessionId,
        'question',
        new AbortController().signal,
        { clientId: 'foreign-client' },
      ),
    ).toThrow('is not registered');
    expect(() =>
      p.bridge.generateSessionBtwStream!(
        'unknown-session',
        'question',
        new AbortController().signal,
      ),
    ).toThrow(SessionNotFoundError);
    expect(p.managed.agent.extMethodCalls).toHaveLength(0);
  });

  it.each([
    'generateSessionContent',
    'generateSessionBtwStream',
    'generateSessionBtw',
  ] as const)(
    '%s prevents idle close until generation settles after detach',
    async (method) => {
      vi.useFakeTimers();
      const completion = deferred<Record<string, unknown>>();
      const managed = engineChannel('managed', {
        initializeImpl: () => activeWorkInitialize(),
        extMethodImpl: (extMethod) =>
          extMethod === SERVE_CONTROL_EXT_METHODS.sessionGenerationStart ||
          extMethod === SERVE_CONTROL_EXT_METHODS.sessionBtw
            ? completion.promise
            : { closed: true, holds: [] },
      });
      const p = paired(
        { sessionReapIntervalMs: 10, sessionIdleTimeoutMs: 10 },
        engineChannel('legacy'),
        managed,
      );
      const session = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await reportActiveWork(managed, 1, [
        { sessionId: session.sessionId, holds: [] },
      ]);
      expect(
        p.bridge.getSessionSummary(session.sessionId).activeWorkState,
      ).toBe('idle');
      const pending = p.bridge[method]!(
        session.sessionId,
        'question',
        new AbortController().signal,
      );
      const consuming = (async () => {
        if ('then' in pending)
          expect(await pending).toMatchObject({ answer: 'side answer' });
        else for await (const event of pending) expect(event.type).toBe('done');
      })();
      try {
        await vi.advanceTimersByTimeAsync(0);
        expect(
          p.bridge.getSessionSummary(session.sessionId).activeWorkState,
        ).toBe('active');
        await expect(
          p.bridge.closeSession(session.sessionId, undefined, {
            requireIdle: true,
          }),
        ).rejects.toMatchObject({ name: 'SessionBusyError' });
        await p.bridge.detachClient(session.sessionId, session.clientId);
        await vi.advanceTimersByTimeAsync(40);
        expect(p.bridge.sessionCount).toBe(1);
        expect(
          managed.agent.extMethodCalls.filter(
            (call) => call.method === SERVE_CONTROL_EXT_METHODS.sessionClose,
          ),
        ).toHaveLength(0);
      } finally {
        completion.resolve({
          model: 'main',
          modelSource: 'main',
          sessionId: session.sessionId,
          answer: 'side answer',
        });
        await consuming;
      }
      await flushWithoutTime();
      expect(p.bridge.sessionCount).toBe(0);
      expect(
        managed.agent.extMethodCalls.filter(
          (call) =>
            call.method === SERVE_CONTROL_EXT_METHODS.sessionClose &&
            call.params[ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM] === true,
        ),
      ).toHaveLength(1);
    },
  );

  it('cancels only its BTW generation and drops subsequent output', async () => {
    const completion = deferred<Record<string, unknown>>();
    const managed = engineChannel('managed', {
      extMethodImpl: (method) =>
        method === SERVE_CONTROL_EXT_METHODS.sessionGenerationStart
          ? completion.promise
          : {},
    });
    const p = paired({}, engineChannel('legacy'), managed);
    const session = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const controller = new AbortController();
    const stream = p.bridge.generateSessionBtwStream!(
      session.sessionId,
      'question',
      controller.signal,
      { clientId: session.clientId },
    );
    await vi.waitFor(() =>
      expect(managed.agent.extMethodCalls).toHaveLength(1),
    );
    const requestId = managed.agent.extMethodCalls[0].params['requestId'];
    controller.abort();
    await vi.waitFor(() =>
      expect(managed.agent.extMethodCalls).toHaveLength(2),
    );
    expect(managed.agent.extMethodCalls[1]).toEqual({
      method: SERVE_CONTROL_EXT_METHODS.sessionGenerationCancel,
      params: { sessionId: session.sessionId, requestId },
    });
    await managed.agentConnection.extNotification(
      'qwen/notify/session/generation/event',
      {
        v: 1,
        sessionId: session.sessionId,
        requestId,
        event: { type: 'delta', seq: 0, text: 'stale answer' },
      },
    );
    completion.resolve({ model: 'test', modelSource: 'main' });
    const events = [];
    for await (const event of stream) events.push(event);
    expect(events).toEqual([]);
    expect(managed.agent.cancelCalls).toEqual([]);
  });

  it.each([
    ['generateSessionContent', 65_000],
    ['generateSessionBtwStream', 310_000],
  ] as const)('%s retains its own bridge deadline', async (method, timeout) => {
    const completion = deferred<Record<string, unknown>>();
    const managed = engineChannel('managed', {
      extMethodImpl: () => completion.promise,
    });
    const p = paired({}, engineChannel('legacy'), managed);
    const session = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    vi.useFakeTimers();
    const stream = p.bridge[method]!(
      session.sessionId,
      'question',
      new AbortController().signal,
    );
    const result = stream[Symbol.asyncIterator]()
      .next()
      .catch((error: unknown) => error);
    let settled = false;
    void result.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(timeout - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toMatchObject({
      name: 'BridgeTimeoutError',
      timeoutMs: timeout,
    });
    const starts = managed.agent.extMethodCalls.filter(
      (call) =>
        call.method === SERVE_CONTROL_EXT_METHODS.sessionGenerationStart,
    );
    const cancels = managed.agent.extMethodCalls.filter(
      (call) =>
        call.method === SERVE_CONTROL_EXT_METHODS.sessionGenerationCancel,
    );
    if (method === 'generateSessionBtwStream') {
      expect(cancels).toEqual([
        {
          method: SERVE_CONTROL_EXT_METHODS.sessionGenerationCancel,
          params: {
            sessionId: session.sessionId,
            requestId: starts[0].params['requestId'],
          },
        },
      ]);
      expect(managed.agent.cancelCalls).toEqual([]);
    } else expect(cancels).toEqual([]);
    completion.resolve({ model: 'test', modelSource: 'main' });
  });

  it('reserves a generated ID while a rejected receipt is being cleaned up', async () => {
    const closed = deferred<Record<string, unknown>>();
    const managed = engineChannel('managed', {
      newSessionImpl: () => ({ sessionId: 'generated-rejected' }),
      extMethodImpl: () => closed.promise,
    });
    const p = paired({}, engineChannel('legacy'), managed);
    try {
      await expect(
        p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).rejects.toThrow('receipt');
      p.choose('legacy');
      await expect(
        p.bridge.spawnOrAttach({
          workspaceCwd: WS_A,
          sessionId: 'generated-rejected',
        }),
      ).rejects.toMatchObject({
        reason: 'awaiting_abandoned_cleanup',
        message: expect.not.stringContaining('timed out'),
      });
      expect(p.legacyFactory).not.toHaveBeenCalled();
    } finally {
      closed.resolve({ closed: true });
    }
  });

  it('reserves shared capacity and IDs before awaiting selection', async () => {
    const selection = deferred<BridgeExecutionEngine>();
    const managed = engineChannel('managed');
    const legacy = vi.fn();
    const bridge = makeBridge({
      maxSessions: 1,
      sessionScope: 'thread',
      executionEngines: {
        managed: async () => managed.channel,
        legacy,
        select: () => selection.promise,
      },
    });
    bridges.push(bridge);
    const first = bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionId: 'reserved',
    });
    await expect(
      bridge.loadSession({ workspaceCwd: WS_A, sessionId: 'reserved' }),
    ).rejects.toMatchObject({ activeAction: 'spawn' });
    await expect(
      bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toBeInstanceOf(SessionLimitExceededError);
    expect(managed.agent.newSessionCalls).toHaveLength(0);
    selection.resolve('managed');
    expect((await first).sessionId).toBe('reserved');
    expect(legacy).not.toHaveBeenCalled();
  });

  it('tracks reentrant selector calls and shutdown before any factory starts', async () => {
    const selection = deferred<BridgeExecutionEngine>();
    const factory = vi.fn();
    let reentrant: Promise<Array<PromiseSettledResult<unknown>>> | undefined;
    const bridge = makeBridge({
      maxSessions: 1,
      sessionScope: 'thread',
      executionEngines: {
        managed: factory,
        legacy: factory,
        select: () => {
          // Settled here and asserted below: a failed expectation thrown
          // inside the selector would only reject the outer spawn.
          reentrant ??= Promise.allSettled([
            bridge.spawnOrAttach({ workspaceCwd: WS_A }),
          ]);
          return selection.promise;
        },
      },
    });
    bridges.push(bridge);
    const spawn = bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const result = Promise.allSettled([spawn]);
    await vi.waitFor(() => expect(reentrant).toBeDefined());
    expect(await reentrant).toEqual([
      {
        status: 'rejected',
        reason: expect.any(SessionLimitExceededError),
      },
    ]);
    const shutdown = bridge.shutdown();
    selection.resolve('managed');
    expect((await result)[0].status).toBe('rejected');
    await shutdown;
    expect(factory).not.toHaveBeenCalled();
  });

  it('passes an immutable request snapshot to selection', async () => {
    const p = paired();
    const request = {
      workspaceCwd: WS_A,
      sessionId: 'original',
      worktree: { path: WS_A, slug: 'original', branch: 'original' },
    };
    const spawn = p.bridge.spawnOrAttach(request);
    request.sessionId = 'mutated';
    request.worktree.slug = 'mutated';
    await spawn;
    const selected = p.select.mock.calls[0] as unknown as [
      { request: typeof request },
    ];
    expect(selected[0].request.sessionId).toBe('original');
    expect(selected[0].request.worktree.slug).toBe('original');
    expect(Object.isFrozen(selected[0].request)).toBe(true);
  });

  it('does not fall back when Managed initialization fails', async () => {
    const p = paired(
      {},
      engineChannel('legacy'),
      engineChannel('managed', {
        initializeThrows: new Error('managed unavailable'),
      }),
    );
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toThrow('Internal error');
    expect(p.legacyFactory).not.toHaveBeenCalled();
    expect(p.managed.killed).toBe(true);
  });

  it.each(['spawn', 'load', 'resume'] as const)(
    'fails closed before starting either engine when %s selection fails',
    async (operation) => {
      const factory = vi.fn();
      const bridge = makeBridge({
        executionEngines: {
          legacy: factory,
          managed: factory,
          select: () => {
            throw new Error('owner unavailable');
          },
        },
      });
      bridges.push(bridge);
      const request = { workspaceCwd: WS_A, sessionId: 'unknown-owner' };
      await expect(
        operation === 'spawn'
          ? bridge.spawnOrAttach(request)
          : operation === 'load'
            ? bridge.loadSession(request)
            : bridge.resumeSession(request),
      ).rejects.toThrow('owner unavailable');
      expect(factory).not.toHaveBeenCalled();
      expect(bridge.sessionCount).toBe(0);
    },
  );

  it.each([undefined, 'legacy', 'invalid'])(
    'rejects a Managed creation receipt %s and closes only its unregistered state',
    async (engine) => {
      const managed = engineChannel('managed', {
        newSessionImpl: () => ({
          sessionId: 'rejected',
          ...(engine
            ? { _meta: { [SESSION_EXECUTION_ENGINE_META_KEY]: engine } }
            : {}),
        }),
      });
      const p = paired({}, engineChannel('legacy'), managed);
      await expect(
        p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).rejects.toThrow('execution engine receipt');
      await vi.waitFor(() =>
        expect(managed.agent.extMethodCalls).toContainEqual({
          method: SERVE_CONTROL_EXT_METHODS.sessionClose,
          params: expect.objectContaining({ sessionId: 'rejected' }),
        }),
      );
      expect(p.bridge.sessionCount).toBe(0);
      expect(p.legacyFactory).not.toHaveBeenCalled();
    },
  );

  it('holds admission until rejected-session cleanup acknowledges physical close', async () => {
    const closed = deferred<Record<string, unknown>>();
    const release = vi.fn();
    const managed = engineChannel('managed', {
      newSessionImpl: () => ({ sessionId: 'rejected' }),
      extMethodImpl: () => closed.promise,
    });
    const p = paired(
      { maxSessions: 1, freshSessionAdmission: () => ({ release }) },
      engineChannel('legacy'),
      managed,
    );
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A, sessionId: 'rejected' }),
    ).rejects.toThrow('receipt');
    await vi.waitFor(() =>
      expect(managed.agent.extMethodCalls).toHaveLength(1),
    );
    expect(release).not.toHaveBeenCalled();
    p.choose('legacy');
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toBeInstanceOf(SessionLimitExceededError);
    closed.resolve({ closed: true });
    await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(1));
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).resolves.toMatchObject({ sessionId: 'legacy-1' });
  });

  it.each(['load', 'resume'] as const)(
    'cleans a rejected %s receipt without releasing its ID early',
    async (operation) => {
      const closed = deferred<Record<string, unknown>>();
      const managed = engineChannel('managed', {
        loadSessionImpl: () => ({}),
        resumeSessionImpl: () => ({}),
        extMethodImpl: () => closed.promise,
      });
      const p = paired({}, engineChannel('legacy'), managed);
      const request = { workspaceCwd: WS_A, sessionId: 'restore-rejected' };
      await expect(
        operation === 'load'
          ? p.bridge.loadSession(request)
          : p.bridge.resumeSession(request),
      ).rejects.toThrow('receipt');
      await expect(p.bridge.spawnOrAttach(request)).rejects.toMatchObject({
        reason: 'awaiting_abandoned_cleanup',
      });
      closed.resolve({ closed: true });
      await vi.waitFor(() =>
        expect(managed.agent.extMethodCalls).toHaveLength(1),
      );
      expect(p.bridge.sessionCount).toBe(0);
      expect(p.legacyFactory).not.toHaveBeenCalled();
    },
  );

  it('preserves the real owner when another channel returns the same ID', async () => {
    const p = paired(
      {},
      engineChannel('legacy'),
      engineChannel('managed', {
        newSessionImpl: () => ({
          sessionId: 'legacy-1',
          ...receipt('managed'),
        }),
      }),
    );
    p.choose('legacy');
    const original = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    p.choose('managed');
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toThrow('reserved session ID');
    await vi.waitFor(() =>
      expect(p.managed.agent.extMethodCalls).toHaveLength(1),
    );
    expect(p.legacy.agent.extMethodCalls).toHaveLength(0);
    expect(p.bridge.sessionCount).toBe(1);
    await p.bridge.sendPrompt(original.sessionId, {
      sessionId: original.sessionId,
      prompt: [{ type: 'text', text: 'still here' }],
    });
    expect(p.legacy.agent.promptCalls).toHaveLength(1);
  });

  it.each([false, true])(
    'fences duplicate-ID cleanup after the other engine owner closes (late=%s)',
    async (isLate) => {
      vi.useFakeTimers();
      const late = deferred<NewSessionResponse>();
      const closed = deferred<Record<string, unknown>>();
      const managed = engineChannel('managed', {
        newSessionImpl: (_request, agent) =>
          isLate && agent.newSessionCalls.length === 1
            ? { sessionId: 'managed-sibling', ...receipt('managed') }
            : isLate && agent.newSessionCalls.length === 2
              ? late.promise
              : { sessionId: 'shared-id', ...receipt('managed') },
        extMethodImpl: () => closed.promise,
      });
      const p = paired(
        { initializeTimeoutMs: 30 },
        engineChannel('legacy'),
        managed,
      );
      p.choose('legacy');
      const original = await p.bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        sessionId: 'shared-id',
      });
      p.choose('managed');
      try {
        if (isLate) {
          await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
          await Promise.all([
            expect(
              p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
            ).rejects.toThrow('timed out'),
            vi.advanceTimersByTimeAsync(30),
          ]);
          late.resolve({ sessionId: 'shared-id', ...receipt('managed') });
        } else {
          await expect(
            p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
          ).rejects.toThrow('reserved session ID');
        }
        await vi.advanceTimersByTimeAsync(0);
        expect(managed.agent.extMethodCalls).toContainEqual({
          method: SERVE_CONTROL_EXT_METHODS.sessionClose,
          params: expect.objectContaining({ sessionId: 'shared-id' }),
        });
        await p.bridge.closeSession(original.sessionId);
        const createsBeforeRetry = managed.agent.newSessionCalls.length;
        await expect(
          p.bridge.spawnOrAttach({
            workspaceCwd: WS_A,
            sessionId: 'shared-id',
          }),
        ).rejects.toMatchObject({ reason: 'awaiting_abandoned_cleanup' });
        expect(managed.agent.newSessionCalls).toHaveLength(createsBeforeRetry);
      } finally {
        closed.resolve({ closed: true });
        await vi.advanceTimersByTimeAsync(0);
      }
    },
  );

  it('retains a rejected restore reservation until its quarantined channel exits', async () => {
    const release = vi.fn();
    const running = deferred<PromptResponse>();
    const managed = engineChannel('managed', {
      loadSessionImpl: () => ({}),
      extMethodImpl: (method, params) => ({
        closed:
          method === SERVE_CONTROL_EXT_METHODS.sessionClose &&
          params['sessionId'] === 'managed-1',
      }),
      promptImpl: () => running.promise,
    });
    const p = paired(
      { freshSessionAdmission: () => ({ release }) },
      engineChannel('legacy'),
      managed,
    );
    const live = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const turn = p.bridge.sendPrompt(live.sessionId, {
      sessionId: live.sessionId,
      prompt: [{ type: 'text', text: 'keep the channel busy' }],
    });
    await vi.waitFor(() => expect(managed.agent.promptCalls).toHaveLength(1));
    release.mockClear();
    const request = { workspaceCwd: WS_A, sessionId: 'rejected-restore' };
    await expect(p.bridge.loadSession(request)).rejects.toThrow('receipt');
    await vi.waitFor(() =>
      expect(managed.agent.extMethodCalls).toHaveLength(1),
    );
    expect(release).not.toHaveBeenCalled();
    await expect(p.bridge.spawnOrAttach(request)).rejects.toMatchObject({
      reason: 'awaiting_abandoned_cleanup',
    });
    p.choose('legacy');
    await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    expect(release).toHaveBeenCalledTimes(1);
    expect(managed.killed).toBe(false);
    // The settled session is closed and the drained channel retires.
    running.resolve({ stopReason: 'end_turn' });
    await turn;
    await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(2));
    expect(managed.killed).toBe(true);
    expect(() => p.bridge.getSessionSummary(live.sessionId)).toThrow(
      'No session',
    );
    expect(p.legacy.killed).toBe(false);
  });

  it('quarantines an unaddressable success without closing another live session', async () => {
    const running = deferred<PromptResponse>();
    const managed = engineChannel('managed', {
      newSessionImpl: (_request, agent) => ({
        sessionId: agent.newSessionCalls.length === 1 ? 'valid' : '',
        ...receipt('managed'),
      }),
      promptImpl: () => running.promise,
    });
    const p = paired({}, engineChannel('legacy'), managed);
    const valid = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const turn = p.bridge.sendPrompt(valid.sessionId, {
      sessionId: valid.sessionId,
      prompt: [{ type: 'text', text: 'running' }],
    });
    await vi.waitFor(() => expect(managed.agent.promptCalls).toHaveLength(1));
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toThrow('invalid');
    expect(managed.killed).toBe(false);
    expect(managed.agent.extMethodCalls).toHaveLength(0);
    p.choose('legacy');
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).resolves.toMatchObject({ sessionId: 'legacy-1' });
    running.resolve({ stopReason: 'end_turn' });
    await turn;
    await vi.waitFor(() => expect(managed.killed).toBe(true));
    expect(p.legacy.killed).toBe(false);
  });

  it('rejects foreign-channel permission requests without creating a vote', async () => {
    const p = paired();
    const managed = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    p.choose('legacy');
    await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const response = await p.legacy.agentConnection.requestPermission({
      sessionId: managed.sessionId,
      toolCall: { toolCallId: 'forged', title: 'forged' },
      options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }],
    });
    expect(response.outcome.outcome).toBe('cancelled');
    expect(p.bridge.pendingPermissionCount).toBe(0);
  });

  it('reports aggregate liveness and workspace control separately', async () => {
    const ready = deferred<void>();
    const p = paired(
      {},
      engineChannel('legacy', {
        initializeImpl: async () => {
          await ready.promise;
          return {
            protocolVersion: PROTOCOL_VERSION,
            agentCapabilities: {},
            authMethods: [],
          };
        },
      }),
    );
    const lifecycle = () => p.bridge.getWorkspaceRuntimeLifecycleSnapshot!();
    await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    expect(p.bridge.isChannelLive()).toBe(true);
    expect(p.bridge.getDaemonStatusSnapshot().channelLive).toBe(true);
    expect(p.bridge.isWorkspaceControlLive!()).toBe(false);
    expect(lifecycle()).toMatchObject({
      state: 'active',
      runtimeLive: true,
      workspaceControl: 'cold',
    });

    const preheat = p.bridge.preheat();
    await vi.waitFor(() =>
      expect(p.legacy.agent.initializeCalls).toHaveLength(1),
    );
    expect(lifecycle().workspaceControl).toBe('starting');
    ready.resolve();
    await preheat;
    expect(p.bridge.isWorkspaceControlLive!()).toBe(true);
    expect(lifecycle().workspaceControl).toBe('live');

    p.legacy.crash();
    await vi.waitFor(() => expect(lifecycle().workspaceControl).toBe('cold'));
    expect(p.bridge.isWorkspaceControlLive!()).toBe(false);
    expect(lifecycle().runtimeLive).toBe(true);
  });

  it('keeps the workspace-control epoch while Managed channels come and go', async () => {
    const p = restartable(
      {},
      {
        legacy: {
          extMethodImpl: (method) =>
            method === SERVE_STATUS_EXT_METHODS.workspaceSkills
              ? { v: 1, workspaceCwd: WS_A, initialized: true, skills: [] }
              : {},
        },
      },
    );
    const lifecycle = () => p.bridge.getWorkspaceRuntimeLifecycleSnapshot!();
    const skillsEpoch = async () =>
      (
        await p.bridge.queryWorkspaceStatus<{ runtimeEpoch?: number }>(
          SERVE_STATUS_EXT_METHODS.workspaceSkills,
          () => ({}),
        )
      ).runtimeEpoch;
    await p.bridge.preheat();
    const legacyEpoch = lifecycle().runtimeEpoch;
    expect(await skillsEpoch()).toBe(legacyEpoch);

    await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const stop = p.bridge.getRuntimeStopSnapshot!();
    expect(stop.channels.map((c) => c.executionEngine)).toEqual([
      'legacy',
      'managed',
    ]);
    expect(stop.channels[0].runtimeEpoch).toBe(legacyEpoch);
    expect(stop.runtimeEpoch).toBe(stop.channels[1].runtimeEpoch);
    expect(stop.runtimeEpoch).toBeGreaterThan(legacyEpoch);
    expect(lifecycle()).toMatchObject({
      runtimeEpoch: legacyEpoch,
      workspaceControl: 'live',
    });
    expect(await skillsEpoch()).toBe(legacyEpoch);

    p.channels.managed[0].crash();
    await vi.waitFor(() => expect(p.bridge.sessionCount).toBe(0));
    await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    expect(p.channels.managed).toHaveLength(2);
    expect(lifecycle().runtimeEpoch).toBe(legacyEpoch);
    expect(await skillsEpoch()).toBe(legacyEpoch);

    p.channels.legacy[0].crash();
    await vi.waitFor(() => expect(lifecycle().workspaceControl).toBe('cold'));
    expect(lifecycle().runtimeLive).toBe(true);
    await p.bridge.preheat();
    const nextLegacyEpoch = lifecycle().runtimeEpoch;
    expect(nextLegacyEpoch).toBeGreaterThan(
      p.bridge.getRuntimeStopSnapshot!().channels[1].runtimeEpoch,
    );
    expect(await skillsEpoch()).toBe(nextLegacyEpoch);
  });

  it('stamps an idle candidate with its own channel epoch', async () => {
    const p = restartable();
    await p.bridge.preheat();
    const legacyEpoch =
      p.bridge.getWorkspaceRuntimeLifecycleSnapshot!().runtimeEpoch;
    const managed = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await p.bridge.closeSession(managed.sessionId);
    const candidate = p.bridge.getIdleChannelCandidate!();
    expect(candidate).toMatchObject({ runtimeEpoch: legacyEpoch });
    expect(await p.bridge.reclaimIdleChannel!(candidate!)).toBe(true);
    expect(p.channels.legacy[0].killed).toBe(true);
    expect(p.channels.managed[0].killed).toBe(false);
  });

  it('stops every live channel with one confirmation', async () => {
    const p = restartable();
    p.choose('legacy');
    const legacy = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    p.choose('managed');
    const managed = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const snapshot = p.bridge.getRuntimeStopSnapshot!();
    expect(snapshot.blockedReasons).toEqual([]);
    expect(snapshot.channels).toEqual([
      {
        channelId: snapshot.channelId,
        runtimeEpoch: expect.any(Number),
        executionEngine: 'legacy',
      },
      {
        channelId: expect.any(String),
        runtimeEpoch: snapshot.runtimeEpoch,
        executionEngine: 'managed',
      },
    ]);
    const request = stopConfirmation(p.bridge);
    const result = await p.bridge.stopWorkspaceRuntime!(request);
    expect(result).toMatchObject({
      state: 'stopped',
      stopped: true,
      released: true,
      channelId: snapshot.channelId,
      runtimeEpoch: snapshot.runtimeEpoch,
      channels: snapshot.channels,
      closedSessionIds: [legacy.sessionId, managed.sessionId].sort(),
      remainingSessionIds: [],
    });
    for (const [engine, sessionId] of [
      ['legacy', legacy.sessionId],
      ['managed', managed.sessionId],
    ] as const) {
      const [handle] = p.channels[engine];
      expect(handle.killed).toBe(true);
      expect(handle.agent.extMethodCalls).toContainEqual({
        method: SERVE_CONTROL_EXT_METHODS.sessionClose,
        params: expect.objectContaining({ sessionId }),
      });
    }
    expect(await p.bridge.stopWorkspaceRuntime!(request)).toEqual(result);
    expect(p.bridge.getWorkspaceRuntimeLifecycleSnapshot!()).toMatchObject({
      runtimeLive: false,
      workspaceControl: 'cold',
    });
  });

  it('stales a stop confirmation when a channel starts after the preview', async () => {
    const p = restartable();
    p.choose('legacy');
    await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const request = stopConfirmation(p.bridge);
    p.choose('managed');
    const managed = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await p.bridge.closeSession(managed.sessionId);
    expect(p.bridge.getRuntimeStopSnapshot!().sessions).toHaveLength(1);
    expect(() => p.bridge.stopWorkspaceRuntime!(request)).toThrow('changed');
    expect(p.channels.legacy[0].killed).toBe(false);
    expect(p.channels.managed[0].killed).toBe(false);
  });

  it('keeps a confirmation after an older channel without sessions exits', async () => {
    const p = restartable();
    const managed = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await p.bridge.closeSession(managed.sessionId);
    p.choose('legacy');
    const legacy = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const request = stopConfirmation(p.bridge);
    p.channels.managed[0].crash();
    await vi.waitFor(() =>
      expect(p.bridge.getRuntimeStopSnapshot!().channels).toHaveLength(1),
    );
    await expect(
      p.bridge.stopWorkspaceRuntime!(request),
    ).resolves.toMatchObject({
      state: 'stopped',
      closedSessionIds: [legacy.sessionId],
      channels: [{ executionEngine: 'legacy' }],
    });
  });

  it('reports only the sessions of an exited channel as interrupted', async () => {
    const p: ReturnType<typeof restartable> = restartable(
      {},
      {
        managed: {
          extMethodImpl: async (method) => {
            if (method !== SERVE_CONTROL_EXT_METHODS.sessionClose) return {};
            p.channels.managed[0].crash();
            await new Promise((resolve) => setTimeout(resolve, 0));
            throw new RequestError(-32603, 'child exited');
          },
        },
      },
    );
    const managed = await p.bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionId: 'a-managed',
    });
    p.choose('legacy');
    const legacy = await p.bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionId: 'z-legacy',
    });
    const managedEvents = p.bridge.subscribeEvents(managed.sessionId);
    const result = await p.bridge.stopWorkspaceRuntime!(
      stopConfirmation(p.bridge),
    );
    expect(result).toMatchObject({
      state: 'incomplete',
      stopped: false,
      closedSessionIds: [],
      interruptedSessionIds: [managed.sessionId],
      remainingSessionIds: [legacy.sessionId],
    });
    expect(p.channels.legacy[0].killed).toBe(false);
    expect(p.bridge.getSessionSummary(legacy.sessionId)).toBeDefined();
    const events = [];
    for await (const event of managedEvents) events.push(event);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'session_closed',
        data: expect.objectContaining({ cause: 'workspace_runtime_stop' }),
      }),
    );
  });

  it('counts sessions lost while an exited channel releases as interrupted', async () => {
    const release = deferred<void>();
    const p: ReturnType<typeof restartable> = restartable(
      {},
      {
        managed: {
          extMethodImpl: async (method) => {
            if (method !== SERVE_CONTROL_EXT_METHODS.sessionClose) return {};
            p.channels.managed[0].crash();
            await new Promise((resolve) => setTimeout(resolve, 0));
            throw new RequestError(-32603, 'child exited');
          },
        },
      },
    );
    const managed = await p.bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionId: 'a-managed',
    });
    p.choose('legacy');
    const legacy = await p.bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionId: 'z-legacy',
    });
    p.channels.managed[0].channel.registryReleased = release.promise;
    const stop = p.bridge.stopWorkspaceRuntime!(stopConfirmation(p.bridge));
    await vi.waitFor(() =>
      expect(p.bridge.getRuntimeStopSnapshot!().lastStop?.error).toBeDefined(),
    );
    p.channels.legacy[0].crash();
    await vi.waitFor(() => expect(p.bridge.sessionCount).toBe(0));
    release.resolve();
    await expect(stop).resolves.toMatchObject({
      state: 'incomplete',
      closedSessionIds: [],
      interruptedSessionIds: [managed.sessionId, legacy.sessionId],
      remainingSessionIds: [],
    });
  });

  it('reports a paired stop released only after every child is released', async () => {
    const p = restartable();
    p.choose('legacy');
    await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    p.choose('managed');
    await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const release = deferred<void>();
    p.channels.managed[0].channel.registryReleased = release.promise;
    const stop = p.bridge.stopWorkspaceRuntime!(stopConfirmation(p.bridge));
    await vi.waitFor(() => {
      expect(p.channels.legacy[0].killed).toBe(true);
      expect(p.channels.managed[0].killed).toBe(true);
    });
    expect(p.bridge.getRuntimeStopSnapshot!().lastStop).toMatchObject({
      state: 'stopping',
      released: false,
    });
    expect(p.bridge.getWorkspaceRuntimeLifecycleSnapshot!()).toMatchObject({
      state: 'stopping',
      workspaceControl: 'stopping',
    });
    release.resolve();
    await expect(stop).resolves.toMatchObject({
      state: 'stopped',
      released: true,
    });
  });

  it('returns channels an incomplete stop left running to the idle policy', async () => {
    const p = restartable(
      { channelIdleTimeoutMs: 100 },
      {
        legacy: {
          extMethodImpl: async (method) => {
            if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
              throw new RequestError(-32603, 'flush refused');
            }
            return {};
          },
        },
      },
    );
    const managed = await p.bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionId: 'a-managed',
    });
    p.choose('legacy');
    const legacy = await p.bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionId: 'z-legacy',
    });
    await expect(
      p.bridge.stopWorkspaceRuntime!(stopConfirmation(p.bridge)),
    ).resolves.toMatchObject({
      state: 'incomplete',
      closedSessionIds: [managed.sessionId],
      remainingSessionIds: [legacy.sessionId],
    });
    await vi.waitFor(() => expect(p.channels.managed[0].killed).toBe(true));
    expect(p.channels.legacy[0].killed).toBe(false);
  });

  it('reports a dying Legacy channel as stopping workspace control', async () => {
    const p = restartable({ channelIdleTimeoutMs: 0 });
    p.choose('legacy');
    const legacy = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const [legacyChannel] = p.channels.legacy;
    // Terminate returns while the child has not exited yet.
    legacyChannel.channel.kill = async () => {
      legacyChannel.killed = true;
    };
    p.choose('managed');
    await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await p.bridge.closeSession(legacy.sessionId);
    expect(legacyChannel.killed).toBe(true);
    expect(p.bridge.getWorkspaceRuntimeLifecycleSnapshot!()).toMatchObject({
      runtimeLive: true,
      workspaceControl: 'stopping',
    });
    legacyChannel.crash();
    await vi.waitFor(() =>
      expect(
        p.bridge.getWorkspaceRuntimeLifecycleSnapshot!().workspaceControl,
      ).toBe('cold'),
    );
  });

  it('ignores workspace generation events from a foreign connection', async () => {
    const completion = deferred<Record<string, unknown>>();
    const legacy = engineChannel('legacy', {
      extMethodImpl: (method) =>
        method === SERVE_CONTROL_EXT_METHODS.workspaceGenerationStart
          ? completion.promise
          : {},
    });
    const p = paired({}, legacy);
    await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const stream = p.bridge.generateWorkspaceContent!(
      'generate',
      new AbortController().signal,
      undefined,
    );
    await vi.waitFor(() => expect(legacy.agent.extMethodCalls).toHaveLength(1));
    const requestId = legacy.agent.extMethodCalls[0].params['requestId'];
    try {
      for (const [channel, text] of [
        [p.managed, 'FOREIGN'],
        [legacy, 'OWNER'],
      ] as const) {
        await channel.agentConnection.extNotification(
          'qwen/notify/workspace/generation/event',
          { v: 1, requestId, event: { type: 'delta', seq: 0, text } },
        );
      }
    } finally {
      completion.resolve({ model: 'owner model', modelSource: 'main' });
    }
    const events = [];
    for await (const event of stream) events.push(event);
    expect(events).toEqual([
      { type: 'delta', requestId, seq: 0, text: 'OWNER' },
      { type: 'done', requestId, model: 'owner model', modelSource: 'main' },
    ]);
  });

  it('does not report a tracked Managed channel live before its handshake completes', async () => {
    const ready = deferred<void>();
    const p = paired(
      {},
      engineChannel('legacy'),
      engineChannel('managed', {
        initializeImpl: async () => {
          await ready.promise;
          return {
            protocolVersion: PROTOCOL_VERSION,
            agentCapabilities: {},
            authMethods: [],
          };
        },
      }),
    );
    const starting = p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    try {
      await vi.waitFor(() =>
        expect(p.managed.agent.initializeCalls).toHaveLength(1),
      );
      expect(p.bridge.isChannelLive()).toBe(false);
      expect(p.bridge.getWorkspaceRuntimeLifecycleSnapshot!()).toMatchObject({
        state: 'starting',
        runtimeLive: false,
        activeWork: true,
      });
    } finally {
      ready.resolve();
      await starting;
    }
    expect(p.bridge.isChannelLive()).toBe(true);
  });

  it.each([
    ['branch', {}],
    ['side task', { sourceType: 'side_task' }],
  ] as const)(
    'rejects a Managed %s with a typed error before mutating history',
    async (_kind, request) => {
      const p = paired();
      const session = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const branch = p.bridge.branchSession(session.sessionId, request);
      await expect(branch).rejects.toBeInstanceOf(
        ManagedSessionBranchUnsupportedError,
      );
      await expect(branch).rejects.toMatchObject({
        sessionId: session.sessionId,
      });
      expect(p.managed.agent.extMethodCalls).toHaveLength(0);
      expect(p.legacyFactory).not.toHaveBeenCalled();
    },
  );

  it('rejects branching on a quarantined Legacy channel before mutating history', async () => {
    const delivered = deferred<Record<string, unknown>>();
    const legacy = engineChannel('legacy', {
      newSessionImpl: (_request, agent) => ({
        sessionId: agent.newSessionCalls.length === 1 ? 'legacy-source' : '',
        ...receipt('legacy'),
      }),
      extMethodImpl: (method) =>
        method === SERVE_CONTROL_EXT_METHODS.sessionBranch
          ? { newSessionId: 'legacy-branch' }
          : method === SERVE_CONTROL_EXT_METHODS.sessionBackgroundNotification
            ? delivered.promise
            : { closed: true },
    });
    const p = paired({}, legacy);
    p.choose('legacy');
    const source = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    // A notification still being delivered keeps the source out of the
    // quarantine drain without making it a running turn.
    const notification = p.bridge.enqueueBackgroundNotification(
      source.sessionId,
      {
        displayText: 'Worker completed.',
        modelText: '<task-notification />',
        taskId: 'worker-1',
        status: 'completed',
        kind: 'agent',
      },
    );
    await vi.waitFor(() => expect(legacy.agent.extMethodCalls).toHaveLength(1));
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toThrow('invalid');
    await expect(
      p.bridge.branchSession(source.sessionId, {}),
    ).rejects.toMatchObject({
      reason: 'new_session_cleanup_failed',
    });
    expect(legacy.agent.extMethodCalls.map((call) => call.method)).toEqual([
      SERVE_CONTROL_EXT_METHODS.sessionBackgroundNotification,
    ]);
    expect(p.managedFactory).not.toHaveBeenCalled();
    delivered.resolve({ sessionId: source.sessionId, accepted: true });
    await notification;
  });

  it('refuses to restore a Legacy branch through the Managed engine', async () => {
    const legacy = engineChannel('legacy', {
      extMethodImpl: (method) =>
        method === SERVE_CONTROL_EXT_METHODS.sessionBranch
          ? { newSessionId: 'legacy-branch' }
          : { closed: true },
    });
    const p = paired({}, legacy);
    p.choose('legacy');
    const session = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    p.choose('managed');
    await expect(p.bridge.branchSession(session.sessionId, {})).rejects.toThrow(
      'execution engine differs from its source',
    );
    expect(p.managedFactory).not.toHaveBeenCalled();
    expect(legacy.agent.loadSessionCalls).toHaveLength(0);
    expect(p.bridge.sessionCount).toBe(1);
  });

  it.each(['legacy', 'managed'] as const)(
    'reads and flushes live replay on its %s owner',
    async (engine) => {
      const p = paired();
      p.choose(engine);
      const session = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      p.choose(engine === 'legacy' ? 'managed' : 'legacy');
      await p.bridge.getSessionTranscriptPage({ sessionId: session.sessionId });
      await p.bridge.getSessionTurnIndexPage({ sessionId: session.sessionId });
      await p.bridge.flushSessionTranscript!(session.sessionId);
      expect(p[engine].agent.extMethodCalls).toEqual([
        {
          method: SERVE_STATUS_EXT_METHODS.sessionTranscript,
          params: { sessionId: session.sessionId, cwd: WS_A },
        },
        {
          method: SERVE_STATUS_EXT_METHODS.sessionTurnIndex,
          params: { sessionId: session.sessionId, cwd: WS_A },
        },
        {
          method: SERVE_STATUS_EXT_METHODS.sessionTranscript,
          params: {
            sessionId: session.sessionId,
            cwd: WS_A,
            direction: 'backward',
            limit: 1,
          },
        },
      ]);
      expect(
        engine === 'managed' ? p.legacyFactory : p.managedFactory,
      ).not.toHaveBeenCalled();
    },
  );

  it.each(['getSessionTranscriptPage', 'getSessionTurnIndexPage'] as const)(
    'propagates a Managed owner failure from %s without falling back',
    async (method) => {
      const managed = engineChannel('managed', {
        extMethodImpl: () => {
          throw new RequestError(-32603, 'owner read failed');
        },
      });
      const p = paired({}, engineChannel('legacy'), managed);
      const session = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await expect(
        p.bridge[method]({ sessionId: session.sessionId }),
      ).rejects.toThrow('owner read failed');
      expect(managed.agent.extMethodCalls).toHaveLength(1);
      expect(p.legacyFactory).not.toHaveBeenCalled();
    },
  );

  it('keeps cold persisted replay reads on Legacy without selecting an engine', async () => {
    const p = paired();
    await p.bridge.getSessionTranscriptPage({ sessionId: 'cold' });
    await p.bridge.getSessionTurnIndexPage({ sessionId: 'cold' });
    expect(p.legacy.agent.extMethodCalls.map((call) => call.method)).toEqual([
      SERVE_STATUS_EXT_METHODS.sessionTranscript,
      SERVE_STATUS_EXT_METHODS.sessionTurnIndex,
    ]);
    expect(p.select).not.toHaveBeenCalled();
    expect(p.managedFactory).not.toHaveBeenCalled();
  });

  it.each(['legacy', 'managed'] as const)(
    'recycles an empty timed-out channel while %s holds a runtime operation',
    async (busyEngine) => {
      vi.useFakeTimers();
      const completion = deferred<Record<string, unknown>>();
      const pendingNew = deferred<NewSessionResponse>();
      const busy = engineChannel(busyEngine, {
        extMethodImpl: (method) =>
          method === SERVE_CONTROL_EXT_METHODS.workspaceGenerationStart ||
          method === SERVE_CONTROL_EXT_METHODS.sessionCd
            ? completion.promise
            : { closed: true },
      });
      const idleEngine = busyEngine === 'legacy' ? 'managed' : 'legacy';
      const idle = engineChannel(idleEngine, {
        newSessionImpl: () => pendingNew.promise,
      });
      const replacement = engineChannel(idleEngine);
      const p = paired(
        { initializeTimeoutMs: 200 },
        busyEngine === 'legacy' ? busy : idle,
        busyEngine === 'managed' ? busy : idle,
      );
      const idleFactory =
        idleEngine === 'managed' ? p.managedFactory : p.legacyFactory;
      idleFactory
        .mockResolvedValueOnce(idle.channel)
        .mockResolvedValue(replacement.channel);
      let operation: Promise<unknown> | undefined;
      try {
        if (busyEngine === 'legacy') {
          const stream = p.bridge.generateWorkspaceContent!(
            'held generation',
            new AbortController().signal,
            undefined,
          );
          operation = (async () => {
            const events = [];
            for await (const event of stream) events.push(event);
            return events;
          })();
        } else {
          const session = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
          operation = p.bridge.changeSessionCwd(session.sessionId, {
            path: WS_A,
          });
        }
        await vi.advanceTimersByTimeAsync(0);
        expect(busy.agent.extMethodCalls).toHaveLength(1);
        p.choose(idleEngine);
        const spawn = Promise.allSettled([
          p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
        ]);
        await vi.advanceTimersByTimeAsync(200);
        expect(await spawn).toMatchObject([
          { status: 'rejected', reason: { name: 'BridgeTimeoutError' } },
        ]);
        await vi.advanceTimersByTimeAsync(200);
        expect(idle.killed).toBe(true);
        expect(busy.killed).toBe(false);
        await expect(
          p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
        ).resolves.toMatchObject({
          sessionId: `${idleEngine}-1`,
        });
        expect(idleFactory).toHaveBeenCalledTimes(2);
        expect(
          p.bridge.getWorkspaceRuntimeLifecycleSnapshot!().activeWork,
        ).toBe(true);
      } finally {
        completion.resolve(
          busyEngine === 'legacy'
            ? { model: 'test', modelSource: 'main' }
            : { previousCwd: WS_A, newCwd: WS_A, warnings: [] },
        );
        await operation;
      }
    },
  );

  it.each([0, undefined])(
    'reaps Managed while bare Legacy preheat is pending with idle timeout %s',
    async (channelIdleTimeoutMs) => {
      const startup = deferred<ReturnType<typeof engineChannel>['channel']>();
      const p = paired({ channelIdleTimeoutMs });
      const session = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      p.legacyFactory.mockImplementation(() => startup.promise);
      const preheat = p.bridge.preheat();
      try {
        await p.bridge.closeSession(session.sessionId);
        expect(p.managed.killed).toBe(true);
        expect(
          p.bridge.getWorkspaceRuntimeLifecycleSnapshot!().activeWork,
        ).toBe(true);
      } finally {
        startup.resolve(p.legacy.channel);
        await preheat;
      }
      expect(p.legacy.killed).toBe(false);
    },
  );

  it('keeps both idle timers when the second engine becomes idle', async () => {
    vi.useFakeTimers();
    const p = paired({ channelIdleTimeoutMs: 100 });
    const managed = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    p.choose('legacy');
    const legacy = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await p.bridge.closeSession(managed.sessionId);
    await vi.advanceTimersByTimeAsync(50);
    await p.bridge.closeSession(legacy.sessionId);
    await vi.advanceTimersByTimeAsync(50);
    expect(p.managed.killed).toBe(true);
    expect(p.legacy.killed).toBe(false);
    await vi.advanceTimersByTimeAsync(50);
    expect(p.legacy.killed).toBe(true);
  });

  it.each(['load', 'resume'] as const)(
    'preserves the existing Legacy idle deadline during Managed %s',
    async (operation) => {
      vi.useFakeTimers();
      const p = paired({ channelIdleTimeoutMs: 100 });
      p.choose('legacy');
      const legacy = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await p.bridge.closeSession(legacy.sessionId);
      await vi.advanceTimersByTimeAsync(50);
      p.choose('managed');
      const request = { workspaceCwd: WS_A, sessionId: 'restored' };
      if (operation === 'load') await p.bridge.loadSession(request);
      else await p.bridge.resumeSession(request);
      await vi.advanceTimersByTimeAsync(50);
      expect(p.legacy.killed).toBe(true);
      expect(p.managed.killed).toBe(false);
    },
  );

  it.each(['load', 'resume'] as const)(
    'reclaims Legacy while the selected Managed %s response is still pending',
    async (operation) => {
      vi.useFakeTimers();
      const selection = deferred<BridgeExecutionEngine>();
      const response = deferred<ReturnType<typeof receipt>>();
      const managed = engineChannel('managed', {
        loadSessionImpl: () => response.promise,
        resumeSessionImpl: () => response.promise,
      });
      const p = paired(
        { channelIdleTimeoutMs: 100 },
        engineChannel('legacy'),
        managed,
      );
      p.choose('legacy');
      const legacy = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await p.bridge.closeSession(legacy.sessionId);
      p.select.mockImplementation(() => selection.promise);
      const restore =
        operation === 'load'
          ? p.bridge.loadSession({ workspaceCwd: WS_A, sessionId: 'pending' })
          : p.bridge.resumeSession({
              workspaceCwd: WS_A,
              sessionId: 'pending',
            });
      try {
        await vi.advanceTimersByTimeAsync(150);
        expect(p.legacy.killed).toBe(false);
        selection.resolve('managed');
        await vi.advanceTimersByTimeAsync(0);
        expect(
          managed.agent[
            operation === 'load' ? 'loadSessionCalls' : 'resumeSessionCalls'
          ],
        ).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(100);
        expect(p.legacy.killed).toBe(true);
        expect(managed.killed).toBe(false);
      } finally {
        selection.resolve('managed');
        response.resolve(receipt('managed'));
        await restore;
      }
    },
  );

  describe.each(['load', 'resume'] as const)(
    '%s idle settlement',
    (operation) => {
      it.each(['success', 'rejection', 'timeout'] as const)(
        'rearms Legacy idle cleanup after slow selection ends in %s',
        async (outcome) => {
          vi.useFakeTimers();
          const selection = deferred<BridgeExecutionEngine>();
          const p = paired({
            channelIdleTimeoutMs: 100,
            initializeTimeoutMs: 200,
          });
          p.choose('legacy');
          const legacy = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
          await p.bridge.closeSession(legacy.sessionId);
          p.select.mockImplementation(() => selection.promise);
          const restore =
            operation === 'load'
              ? p.bridge.loadSession({ workspaceCwd: WS_A, sessionId: 'cold' })
              : p.bridge.resumeSession({
                  workspaceCwd: WS_A,
                  sessionId: 'cold',
                });
          const result = Promise.allSettled([restore]);
          await vi.advanceTimersByTimeAsync(150);
          expect(p.legacy.killed).toBe(false);
          if (outcome === 'success') selection.resolve('managed');
          else if (outcome === 'rejection')
            selection.reject(new Error('selection failed'));
          else await vi.advanceTimersByTimeAsync(50);
          const [settled] = await result;
          expect(settled).toMatchObject(
            outcome === 'success'
              ? { status: 'fulfilled', value: { sessionId: 'cold' } }
              : {
                  status: 'rejected',
                  reason: expect.objectContaining({
                    message: expect.stringContaining(
                      outcome === 'rejection'
                        ? 'selection failed'
                        : 'timed out',
                    ),
                  }),
                },
          );
          await vi.advanceTimersByTimeAsync(100);
          expect(p.legacy.killed).toBe(true);
          if (outcome === 'success') {
            expect(p.managed.killed).toBe(false);
            await p.bridge.closeSession('cold');
            await vi.advanceTimersByTimeAsync(100);
            expect(p.managed.killed).toBe(true);
          } else {
            expect(p.managedFactory).not.toHaveBeenCalled();
            selection.resolve('managed');
            await vi.advanceTimersByTimeAsync(0);
            expect(p.managedFactory).not.toHaveBeenCalled();
          }
          expect(p.bridge.sessionCount).toBe(0);
        },
      );
    },
  );

  it('reclaims a Managed-only idle channel', async () => {
    const p = paired();
    const managed = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await p.bridge.closeSession(managed.sessionId);
    const candidate = p.bridge.getIdleChannelCandidate!();
    expect(candidate).toBeDefined();
    expect(await p.bridge.reclaimIdleChannel!(candidate!)).toBe(true);
    expect(p.managed.killed).toBe(true);
    expect(p.legacyFactory).not.toHaveBeenCalled();
  });

  it('awaits a second engine preheat during shutdown after the first startup settles', async () => {
    const legacy = engineChannel('legacy');
    const managed = engineChannel('managed');
    const first = deferred<typeof managed.channel>();
    const second = deferred<typeof legacy.channel>();
    const managedFactory = vi.fn(() => first.promise);
    const legacyFactory = vi.fn(() => second.promise);
    const bridge = makeBridge({
      sessionScope: 'thread',
      executionEngines: {
        legacy: legacyFactory,
        managed: managedFactory,
        select: () => 'managed',
      },
    });
    bridges.push(bridge);
    const spawn = Promise.allSettled([
      bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ]);
    await vi.waitFor(() => expect(managedFactory).toHaveBeenCalledOnce());
    const preheat = Promise.allSettled([bridge.preheat()]);
    await vi.waitFor(() => expect(legacyFactory).toHaveBeenCalledOnce());
    let shutdownSettled = false;
    const shutdown = bridge.shutdown().then(() => {
      shutdownSettled = true;
    });
    try {
      first.resolve(managed.channel);
      expect((await spawn)[0].status).toBe('rejected');
      expect(managed.killed).toBe(true);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(shutdownSettled).toBe(false);
      expect(legacy.killed).toBe(false);
    } finally {
      second.resolve(legacy.channel);
      expect((await preheat)[0].status).toBe('rejected');
      await shutdown;
    }
    expect(legacy.killed).toBe(true);
  });

  it.each([2, 3])(
    'releases a timed-out create after a late RPC failure with capacity %i',
    async (maxSessions) => {
      vi.useFakeTimers();
      const late = deferred<NewSessionResponse>();
      const managed = engineChannel('managed', {
        newSessionImpl: (_request, agent) =>
          agent.newSessionCalls.length === 2
            ? late.promise
            : {
                sessionId: `managed-${agent.newSessionCalls.length}`,
                ...receipt('managed'),
              },
      });
      const p = paired(
        { maxSessions, initializeTimeoutMs: 30 },
        engineChannel('legacy'),
        managed,
      );
      await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await Promise.all([
        expect(p.bridge.spawnOrAttach({ workspaceCwd: WS_A })).rejects.toThrow(
          'timed out',
        ),
        vi.advanceTimersByTimeAsync(30),
      ]);
      late.reject(new Error('agent rejected newSession'));
      await vi.advanceTimersByTimeAsync(0);
      await expect(
        p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).resolves.toMatchObject({ sessionId: 'managed-3' });
      expect(p.managedFactory).toHaveBeenCalledTimes(1);
      expect(p.legacyFactory).not.toHaveBeenCalled();
      expect(managed.agent.extMethodCalls).toHaveLength(0);
      expect(managed.killed).toBe(false);
    },
  );

  it('cleans a late Managed response while a Legacy session remains live', async () => {
    const late = deferred<NewSessionResponse>();
    const managed = engineChannel('managed', {
      newSessionImpl: (_request, agent) =>
        agent.newSessionCalls.length === 1
          ? { sessionId: 'managed-live', ...receipt('managed') }
          : late.promise,
    });
    const p = paired(
      { initializeTimeoutMs: 30 },
      engineChannel('legacy'),
      managed,
    );
    p.choose('legacy');
    await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    p.choose('managed');
    await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toThrow('timed out');
    expect(managed.killed).toBe(false);
    late.resolve({ sessionId: 'late-managed', ...receipt('managed') });
    await vi.waitFor(() =>
      expect(managed.agent.extMethodCalls).toContainEqual({
        method: SERVE_CONTROL_EXT_METHODS.sessionClose,
        params: expect.objectContaining({ sessionId: 'late-managed' }),
      }),
    );
    expect(managed.killed).toBe(false);
    expect(p.legacy.killed).toBe(false);
    expect(p.bridge.sessionCount).toBe(2);
  });

  it('asks the selected engine to own every creation and cold restore', async () => {
    const p = paired();
    await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await p.bridge.loadSession({
      workspaceCwd: WS_A,
      sessionId: 'persisted-managed',
    });
    p.choose('legacy');
    await p.bridge.resumeSession({
      workspaceCwd: WS_A,
      sessionId: 'persisted-legacy',
    });
    expect(p.managed.agent.newSessionCalls[0]!._meta).toMatchObject({
      [SESSION_EXECUTION_ENGINE_META_KEY]: 'managed',
    });
    expect(p.managed.agent.loadSessionCalls[0]!._meta).toMatchObject({
      [SESSION_EXECUTION_ENGINE_META_KEY]: 'managed',
    });
    expect(p.legacy.agent.resumeSessionCalls[0]!._meta).toMatchObject({
      [SESSION_EXECUTION_ENGINE_META_KEY]: 'legacy',
    });
  });

  it('does not ask a single-factory channel for an execution engine owner', async () => {
    const single = engineChannel('legacy');
    const bridge = makeBridge({
      sessionScope: 'thread',
      channelFactory: async () => single.channel,
    });
    bridges.push(bridge);
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await bridge.loadSession({ workspaceCwd: WS_A, sessionId: 'persisted' });
    await bridge.resumeSession({ workspaceCwd: WS_A, sessionId: 'resumed' });
    for (const request of [
      single.agent.newSessionCalls[0],
      single.agent.loadSessionCalls[0],
      single.agent.resumeSessionCalls[0],
    ]) {
      expect(request?._meta).not.toHaveProperty(
        SESSION_EXECUTION_ENGINE_META_KEY,
      );
    }
  });

  it.each(['spawn', 'load', 'resume'] as const)(
    'releases admission and the requested ID after %s selection fails',
    async (operation) => {
      const release = vi.fn();
      const p = paired({
        maxSessions: 1,
        freshSessionAdmission: () => ({ release }),
      });
      p.select.mockImplementationOnce(() => {
        throw new Error('owner unavailable');
      });
      const request = { workspaceCwd: WS_A, sessionId: 'retried' };
      await expect(
        operation === 'spawn'
          ? p.bridge.spawnOrAttach(request)
          : operation === 'load'
            ? p.bridge.loadSession(request)
            : p.bridge.resumeSession(request),
      ).rejects.toThrow('owner unavailable');
      expect(release).toHaveBeenCalledTimes(1);
      await expect(p.bridge.spawnOrAttach(request)).resolves.toMatchObject({
        sessionId: 'retried',
      });
      expect(p.managed.agent.newSessionCalls).toHaveLength(1);
      expect(p.legacyFactory).not.toHaveBeenCalled();
    },
  );

  it('closes a mismatched returned ID on its channel and frees the requested ID', async () => {
    const managed = engineChannel('managed', {
      newSessionImpl: (request, agent) => ({
        sessionId:
          agent.newSessionCalls.length === 1
            ? 'unexpected'
            : String(request._meta?.[REQUESTED_SESSION_ID_META_KEY]),
        ...receipt('managed'),
      }),
    });
    const p = paired({}, engineChannel('legacy'), managed);
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A, sessionId: 'wanted' }),
    ).rejects.toThrow('invalid or already reserved session ID');
    await vi.waitFor(() =>
      expect(managed.agent.extMethodCalls).toEqual([
        {
          method: SERVE_CONTROL_EXT_METHODS.sessionClose,
          params: expect.objectContaining({ sessionId: 'unexpected' }),
        },
      ]),
    );
    await vi.waitFor(async () => {
      await expect(
        p.bridge.spawnOrAttach({ workspaceCwd: WS_A, sessionId: 'wanted' }),
      ).resolves.toMatchObject({ sessionId: 'wanted' });
    });
    expect(managed.agent.newSessionCalls).toHaveLength(2);
    expect(managed.killed).toBe(false);
    expect(p.bridge.sessionCount).toBe(1);
    expect(p.legacyFactory).not.toHaveBeenCalled();
  });

  it('keeps a rejected requested ID reserved until cleanup acknowledges its close', async () => {
    const closed = deferred<Record<string, unknown>>();
    const managed = engineChannel('managed', {
      newSessionImpl: () => ({ sessionId: 'rejected' }),
      extMethodImpl: () => closed.promise,
    });
    const p = paired({}, engineChannel('legacy'), managed);
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A, sessionId: 'rejected' }),
    ).rejects.toThrow('receipt');
    await vi.waitFor(() =>
      expect(managed.agent.extMethodCalls).toHaveLength(1),
    );
    p.choose('legacy');
    const blocked = p.bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionId: 'rejected',
    });
    await expect(blocked).rejects.toBeInstanceOf(RestoreInProgressError);
    await expect(blocked).rejects.toMatchObject({
      reason: 'awaiting_abandoned_cleanup',
    });
    expect(p.legacyFactory).not.toHaveBeenCalled();
    closed.resolve({ closed: true });
    await vi.waitFor(async () => {
      await expect(
        p.bridge.spawnOrAttach({ workspaceCwd: WS_A, sessionId: 'rejected' }),
      ).resolves.toMatchObject({ sessionId: 'rejected' });
    });
    expect(p.legacy.agent.newSessionCalls).toHaveLength(1);
  });

  it('quarantines a late unaddressable Managed response while Legacy stays usable', async () => {
    const late = deferred<NewSessionResponse>();
    const running = deferred<PromptResponse>();
    const managed = engineChannel('managed', {
      newSessionImpl: (_request, agent) =>
        agent.newSessionCalls.length === 1
          ? { sessionId: 'managed-live', ...receipt('managed') }
          : late.promise,
      promptImpl: () => running.promise,
    });
    const p = paired(
      { initializeTimeoutMs: 30 },
      engineChannel('legacy'),
      managed,
    );
    p.choose('legacy');
    const legacy = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    p.choose('managed');
    const managedLive = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const turn = p.bridge.sendPrompt(managedLive.sessionId, {
      sessionId: managedLive.sessionId,
      prompt: [{ type: 'text', text: 'still owned' }],
    });
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toThrow('timed out');
    late.resolve({ sessionId: 'late\u0001id', ...receipt('managed') });
    await new Promise<void>((resolve) => setImmediate(resolve));
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toMatchObject({
      name: 'BridgeChannelQuarantinedError',
      reason: 'new_session_cleanup_failed',
    });
    expect(managed.agent.newSessionCalls).toHaveLength(2);
    expect(managed.agent.extMethodCalls).toHaveLength(0);
    expect(managed.agent.promptCalls).toHaveLength(1);
    p.choose('legacy');
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).resolves.toMatchObject({ sessionId: 'legacy-2' });
    running.resolve({ stopReason: 'end_turn' });
    await turn;
    await vi.waitFor(() => expect(managed.killed).toBe(true));
    expect(p.legacy.killed).toBe(false);
    expect(p.bridge.getSessionSummary(legacy.sessionId)).toBeDefined();
  });

  it.each(['load', 'resume'] as const)(
    'restores a cold Legacy %s on Legacy after the default changes',
    async (operation) => {
      const p = paired();
      await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      p.choose('legacy');
      const request = { workspaceCwd: WS_A, sessionId: 'persisted-legacy' };
      const restored =
        operation === 'load'
          ? await p.bridge.loadSession(request)
          : await p.bridge.resumeSession(request);
      p.choose('managed');
      await p.bridge.sendPrompt(restored.sessionId, {
        sessionId: restored.sessionId,
        prompt: [{ type: 'text', text: 'hello' }],
      });
      expect(
        p.legacy.agent[
          operation === 'load' ? 'loadSessionCalls' : 'resumeSessionCalls'
        ],
      ).toEqual([
        expect.objectContaining({
          sessionId: 'persisted-legacy',
          _meta: expect.objectContaining({
            [SESSION_EXECUTION_ENGINE_META_KEY]: 'legacy',
          }),
        }),
      ]);
      expect(p.legacy.agent.promptCalls.map((call) => call.sessionId)).toEqual([
        'persisted-legacy',
      ]);
      expect(p.managed.agent.promptCalls).toHaveLength(0);
    },
  );

  it('restores a successful Legacy branch on its source engine', async () => {
    const legacy = engineChannel('legacy', {
      extMethodImpl: (method) =>
        method === SERVE_CONTROL_EXT_METHODS.sessionBranch
          ? { newSessionId: 'legacy-branch' }
          : { closed: true },
    });
    const p = paired({}, legacy);
    p.choose('legacy');
    const source = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const branch = await p.bridge.branchSession(source.sessionId, {});
    expect(branch.sessionId).toBe('legacy-branch');
    expect(p.select).toHaveBeenLastCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({ sessionId: 'legacy-branch' }),
      }),
    );
    expect([
      ...legacy.agent.loadSessionCalls,
      ...legacy.agent.resumeSessionCalls,
    ]).toEqual([
      expect.objectContaining({
        sessionId: 'legacy-branch',
        _meta: expect.objectContaining({
          [SESSION_EXECUTION_ENGINE_META_KEY]: 'legacy',
        }),
      }),
    ]);
    expect(p.bridge.sessionCount).toBe(2);
    expect(p.managedFactory).not.toHaveBeenCalled();
  });
});

function recordQuarantineEvents(): {
  telemetry: BridgeTelemetry;
  named: (suffix: string) => Array<Record<string, unknown>>;
} {
  const events: Array<{ name: string; attributes: Record<string, unknown> }> =
    [];
  return {
    named: (suffix) =>
      events
        .filter((event) => event.name === `channel.quarantine.${suffix}`)
        .map((event) => event.attributes),
    telemetry: {
      captureContext: () => undefined,
      runWithContext: async (_captured, fn) => await fn(),
      withSpan: async (_operation, _attributes, fn) => await fn(),
      event: (name, attributes) => {
        if (name.startsWith('channel.quarantine.')) {
          events.push({ name, attributes: { ...attributes } });
        }
      },
      injectPromptContext: (request) => request,
    },
  };
}

/**
 * Let pending work run without moving fake time; `vi.waitFor` would advance
 * it and could reach an idle timeout that hides a missing retirement.
 */
async function flushWithoutTime(): Promise<void> {
  for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(0);
}

/** A child that reports active work, as a real `qwen --acp` child does. */
const activeWorkInitialize = () => ({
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
});

async function reportActiveWork(
  handle: ReturnType<typeof engineChannel>,
  seq: number,
  sessions: Array<{
    sessionId: string;
    holds: Array<{ category: string; id: string }>;
    hasRunningBackgroundTasks?: boolean;
  }>,
): Promise<void> {
  await handle.agentConnection.extNotification(
    ACTIVE_WORK_NOTIFICATION_METHOD,
    { v: ACTIVE_WORK_HEARTBEAT_VERSION, seq, sessions },
  );
}

/** Lets pending work run on real timers. */
async function settleRealTime(): Promise<void> {
  for (let i = 0; i < 5; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/** Times out the next creation and lets it outlive its settlement grace. */
async function abandonCreationPastGrace(
  bridge: AcpSessionBridge,
  initializeTimeoutMs: number,
): Promise<void> {
  await Promise.all([
    expect(bridge.spawnOrAttach({ workspaceCwd: WS_A })).rejects.toThrow(
      'timed out',
    ),
    vi.advanceTimersByTimeAsync(initializeTimeoutMs),
  ]);
  await vi.advanceTimersByTimeAsync(initializeTimeoutMs);
}

const prompt = (sessionId: string, text: string) => ({
  sessionId,
  prompt: [{ type: 'text' as const, text }],
});

describe('paired quarantine recovery', () => {
  it('refuses new turns on a quarantined channel while its running turn settles', async () => {
    vi.useFakeTimers();
    const abandoned = deferred<NewSessionResponse>();
    const running = deferred<PromptResponse>();
    const answer = deferred<Record<string, unknown>>();
    const managed = engineChannel('managed', {
      newSessionImpl: (_request, agent) =>
        agent.newSessionCalls.length === 3
          ? abandoned.promise
          : {
              sessionId: `managed-${agent.newSessionCalls.length}`,
              ...receipt('managed'),
            },
      promptImpl: () => running.promise,
      extMethodImpl: (method) =>
        method === SERVE_CONTROL_EXT_METHODS.sessionBtw
          ? answer.promise
          : method === SERVE_CONTROL_EXT_METHODS.sessionClose
            ? { closed: true }
            : {},
    });
    const quarantine = recordQuarantineEvents();
    const p = paired(
      { initializeTimeoutMs: 30, telemetry: quarantine.telemetry },
      engineChannel('legacy'),
      managed,
    );
    const waiting = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const busy = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    // Answering a side question, so not settled, but not running a turn.
    const side = p.bridge.generateSessionBtw(waiting.sessionId, 'side');
    const turn = p.bridge.sendPrompt(
      busy.sessionId,
      prompt(busy.sessionId, 'running'),
    );
    const queued = p.bridge
      .sendPrompt(busy.sessionId, prompt(busy.sessionId, 'queued'))
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    expect(managed.agent.promptCalls).toHaveLength(1);

    await abandonCreationPastGrace(p.bridge, 30);

    expect(quarantine.named('started')).toEqual([
      expect.objectContaining({
        'qwen-code.daemon.acp_channel.execution_engine': 'managed',
        'qwen-code.daemon.acp_channel.quarantine_reason':
          'new_session_settlement_overdue',
      }),
    ]);
    expect(promptRefusal(p.bridge, waiting.sessionId, 'refused')).toMatchObject(
      {
        name: 'BridgeChannelQuarantinedError',
        reason: 'new_session_settlement_overdue',
        message: expect.stringContaining('new prompts'),
      },
    );
    // A message from another session is new input, not work settling.
    await expect(
      managed.agentConnection.extMethod('_qwencode/start_turn', {
        sessionId: waiting.sessionId,
        source: 'background_notification',
        turnId: 'peer-1',
        taskId: 'message-1',
        kind: 'peer',
        startedAt: 1000,
      }),
    ).resolves.toEqual({ accepted: false });
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toMatchObject({ reason: 'new_session_settlement_overdue' });
    p.choose('legacy');
    const legacy = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await expect(
      p.bridge.sendPrompt(legacy.sessionId, prompt(legacy.sessionId, 'hi')),
    ).resolves.toMatchObject({ stopReason: 'end_turn' });

    running.resolve({ stopReason: 'end_turn' });
    await expect(turn).resolves.toMatchObject({ stopReason: 'end_turn' });
    // Queued before the quarantine, but still a new turn when it comes up.
    expect(await queued).toMatchObject({
      reason: 'new_session_settlement_overdue',
    });
    expect(managed.agent.promptCalls).toHaveLength(1);
    // Once settled the session is closed; the other one waits for its side
    // question, and the channel retires when both are gone.
    await flushWithoutTime();
    expect(() => p.bridge.getSessionSummary(busy.sessionId)).toThrow(
      SessionNotFoundError,
    );
    expect(p.bridge.getSessionSummary(waiting.sessionId)).toBeDefined();
    expect(managed.killed).toBe(false);
    answer.resolve({ sessionId: waiting.sessionId, answer: 'done' });
    await expect(side).resolves.toMatchObject({ answer: 'done' });
    await flushWithoutTime();
    expect(managed.killed).toBe(true);
    expect(p.legacy.killed).toBe(false);
  });

  it.each([true, false])(
    'retires the channel for an overdue settlement even after it clears (close answered: %s)',
    async (answersClose) => {
      vi.useFakeTimers();
      const lateRestore = deferred<ReturnType<typeof receipt>>();
      const running = deferred<PromptResponse>();
      // Without an answer to the drain's close of the busy session, only the
      // bounded close can retire the channel.
      const managed = engineChannel('managed', {
        loadSessionImpl: () => lateRestore.promise,
        promptImpl: () => running.promise,
        extMethodImpl: (method, params) =>
          !answersClose &&
          method === SERVE_CONTROL_EXT_METHODS.sessionClose &&
          params['sessionId'] === 'managed-2'
            ? new Promise(() => {})
            : { closed: true },
      });
      const replacement = engineChannel('managed');
      const quarantine = recordQuarantineEvents();
      const p = paired(
        {
          sessionRestoreTimeoutMs: 40,
          quarantineDrainTimeoutMs: 60_000,
          telemetry: quarantine.telemetry,
        },
        engineChannel('legacy'),
        managed,
      );
      p.managedFactory
        .mockResolvedValueOnce(managed.channel)
        .mockResolvedValue(replacement.channel);
      const idle = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const busy = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const turn = p.bridge.sendPrompt(
        busy.sessionId,
        prompt(busy.sessionId, 'running'),
      );
      await vi.advanceTimersByTimeAsync(0);
      const restore = p.bridge
        .loadSession({ workspaceCwd: WS_A, sessionId: 'slow' })
        .catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(40);
      expect(await restore).toMatchObject({
        name: 'SessionRestoreTimeoutError',
      });
      await vi.advanceTimersByTimeAsync(40);
      await flushWithoutTime();

      expect(quarantine.named('started')).toEqual([
        expect.objectContaining({
          'qwen-code.daemon.acp_channel.quarantine_reason':
            'restore_settlement_overdue',
        }),
      ]);
      // Only an acknowledged workspace change (B2b) may end a quarantine early,
      // so the idle session is closed at once...
      expect(() => p.bridge.getSessionSummary(idle.sessionId)).toThrow(
        SessionNotFoundError,
      );
      // ...and when the late restore settles and is cleaned up, the channel
      // stays quarantined.
      lateRestore.resolve(receipt('managed'));
      await flushWithoutTime();
      expect(managed.agent.extMethodCalls).toContainEqual({
        method: SERVE_CONTROL_EXT_METHODS.sessionClose,
        params: expect.objectContaining({ sessionId: 'slow' }),
      });
      expect(promptRefusal(p.bridge, busy.sessionId, 'more')).toMatchObject({
        reason: 'restore_settlement_overdue',
        message: expect.stringContaining('did not settle in time'),
      });
      expect(managed.killed).toBe(false);
      // A workspace runtime stop waits for the retiring channel.
      expect(p.bridge.getRuntimeStopSnapshot!().blockedReasons).toContain(
        'stopping',
      );

      // Once the last session settles, the drained channel retires at once;
      // its close is still bounded, so a child that never answers it is
      // retired within the close budget rather than at the deadline.
      running.resolve({ stopReason: 'end_turn' });
      await turn;
      await flushWithoutTime();
      if (!answersClose) {
        expect(managed.killed).toBe(false);
        await vi.advanceTimersByTimeAsync(ACTIVE_WORK_CLOSE_TIMEOUT_MS);
        await flushWithoutTime();
      }
      expect(managed.killed).toBe(true);
      expect(quarantine.named('deadline')).toEqual([]);
      expect(quarantine.named('ended')).toHaveLength(1);
      await expect(
        p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).resolves.toMatchObject({ sessionId: 'managed-1' });
      expect(p.managedFactory).toHaveBeenCalledTimes(2);
    },
  );

  it.each(['legacy', 'managed'] as const)(
    'closes settled %s sessions and retires the drained channel before its deadline',
    async (engine) => {
      const other = engine === 'legacy' ? 'managed' : 'legacy';
      const running = deferred<PromptResponse>();
      const released = deferred<void>();
      const quarantined = engineChannel(engine, {
        newSessionImpl: (_request, agent) => ({
          sessionId:
            agent.newSessionCalls.length === 3
              ? ''
              : `${engine}-${agent.newSessionCalls.length}`,
          ...receipt(engine),
        }),
        promptImpl: () => running.promise,
      });
      const replacement = engineChannel(engine);
      const p =
        engine === 'legacy'
          ? paired({}, quarantined, engineChannel('managed'))
          : paired({}, engineChannel('legacy'), quarantined);
      const factory = engine === 'legacy' ? p.legacyFactory : p.managedFactory;
      factory
        .mockResolvedValueOnce({
          ...quarantined.channel,
          registryReleased: released.promise,
        })
        .mockResolvedValue(replacement.channel);
      p.choose(engine);
      const idle = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const busy = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const abort = new AbortController();
      const idleEvents: string[] = [];
      const collecting = (async () => {
        for await (const event of p.bridge.subscribeEvents(idle.sessionId, {
          signal: abort.signal,
        })) {
          if (event.type === 'session_closed') {
            idleEvents.push((event.data as { reason: string }).reason);
          }
        }
      })();
      const turn = p.bridge.sendPrompt(
        busy.sessionId,
        prompt(busy.sessionId, 'running'),
      );
      await vi.waitFor(() =>
        expect(quarantined.agent.promptCalls).toHaveLength(1),
      );

      await expect(
        p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).rejects.toThrow('invalid');

      // The settled session closes although a client is attached; the
      // running one is left to settle.
      await vi.waitFor(() =>
        expect(idleEvents).toEqual(['channel_quarantined']),
      );
      expect(() => p.bridge.getSessionSummary(idle.sessionId)).toThrow(
        SessionNotFoundError,
      );
      expect(p.bridge.getSessionSummary(busy.sessionId)).toBeDefined();
      expect(quarantined.killed).toBe(false);
      // The closed session cannot come back while its channel still runs,
      // and the other engine keeps working.
      await expect(
        p.bridge.loadSession({ workspaceCwd: WS_A, sessionId: idle.sessionId }),
      ).rejects.toMatchObject({ reason: 'new_session_cleanup_failed' });
      p.choose(other);
      await expect(
        p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).resolves.toMatchObject({ sessionId: `${other}-1` });
      p.choose(engine);

      running.resolve({ stopReason: 'end_turn' });
      await expect(turn).resolves.toMatchObject({ stopReason: 'end_turn' });
      await vi.waitFor(() => expect(quarantined.killed).toBe(true));
      await vi.waitFor(() =>
        expect(() => p.bridge.getSessionSummary(busy.sessionId)).toThrow(
          SessionNotFoundError,
        ),
      );
      abort.abort();
      await collecting;
      // The root exited, but the engine opens only once the process tree is
      // released, and a runtime stop waits for it too.
      await expect(
        p.bridge.loadSession({ workspaceCwd: WS_A, sessionId: idle.sessionId }),
      ).rejects.toMatchObject({ reason: 'new_session_cleanup_failed' });
      expect(factory).toHaveBeenCalledTimes(1);
      expect(p.bridge.getRuntimeStopSnapshot!().blockedReasons).toContain(
        'stopping',
      );

      released.resolve();
      await vi.waitFor(async () =>
        expect(
          await p.bridge.loadSession({
            workspaceCwd: WS_A,
            sessionId: idle.sessionId,
          }),
        ).toMatchObject({ sessionId: idle.sessionId }),
      );
      expect(p.select).toHaveBeenLastCalledWith(
        expect.objectContaining({ operation: 'load' }),
      );
      expect(factory).toHaveBeenCalledTimes(2);
      expect(replacement.agent.loadSessionCalls).toEqual([
        expect.objectContaining({ sessionId: idle.sessionId }),
      ]);
    },
  );

  it('terminates at the deadline and holds the engine until the process is gone', async () => {
    vi.useFakeTimers();
    const running = deferred<PromptResponse>();
    const managed = engineChannel('managed', {
      newSessionImpl: (_request, agent) => ({
        sessionId:
          agent.newSessionCalls.length === 2
            ? ''
            : `managed-${agent.newSessionCalls.length}`,
        ...receipt('managed'),
      }),
      promptImpl: () => running.promise,
    });
    // A child that survives both termination steps; only `crash()` ends it,
    // and its process tree is released later still.
    const kill = vi.fn(() => new Promise<void>(() => {}));
    const killSync = vi.fn();
    const released = deferred<void>();
    const replacement = engineChannel('managed');
    const quarantine = recordQuarantineEvents();
    // One release per admitted creation; the creation whose cleanup failed
    // keeps its admission until its channel is gone.
    const reservations: Array<ReturnType<typeof vi.fn>> = [];
    const removed: string[] = [];
    const p = paired(
      {
        initializeTimeoutMs: 100,
        quarantineDrainTimeoutMs: 1_000,
        telemetry: quarantine.telemetry,
        freshSessionAdmission: () => {
          const release = vi.fn();
          reservations.push(release);
          return { release };
        },
        sessionLifecycle: (event) => {
          if (event.type === 'removed') removed.push(event.sessionId);
        },
      },
      engineChannel('legacy'),
      managed,
    );
    p.managedFactory
      .mockResolvedValueOnce({
        ...managed.channel,
        kill,
        killSync,
        registryReleased: released.promise,
      })
      .mockResolvedValue(replacement.channel);
    try {
      const busy = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const turn = p.bridge
        .sendPrompt(busy.sessionId, prompt(busy.sessionId, 'long'))
        .then(
          () => 'settled',
          () => 'failed',
        );
      await vi.advanceTimersByTimeAsync(0);
      await expect(
        p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).rejects.toThrow('invalid');
      expect(reservations).toHaveLength(2);
      const cleanupAdmission = reservations[1]!;

      // Activity on the channel does not move the deadline.
      await vi.advanceTimersByTimeAsync(900);
      await managed.agentConnection.sessionUpdate({
        sessionId: busy.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'still working' },
        },
      });
      expect(promptRefusal(p.bridge, busy.sessionId, 'more')).toMatchObject({
        reason: 'new_session_cleanup_failed',
      });
      expect(kill).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(100);

      expect(quarantine.named('deadline')).toEqual([
        expect.objectContaining({
          'qwen-code.daemon.acp_channel.unsettled_session_count': 1,
        }),
      ]);
      expect(managed.agent.cancelCalls).toContainEqual(
        expect.objectContaining({ sessionId: busy.sessionId }),
      );
      expect(kill).toHaveBeenCalledTimes(1);
      // The deadline is not an exit: the session, its ID and the engine stay
      // held, and nothing is released.
      expect(p.bridge.getSessionSummary(busy.sessionId)).toBeDefined();
      expect(cleanupAdmission).not.toHaveBeenCalled();
      expect(removed).toEqual([]);
      await expect(
        p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).rejects.toMatchObject({ reason: 'new_session_cleanup_failed' });
      await vi.advanceTimersByTimeAsync(100);
      expect(killSync).toHaveBeenCalled();
      // Counted from the start of termination, and not before the registry
      // had its own termination window, however short the initialize budget.
      await vi.advanceTimersByTimeAsync(14_800);
      expect(quarantine.named('exit_unverified')).toEqual([]);
      await vi.advanceTimersByTimeAsync(100);

      expect(quarantine.named('exit_unverified')).toHaveLength(1);
      await expect(
        p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).rejects.toMatchObject({
        reason: 'channel_exit_unverified',
        message: expect.stringContaining('operator action may be required'),
      });
      expect(p.managedFactory).toHaveBeenCalledTimes(1);
      expect(p.bridge.getSessionSummary(busy.sessionId)).toBeDefined();
      expect(cleanupAdmission).not.toHaveBeenCalled();
      expect(removed).toEqual([]);
      p.choose('legacy');
      await expect(
        p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).resolves.toMatchObject({ sessionId: 'legacy-1' });
      p.choose('managed');

      // The root's exit ends the channel and its sessions...
      managed.crash();
      await vi.advanceTimersByTimeAsync(0);
      expect(await turn).toBe('failed');
      expect(() => p.bridge.getSessionSummary(busy.sessionId)).toThrow(
        SessionNotFoundError,
      );
      expect(cleanupAdmission).toHaveBeenCalledTimes(1);
      expect(removed).toEqual([busy.sessionId]);
      // ...but only the released process tree frees the engine.
      await expect(
        p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).rejects.toMatchObject({ reason: 'channel_exit_unverified' });
      expect(quarantine.named('ended')).toEqual([]);
      released.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(quarantine.named('ended')).toEqual([
        expect.objectContaining({
          'qwen-code.daemon.acp_channel.quarantine_exit_unverified': true,
        }),
      ]);
      await expect(
        p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).resolves.toMatchObject({ sessionId: 'managed-1' });
      expect(p.managedFactory).toHaveBeenCalledTimes(2);
    } finally {
      managed.crash();
      released.resolve();
    }
  });

  it('refuses mid-turn input on a quarantined channel and clears what can no longer run', async () => {
    const running = deferred<PromptResponse>();
    const managed = engineChannel('managed', {
      newSessionImpl: (_request, agent) => ({
        sessionId:
          agent.newSessionCalls.length === 2
            ? ''
            : `managed-${agent.newSessionCalls.length}`,
        ...receipt('managed'),
      }),
      promptImpl: () => running.promise,
    });
    const p = paired({}, engineChannel('legacy'), managed);
    const busy = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const abort = new AbortController();
    const removedFromQueue: string[] = [];
    const collecting = (async () => {
      for await (const event of p.bridge.subscribeEvents(busy.sessionId, {
        signal: abort.signal,
      })) {
        const data = event.data as { promptId?: string; state?: string };
        if (event.type === 'pending_prompt_completed' && data.promptId) {
          removedFromQueue.push(`${data.promptId}:${data.state}`);
        }
      }
    })();
    const turn = p.bridge.sendPrompt(
      busy.sessionId,
      prompt(busy.sessionId, 'running'),
    );
    await vi.waitFor(() => expect(managed.agent.promptCalls).toHaveLength(1));
    // Queued before the quarantine; the running turn never drains it.
    expect(
      p.bridge.enqueueMidTurnMessage(
        busy.sessionId,
        'follow up',
        { clientId: busy.clientId },
        'queued-early',
      ),
    ).toEqual({ accepted: true, messageId: 'queued-early' });

    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toThrow('invalid');

    expect(
      refusal(() =>
        p.bridge.enqueueMidTurnMessage(busy.sessionId, 'more', {
          clientId: busy.clientId,
        }),
      ),
    ).toMatchObject({
      name: 'BridgeChannelQuarantinedError',
      reason: 'new_session_cleanup_failed',
    });
    running.resolve({ stopReason: 'end_turn' });
    await turn;
    // The undrained message cannot start a turn, so it leaves the queue view
    // instead of being dropped silently.
    await vi.waitFor(() =>
      expect(removedFromQueue).toEqual(['queued-early:removed']),
    );
    expect(managed.agent.promptCalls).toHaveLength(1);
    await vi.waitFor(() => expect(managed.killed).toBe(true));
    abort.abort();
    await collecting;
  });

  it('waits for side requests before closing a session and refuses new ones', async () => {
    const answer = deferred<Record<string, unknown>>();
    const managed = engineChannel('managed', {
      newSessionImpl: (_request, agent) => ({
        sessionId:
          agent.newSessionCalls.length === 2
            ? ''
            : `managed-${agent.newSessionCalls.length}`,
        ...receipt('managed'),
      }),
      extMethodImpl: (method) =>
        method === SERVE_CONTROL_EXT_METHODS.sessionBtw
          ? answer.promise
          : method === SERVE_CONTROL_EXT_METHODS.sessionClose
            ? { closed: true }
            : {},
    });
    const p = paired({}, engineChannel('legacy'), managed);
    const session = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const btw = p.bridge.generateSessionBtw(session.sessionId, 'side question');
    await vi.waitFor(() =>
      expect(managed.agent.extMethodCalls.map((call) => call.method)).toEqual([
        SERVE_CONTROL_EXT_METHODS.sessionBtw,
      ]),
    );

    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toThrow('invalid');

    const refused = { reason: 'new_session_cleanup_failed' };
    await expect(
      p.bridge.generateSessionRecap(session.sessionId),
    ).rejects.toMatchObject(refused);
    await expect(
      p.bridge.generateSessionBtw(session.sessionId, 'another'),
    ).rejects.toMatchObject(refused);
    expect(
      refusal(() =>
        p.bridge.generateSessionContent!(
          session.sessionId,
          'generate',
          new AbortController().signal,
        ),
      ),
    ).toMatchObject(refused);
    await expect(
      p.bridge.launchSessionForkAgent(session.sessionId, 'fork'),
    ).rejects.toMatchObject(refused);
    for (const action of ['rerun', 'run-saved'] as const) {
      await expect(
        p.bridge.controlSessionWorkflowTask(session.sessionId, 'wf-1', action),
      ).rejects.toMatchObject(refused);
    }
    await expect(
      p.bridge.controlSessionGoal(session.sessionId, {
        action: 'create',
        objective: 'more work',
      }),
    ).rejects.toMatchObject(refused);
    await expect(
      p.bridge.controlSessionGoal(session.sessionId, {
        action: 'resume',
        expectedGoalId: 'goal-1',
        expectedRevision: 1,
      }),
    ).rejects.toMatchObject(refused);
    // Stopping work is still allowed.
    await expect(
      p.bridge.controlSessionWorkflowTask(session.sessionId, 'wf-1', 'pause'),
    ).resolves.toBeDefined();
    await expect(
      p.bridge.controlSessionGoal(session.sessionId, {
        action: 'pause',
        expectedGoalId: 'goal-1',
        expectedRevision: 1,
      }),
    ).resolves.toBeDefined();
    expect(managed.agent.extMethodCalls.map((call) => call.method)).toEqual([
      SERVE_CONTROL_EXT_METHODS.sessionBtw,
      SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction,
      SERVE_CONTROL_EXT_METHODS.sessionGoalControl,
    ]);
    expect(p.bridge.getSessionSummary(session.sessionId)).toBeDefined();
    expect(managed.killed).toBe(false);
    answer.resolve({ sessionId: session.sessionId, answer: 'yes' });
    await expect(btw).resolves.toMatchObject({ answer: 'yes' });
    await vi.waitFor(() => expect(managed.killed).toBe(true));
  });

  it.each(['generateSessionContent', 'generateSessionBtwStream'] as const)(
    'keeps a session while %s runs',
    async (method) => {
      const generated = deferred<Record<string, unknown>>();
      const managed = engineChannel('managed', {
        newSessionImpl: (_request, agent) => ({
          sessionId:
            agent.newSessionCalls.length === 2
              ? ''
              : `managed-${agent.newSessionCalls.length}`,
          ...receipt('managed'),
        }),
        extMethodImpl: (method) =>
          method === SERVE_CONTROL_EXT_METHODS.sessionGenerationStart
            ? generated.promise
            : method === SERVE_CONTROL_EXT_METHODS.sessionClose
              ? { closed: true }
              : {},
      });
      const p = paired({}, engineChannel('legacy'), managed);
      const session = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const stream = p.bridge[method]!(
        session.sessionId,
        'generate',
        new AbortController().signal,
      );
      await vi.waitFor(() =>
        expect(managed.agent.extMethodCalls).toHaveLength(1),
      );
      await expect(
        p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).rejects.toThrow('invalid');
      expect(p.bridge.getSessionSummary(session.sessionId)).toBeDefined();

      generated.resolve({ model: 'test', modelSource: 'main' });
      const events: string[] = [];
      for await (const event of stream) events.push(event.type);
      expect(events).toEqual(['done']);
      await vi.waitFor(() => expect(managed.killed).toBe(true));
    },
  );

  it('lets background jobs that finish during a quarantine settle', async () => {
    const managed = engineChannel('managed', {
      initializeImpl: () => activeWorkInitialize(),
      newSessionImpl: (_request, agent) => ({
        sessionId:
          agent.newSessionCalls.length === 2
            ? ''
            : `managed-${agent.newSessionCalls.length}`,
        ...receipt('managed'),
      }),
    });
    const p = paired({}, engineChannel('legacy'), managed);
    const session = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const sessionId = session.sessionId;
    const report = (turnId: string, fields: Record<string, unknown>) =>
      managed.agentConnection.extMethod('_qwencode/start_turn', {
        sessionId,
        source: 'background_notification',
        turnId,
        startedAt: Date.now(),
        ...fields,
      });
    const endReport = (turnId: string) =>
      managed.agentConnection.extNotification('_qwencode/end_turn', {
        sessionId,
        reason: 'end_turn',
        source: 'background_notification',
        turnId,
      });
    await p.bridge.sendPrompt(
      sessionId,
      prompt(sessionId, 'start a job'),
      undefined,
      { promptId: 'user-1' },
    );
    // The turn left a background shell running.
    await reportActiveWork(managed, 1, [
      {
        sessionId,
        holds: [{ category: 'shell', id: 'background-shells' }],
        hasRunningBackgroundTasks: true,
      },
    ]);
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toThrow('invalid');
    await settleRealTime();
    expect(p.bridge.getSessionSummary(sessionId)).toBeDefined();

    // The job finishes and its report is admitted, so the work can settle.
    await expect(
      report('notification-1', {
        taskId: 'shell-1',
        kind: 'shell',
        sourceTurnId: 'user-1',
      }),
    ).resolves.toEqual({ accepted: true });
    // That turn started more work.
    await reportActiveWork(managed, 2, [
      {
        sessionId,
        holds: [{ category: 'agent', id: 'agent-1' }],
        hasRunningBackgroundTasks: true,
      },
    ]);
    await endReport('notification-1');
    // An admitted report does not reopen the channel.
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toMatchObject({ reason: 'new_session_cleanup_failed' });
    expect(promptRefusal(p.bridge, sessionId, 'more')).toMatchObject({
      reason: 'new_session_cleanup_failed',
    });

    // Refusing a report would only keep it queued and held in the child, so
    // reports of work an admitted turn started, or that name no turn, are
    // admitted too; the drain deadline bounds them.
    for (const [turnId, fields] of [
      [
        'notification-2',
        { taskId: 'agent-1', kind: 'agent', sourceTurnId: 'notification-1' },
      ],
      ['notification-3', { taskId: 'monitor-1', kind: 'monitor' }],
      ['notification-4', { taskId: 'agent-2', kind: 'agent' }],
    ] as const) {
      await expect(report(turnId, fields)).resolves.toEqual({
        accepted: true,
      });
      await endReport(turnId);
    }
    await settleRealTime();
    expect(managed.killed).toBe(false);

    // Once the child holds nothing, the session closes and the channel
    // retires long before its deadline.
    await reportActiveWork(managed, 3, [
      { sessionId, holds: [], hasRunningBackgroundTasks: false },
    ]);
    await vi.waitFor(() => expect(managed.killed).toBe(true));
  });

  it('admits no background turn once a quarantined channel starts terminating', async () => {
    vi.useFakeTimers();
    const managed = engineChannel('managed', {
      newSessionImpl: (_request, agent) => ({
        sessionId:
          agent.newSessionCalls.length === 2
            ? ''
            : `managed-${agent.newSessionCalls.length}`,
        ...receipt('managed'),
      }),
      // The child refuses to close the settled session, so it stays.
      extMethodImpl: (method) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
          throw new RequestError(-32600, 'close refused');
        }
        return {};
      },
    });
    // The kill never returns, so the channel stays alive while it terminates.
    const kill = vi.fn(() => new Promise<void>(() => {}));
    const p = paired(
      { initializeTimeoutMs: 100, quarantineDrainTimeoutMs: 1_000 },
      engineChannel('legacy'),
      managed,
    );
    p.managedFactory.mockResolvedValueOnce({
      ...managed.channel,
      kill,
      killSync: vi.fn(),
    });
    try {
      const { sessionId } = await p.bridge.spawnOrAttach({
        workspaceCwd: WS_A,
      });
      await expect(
        p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).rejects.toThrow('invalid');
      await flushWithoutTime();
      expect(p.bridge.getSessionSummary(sessionId)).toBeDefined();

      await vi.advanceTimersByTimeAsync(1_000);
      expect(kill).toHaveBeenCalledTimes(1);
      await expect(
        managed.agentConnection.extMethod('_qwencode/start_turn', {
          sessionId,
          source: 'background_notification',
          turnId: 'notification-1',
          taskId: 'shell-1',
          kind: 'shell',
          startedAt: Date.now(),
        }),
      ).resolves.toEqual({ accepted: false });
      expect(p.bridge.getSessionSummary(sessionId)).toBeDefined();
    } finally {
      managed.crash();
    }
  });

  it('starts the exit check when a quarantined channel loses its transport', async () => {
    vi.useFakeTimers();
    const managed = engineChannel('managed', {
      newSessionImpl: (_request, agent) => ({
        sessionId:
          agent.newSessionCalls.length === 2
            ? ''
            : `managed-${agent.newSessionCalls.length}`,
        ...receipt('managed'),
      }),
      promptImpl: () => new Promise(() => {}),
    });
    const transportFailed = deferred<unknown>();
    const quarantine = recordQuarantineEvents();
    const p = paired(
      { quarantineDrainTimeoutMs: 60_000, telemetry: quarantine.telemetry },
      engineChannel('legacy'),
      managed,
    );
    p.managedFactory.mockResolvedValueOnce({
      ...managed.channel,
      transportFailed: transportFailed.promise,
    });
    try {
      const busy = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      void p.bridge
        .sendPrompt(busy.sessionId, prompt(busy.sessionId, 'running'))
        .catch(() => undefined);
      await flushWithoutTime();
      await expect(
        p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).rejects.toThrow('invalid');
      // The transport fails but the child never exits.
      transportFailed.resolve(new Error('pipe closed'));
      await flushWithoutTime();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(quarantine.named('exit_unverified')).toHaveLength(1);
      expect(quarantine.named('deadline')).toEqual([]);
    } finally {
      managed.crash();
    }
  });

  it('starts the exit check when an early-drained channel starts terminating', async () => {
    vi.useFakeTimers();
    const managed = engineChannel('managed', {
      newSessionImpl: (_request, agent) => ({
        sessionId:
          agent.newSessionCalls.length === 2
            ? ''
            : `managed-${agent.newSessionCalls.length}`,
        ...receipt('managed'),
      }),
    });
    const kill = vi.fn(() => new Promise<void>(() => {}));
    const killSync = vi.fn();
    const quarantine = recordQuarantineEvents();
    const p = paired(
      {
        initializeTimeoutMs: 100,
        quarantineDrainTimeoutMs: 60_000,
        telemetry: quarantine.telemetry,
      },
      engineChannel('legacy'),
      managed,
    );
    p.managedFactory.mockResolvedValueOnce({
      ...managed.channel,
      kill,
      killSync,
    });
    try {
      await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await expect(
        p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).rejects.toThrow('invalid');
      // The idle session is closed and the empty channel's reap begins.
      await flushWithoutTime();
      expect(kill).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(14_900);
      expect(quarantine.named('exit_unverified')).toEqual([]);
      await vi.advanceTimersByTimeAsync(100);
      expect(quarantine.named('exit_unverified')).toHaveLength(1);
      expect(quarantine.named('deadline')).toEqual([]);
      await expect(
        p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).rejects.toMatchObject({ reason: 'channel_exit_unverified' });
    } finally {
      managed.crash();
    }
  });

  it('refuses a fork whose queue wait outlasts the start of a quarantine', async () => {
    vi.useFakeTimers();
    const abandoned = deferred<NewSessionResponse>();
    const managed = engineChannel('managed', {
      newSessionImpl: (_request, agent) =>
        agent.newSessionCalls.length === 2
          ? abandoned.promise
          : {
              sessionId: `managed-${agent.newSessionCalls.length}`,
              ...receipt('managed'),
            },
    });
    const p = paired(
      { initializeTimeoutMs: 30 },
      engineChannel('legacy'),
      managed,
    );
    const session = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await Promise.all([
      expect(p.bridge.spawnOrAttach({ workspaceCwd: WS_A })).rejects.toThrow(
        'timed out',
      ),
      vi.advanceTimersByTimeAsync(30),
    ]);
    // Admitted just before the abandoned creation's grace runs out; the
    // quarantine starts before the fork leaves the prompt queue.
    const fork = p.bridge
      .launchSessionForkAgent(session.sessionId, 'fork')
      .catch((error: unknown) => error);
    vi.advanceTimersByTime(30);
    expect(await fork).toMatchObject({
      reason: 'new_session_settlement_overdue',
    });
    expect(
      managed.agent.extMethodCalls.map((call) => call.method),
    ).not.toContain(SERVE_CONTROL_EXT_METHODS.sessionForkAgent);
  });

  it('refuses a creation whose channel wait outlasts the start of a quarantine', async () => {
    vi.useFakeTimers();
    const abandoned = deferred<NewSessionResponse>();
    let channelWait: Promise<void> | undefined;
    const telemetry: BridgeTelemetry = {
      captureContext: () => undefined,
      runWithContext: async (_captured, fn) => await fn(),
      withSpan: async (operation, _attributes, fn) => {
        if (operation === 'channel.wait' && channelWait) await channelWait;
        return await fn();
      },
      event: () => undefined,
      injectPromptContext: (request) => request,
    };
    const managed = engineChannel('managed', {
      newSessionImpl: (_request, agent) =>
        agent.newSessionCalls.length === 2
          ? abandoned.promise
          : {
              sessionId: `managed-${agent.newSessionCalls.length}`,
              ...receipt('managed'),
            },
    });
    const p = paired(
      { initializeTimeoutMs: 30, telemetry },
      engineChannel('legacy'),
      managed,
    );
    await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await Promise.all([
      expect(p.bridge.spawnOrAttach({ workspaceCwd: WS_A })).rejects.toThrow(
        'timed out',
      ),
      vi.advanceTimersByTimeAsync(30),
    ]);
    // Selection checks the engine, then the creation waits for its channel
    // while the abandoned creation's grace runs out.
    const release = deferred<void>();
    channelWait = release.promise;
    const creation = p.bridge
      .spawnOrAttach({ workspaceCwd: WS_A })
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    channelWait = undefined;
    await vi.advanceTimersByTimeAsync(30);
    release.resolve();
    expect(await creation).toMatchObject({
      reason: 'new_session_settlement_overdue',
    });
    expect(managed.agent.newSessionCalls).toHaveLength(2);
  });

  it('keeps a session while its goal turn runs', async () => {
    const managed = engineChannel('managed', {
      newSessionImpl: (_request, agent) => ({
        sessionId:
          agent.newSessionCalls.length === 2
            ? ''
            : `managed-${agent.newSessionCalls.length}`,
        ...receipt('managed'),
      }),
    });
    const p = paired({}, engineChannel('legacy'), managed);
    const session = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await managed.agentConnection.extNotification('_qwencode/start_turn', {
      sessionId: session.sessionId,
      source: 'goal',
    });
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toThrow('invalid');
    await settleRealTime();
    expect(managed.agent.extMethodCalls).toEqual([]);
    expect(managed.killed).toBe(false);

    await managed.agentConnection.extNotification('_qwencode/end_turn', {
      sessionId: session.sessionId,
      reason: 'end_turn',
      source: 'goal',
      promptId: 'goal-1',
    });
    await vi.waitFor(() => expect(managed.killed).toBe(true));
  });

  it('keeps a restored session while it reports running background tasks', async () => {
    const managed = engineChannel('managed', {
      newSessionImpl: () => ({ sessionId: '', ...receipt('managed') }),
      loadSessionImpl: () => ({
        _meta: {
          ...receipt('managed')._meta,
          hasRunningBackgroundTasks: true,
        },
      }),
    });
    const p = paired({}, engineChannel('legacy'), managed);
    await p.bridge.loadSession({ workspaceCwd: WS_A, sessionId: 'restored' });
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toThrow('invalid');
    await settleRealTime();
    // Nothing would ever settle it but the deadline, which is the point: a
    // running task is not interrupted by the drain.
    expect(p.bridge.getSessionSummary('restored')).toBeDefined();
    expect(managed.agent.extMethodCalls).toEqual([]);
    expect(managed.killed).toBe(false);
  });

  it('drains a session whose creation lands during the quarantine', async () => {
    const created = deferred<NewSessionResponse>();
    const managed = engineChannel('managed', {
      newSessionImpl: (_request, agent) =>
        agent.newSessionCalls.length === 1
          ? created.promise
          : { sessionId: '', ...receipt('managed') },
    });
    const p = paired({}, engineChannel('legacy'), managed);
    const spawn = p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await vi.waitFor(() =>
      expect(managed.agent.newSessionCalls).toHaveLength(1),
    );
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toThrow('invalid');
    expect(managed.killed).toBe(false);

    created.resolve({ sessionId: 'managed-late', ...receipt('managed') });
    await expect(spawn).resolves.toMatchObject({ sessionId: 'managed-late' });
    await vi.waitFor(() => expect(managed.killed).toBe(true));
    expect(p.bridge.sessionCount).toBe(0);
  });

  it('drains a session once its worktree reset barrier is cleared', async () => {
    const managed = engineChannel('managed', {
      newSessionImpl: (_request, agent) => ({
        sessionId:
          agent.newSessionCalls.length === 2
            ? ''
            : `managed-${agent.newSessionCalls.length}`,
        ...receipt('managed'),
      }),
    });
    const p = paired({}, engineChannel('legacy'), managed);
    const session = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    p.bridge.setSessionResetPending!(session.sessionId);
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toThrow('invalid');
    // A transfer owns the session's worktree, so the drain leaves it alone.
    expect(p.bridge.getSessionSummary(session.sessionId)).toBeDefined();
    expect(managed.killed).toBe(false);

    p.bridge.clearSessionResetPending!(session.sessionId);
    await vi.waitFor(() => expect(managed.killed).toBe(true));
    expect(p.bridge.sessionCount).toBe(0);
  });

  it('drains a session whose restore lands during the quarantine', async () => {
    const loaded = deferred<ReturnType<typeof receipt>>();
    const managed = engineChannel('managed', {
      newSessionImpl: () => ({ sessionId: '', ...receipt('managed') }),
      loadSessionImpl: () => loaded.promise,
    });
    const p = paired({}, engineChannel('legacy'), managed);
    const restore = p.bridge.loadSession({
      workspaceCwd: WS_A,
      sessionId: 'persisted',
    });
    await vi.waitFor(() =>
      expect(managed.agent.loadSessionCalls).toHaveLength(1),
    );
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toThrow('invalid');
    expect(managed.killed).toBe(false);

    loaded.resolve(receipt('managed'));
    await expect(restore).resolves.toMatchObject({ sessionId: 'persisted' });
    await vi.waitFor(() => expect(managed.killed).toBe(true));
    expect(p.bridge.sessionCount).toBe(0);
  });

  it('keeps single-factory quarantine without a drain deadline', async () => {
    vi.useFakeTimers();
    const late = deferred<NewSessionResponse>();
    const channel = makeChannel({
      newSessionImpl: (_request, agent) =>
        agent.newSessionCalls.length === 2
          ? late.promise
          : { sessionId: `legacy-${agent.newSessionCalls.length}` },
      // The late session's cleanup is refused, which requires retirement.
      extMethodImpl: (method, params) => ({
        closed:
          method === SERVE_CONTROL_EXT_METHODS.sessionClose &&
          params['sessionId'] !== 'late',
      }),
    });
    const bridge = makeBridge({
      channelFactory: async () => channel.channel,
      sessionScope: 'thread',
      initializeTimeoutMs: 30,
      quarantineDrainTimeoutMs: 1_000,
    });
    bridges.push(bridge);
    const idle = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await Promise.all([
      expect(bridge.spawnOrAttach({ workspaceCwd: WS_A })).rejects.toThrow(
        'timed out',
      ),
      vi.advanceTimersByTimeAsync(30),
    ]);
    late.resolve({ sessionId: 'late' });
    await vi.advanceTimersByTimeAsync(0);
    await expect(
      bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toMatchObject({ reason: 'new_session_cleanup_failed' });
    // Existing sessions keep prompting and are neither closed nor terminated.
    await expect(
      bridge.sendPrompt(idle.sessionId, prompt(idle.sessionId, 'still here')),
    ).resolves.toMatchObject({ stopReason: 'end_turn' });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(bridge.getSessionSummary(idle.sessionId)).toBeDefined();
    expect(channel.killed).toBe(false);
    expect(channel.agent.cancelCalls).toHaveLength(0);
  });

  it('rejects an invalid drain deadline', () => {
    for (const quarantineDrainTimeoutMs of [0, -1, 1.5, 2 ** 31, NaN]) {
      expect(() => paired({ quarantineDrainTimeoutMs })).toThrow(
        'quarantineDrainTimeoutMs',
      );
    }
  });
});

describe('paired per-engine operations', () => {
  const heap = (peak: number, names: string[]) => ({
    peakOldGenerationBytes: peak,
    peakLiveSetBytes: peak / 2,
    peakTotalHeapBytes: peak * 2,
    majorGcCount: peak / 100,
    majorGcMs: peak / 10,
    unclassifiedSpaceNames: names,
  });
  const reporting = (
    engine: BridgeExecutionEngine,
    report: () => Record<string, unknown> | Promise<Record<string, unknown>>,
  ) =>
    engineChannel(engine, {
      extMethodImpl: (method) =>
        method === SERVE_STATUS_EXT_METHODS.workspaceResource
          ? report()
          : method === SERVE_CONTROL_EXT_METHODS.sessionClose
            ? { closed: true }
            : {},
    });
  async function bothEngines(p: ReturnType<typeof paired>) {
    const managed = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    p.choose('legacy');
    const legacy = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    p.choose('managed');
    return { managed, legacy };
  }

  it('combines the readings of both engines in the child resource snapshot', async () => {
    const legacyReport = {
      rssBytes: 100,
      cpuPercent: 30,
      heap: heap(1_000, ['code_space']),
    };
    let managedReport: Record<string, unknown> = {
      rssBytes: 50,
      cpuPercent: 80,
    };
    const p = paired(
      {},
      reporting('legacy', () => legacyReport),
      reporting('managed', () => managedReport),
    );
    await bothEngines(p);
    expect(p.bridge.liveChannelCount).toBe(2);

    await p.bridge.refreshChildResource!();
    expect(p.bridge.getChildResourceSnapshot!()).toMatchObject({
      rssBytes: 150,
      // Each child's share of the machine adds up, within the machine.
      cpuPercent: 100,
      children: 2,
      heapReported: 1,
      heap: heap(1_000, ['code_space']),
    });

    managedReport = {
      rssBytes: 70,
      cpuPercent: 5,
      heap: heap(2_000, ['shared_space']),
    };
    await p.bridge.refreshChildResource!();
    expect(p.bridge.getChildResourceSnapshot!()).toMatchObject({
      rssBytes: 170,
      cpuPercent: 35,
      children: 2,
      heapReported: 2,
      heap: {
        ...heap(2_000, []),
        unclassifiedSpaceNames: expect.arrayContaining([
          'code_space',
          'shared_space',
        ]),
      },
    });
    expect(
      p.bridge.getChildResourceSnapshot!()!.heap!.unclassifiedSpaceNames,
    ).toHaveLength(2);
  });

  it('ages the combined reading by its oldest child', async () => {
    vi.useFakeTimers();
    let managedFails = false;
    const p = paired(
      {},
      reporting('legacy', () => ({ rssBytes: 100, cpuPercent: 1 })),
      reporting('managed', () => {
        if (managedFails) throw new RequestError(-32000, 'wedged');
        return { rssBytes: 50, cpuPercent: 1 };
      }),
    );
    await bothEngines(p);
    await p.bridge.refreshChildResource!();
    await vi.advanceTimersByTimeAsync(10_000);
    // Only Legacy refreshes; Managed keeps its reading from 10 s earlier.
    managedFails = true;
    await p.bridge.refreshChildResource!();
    expect(p.bridge.getChildResourceSnapshot!()).toMatchObject({
      rssBytes: 150,
      children: 2,
      ageMs: 10_000,
    });
  });

  it('keeps sampling one engine while the other child is wedged', async () => {
    const wedged = deferred<Record<string, unknown>>();
    const p = paired(
      {},
      reporting('legacy', () => ({ rssBytes: 100, cpuPercent: 1 })),
      reporting('managed', () => wedged.promise),
    );
    await bothEngines(p);
    const first = p.bridge.refreshChildResource!();
    await vi.waitFor(() =>
      expect(
        p.managed.agent.extMethodCalls.filter(
          (call) => call.method === SERVE_STATUS_EXT_METHODS.workspaceResource,
        ),
      ).toHaveLength(1),
    );
    await p.bridge.refreshChildResource!();
    expect(
      p.legacy.agent.extMethodCalls.filter(
        (call) => call.method === SERVE_STATUS_EXT_METHODS.workspaceResource,
      ),
    ).toHaveLength(2);
    expect(
      p.managed.agent.extMethodCalls.filter(
        (call) => call.method === SERVE_STATUS_EXT_METHODS.workspaceResource,
      ),
    ).toHaveLength(1);
    expect(p.bridge.getChildResourceSnapshot!()).toMatchObject({
      rssBytes: 100,
      children: 1,
    });
    wedged.resolve({ rssBytes: 1, cpuPercent: 1 });
    await first;
  });

  it('does not keep an idle Managed channel alive by sampling it', async () => {
    vi.useFakeTimers();
    const p = paired(
      { channelIdleTimeoutMs: 100 },
      reporting('legacy', () => ({ rssBytes: 1, cpuPercent: 1 })),
      reporting('managed', () => ({ rssBytes: 1, cpuPercent: 1 })),
    );
    await p.bridge.preheat({ keepAliveMs: 10_000 });
    const session = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await p.bridge.closeSession(session.sessionId);
    await vi.advanceTimersByTimeAsync(60);
    await p.bridge.refreshChildResource!();
    expect(
      p.managed.agent.extMethodCalls.filter(
        (call) => call.method === SERVE_STATUS_EXT_METHODS.workspaceResource,
      ),
    ).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(40);
    expect(p.managed.killed).toBe(true);
    expect(p.legacy.killed).toBe(false);
  });

  it('keeps preheat and keepalive on Legacy while Managed follows its idle timeout', async () => {
    vi.useFakeTimers();
    const p = paired({ channelIdleTimeoutMs: 100 });
    await p.bridge.preheat({ keepAliveMs: 1_000 });
    expect(p.legacyFactory).toHaveBeenCalledTimes(1);
    expect(p.managedFactory).not.toHaveBeenCalled();
    const first = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await p.bridge.closeSession(first.sessionId);
    await vi.advanceTimersByTimeAsync(100);
    expect(p.managed.killed).toBe(true);
    expect(p.legacy.killed).toBe(false);
    // Managed work does not stretch the Legacy keepalive either.
    const second = engineChannel('managed');
    p.managedFactory.mockResolvedValue(second.channel);
    await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await vi.advanceTimersByTimeAsync(900);
    expect(p.legacy.killed).toBe(true);
    expect(second.killed).toBe(false);
  });

  describe('user language', () => {
    const answering = (
      engine: BridgeExecutionEngine,
      log: string[],
      answer: (params: Record<string, unknown>) => Record<string, unknown>,
    ) =>
      engineChannel(engine, {
        newSessionImpl: (_request, agent) => {
          log.push(`${engine}:newSession`);
          return {
            sessionId: `${engine}-${agent.newSessionCalls.length}`,
            ...receipt(engine),
          };
        },
        loadSessionImpl: (request) => {
          log.push(`${engine}:loadSession:${request.sessionId}`);
          return receipt(engine);
        },
        extMethodImpl: (method, params) => {
          if (method !== SERVE_CONTROL_EXT_METHODS.userLanguage) {
            return method === SERVE_CONTROL_EXT_METHODS.sessionClose
              ? { closed: true }
              : {};
          }
          log.push(`${engine}:userLanguage:${String(params['language'])}`);
          return answer(params);
        },
      });
    const refreshed =
      (sessions: number) => (params: Record<string, unknown>) => ({
        language: params['language'],
        sessions,
        failed: 0,
      });
    const request = { language: 'zh', syncOutputLanguage: true };

    it('reaches both engines and adds up their counts', async () => {
      const log: string[] = [];
      const p = paired(
        {},
        answering('legacy', log, refreshed(2)),
        answering('managed', log, refreshed(3)),
      );
      await bothEngines(p);
      await expect(p.bridge.setUserLanguage(request)).resolves.toEqual({
        language: 'zh',
        sessions: 5,
        failed: 0,
      });
      expect(log.filter((line) => line.includes('userLanguage'))).toEqual(
        expect.arrayContaining([
          'legacy:userLanguage:zh',
          'managed:userLanguage:zh',
        ]),
      );
    });

    it('counts a failing engine as one failure and rejects only when every engine fails', async () => {
      const log: string[] = [];
      let legacyFails = false;
      const p = paired(
        {},
        answering('legacy', log, (params) => {
          if (legacyFails) throw new RequestError(-32000, 'legacy unavailable');
          return refreshed(2)(params);
        }),
        answering('managed', log, () => {
          throw new RequestError(-32000, 'managed unavailable');
        }),
      );
      await bothEngines(p);
      await expect(p.bridge.setUserLanguage(request)).resolves.toEqual({
        language: 'zh',
        sessions: 2,
        failed: 1,
      });
      legacyFails = true;
      await expect(p.bridge.setUserLanguage(request)).rejects.toThrow(
        'unavailable',
      );
    });

    it.each([undefined, 'workspace'] as const)(
      'sends the remembered language and scope (%s) before the first Managed session',
      async (scope) => {
        const log: string[] = [];
        const managedLanguage = vi.fn(refreshed(0));
        const languageRequest = scope
          ? { ...request, syncOutputLanguage: false, scope }
          : request;
        const p = paired(
          {},
          answering('legacy', log, refreshed(0)),
          answering('managed', log, managedLanguage),
        );
        await expect(
          p.bridge.setUserLanguage(languageRequest),
        ).rejects.toBeInstanceOf(SessionNotFoundError);
        await p.bridge.preheat();
        await expect(
          p.bridge.setUserLanguage(languageRequest),
        ).resolves.toMatchObject({ sessions: 0 });
        await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
        await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
        expect(log).toEqual([
          'legacy:userLanguage:zh',
          'managed:userLanguage:zh',
          'managed:newSession',
          'managed:newSession',
        ]);
        expect(managedLanguage).toHaveBeenCalledExactlyOnceWith(
          languageRequest,
        );
        // A channel that was live for the change is not sent it twice.
        await p.bridge.setUserLanguage({
          language: 'en',
          syncOutputLanguage: false,
        });
        await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
        expect(log.slice(4)).toEqual([
          expect.stringMatching(/^(legacy|managed):userLanguage:en$/),
          expect.stringMatching(/^(legacy|managed):userLanguage:en$/),
          'managed:newSession',
        ]);
      },
    );

    it.each([false, true])(
      'keeps a cold workspace locale across user updates with output sync %s',
      async (syncOutputLanguage) => {
        const log: string[] = [];
        const managedLanguage = vi.fn(refreshed(0));
        const p = paired(
          {},
          answering('legacy', log, refreshed(0)),
          answering('managed', log, managedLanguage),
        );
        await expect(
          p.bridge.setUserLanguage({
            language: 'zh',
            syncOutputLanguage: false,
            scope: 'workspace',
          }),
        ).rejects.toBeInstanceOf(SessionNotFoundError);
        for (const language of ['en', 'ru']) {
          await expect(
            p.bridge.setUserLanguage({ language, syncOutputLanguage }),
          ).rejects.toBeInstanceOf(SessionNotFoundError);
        }
        await p.bridge.loadSession({
          workspaceCwd: WS_A,
          sessionId: 'persisted',
        });

        expect(managedLanguage.mock.calls.at(-1)?.[0]).toMatchObject({
          language: 'zh',
          scope: 'workspace',
        });
        expect(
          managedLanguage.mock.calls.some(
            ([params]) => params['syncOutputLanguage'] === true,
          ),
        ).toBe(syncOutputLanguage);
        expect(log.at(-1)).toBe('managed:loadSession:persisted');
      },
    );

    it('replays the latest cold user locale when no workspace override exists', async () => {
      const managedLanguage = vi.fn(refreshed(0));
      const p = paired(
        {},
        engineChannel('legacy'),
        answering('managed', [], managedLanguage),
      );
      for (const language of ['en', 'ru']) {
        await expect(
          p.bridge.setUserLanguage({
            language,
            syncOutputLanguage: true,
          }),
        ).rejects.toBeInstanceOf(SessionNotFoundError);
      }
      await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      expect(managedLanguage).toHaveBeenCalledExactlyOnceWith({
        language: 'ru',
        syncOutputLanguage: true,
      });
    });

    it('sends the remembered language before a Managed restore and its deadline', async () => {
      vi.useFakeTimers();
      const log: string[] = [];
      const language = deferred<Record<string, unknown>>();
      const managed = engineChannel('managed', {
        extMethodImpl: async (method, params) => {
          if (method !== SERVE_CONTROL_EXT_METHODS.userLanguage) return {};
          log.push(`managed:userLanguage:${String(params['language'])}`);
          await language.promise;
          return refreshed(0)(params);
        },
        loadSessionImpl: async (restore) => {
          log.push(`managed:loadSession:${restore.sessionId}`);
          await new Promise((resolve) => setTimeout(resolve, 200));
          return receipt('managed');
        },
      });
      const p = paired(
        { initializeTimeoutMs: 1_000, sessionRestoreTimeoutMs: 1_000 },
        engineChannel('legacy'),
        managed,
      );
      await expect(p.bridge.setUserLanguage(request)).rejects.toBeInstanceOf(
        SessionNotFoundError,
      );
      const restore = p.bridge.loadSession({
        workspaceCwd: WS_A,
        sessionId: 'persisted',
      });
      await vi.advanceTimersByTimeAsync(900);
      expect(log).toEqual(['managed:userLanguage:zh']);
      language.resolve({});
      // The slow language answer does not eat into the restore deadline.
      await vi.advanceTimersByTimeAsync(200);
      await expect(restore).resolves.toMatchObject({ sessionId: 'persisted' });
      expect(log).toEqual([
        'managed:userLanguage:zh',
        'managed:loadSession:persisted',
      ]);
    });

    it('does not block a Managed session when the remembered language fails', async () => {
      const log: string[] = [];
      const p = paired(
        {},
        answering('legacy', log, refreshed(0)),
        answering('managed', log, () => {
          throw new Error('language unsupported');
        }),
      );
      await p.bridge.preheat();
      await p.bridge.setUserLanguage(request);
      await expect(
        p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).resolves.toMatchObject({ sessionId: 'managed-1' });
      expect(log).toEqual([
        'legacy:userLanguage:zh',
        'managed:userLanguage:zh',
        'managed:newSession',
      ]);
    });
  });
});

describe('workspace change propagation', () => {
  it('returns zero skill refresh counts without starting a cold runtime', async () => {
    const p = paired();

    await expect(
      p.bridge.invokeWorkspaceCommand(
        SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh,
        { reason: 'all' },
      ),
    ).resolves.toEqual({
      sessionsRefreshed: 0,
      sessionsFailed: 0,
      configsRefreshed: 0,
      configsFailed: 0,
      reason: 'all',
    });
    expect(p.legacyFactory).not.toHaveBeenCalled();
    expect(p.managedFactory).not.toHaveBeenCalled();
  });

  it('excludes closing skill sessions while batching healthy selections on their owner', async () => {
    const closeStarted = deferred<void>();
    const closeReply = deferred<Record<string, unknown>>();
    const live = new Set<string>();
    const p = paired(
      {},
      engineChannel('legacy'),
      engineChannel('managed', {
        newSessionImpl: (_request, agent) => {
          const sessionId = `managed-${agent.newSessionCalls.length}`;
          live.add(sessionId);
          return { sessionId, ...receipt('managed') };
        },
        extMethodImpl: (method, params) => {
          if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
            live.delete(params['sessionId'] as string);
            closeStarted.resolve();
            return closeReply.promise;
          }
          const ids = params['sessionIds'] as string[];
          if (ids.some((id) => !live.has(id))) {
            throw RequestError.invalidParams(undefined, 'Session not found');
          }
          return {
            sessionsRefreshed: ids.length,
            sessionsFailed: 0,
            configsRefreshed: 1,
            configsFailed: 0,
          };
        },
      }),
    );
    const closing = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const first = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const second = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const close = p.bridge.closeSession(closing.sessionId);
    await closeStarted.promise;
    const method = SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh;
    try {
      await expect(
        p.bridge.invokeWorkspaceCommand(method, {
          sessionIds: [
            closing.sessionId,
            second.sessionId,
            first.sessionId,
            second.sessionId,
          ],
        }),
      ).resolves.toEqual({
        sessionsRefreshed: 2,
        sessionsFailed: 1,
        configsRefreshed: 1,
        configsFailed: 0,
        reason: 'all',
      });
      expect(
        p.managed.agent.extMethodCalls.filter((call) => call.method === method),
      ).toEqual([
        { method, params: { sessionIds: [second.sessionId, first.sessionId] } },
      ]);
      expect(p.legacyFactory).not.toHaveBeenCalled();
    } finally {
      closeReply.resolve({ closed: true });
      await close;
    }
  });

  it('refuses an SDK MCP registration on a closing session while a healthy peer can register', async () => {
    const closeStarted = deferred<void>();
    const closeReply = deferred<Record<string, unknown>>();
    const method = SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeAdd;
    const p = paired(
      {},
      engineChannel('legacy'),
      engineChannel('managed', {
        newSessionImpl: (_request, agent) => ({
          sessionId: `managed-${agent.newSessionCalls.length}`,
          ...receipt('managed'),
        }),
        extMethodImpl: (called) => {
          if (called === SERVE_CONTROL_EXT_METHODS.sessionClose) {
            closeStarted.resolve();
            return closeReply.promise;
          }
          return called === method
            ? { name: 'generated-ui', toolCount: 1 }
            : {};
        },
      }),
    );
    const closing = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const peer = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const close = p.bridge.closeSession(closing.sessionId);
    await closeStarted.promise;
    const sdk = { type: 'sdk' };
    try {
      await expect(
        p.bridge.addSessionRuntimeMcpServer(
          closing.sessionId,
          'generated-ui',
          sdk,
          'client',
        ),
      ).rejects.toMatchObject({ code: 'session_closing' });
      await expect(
        p.bridge.addSessionRuntimeMcpServer(
          peer.sessionId,
          'generated-ui',
          sdk,
          'peer',
        ),
      ).resolves.toMatchObject({ name: 'generated-ui', toolCount: 1 });
      expect(
        p.managed.agent.extMethodCalls.filter((call) => call.method === method),
      ).toEqual([
        {
          method,
          params: {
            name: 'generated-ui',
            config: sdk,
            originatorClientId: 'peer',
            sessionId: peer.sessionId,
          },
        },
      ]);
    } finally {
      closeReply.resolve({ closed: true });
      await close;
    }
  });

  it('routes selected skill refreshes only to their owner channels and merges counts', async () => {
    const refresh = (method: string, params: Record<string, unknown>) =>
      method === SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh
        ? {
            sessionsRefreshed: (params['sessionIds'] as string[]).length,
            sessionsFailed: 0,
            configsRefreshed: 1,
            configsFailed: 0,
          }
        : {};
    const p = paired(
      {},
      engineChannel('legacy', { extMethodImpl: refresh }),
      engineChannel('managed', { extMethodImpl: refresh }),
    );
    const managed = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const omittedManaged = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    p.choose('legacy');
    const legacy = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const method = SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh;
    await expect(
      p.bridge.invokeWorkspaceCommand(method, {
        cwd: WS_A,
        reason: 'content',
        sessionIds: [legacy.sessionId, managed.sessionId, managed.sessionId],
      }),
    ).resolves.toEqual({
      sessionsRefreshed: 2,
      sessionsFailed: 0,
      configsRefreshed: 2,
      configsFailed: 0,
      reason: 'content',
    });
    expect(p.legacy.agent.extMethodCalls).toEqual([
      {
        method,
        params: {
          cwd: WS_A,
          reason: 'content',
          sessionIds: [legacy.sessionId],
        },
      },
    ]);
    expect(p.managed.agent.extMethodCalls).toEqual([
      {
        method,
        params: {
          cwd: WS_A,
          reason: 'content',
          sessionIds: [managed.sessionId],
        },
      },
    ]);
    expect(
      p.managed.agent.extMethodCalls[0]?.params['sessionIds'],
    ).not.toContain(omittedManaged.sessionId);
  });

  it('does no selected skill work for an empty, malformed, or unknown selection', async () => {
    const p = paired();
    const session = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const method = SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh;
    await expect(
      p.bridge.invokeWorkspaceCommand(method, { sessionIds: [] }),
    ).resolves.toEqual({
      sessionsRefreshed: 0,
      sessionsFailed: 0,
      configsRefreshed: 0,
      configsFailed: 0,
      reason: 'all',
    });
    await expect(
      p.bridge.invokeWorkspaceCommand(method, {
        sessionIds: [session.sessionId, 'missing'],
      }),
    ).rejects.toBeInstanceOf(SessionNotFoundError);
    for (const sessionIds of [null, 'all', [1], [' ']]) {
      await expect(
        p.bridge.invokeWorkspaceCommand(method, { sessionIds }),
      ).rejects.toBeInstanceOf(RequestError);
    }
    expect(p.legacy.agent.extMethodCalls).toEqual([]);
    expect(p.managed.agent.extMethodCalls).toEqual([]);
    expect(p.legacy.agent.newSessionCalls).toEqual([]);
  });

  it('counts the selected sessions of a failing skill owner channel', async () => {
    const p = paired(
      {},
      engineChannel('legacy', {
        extMethodImpl: () => ({ sessionsRefreshed: 1, sessionsFailed: 0 }),
      }),
      engineChannel('managed', {
        extMethodImpl: () => {
          throw new Error('refresh failed');
        },
      }),
    );
    const first = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const second = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    p.choose('legacy');
    const legacy = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await expect(
      p.bridge.invokeWorkspaceCommand(
        SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh,
        { sessionIds: [first.sessionId, second.sessionId, legacy.sessionId] },
      ),
    ).resolves.toEqual({
      sessionsRefreshed: 1,
      sessionsFailed: 2,
      configsRefreshed: 0,
      configsFailed: 0,
      reason: 'all',
    });
  });

  it('holds the selected skill owner channel until workspace control completes', async () => {
    const gate = deferred<Record<string, unknown>>();
    const p = paired(
      {},
      engineChannel('legacy'),
      engineChannel('managed', {
        extMethodImpl: (method) =>
          method === SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh
            ? gate.promise
            : { closed: true },
      }),
    );
    const session = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const refresh = p.bridge.invokeWorkspaceCommand(
      SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh,
      { sessionIds: [session.sessionId] },
    );
    try {
      await vi.waitFor(() =>
        expect(p.managed.agent.extMethodCalls).toHaveLength(1),
      );
      expect(p.bridge.getRuntimeStopSnapshot!().blockedReasons).toContain(
        'workspace_control_pending',
      );
      await p.bridge.closeSession(session.sessionId);
      expect(p.managed.killed).toBe(false);
      expect(p.legacyFactory).not.toHaveBeenCalled();
    } finally {
      gate.resolve({ sessionsRefreshed: 1, sessionsFailed: 0 });
      await refresh;
    }
    expect(p.bridge.getRuntimeStopSnapshot!().blockedReasons).not.toContain(
      'workspace_control_pending',
    );
  });

  it('refuses selected skill refresh while its runtime is stopping', async () => {
    const closeGate = deferred<Record<string, unknown>>();
    const p = restartable(
      {},
      {
        managed: {
          extMethodImpl: (method) =>
            method === SERVE_CONTROL_EXT_METHODS.sessionClose
              ? closeGate.promise
              : {},
        },
      },
    );
    const session = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const stop = p.bridge.stopWorkspaceRuntime!(stopConfirmation(p.bridge));
    try {
      await expect(
        p.bridge.invokeWorkspaceCommand(
          SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh,
          { sessionIds: [session.sessionId] },
        ),
      ).rejects.toBeInstanceOf(WorkspaceDrainingError);
      expect(
        p.channels.managed[0].agent.extMethodCalls.some(
          (call) =>
            call.method === SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh,
        ),
      ).toBe(false);
      expect(p.channels.legacy).toEqual([]);
    } finally {
      closeGate.resolve({ closed: true });
      await stop;
    }
  });

  const acknowledge = (
    method: string,
    params: Record<string, unknown>,
  ): Record<string, unknown> =>
    method === SERVE_CONTROL_EXT_METHODS.workspaceChange
      ? { v: 1, revision: params['revision'], acknowledged: true }
      : method === SERVE_CONTROL_EXT_METHODS.sessionClose
        ? { closed: true }
        : {};
  const refuse = (method: string): Record<string, unknown> => {
    if (method === SERVE_CONTROL_EXT_METHODS.workspaceChange) {
      throw new RequestError(-32603, 'not applied');
    }
    return method === SERVE_CONTROL_EXT_METHODS.sessionClose
      ? { closed: true }
      : {};
  };
  const legacySavingRules = () =>
    engineChannel('legacy', {
      extMethodImpl: (method) =>
        method === 'qwen/permissions/setRules'
          ? { deny: ['Bash'] }
          : method === SERVE_CONTROL_EXT_METHODS.sessionClose
            ? { closed: true }
            : {},
    });
  const denyRule = {
    cwd: WS_A,
    scope: 'workspace',
    ruleType: 'deny',
    rules: ['Bash'],
  };
  const changes = (handle: ReturnType<typeof engineChannel>) =>
    handle.agent.extMethodCalls
      .filter(
        (call) => call.method === SERVE_CONTROL_EXT_METHODS.workspaceChange,
      )
      .map((call) => call.params['kind']);
  const collect = async (events: AsyncIterable<{ type: string }>) => {
    const seen: Array<Record<string, unknown>> = [];
    for await (const event of events) {
      seen.push(event as unknown as Record<string, unknown>);
    }
    return seen;
  };

  it('delivers a permission change to every other live engine after workspace control', async () => {
    const calls: string[] = [];
    const p = paired(
      {},
      engineChannel('legacy', {
        extMethodImpl: (method) => {
          calls.push(`legacy ${method}`);
          return method === 'qwen/permissions/setRules'
            ? { deny: ['Bash'] }
            : {};
        },
      }),
      engineChannel('managed', {
        extMethodImpl: (method, params) => {
          calls.push(`managed ${method}`);
          return acknowledge(method, params);
        },
      }),
    );
    const managed = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await p.bridge.preheat();
    calls.length = 0;
    await expect(
      p.bridge.invokeWorkspaceCommand('qwen/permissions/setRules', denyRule),
    ).resolves.toEqual({ deny: ['Bash'] });
    expect(calls).toEqual([
      'legacy qwen/permissions/setRules',
      `managed ${SERVE_CONTROL_EXT_METHODS.workspaceChange}`,
    ]);
    expect(p.managed.agent.extMethodCalls.at(-1)?.params).toEqual({
      v: 1,
      revision: 1,
      kind: 'permissions',
      tightening: true,
      scope: 'workspace',
      cwd: WS_A,
    });
    await p.bridge.sendPrompt(
      managed.sessionId,
      prompt(managed.sessionId, 'hi'),
    );
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).resolves.toMatchObject({ sessionId: 'managed-2' });
  });

  it.each(['sessionsFailed', 'configsFailed'] as const)(
    'keeps a channel usable after a partial User skill refresh (%s)',
    async (failure) => {
      let failed = true;
      const quarantine = recordQuarantineEvents();
      const p = paired(
        { telemetry: quarantine.telemetry },
        engineChannel('legacy', {
          extMethodImpl: () => ({ sessionsFailed: 0, configsFailed: 0 }),
        }),
        engineChannel('managed', {
          extMethodImpl: (method, params) => ({
            ...acknowledge(method, params),
            [failure]: failed ? 1 : 0,
          }),
        }),
      );
      const session = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await p.bridge.preheat();
      const refresh = () =>
        p.bridge.invokeWorkspaceCommand(
          SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh,
          { includeUserSettings: true },
        );

      const error = await refresh().catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(WorkspaceChangePartiallyAppliedError);
      expect(error).toMatchObject({
        message: 'User Skill settings did not reach every session',
      });
      expect(quarantine.named('started')).toEqual([]);
      expect(p.managed.killed).toBe(false);
      await p.bridge.sendPrompt(
        session.sessionId,
        prompt(session.sessionId, 'still usable'),
      );

      failed = false;
      await expect(refresh()).resolves.toMatchObject({
        sessionsFailed: 0,
        configsFailed: 0,
      });
      expect(
        p.managed.agent.extMethodCalls
          .filter(
            (call) => call.method === SERVE_CONTROL_EXT_METHODS.workspaceChange,
          )
          .map((call) => ({
            revision: call.params['revision'],
            includeUserSettings: call.params['includeUserSettings'],
          })),
      ).toEqual([
        { revision: 1, includeUserSettings: true },
        { revision: 2, includeUserSettings: true },
      ]);
      expect(quarantine.named('started')).toEqual([]);
      expect(p.managed.killed).toBe(false);
    },
  );

  it('quarantines an engine that does not acknowledge a permission change and cancels its turn', async () => {
    const running = deferred<void>();
    const quarantine = recordQuarantineEvents();
    const p = paired(
      { telemetry: quarantine.telemetry },
      legacySavingRules(),
      engineChannel('managed', {
        extMethodImpl: (method) => refuse(method),
        promptImpl: async () => {
          await running.promise;
          return { stopReason: 'cancelled' };
        },
        cancelImpl: () => running.resolve(),
      }),
    );
    const managed = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    p.choose('legacy');
    const legacy = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const events = collect(p.bridge.subscribeEvents(managed.sessionId));
    const first = p.bridge.sendPrompt(
      managed.sessionId,
      prompt(managed.sessionId, 'first'),
    );
    const queued = p.bridge
      .sendPrompt(
        managed.sessionId,
        prompt(managed.sessionId, 'queued'),
        undefined,
        { promptId: 'queued-1' },
      )
      .catch((error: unknown) => error);
    await vi.waitFor(() => expect(p.managed.agent.promptCalls).toHaveLength(1));

    const error = await p.bridge
      .invokeWorkspaceCommand('qwen/permissions/setRules', denyRule)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(WorkspaceChangePartiallyAppliedError);
    expect(error).toMatchObject({
      revision: 1,
      kind: 'permissions',
      result: { deny: ['Bash'] },
      unacknowledgedChannelIds: [expect.any(String)],
    });
    expect(quarantine.named('started')).toEqual([
      expect.objectContaining({
        'qwen-code.daemon.acp_channel.execution_engine': 'managed',
        'qwen-code.daemon.acp_channel.quarantine_reason':
          'workspace_change_unacknowledged',
      }),
    ]);

    // The running turn is cancelled rather than left to settle.
    await expect(first).resolves.toMatchObject({ stopReason: 'cancelled' });
    expect(p.managed.agent.cancelCalls).toHaveLength(1);
    expect(await queued).toMatchObject({
      reason: 'workspace_change_unacknowledged',
    });
    expect(p.managed.agent.promptCalls).toHaveLength(1);
    p.choose('managed');
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toMatchObject({ reason: 'workspace_change_unacknowledged' });

    // The settled session is closed, and the queued prompt never started.
    const seen = await events;
    expect(seen).toContainEqual(
      expect.objectContaining({
        type: 'session_closed',
        data: expect.objectContaining({ reason: 'channel_quarantined' }),
      }),
    );
    expect(
      seen.filter(
        (event) =>
          event['type'] === 'pending_prompt_started' &&
          event['promptId'] === 'queued-1',
      ),
    ).toEqual([]);
    await vi.waitFor(() => expect(p.managed.killed).toBe(true));

    await p.bridge.sendPrompt(legacy.sessionId, prompt(legacy.sessionId, 'hi'));
    p.choose('legacy');
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).resolves.toMatchObject({ sessionId: 'legacy-2' });
  });

  it('refuses a fenced turn that ignores its cancel any permission or mid-turn input', async () => {
    const running = deferred<void>();
    const p = paired(
      {},
      legacySavingRules(),
      engineChannel('managed', {
        extMethodImpl: (method) => refuse(method),
        promptImpl: async () => {
          await running.promise;
          return { stopReason: 'end_turn' };
        },
        // This engine ignores the cancel and keeps its turn running.
        cancelImpl: () => undefined,
      }),
    );
    const managed = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await p.bridge.preheat();
    const turn = p.bridge
      .sendPrompt(managed.sessionId, prompt(managed.sessionId, 'running'))
      .catch(() => undefined);
    await vi.waitFor(() => expect(p.managed.agent.promptCalls).toHaveLength(1));
    expect(
      p.bridge.enqueueMidTurnMessage(managed.sessionId, 'also this'),
    ).toMatchObject({ accepted: true });

    await expect(
      p.bridge.invokeWorkspaceCommand('qwen/permissions/setRules', denyRule),
    ).rejects.toBeInstanceOf(WorkspaceChangePartiallyAppliedError);
    try {
      await vi.waitFor(() =>
        expect(p.managed.agent.cancelCalls).toHaveLength(1),
      );
      await expect(
        p.managed.agentConnection.requestPermission({
          sessionId: managed.sessionId,
          toolCall: { toolCallId: 'tool-1', title: 'run' },
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
        }),
      ).resolves.toEqual({ outcome: { outcome: 'cancelled' } });
      await expect(
        p.managed.agentConnection.extMethod(MID_TURN_QUEUE_DRAIN_METHOD, {
          sessionId: managed.sessionId,
        }),
      ).resolves.toMatchObject({ messages: [], items: [] });
    } finally {
      running.resolve();
      await turn;
    }
  });

  it('cancels a Goal turn the child starts on a fenced session', async () => {
    const answer = deferred<Record<string, unknown>>();
    const p = paired(
      {},
      legacySavingRules(),
      engineChannel('managed', {
        extMethodImpl: (method) =>
          method === SERVE_CONTROL_EXT_METHODS.sessionBtw
            ? answer.promise
            : refuse(method),
      }),
    );
    const managed = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    p.choose('legacy');
    const legacy = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    // Answering a side question, so not settled and kept by the drain.
    const side = p.bridge.generateSessionBtw(managed.sessionId, 'first');
    await expect(
      p.bridge.invokeWorkspaceCommand('qwen/permissions/setRules', denyRule),
    ).rejects.toBeInstanceOf(WorkspaceChangePartiallyAppliedError);
    expect(p.managed.agent.cancelCalls).toEqual([]);

    for (const [channel, sessionId] of [
      [p.legacy, legacy.sessionId],
      [p.managed, managed.sessionId],
    ] as const) {
      await channel.agentConnection.extNotification('_qwencode/start_turn', {
        sessionId,
        source: 'goal',
      });
    }
    await vi.waitFor(() =>
      expect(p.managed.agent.cancelCalls).toEqual([
        {
          sessionId: managed.sessionId,
          // A fence-triggered cancel is an interruption, not user intent: the
          // child must not stamp the turn as user-cancelled, or the stopped
          // turn is durably excluded from recovery.
          _meta: { [PROMPT_CANCEL_REASON_META_KEY]: 'interrupted' },
        },
      ]),
    );
    expect(p.legacy.agent.cancelCalls).toEqual([]);
    answer.resolve({ sessionId: managed.sessionId, answer: 'done' });
    await side;
  });

  it.each([
    ['refuses', 'tightens permissions', 'qwen/permissions/setRules', denyRule],
    [
      'admits',
      'does not',
      SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh,
      { cwd: WS_A, reason: 'content' },
    ],
  ] as const)(
    '%s the report of an earlier background job when the missed change %s',
    async (verdict, _change, method, params) => {
      const p = paired(
        {},
        legacySavingRules(),
        engineChannel('managed', {
          initializeImpl: () => activeWorkInitialize(),
          extMethodImpl: (extMethod) => refuse(extMethod),
        }),
      );
      const { sessionId } = await p.bridge.spawnOrAttach({
        workspaceCwd: WS_A,
      });
      await p.bridge.preheat();
      await p.bridge.sendPrompt(
        sessionId,
        prompt(sessionId, 'start a job'),
        undefined,
        { promptId: 'user-1' },
      );
      // The turn left a background shell running.
      await reportActiveWork(p.managed, 1, [
        {
          sessionId,
          holds: [{ category: 'shell', id: 'background-shells' }],
          hasRunningBackgroundTasks: true,
        },
      ]);
      await expect(
        p.bridge.invokeWorkspaceCommand(method, params),
      ).rejects.toBeInstanceOf(WorkspaceChangePartiallyAppliedError);

      // A quarantine admits the report of work already under way, but no
      // model turn runs under the permissions the engine missed.
      await expect(
        p.managed.agentConnection.extMethod('_qwencode/start_turn', {
          sessionId,
          source: 'background_notification',
          turnId: 'notification-1',
          taskId: 'shell-1',
          kind: 'shell',
          sourceTurnId: 'user-1',
          startedAt: Date.now(),
        }),
      ).resolves.toEqual({ accepted: verdict === 'admits' });
    },
  );

  it.each([
    ['fences', 'tightens permissions', 'qwen/permissions/setRules', denyRule],
    [
      'does not fence',
      'does not',
      SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh,
      { cwd: WS_A, reason: 'content' },
    ],
  ] as const)(
    '%s a session restored after its engine missed a change that %s',
    async (verdict, _change, method, params) => {
      const loaded = deferred<Record<string, unknown>>();
      const p = paired(
        {},
        legacySavingRules(),
        engineChannel('managed', {
          loadSessionImpl: () => loaded.promise,
          extMethodImpl: (extMethod) => refuse(extMethod),
        }),
      );
      await p.bridge.preheat();
      const restore = p.bridge.loadSession({
        workspaceCwd: WS_A,
        sessionId: 'persisted',
      });
      await vi.waitFor(() =>
        expect(p.managed.agent.loadSessionCalls).toHaveLength(1),
      );
      await expect(
        p.bridge.invokeWorkspaceCommand(method, params),
      ).rejects.toBeInstanceOf(WorkspaceChangePartiallyAppliedError);

      // The restore lands after the change and reports a running job, so the
      // drain keeps the session.
      loaded.resolve({
        _meta: { ...receipt('managed')._meta, hasRunningBackgroundTasks: true },
      });
      await expect(restore).resolves.toMatchObject({ sessionId: 'persisted' });
      await expect(
        p.managed.agentConnection.extMethod('_qwencode/start_turn', {
          sessionId: 'persisted',
          source: 'background_notification',
          turnId: 'notification-1',
          taskId: 'shell-1',
          kind: 'shell',
          sourceTurnId: 'user-1',
          startedAt: Date.now(),
        }),
      ).resolves.toEqual({ accepted: verdict === 'does not fence' });
      await p.managed.agentConnection.extNotification('_qwencode/end_turn', {
        sessionId: 'persisted',
        reason: 'end_turn',
        source: 'background_notification',
        turnId: 'notification-1',
      });

      // A Goal turn the child starts there is cancelled only under the fence.
      await p.managed.agentConnection.extNotification('_qwencode/start_turn', {
        sessionId: 'persisted',
        source: 'goal',
      });
      if (verdict === 'fences') {
        await vi.waitFor(() =>
          expect(p.managed.agent.cancelCalls).toEqual([
            {
              sessionId: 'persisted',
              _meta: { [PROMPT_CANCEL_REASON_META_KEY]: 'interrupted' },
            },
          ]),
        );
      } else {
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(p.managed.agent.cancelCalls).toEqual([]);
      }
    },
  );

  it('propagates subscription logout to managed channels as a tightening change', async () => {
    const p = paired(
      {},
      engineChannel('legacy'),
      engineChannel('managed', {
        extMethodImpl: (method, params) =>
          method === SERVE_CONTROL_EXT_METHODS.workspaceChange
            ? { v: 1, revision: params['revision'], acknowledged: true }
            : {},
      }),
    );
    await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await p.bridge.preheat();
    await p.bridge.invokeWorkspaceCommand(
      SERVE_CONTROL_EXT_METHODS.workspaceModelProvidersReload,
      { cwd: WS_A, subscriptionSignedOut: true },
    );
    expect(p.managed.agent.extMethodCalls).toEqual(
      expect.arrayContaining([
        {
          method: SERVE_CONTROL_EXT_METHODS.workspaceChange,
          params: expect.objectContaining({
            kind: 'modelProviders',
            tightening: true,
            subscriptionSignedOut: true,
            cwd: WS_A,
          }),
        },
      ]),
    );
  });

  it('refuses a prompt the quarantine overtakes while its attachments resolve', async () => {
    const resolving = deferred<void>();
    const p = paired(
      {},
      legacySavingRules(),
      engineChannel('managed', { extMethodImpl: (method) => refuse(method) }),
    );
    const managed = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await p.bridge.preheat();
    const resolveContent = SessionAttachmentStore.prototype.resolveContent;
    const spy = vi
      .spyOn(SessionAttachmentStore.prototype, 'resolveContent')
      .mockImplementation(async function (
        this: SessionAttachmentStore,
        content,
        memo,
      ) {
        await resolving.promise;
        return resolveContent.call(this, content, memo);
      });
    const pending = p.bridge.sendPrompt(
      managed.sessionId,
      prompt(managed.sessionId, 'hi'),
    );
    await vi.waitFor(() => expect(spy).toHaveBeenCalled());

    await expect(
      p.bridge.invokeWorkspaceCommand('qwen/permissions/setRules', denyRule),
    ).rejects.toBeInstanceOf(WorkspaceChangePartiallyAppliedError);
    resolving.resolve();

    await expect(pending).rejects.toMatchObject({
      reason: 'workspace_change_unacknowledged',
    });
    expect(p.managed.agent.promptCalls).toEqual([]);
  });

  it('refuses every other way to start work on a quarantined session', async () => {
    const answer = deferred<Record<string, unknown>>();
    const p = paired(
      { sessionShellCommandEnabled: true },
      engineChannel('legacy'),
      engineChannel('managed', {
        extMethodImpl: (method) =>
          method === SERVE_CONTROL_EXT_METHODS.sessionBtw
            ? answer.promise
            : refuse(method),
      }),
    );
    const managed = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const { sessionId } = managed;
    const context = { clientId: managed.clientId };
    await p.bridge.preheat();
    // Answering a side question, so not settled and kept by the drain.
    const side = p.bridge.generateSessionBtw(
      sessionId,
      'first',
      undefined,
      context,
    );
    await expect(
      p.bridge.invokeWorkspaceCommand(
        SERVE_CONTROL_EXT_METHODS.workspaceModelProvidersReload,
        { cwd: WS_A },
      ),
    ).rejects.toBeInstanceOf(WorkspaceChangePartiallyAppliedError);

    const goal = { expectedGoalId: 'goal-1', expectedRevision: 1 };
    const starts: Array<[string, () => unknown]> = [
      ['prompt', () => p.bridge.sendPrompt(sessionId, prompt(sessionId, 'x'))],
      [
        'side question',
        () =>
          p.bridge.generateSessionBtw(sessionId, 'why?', undefined, context),
      ],
      ['recap', () => p.bridge.generateSessionRecap(sessionId, context)],
      ['continue', () => p.bridge.continueSession(sessionId, context)],
      [
        'generation',
        () =>
          p.bridge.generateSessionContent!(
            sessionId,
            'summarize',
            new AbortController().signal,
            context,
          ),
      ],
      [
        'streamed side question',
        () =>
          p.bridge.generateSessionBtwStream!(
            sessionId,
            'why?',
            new AbortController().signal,
            context,
          ),
      ],
      [
        'fork agent',
        () =>
          p.bridge.launchSessionForkAgent(sessionId, 'look around', context),
      ],
      [
        'shell command',
        () => p.bridge.executeShellCommand(sessionId, 'ls', undefined, context),
      ],
      [
        'mid-turn message',
        () => p.bridge.enqueueMidTurnMessage(sessionId, 'also this', context),
      ],
      [
        'Goal resume',
        () =>
          p.bridge.controlSessionGoal(
            sessionId,
            { action: 'resume', ...goal },
            context,
          ),
      ],
      [
        'workflow run',
        () =>
          p.bridge.controlSessionWorkflowTask(
            sessionId,
            'saved-flow',
            'run-saved',
            context,
          ),
      ],
    ];
    const refusals: Record<string, unknown> = {};
    for (const [name, start] of starts) {
      refusals[name] = await (async () => start())().then(
        () => 'started',
        (error: unknown) =>
          (error as { reason?: unknown }).reason ?? String(error),
      );
    }
    expect(refusals).toEqual(
      Object.fromEntries(
        starts.map(([name]) => [name, 'workspace_change_unacknowledged']),
      ),
    );

    // Stopping work still reaches the engine.
    await p.bridge.controlSessionGoal(
      sessionId,
      { action: 'pause', ...goal },
      context,
    );
    await p.bridge.controlSessionWorkflowTask(
      sessionId,
      'saved-flow',
      'pause',
      context,
    );
    const workMethods: string[] = [
      SERVE_CONTROL_EXT_METHODS.sessionBtw,
      SERVE_CONTROL_EXT_METHODS.sessionRecap,
      SERVE_CONTROL_EXT_METHODS.sessionContinue,
      SERVE_CONTROL_EXT_METHODS.sessionGenerationStart,
      SERVE_CONTROL_EXT_METHODS.sessionForkAgent,
      SERVE_CONTROL_EXT_METHODS.sessionGoalControl,
      SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction,
    ];
    expect(
      p.managed.agent.extMethodCalls
        .map((call) => call.method)
        .filter((method) => workMethods.includes(method)),
    ).toEqual([
      SERVE_CONTROL_EXT_METHODS.sessionBtw,
      SERVE_CONTROL_EXT_METHODS.sessionGoalControl,
      SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction,
    ]);
    expect(p.managed.agent.promptCalls).toEqual([]);
    answer.resolve({ sessionId, answer: 'done' });
    await expect(side).resolves.toMatchObject({ answer: 'done' });
  });

  it.each([false, true])(
    'lets a running turn settle when a change that keeps permissions is not acknowledged (user=%s)',
    async (includeUserSettings) => {
      const running = deferred<void>();
      const p = paired(
        {},
        engineChannel('legacy'),
        engineChannel('managed', {
          extMethodImpl: (method, params) =>
            method === SERVE_CONTROL_EXT_METHODS.workspaceChange
              ? {
                  v: 1,
                  revision: Number(params['revision']) + 1,
                  acknowledged: true,
                }
              : acknowledge(method, params),
          promptImpl: async () => {
            await running.promise;
            return { stopReason: 'end_turn' };
          },
        }),
      );
      const managed = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await p.bridge.preheat();
      const turn = p.bridge.sendPrompt(
        managed.sessionId,
        prompt(managed.sessionId, 'running'),
      );
      await vi.waitFor(() =>
        expect(p.managed.agent.promptCalls).toHaveLength(1),
      );

      // An answer carrying another revision is not an acknowledgement.
      await expect(
        p.bridge.invokeWorkspaceCommand(
          SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh,
          {
            cwd: WS_A,
            reason: includeUserSettings ? 'all' : 'content',
            ...(includeUserSettings ? { includeUserSettings } : {}),
          },
        ),
      ).rejects.toMatchObject({ kind: 'skills', revision: 1 });
      expect(p.managed.agent.extMethodCalls.at(-1)?.params).toMatchObject({
        kind: 'skills',
        tightening: false,
        reason: includeUserSettings ? 'all' : 'content',
        ...(includeUserSettings ? { includeUserSettings } : {}),
      });
      expect(promptRefusal(p.bridge, managed.sessionId, 'x')).toMatchObject({
        reason: 'workspace_change_unacknowledged',
      });
      expect(p.managed.agent.cancelCalls).toEqual([]);
      running.resolve();
      await expect(turn).resolves.toMatchObject({ stopReason: 'end_turn' });
    },
  );

  it.each([
    [true, 'cancels'],
    [false, 'keeps'],
  ])(
    'treats a Session Workflow gate of %s as a change that %s running turns',
    async (enabled) => {
      const running = deferred<void>();
      const p = paired(
        {},
        engineChannel('legacy'),
        engineChannel('managed', {
          extMethodImpl: (method) => refuse(method),
          promptImpl: async () => {
            await running.promise;
            return { stopReason: 'end_turn' };
          },
          cancelImpl: () => running.resolve(),
        }),
      );
      const managed = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await p.bridge.preheat();
      const turn = p.bridge.sendPrompt(
        managed.sessionId,
        prompt(managed.sessionId, 'running'),
      );
      await vi.waitFor(() =>
        expect(p.managed.agent.promptCalls).toHaveLength(1),
      );
      await expect(
        p.bridge.invokeWorkspaceCommand(
          SERVE_CONTROL_EXT_METHODS.workspaceSessionWorkflow,
          { enabled },
        ),
      ).rejects.toMatchObject({ kind: 'sessionWorkflow' });
      expect(
        p.managed.agent.extMethodCalls.find(
          (call) => call.method === SERVE_CONTROL_EXT_METHODS.workspaceChange,
        )?.params,
      ).toMatchObject({
        kind: 'sessionWorkflow',
        tightening: enabled,
        enabled,
      });
      expect(p.managed.agent.cancelCalls).toHaveLength(enabled ? 1 : 0);
      running.resolve();
      await turn;
    },
  );

  it('ends the quarantine early when every missing change is acknowledged late', async () => {
    const answers: Array<(value: Record<string, unknown>) => void> = [];
    const running = deferred<void>();
    const quarantine = recordQuarantineEvents();
    const p = paired(
      { telemetry: quarantine.telemetry },
      engineChannel('legacy'),
      engineChannel('managed', {
        extMethodImpl: (method) =>
          method === SERVE_CONTROL_EXT_METHODS.workspaceChange
            ? new Promise<Record<string, unknown>>((resolve) =>
                answers.push(resolve),
              )
            : method === SERVE_CONTROL_EXT_METHODS.sessionClose
              ? { closed: true }
              : {},
        promptImpl: async () => {
          await running.promise;
          return { stopReason: 'end_turn' };
        },
      }),
    );
    const managed = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await p.bridge.preheat();
    // A running turn keeps the channel from draining meanwhile.
    const turn = p.bridge.sendPrompt(
      managed.sessionId,
      prompt(managed.sessionId, 'running'),
    );
    await vi.waitFor(() => expect(p.managed.agent.promptCalls).toHaveLength(1));
    for (const reason of ['content', 'settings']) {
      await expect(
        p.bridge.invokeWorkspaceCommand(
          SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh,
          { cwd: WS_A, reason },
          { timeoutMs: 20 },
        ),
      ).rejects.toBeInstanceOf(WorkspaceChangePartiallyAppliedError);
    }
    expect(answers).toHaveLength(2);

    // Revision 1 alone still leaves revision 2 missing.
    answers[0]({ v: 1, revision: 1, acknowledged: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toMatchObject({ reason: 'workspace_change_unacknowledged' });

    // An answer for another revision does not count.
    answers[1]({ v: 1, revision: 1, acknowledged: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(quarantine.named('cleared')).toEqual([]);
    expect(promptRefusal(p.bridge, managed.sessionId, 'x')).toMatchObject({
      reason: 'workspace_change_unacknowledged',
    });
    running.resolve();
    await turn;
  });

  it('clears the quarantine when the only missing change is acknowledged late', async () => {
    let answer!: (value: Record<string, unknown>) => void;
    const running = deferred<void>();
    const quarantine = recordQuarantineEvents();
    const p = paired(
      { telemetry: quarantine.telemetry },
      engineChannel('legacy'),
      engineChannel('managed', {
        extMethodImpl: (method) =>
          method === SERVE_CONTROL_EXT_METHODS.workspaceChange
            ? new Promise<Record<string, unknown>>((resolve) => {
                answer = resolve;
              })
            : method === SERVE_CONTROL_EXT_METHODS.sessionClose
              ? { closed: true }
              : {},
        promptImpl: async () => {
          await running.promise;
          return { stopReason: 'end_turn' };
        },
      }),
    );
    const managed = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await p.bridge.preheat();
    const turn = p.bridge.sendPrompt(
      managed.sessionId,
      prompt(managed.sessionId, 'running'),
    );
    await vi.waitFor(() => expect(p.managed.agent.promptCalls).toHaveLength(1));
    await expect(
      p.bridge.invokeWorkspaceCommand(
        SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh,
        { cwd: WS_A, reason: 'content' },
        { timeoutMs: 20 },
      ),
    ).rejects.toBeInstanceOf(WorkspaceChangePartiallyAppliedError);
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toMatchObject({ reason: 'workspace_change_unacknowledged' });

    answer({ v: 1, revision: 1, acknowledged: true });
    await vi.waitFor(() =>
      expect(quarantine.named('cleared')).toEqual([
        expect.objectContaining({
          'qwen-code.daemon.acp_channel.quarantine_reason':
            'workspace_change_unacknowledged',
        }),
      ]),
    );
    running.resolve();
    await expect(turn).resolves.toMatchObject({ stopReason: 'end_turn' });
    await expect(
      p.bridge.sendPrompt(managed.sessionId, prompt(managed.sessionId, 'next')),
    ).resolves.toMatchObject({ stopReason: 'end_turn' });
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).resolves.toMatchObject({ sessionId: 'managed-2' });
    expect(p.managedFactory).toHaveBeenCalledTimes(1);
  });

  it('lifts the permission fence when the quarantine ends early', async () => {
    const side = deferred<Record<string, unknown>>();
    let answer!: (value: Record<string, unknown>) => void;
    const quarantine = recordQuarantineEvents();
    const p = paired(
      { telemetry: quarantine.telemetry },
      legacySavingRules(),
      engineChannel('managed', {
        extMethodImpl: (method) =>
          method === SERVE_CONTROL_EXT_METHODS.workspaceChange
            ? new Promise<Record<string, unknown>>((resolve) => {
                answer = resolve;
              })
            : method === SERVE_CONTROL_EXT_METHODS.sessionBtw
              ? side.promise
              : method === SERVE_CONTROL_EXT_METHODS.sessionClose
                ? { closed: true }
                : {},
      }),
    );
    const managed = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await p.bridge.preheat();
    // Answering a side question, so not settled and kept by the drain.
    const question = p.bridge.generateSessionBtw(managed.sessionId, 'first');
    await expect(
      p.bridge.invokeWorkspaceCommand('qwen/permissions/setRules', denyRule, {
        timeoutMs: 20,
      }),
    ).rejects.toBeInstanceOf(WorkspaceChangePartiallyAppliedError);
    answer({ v: 1, revision: 1, acknowledged: true });
    await vi.waitFor(() => expect(quarantine.named('cleared')).toHaveLength(1));
    // A session created on the channel afterwards is not fenced either.
    const fresh = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });

    for (const sessionId of [managed.sessionId, fresh.sessionId]) {
      await p.managed.agentConnection.extNotification('_qwencode/start_turn', {
        sessionId,
        source: 'goal',
      });
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(p.managed.agent.cancelCalls).toEqual([]);
    side.resolve({ sessionId: managed.sessionId, answer: 'done' });
    await question;
  });

  it('never ends a quarantine that began for another cause', async () => {
    vi.useFakeTimers();
    const abandoned = deferred<NewSessionResponse>();
    const running = deferred<void>();
    let answer!: (value: Record<string, unknown>) => void;
    const quarantine = recordQuarantineEvents();
    const p = paired(
      { initializeTimeoutMs: 30, telemetry: quarantine.telemetry },
      engineChannel('legacy'),
      engineChannel('managed', {
        newSessionImpl: (_request, agent) =>
          agent.newSessionCalls.length === 2
            ? abandoned.promise
            : {
                sessionId: `managed-${agent.newSessionCalls.length}`,
                ...receipt('managed'),
              },
        promptImpl: async () => {
          await running.promise;
          return { stopReason: 'end_turn' };
        },
        extMethodImpl: (method) =>
          method === SERVE_CONTROL_EXT_METHODS.workspaceChange
            ? new Promise<Record<string, unknown>>((resolve) => {
                answer = resolve;
              })
            : method === SERVE_CONTROL_EXT_METHODS.sessionClose
              ? { closed: true }
              : {},
      }),
    );
    const busy = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const turn = p.bridge.sendPrompt(
      busy.sessionId,
      prompt(busy.sessionId, 'running'),
    );
    await vi.advanceTimersByTimeAsync(0);
    await abandonCreationPastGrace(p.bridge, 30);
    // The late creation settles, so only the episode still holds the channel.
    abandoned.resolve({ sessionId: 'managed-late', ...receipt('managed') });
    await flushWithoutTime();

    const change = p.bridge
      .invokeWorkspaceCommand(
        SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh,
        { cwd: WS_A, reason: 'content' },
        { timeoutMs: 20 },
      )
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(20);
    expect(await change).toBeInstanceOf(WorkspaceChangePartiallyAppliedError);
    answer({ v: 1, revision: 1, acknowledged: true });
    await flushWithoutTime();

    expect(quarantine.named('cleared')).toEqual([]);
    expect(promptRefusal(p.bridge, busy.sessionId, 'x')).toMatchObject({
      reason: 'new_session_settlement_overdue',
    });
    running.resolve();
    await turn;
  });

  it('lifts the permission fence when another cause keeps the quarantine', async () => {
    let answer!: (value: Record<string, unknown>) => void;
    const quarantine = recordQuarantineEvents();
    const p = paired(
      { telemetry: quarantine.telemetry },
      legacySavingRules(),
      engineChannel('managed', {
        initializeImpl: () => activeWorkInitialize(),
        newSessionImpl: (_request, agent) => ({
          sessionId:
            agent.newSessionCalls.length === 2
              ? ''
              : `managed-${agent.newSessionCalls.length}`,
          ...receipt('managed'),
        }),
        extMethodImpl: (method) =>
          method === SERVE_CONTROL_EXT_METHODS.workspaceChange
            ? new Promise<Record<string, unknown>>((resolve) => {
                answer = resolve;
              })
            : method === SERVE_CONTROL_EXT_METHODS.sessionClose
              ? { closed: true }
              : {},
      }),
    );
    const { sessionId } = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await p.bridge.preheat();
    // A running background shell keeps the session from settling.
    await reportActiveWork(p.managed, 1, [
      {
        sessionId,
        holds: [{ category: 'shell', id: 'background-shells' }],
        hasRunningBackgroundTasks: true,
      },
    ]);
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toThrow('invalid');
    await expect(
      p.bridge.invokeWorkspaceCommand('qwen/permissions/setRules', denyRule, {
        timeoutMs: 20,
      }),
    ).rejects.toBeInstanceOf(WorkspaceChangePartiallyAppliedError);
    const report = (turnId: string) =>
      p.managed.agentConnection.extMethod('_qwencode/start_turn', {
        sessionId,
        source: 'background_notification',
        turnId,
        taskId: 'shell-1',
        kind: 'shell',
        startedAt: Date.now(),
      });
    await expect(report('notification-1')).resolves.toEqual({
      accepted: false,
    });

    // The engine applies the rule late: its report may settle, while the
    // failed cleanup still holds the channel.
    answer({ v: 1, revision: 1, acknowledged: true });
    await settleRealTime();
    await expect(report('notification-2')).resolves.toEqual({
      accepted: true,
    });
    expect(quarantine.named('cleared')).toEqual([]);
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toMatchObject({ reason: 'new_session_cleanup_failed' });
    expect(promptRefusal(p.bridge, sessionId, 'more')).toMatchObject({
      reason: 'new_session_cleanup_failed',
    });
  });

  it('never ends the quarantine of a channel that is already terminating', async () => {
    const running = deferred<void>();
    const exiting = deferred<void>();
    let answer!: (value: Record<string, unknown>) => void;
    const quarantine = recordQuarantineEvents();
    const managed = engineChannel('managed', {
      promptImpl: async () => {
        await running.promise;
        return { stopReason: 'end_turn' };
      },
      extMethodImpl: (method) =>
        method === SERVE_CONTROL_EXT_METHODS.workspaceChange
          ? new Promise<Record<string, unknown>>((resolve) => {
              answer = resolve;
            })
          : method === SERVE_CONTROL_EXT_METHODS.sessionClose
            ? { closed: true }
            : {},
    });
    const kill = managed.channel.kill;
    managed.channel.kill = async () => {
      await exiting.promise;
      await kill();
    };
    const p = paired(
      { quarantineDrainTimeoutMs: 50, telemetry: quarantine.telemetry },
      engineChannel('legacy'),
      managed,
    );
    const busy = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const turn = p.bridge
      .sendPrompt(busy.sessionId, prompt(busy.sessionId, 'running'))
      .catch(() => undefined);
    await vi.waitFor(() => expect(managed.agent.promptCalls).toHaveLength(1));
    try {
      await expect(
        p.bridge.invokeWorkspaceCommand(
          SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh,
          { cwd: WS_A, reason: 'content' },
          { timeoutMs: 20 },
        ),
      ).rejects.toBeInstanceOf(WorkspaceChangePartiallyAppliedError);
      // The deadline starts termination; the child is slow to exit.
      await vi.waitFor(() =>
        expect(quarantine.named('deadline')).toHaveLength(1),
      );
      answer({ v: 1, revision: 1, acknowledged: true });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(quarantine.named('cleared')).toEqual([]);
    } finally {
      exiting.resolve();
      running.resolve();
      await turn;
    }
  });

  it('reloads Generated UI on Legacy without interrupting a paired Managed turn', async () => {
    const running = deferred<void>();
    const legacy = engineChannel('legacy', {
      extMethodImpl: (method) =>
        method === SERVE_CONTROL_EXT_METHODS.workspaceReload
          ? { restartRequired: false }
          : {},
    });
    const managed = engineChannel('managed', {
      promptImpl: async () => {
        await running.promise;
        return { stopReason: 'end_turn' };
      },
      extMethodImpl: acknowledge,
    });
    const p = paired({}, legacy, managed);
    const session = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await p.bridge.preheat();
    const turn = p.bridge.sendPrompt(
      session.sessionId,
      prompt(session.sessionId, 'running'),
    );
    try {
      await vi.waitFor(() => expect(managed.agent.promptCalls).toHaveLength(1));
      await expect(
        p.bridge.invokeWorkspaceCommand(
          SERVE_CONTROL_EXT_METHODS.workspaceReload,
          { cwd: WS_A, generatedUiOnly: true },
        ),
      ).resolves.toEqual({ restartRequired: false });
      expect(changes(managed)).toEqual([]);
    } finally {
      running.resolve();
      await turn;
    }
  });

  it.each(['fastModelOnly', 'visionModelOnly'])(
    'forwards a %s reload to the paired runtime without a settings fence',
    async (flag) => {
      const legacy = engineChannel('legacy');
      const managed = engineChannel('managed', { extMethodImpl: acknowledge });
      const p = paired({}, legacy, managed);
      await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await p.bridge.preheat();

      await expect(
        p.bridge.invokeWorkspaceCommand(
          SERVE_CONTROL_EXT_METHODS.workspaceReload,
          { cwd: WS_A, [flag]: true },
        ),
      ).resolves.toEqual({});
      expect(legacy.agent.extMethodCalls).toContainEqual({
        method: SERVE_CONTROL_EXT_METHODS.workspaceReload,
        params: { cwd: WS_A, [flag]: true },
      });
      expect(managed.agent.extMethodCalls).toContainEqual({
        method: SERVE_CONTROL_EXT_METHODS.workspaceChange,
        params: expect.objectContaining({
          kind: 'settings',
          tightening: false,
          [flag]: true,
        }),
      });
    },
  );

  it.each(['legacy timeout', 'managed timeout', 'managed rejection'])(
    'reports a Fast Model %s without closing or fencing either engine',
    async (failure) => {
      const stalled = deferred<void>();
      const quarantine = recordQuarantineEvents();
      const legacy = engineChannel('legacy', {
        extMethodImpl: async (method) => {
          if (
            method === SERVE_CONTROL_EXT_METHODS.workspaceReload &&
            failure === 'legacy timeout'
          ) {
            await stalled.promise;
          }
          return {};
        },
      });
      const managed = engineChannel('managed', {
        extMethodImpl: async (method, params) => {
          if (method === SERVE_CONTROL_EXT_METHODS.workspaceChange) {
            if (failure === 'managed rejection')
              throw new Error('reload failed');
            if (failure === 'managed timeout') await stalled.promise;
          }
          return acknowledge(method, params);
        },
      });
      const p = paired({ telemetry: quarantine.telemetry }, legacy, managed);
      const managedSession = await p.bridge.spawnOrAttach({
        workspaceCwd: WS_A,
      });
      p.choose('legacy');
      const legacySession = await p.bridge.spawnOrAttach({
        workspaceCwd: WS_A,
      });
      try {
        await expect(
          p.bridge.invokeWorkspaceCommand(
            SERVE_CONTROL_EXT_METHODS.workspaceReload,
            { cwd: WS_A, fastModelOnly: true },
            { timeoutMs: 30 },
          ),
        ).rejects.toBeInstanceOf(
          failure === 'legacy timeout'
            ? BridgeTimeoutError
            : WorkspaceChangePartiallyAppliedError,
        );
        expect(quarantine.named('started')).toEqual([]);
        expect(legacy.killed).toBe(false);
        expect(managed.killed).toBe(false);
        await p.bridge.sendPrompt(
          legacySession.sessionId,
          prompt(legacySession.sessionId, 'legacy still usable'),
        );
        await p.bridge.sendPrompt(
          managedSession.sessionId,
          prompt(managedSession.sessionId, 'managed still usable'),
        );
      } finally {
        stalled.resolve();
      }
    },
  );

  it('never sends the change to a Legacy channel that replaced workspace control', async () => {
    const hung = deferred<void>();
    const exiting = deferred<void>();
    const p = restartable(
      {},
      {
        legacy: {
          extMethodImpl: async (method) => {
            if (method === SERVE_CONTROL_EXT_METHODS.workspaceReload) {
              await hung.promise;
            }
            return {};
          },
        },
        managed: { extMethodImpl: acknowledge },
      },
    );
    await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await p.bridge.preheat();
    const first = p.channels.legacy[0];
    const kill = first.channel.kill;
    first.channel.kill = async () => {
      await exiting.promise;
      await kill();
    };
    try {
      const reload = p.bridge
        .invokeWorkspaceCommand(
          SERVE_CONTROL_EXT_METHODS.workspaceReload,
          { cwd: WS_A },
          { timeoutMs: 20 },
        )
        .catch((error: unknown) => error);
      // The timed-out Legacy child is exiting; a replacement starts meanwhile.
      await vi.waitFor(() =>
        expect(p.bridge.isWorkspaceControlLive?.()).toBe(false),
      );
      await p.bridge.preheat();
      exiting.resolve();

      // Managed acknowledged, so the Legacy timeout comes back unchanged.
      expect(await reload).toBeInstanceOf(BridgeTimeoutError);
      expect(p.channels.legacy).toHaveLength(2);
      expect(changes(p.channels.legacy[1])).toEqual([]);
      expect(changes(p.channels.managed[0])).toEqual(['settings']);
      p.choose('legacy');
      await expect(
        p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).resolves.toBeDefined();
    } finally {
      hung.resolve();
      exiting.resolve();
    }
  });

  it('counts an engine that exits during delivery as settled', async () => {
    const p: ReturnType<typeof restartable> = restartable(
      {},
      {
        managed: {
          extMethodImpl: async (method) => {
            if (method === SERVE_CONTROL_EXT_METHODS.workspaceChange) {
              p.channels.managed[0].crash();
              return new Promise<Record<string, unknown>>(() => {});
            }
            return method === SERVE_CONTROL_EXT_METHODS.sessionClose
              ? { closed: true }
              : {};
          },
        },
      },
    );
    await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await p.bridge.preheat();
    await expect(
      p.bridge.invokeWorkspaceCommand(
        SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh,
        { cwd: WS_A, reason: 'content' },
      ),
    ).resolves.toEqual({});
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).resolves.toBeDefined();
    expect(p.channels.managed).toHaveLength(2);
  });

  it('retires an unacknowledged channel once its sessions settle', async () => {
    const p = restartable(
      {},
      { managed: { extMethodImpl: (method) => refuse(method) } },
    );
    const managed = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await p.bridge.preheat();
    await expect(
      p.bridge.invokeWorkspaceCommand(
        SERVE_CONTROL_EXT_METHODS.workspaceModelProvidersReload,
        { cwd: WS_A },
      ),
    ).rejects.toBeInstanceOf(WorkspaceChangePartiallyAppliedError);
    await vi.waitFor(() => expect(p.channels.managed[0].killed).toBe(true));
    expect(() => p.bridge.getSessionSummary(managed.sessionId)).toThrow(
      SessionNotFoundError,
    );
    await vi.waitFor(() =>
      expect(
        p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).resolves.toBeDefined(),
    );
    expect(p.channels.managed).toHaveLength(2);
  });

  it('sends a change already on disk to other engines when workspace control is not live', async () => {
    const p = paired(
      {},
      engineChannel('legacy'),
      engineChannel('managed', { extMethodImpl: acknowledge }),
    );
    const { sessionId } = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const guard = p.bridge.captureSessionApprovalModeGuard(sessionId);
    await expect(
      p.bridge.invokeWorkspaceCommand(
        SERVE_CONTROL_EXT_METHODS.workspaceReload,
        {
          cwd: WS_A,
        },
      ),
    ).rejects.toBeInstanceOf(SessionNotFoundError);
    expect(guard).toThrow(
      'The session approval mode changed during delegation',
    );
    expect(() =>
      p.bridge.captureSessionApprovalModeGuard(sessionId),
    ).not.toThrow();
    await expect(
      p.bridge.invokeWorkspaceCommand('qwen/permissions/setRules', denyRule),
    ).rejects.toBeInstanceOf(SessionNotFoundError);
    expect(changes(p.managed)).toEqual(['settings']);
    expect(p.legacyFactory).not.toHaveBeenCalled();
  });

  it('leaves every engine alone when a workspace stop is in progress', async () => {
    const closing = deferred<void>();
    const p = restartable(
      {},
      {
        managed: {
          extMethodImpl: async (method) => {
            if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
              await closing.promise;
            }
            return refuse(method);
          },
        },
      },
    );
    await p.bridge.preheat();
    await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const managed = p.channels.managed[0];
    const stop = p.bridge.stopWorkspaceRuntime!(stopConfirmation(p.bridge));
    await vi.waitFor(() =>
      expect(managed.agent.extMethodCalls.at(-1)?.method).toBe(
        SERVE_CONTROL_EXT_METHODS.sessionClose,
      ),
    );
    try {
      await expect(
        p.bridge.invokeWorkspaceCommand('qwen/permissions/setRules', denyRule),
      ).rejects.toBeInstanceOf(WorkspaceDrainingError);
      expect(changes(managed)).toEqual([]);
      expect(managed.agent.cancelCalls).toEqual([]);
    } finally {
      closing.resolve();
      await stop;
    }
  });
});
