/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  MODEL_SWITCH_GUARD_META_KEY,
  SESSION_MODEL_PERSIST_DEFAULT_META_KEY,
} from './bridgeTypes.js';
import { makeBridge, makeChannel, WS_A } from './internal/testUtils.js';
import { deferred } from './internal/bridge-test-helpers.js';
import { SessionAttachmentStore } from './session/sessionAttachments.js';
import { admitGoalStart, waitForAdmissionFence } from './admission-fence.js';
import { PromptDeadlineExceededError } from './bridgeErrors.js';
import {
  ModelTurnBoundary,
  type ModelTurnBoundaryOwner,
  waitForBackgroundModelBoundary,
} from './session/model-turn-boundary.js';
import {
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
} from './status.js';

interface RecordedSetModelCall {
  sessionId: string;
  modelId: string;
  _meta?: Record<string, unknown> | null;
}
function statusPayload(params: Record<string, unknown>) {
  return {
    v: 1,
    sessionId: params['sessionId'],
    workspaceCwd: WS_A,
    state: {},
  };
}
function guardedStatusPayload(
  params: Record<string, unknown>,
  currentModelId = 'model-a',
  modelIds: string[] = ['model-a', 'model-b'],
) {
  return {
    v: 1,
    sessionId: params['sessionId'],
    workspaceCwd: WS_A,
    state: {
      models: {
        currentModelId,
        availableModels: modelIds.map((modelId) => ({
          modelId,
          _meta: { authType: 'openai', baseModelId: modelId },
        })),
      },
    },
  };
}
function boundaryMeta(extra: Record<string, unknown> = {}) {
  return {
    modelAtTurnBoundary: true,
    [SESSION_MODEL_PERSIST_DEFAULT_META_KEY]: false,
    ...extra,
  };
}
function gate() {
  const { promise, resolve } = deferred<void>();
  return { promise, release: () => resolve(undefined) };
}

describe('bridge session/set_model turn-boundary races', () => {
  it.each(['legacy', 'guarded'] as const)(
    'clears a pending intent when a %s switch is requested behind a busy model FIFO',
    async (kind) => {
      const { promise: turn, release: finishTurn } = gate();
      const { promise: firstGate, release: releaseFirst } = gate();
      const order: string[] = [];
      let modelCalls = 0;
      const handle = makeChannel({
        promptImpl: async () => {
          order.push('prompt');
          await turn;
          return { stopReason: 'end_turn' };
        },
        extMethodImpl: async (_method, params) =>
          kind === 'guarded'
            ? guardedStatusPayload(params)
            : statusPayload(params),
      });
      Object.assign(handle.agent, {
        unstable_setSessionModel: async (req: RecordedSetModelCall) => {
          order.push(req.modelId);
          modelCalls++;
          if (modelCalls === 1) await firstGate;
          return {};
        },
      });
      const bridge = makeBridge({ channelFactory: async () => handle.channel });
      try {
        const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
        let token: string | undefined;
        if (kind === 'guarded') {
          const status = await bridge.getSessionContextStatus(
            session.sessionId,
          );
          token = (status as { modelSwitchGuard?: { token?: string } })
            .modelSwitchGuard?.token;
          expect(token).toBeTruthy();
        }
        const occupying = bridge.setSessionModel(session.sessionId, {
          sessionId: session.sessionId,
          modelId: 'first',
        });
        await vi.waitFor(() => expect(order).toEqual(['first']));
        const prompt = bridge.sendPrompt(session.sessionId, {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'test' }],
        });
        await vi.waitFor(() => expect(order).toEqual(['first', 'prompt']));
        await bridge.setSessionModel(session.sessionId, {
          sessionId: session.sessionId,
          modelId: kind === 'guarded' ? 'model-b' : 'queued-at-boundary',
          _meta: boundaryMeta(),
        });
        const next = bridge.setSessionModel(session.sessionId, {
          sessionId: session.sessionId,
          modelId: kind === 'guarded' ? 'model-a' : 'legacy',
          ...(kind === 'guarded'
            ? {
                _meta: {
                  [SESSION_MODEL_PERSIST_DEFAULT_META_KEY]: false,
                  [MODEL_SWITCH_GUARD_META_KEY]: token,
                },
              }
            : {}),
        });
        finishTurn();
        await prompt;
        await new Promise((resolve) => setTimeout(resolve, 10));
        releaseFirst();
        await occupying;
        await next;
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(order).toEqual([
          'first',
          'prompt',
          kind === 'guarded' ? 'model-a' : 'legacy',
        ]);
      } finally {
        releaseFirst();
        finishTurn();
        await bridge.shutdown();
      }
    },
  );

  it('applies malformed cancel values and modelAtTurnBoundary:false immediately', async () => {
    const { promise: turn, release: finish } = gate();
    const setModelCalls: string[] = [];
    const handle = makeChannel({
      promptImpl: async () => {
        await turn;
        return { stopReason: 'end_turn' };
      },
      extMethodImpl: async (_method, params) => statusPayload(params),
    });
    Object.assign(handle.agent, {
      unstable_setSessionModel: async (req: RecordedSetModelCall) => {
        setModelCalls.push(req.modelId);
        return {};
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const prompt = bridge.sendPrompt(session.sessionId, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'test' }],
      });
      await vi.waitFor(() => expect(handle.agent.promptCalls).toHaveLength(1));
      for (const invalid of [null, '', false, 0]) {
        setModelCalls.length = 0;
        await bridge.setSessionModel(session.sessionId, {
          sessionId: session.sessionId,
          modelId: 'beta',
          _meta: { cancelPendingModel: invalid },
        });
        expect(setModelCalls).toEqual(['beta']);
      }
      setModelCalls.length = 0;
      await bridge.setSessionModel(session.sessionId, {
        sessionId: session.sessionId,
        modelId: 'beta',
        _meta: { modelAtTurnBoundary: false },
      });
      expect(setModelCalls).toEqual(['beta']);
      const status = await bridge.getSessionContextStatus(session.sessionId);
      expect(status.state['modelBoundary']).toMatchObject({ revision: 0 });
      expect(status.state['modelBoundary']).not.toHaveProperty('id');
      finish();
      await prompt;
    } finally {
      finish();
      await bridge.shutdown();
    }
  });

  it.each(['deadline', 'closing', 'cancel'] as const)(
    'blocks a queued prompt when %s interrupts the applying switch',
    async (mode) => {
      const { promise: firstTurn, release: finishFirst } = gate();
      const { promise: applyGate, release: releaseApply } = gate();
      let releaseClose!: () => void;
      const closeGate = new Promise<Record<string, unknown>>((resolve) => {
        releaseClose = () => resolve({ closed: true });
      });
      const setModelCalls: string[] = [];
      const handle = makeChannel({
        promptImpl: async () => {
          await firstTurn;
          return { stopReason: 'end_turn' };
        },
        extMethodImpl: async (method, params) => {
          if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
            return closeGate;
          }
          return statusPayload(params);
        },
      });
      Object.assign(handle.agent, {
        unstable_setSessionModel: async (req: RecordedSetModelCall) => {
          setModelCalls.push(req.modelId);
          await applyGate;
          return {};
        },
      });
      const bridge = makeBridge({ channelFactory: async () => handle.channel });
      const abort = new AbortController();
      const started: string[] = [];
      let consumer: Promise<unknown> | undefined;
      try {
        const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
        if (mode === 'cancel') {
          consumer = (async () => {
            for await (const event of bridge.subscribeEvents(
              session.sessionId,
              {
                signal: abort.signal,
                lastEventId: 0,
              },
            )) {
              const typed = event as {
                type?: string;
                data?: Record<string, unknown>;
              };
              if (typed.type === 'pending_prompt_started') {
                started.push(String(typed.data?.['promptId']));
              }
            }
          })().catch(() => undefined);
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        const first = bridge.sendPrompt(
          session.sessionId,
          {
            sessionId: session.sessionId,
            prompt: [{ type: 'text', text: 'first' }],
          },
          undefined,
          { promptId: 'first' },
        );
        await vi.waitFor(() =>
          expect(handle.agent.promptCalls).toHaveLength(1),
        );
        await bridge.setSessionModel(session.sessionId, {
          sessionId: session.sessionId,
          modelId: 'beta',
          _meta: boundaryMeta(),
        });
        const second = bridge.sendPrompt(
          session.sessionId,
          {
            sessionId: session.sessionId,
            prompt: [{ type: 'text', text: 'second' }],
          },
          undefined,
          mode === 'deadline'
            ? { promptId: 'second', deadlineMs: 200 }
            : { promptId: 'second' },
        );
        finishFirst();
        await first;
        await vi.waitFor(() => expect(setModelCalls).toEqual(['beta']));
        if (mode === 'deadline') {
          await expect(second).rejects.toBeInstanceOf(
            PromptDeadlineExceededError,
          );
          releaseApply();
        } else if (mode === 'cancel') {
          await vi.waitFor(() => expect(started).toContain('second'));
          await expect(
            bridge.removePendingPrompt(session.sessionId, 'second'),
          ).toEqual({ removed: true });
          releaseApply();
          await expect(second).rejects.toMatchObject({ name: 'AbortError' });
        } else {
          const closing = bridge.closeSession(session.sessionId);
          await vi.waitFor(() =>
            expect(handle.agent.extMethodCalls).toContainEqual(
              expect.objectContaining({
                method: SERVE_CONTROL_EXT_METHODS.sessionClose,
              }),
            ),
          );
          releaseApply();
          await expect(second).rejects.toMatchObject({
            name: 'SessionNotFoundError',
          });
          releaseClose();
          await closing;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(handle.agent.promptCalls).toHaveLength(1);
      } finally {
        releaseClose();
        releaseApply();
        finishFirst();
        abort.abort();
        await consumer;
        await bridge.shutdown();
      }
    },
  );

  it('clears a held intent when a guarded switch fails with a non-refusal error', async () => {
    const { promise: turn, release: finishTurn } = gate();
    const { promise: firstGate, release: releaseFirst } = gate();
    let failContext = false;
    const order: string[] = [];
    let modelCalls = 0;
    const handle = makeChannel({
      promptImpl: async () => {
        order.push('prompt');
        await turn;
        return { stopReason: 'end_turn' };
      },
      extMethodImpl: async (method, params) => {
        if (method === SERVE_STATUS_EXT_METHODS.sessionContext && failContext) {
          throw new Error('context down');
        }
        return guardedStatusPayload(params);
      },
    });
    Object.assign(handle.agent, {
      unstable_setSessionModel: async (req: RecordedSetModelCall) => {
        order.push(req.modelId);
        modelCalls++;
        if (modelCalls === 1) await firstGate;
        return {};
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const status = await bridge.getSessionContextStatus(session.sessionId);
      const guard = (status as { modelSwitchGuard?: { token?: string } })
        .modelSwitchGuard;
      const occupying = bridge.setSessionModel(session.sessionId, {
        sessionId: session.sessionId,
        modelId: 'first',
      });
      await vi.waitFor(() => expect(order).toEqual(['first']));
      const prompt = bridge.sendPrompt(session.sessionId, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'test' }],
      });
      await vi.waitFor(() => expect(order).toEqual(['first', 'prompt']));
      await bridge.setSessionModel(session.sessionId, {
        sessionId: session.sessionId,
        modelId: 'model-b',
        _meta: boundaryMeta(),
      });
      const guarded = bridge.setSessionModel(session.sessionId, {
        sessionId: session.sessionId,
        modelId: 'model-a',
        _meta: {
          [SESSION_MODEL_PERSIST_DEFAULT_META_KEY]: false,
          [MODEL_SWITCH_GUARD_META_KEY]: guard?.token,
        },
      });
      void guarded.catch(() => {});
      finishTurn();
      await prompt;
      failContext = true;
      await new Promise((resolve) => setTimeout(resolve, 10));
      releaseFirst();
      await occupying;
      await expect(guarded).rejects.toThrow();
      failContext = false;
      await vi.waitFor(() => expect(order).toEqual(['first', 'prompt']));
      const after = await bridge.getSessionContextStatus(session.sessionId);
      expect(after.state['modelBoundary']).not.toHaveProperty('id');
    } finally {
      releaseFirst();
      finishTurn();
      await bridge.shutdown();
    }
  });

  it.each(['fails', 'times out', 'detaches after applying'] as const)(
    'handles a config-driven model change that %s',
    async (mode) => {
      const { promise: turn, release: finishTurn } = gate();
      const { promise: configGate, release: releaseConfig } = gate();
      const configStarted = deferred<void>();
      const order: string[] = [];
      const handle = makeChannel({
        promptImpl: async () => {
          await turn;
          return { stopReason: 'end_turn' };
        },
        extMethodImpl: async (_method, params) => statusPayload(params),
      });
      vi.spyOn(handle.agent, 'setSessionConfigOption').mockImplementation(
        mode === 'fails'
          ? () => Promise.reject(new Error('config denied'))
          : mode === 'times out'
            ? () => new Promise(() => {})
            : async () => {
                configStarted.resolve(undefined);
                await configGate;
                return { configOptions: [] } as never;
              },
      );
      Object.assign(handle.agent, {
        unstable_setSessionModel: async (req: RecordedSetModelCall) => {
          order.push(req.modelId);
          return {};
        },
      });
      const bridge = makeBridge({
        channelFactory: async () => handle.channel,
        ...(mode === 'times out' ? { initializeTimeoutMs: 60 } : {}),
      });
      try {
        const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
        const attacher = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
        const prompt = bridge.sendPrompt(session.sessionId, {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'test' }],
        });
        await vi.waitFor(() =>
          expect(handle.agent.promptCalls).toHaveLength(1),
        );
        await bridge.setSessionModel(session.sessionId, {
          sessionId: session.sessionId,
          modelId: 'beta',
          _meta: boundaryMeta(),
        });
        const before = await bridge.getSessionContextStatus(session.sessionId);
        const pendingBefore = before.state['modelBoundary'] as {
          id?: string;
          modelId?: string;
        };
        expect(pendingBefore.modelId).toBe('beta');
        const config = bridge.setSessionConfigOption(
          session.sessionId,
          {
            sessionId: session.sessionId,
            configId: 'model',
            value: 'model-a',
          } as never,
          {
            clientId:
              mode === 'detaches after applying'
                ? attacher.clientId
                : session.clientId,
          },
        );
        if (mode === 'detaches after applying') {
          await configStarted.promise;
          await bridge.detachClient(session.sessionId, attacher.clientId);
          releaseConfig();
          await expect(config).rejects.toThrow();
          const after = await bridge.getSessionContextStatus(session.sessionId);
          expect(after.state['modelBoundary']).not.toHaveProperty('id');
        } else if (mode === 'fails') {
          await expect(config).rejects.toThrow();
          const after = await bridge.getSessionContextStatus(session.sessionId);
          expect(after.state['modelBoundary']).toMatchObject({
            id: pendingBefore.id,
            modelId: 'beta',
          });
        } else {
          await expect(config).rejects.toMatchObject({
            name: 'BridgeTimeoutError',
          });
          const after = await bridge.getSessionContextStatus(session.sessionId);
          expect(after.state['modelBoundary']).not.toHaveProperty('id');
          await bridge.setSessionModel(session.sessionId, {
            sessionId: session.sessionId,
            modelId: 'gamma',
            _meta: boundaryMeta(),
          });
          const queued = await bridge.getSessionContextStatus(
            session.sessionId,
          );
          const pendingId = (queued.state['modelBoundary'] as { id?: string })
            .id;
          expect(pendingId).toBeTruthy();
          const abort = new AbortController();
          const promotedSwitch = (async () => {
            for await (const event of bridge.subscribeEvents(
              session.sessionId,
              { signal: abort.signal, lastEventId: 0 },
            )) {
              if (event.type === 'model_switched') return event;
            }
            throw new Error('event stream ended');
          })();
          await handle.agentConnection.extNotification(
            'qwen/notify/session/model-update',
            {
              v: 1,
              sessionId: session.sessionId,
              currentModelId: 'model-a',
            },
          );
          await expect(promotedSwitch).resolves.toMatchObject({
            type: 'model_switched',
            data: { modelId: 'model-a' },
          });
          abort.abort();
          const promoted = await bridge.getSessionContextStatus(
            session.sessionId,
          );
          expect(promoted.state['modelBoundary']).toMatchObject({
            id: pendingId,
            modelId: 'gamma',
          });
        }
        finishTurn();
        await prompt;
        if (mode === 'fails') {
          await vi.waitFor(() => expect(order).toEqual(['beta']));
        } else if (mode === 'times out') {
          await vi.waitFor(() => expect(order).toEqual(['gamma']));
        } else {
          await new Promise((resolve) => setTimeout(resolve, 10));
          expect(order).toEqual([]);
        }
      } finally {
        releaseConfig();
        finishTurn();
        await bridge.shutdown();
      }
    },
  );

  it('rejects boundary requests with an empty modelId, mixed cancel/modelId, or a switch guard', async () => {
    const handle = makeChannel({
      extMethodImpl: async (_method, params) => statusPayload(params),
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await expect(
        bridge.setSessionModel(session.sessionId, {
          sessionId: session.sessionId,
          modelId: '',
          _meta: { modelAtTurnBoundary: true },
        }),
      ).rejects.toMatchObject({
        message: expect.stringContaining('`modelId` is required'),
      });
      await expect(
        bridge.setSessionModel(session.sessionId, {
          sessionId: session.sessionId,
          modelId: 'model-b',
          _meta: { cancelPendingModel: 'intent-1' },
        }),
      ).rejects.toMatchObject({
        message: expect.stringContaining('requires an empty `modelId`'),
      });
      await expect(
        bridge.setSessionModel(session.sessionId, {
          sessionId: session.sessionId,
          modelId: 'model-b',
          _meta: {
            modelAtTurnBoundary: true,
            [SESSION_MODEL_PERSIST_DEFAULT_META_KEY]: false,
            [MODEL_SWITCH_GUARD_META_KEY]: 'token',
          },
        }),
      ).rejects.toMatchObject({
        message: expect.stringContaining(
          'cannot be combined with a model switch guard',
        ),
      });
    } finally {
      await bridge.shutdown();
    }
  });

  it('keeps a newer pending intent queued while an immediate switch applies', async () => {
    const { promise: turn, release: finishTurn } = gate();
    const { promise: firstGate, release: releaseFirst } = gate();
    const order: string[] = [];
    let modelCalls = 0;
    const handle = makeChannel({
      promptImpl: async () => {
        order.push('prompt');
        await turn;
        return { stopReason: 'end_turn' };
      },
      extMethodImpl: async (_method, params) => statusPayload(params),
    });
    Object.assign(handle.agent, {
      unstable_setSessionModel: async (req: RecordedSetModelCall) => {
        order.push(req.modelId);
        modelCalls++;
        if (modelCalls === 1) await firstGate;
        return {};
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const occupying = bridge.setSessionModel(session.sessionId, {
        sessionId: session.sessionId,
        modelId: 'first',
      });
      await vi.waitFor(() => expect(order).toEqual(['first']));
      const prompt = bridge.sendPrompt(session.sessionId, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'test' }],
      });
      await vi.waitFor(() => expect(order).toEqual(['first', 'prompt']));
      // An immediate switch queues behind the busy FIFO.
      const immediate = bridge.setSessionModel(session.sessionId, {
        sessionId: session.sessionId,
        modelId: 'model-a',
      });
      void immediate.catch(() => {});
      // A newer boundary request is queued while the immediate switch waits.
      await bridge.setSessionModel(session.sessionId, {
        sessionId: session.sessionId,
        modelId: 'model-b',
        _meta: boundaryMeta(),
      });
      releaseFirst();
      await occupying;
      await immediate;
      expect(order).toEqual(['first', 'prompt', 'model-a']);
      finishTurn();
      await prompt;
      await vi.waitFor(() =>
        expect(order).toEqual(['first', 'prompt', 'model-a', 'model-b']),
      );
    } finally {
      releaseFirst();
      finishTurn();
      await bridge.shutdown();
    }
  });

  it.each(['busy', 'after turn'] as const)(
    'restores a pending intent when a guarded switch is refused %s',
    async (mode) => {
      const { promise: turn, release: finishTurn } = gate();
      const { promise: firstGate, release: releaseFirst } = gate();
      let modelsAvailable = true;
      const setModelCalls: string[] = [];
      let modelCalls = 0;
      const handle = makeChannel({
        promptImpl: async () => {
          await turn;
          return { stopReason: 'end_turn' };
        },
        extMethodImpl: async (_method, params) =>
          modelsAvailable
            ? guardedStatusPayload(params)
            : statusPayload(params),
      });
      Object.assign(handle.agent, {
        unstable_setSessionModel: async (req: RecordedSetModelCall) => {
          setModelCalls.push(req.modelId);
          modelCalls++;
          if (mode === 'after turn' && modelCalls === 1) await firstGate;
          return {};
        },
      });
      const bridge = makeBridge({ channelFactory: async () => handle.channel });
      try {
        const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
        let occupying: Promise<unknown> | undefined;
        if (mode === 'after turn') {
          occupying = bridge.setSessionModel(session.sessionId, {
            sessionId: session.sessionId,
            modelId: 'first',
          });
          await vi.waitFor(() => expect(setModelCalls).toEqual(['first']));
        }
        const prompt = bridge.sendPrompt(session.sessionId, {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'test' }],
        });
        await vi.waitFor(() =>
          expect(handle.agent.promptCalls).toHaveLength(1),
        );
        const status = await bridge.getSessionContextStatus(session.sessionId);
        const guard = (status as { modelSwitchGuard?: { token?: string } })
          .modelSwitchGuard;
        expect(guard?.token).toBeTruthy();
        await bridge.setSessionModel(session.sessionId, {
          sessionId: session.sessionId,
          modelId: 'model-b',
          _meta: boundaryMeta(),
        });
        const before = await bridge.getSessionContextStatus(session.sessionId);
        const pendingBefore = before.state['modelBoundary'] as {
          id?: string;
          modelId?: string;
          revision?: number;
        };
        expect(pendingBefore.modelId).toBe('model-b');
        const guarded = bridge.setSessionModel(session.sessionId, {
          sessionId: session.sessionId,
          modelId: 'model-a',
          _meta: {
            [SESSION_MODEL_PERSIST_DEFAULT_META_KEY]: false,
            [MODEL_SWITCH_GUARD_META_KEY]: guard?.token,
          },
        });
        if (mode === 'busy') {
          await expect(guarded).rejects.toMatchObject({
            name: 'SessionBusyError',
          });
          const after = await bridge.getSessionContextStatus(session.sessionId);
          const pendingAfter = after.state['modelBoundary'] as {
            id?: string;
            modelId?: string;
            revision?: number;
          };
          expect(pendingAfter.id).toBe(pendingBefore.id);
          expect(pendingAfter.modelId).toBe('model-b');
          expect(pendingAfter.revision).toBeGreaterThan(
            pendingBefore.revision ?? 0,
          );
          finishTurn();
          await prompt;
          await vi.waitFor(() => expect(setModelCalls).toEqual(['model-b']));
        } else {
          // The guarded switch takes the pending intent and waits behind the
          // busy FIFO; the turn ends before its slot starts and its token then
          // mismatches.
          finishTurn();
          await prompt;
          modelsAvailable = false;
          await new Promise((resolve) => setTimeout(resolve, 10));
          releaseFirst();
          await occupying;
          await expect(guarded).rejects.toMatchObject({
            name: 'SessionBusyError',
          });
          await vi.waitFor(() =>
            expect(setModelCalls).toEqual(['first', 'model-b']),
          );
          const after = await bridge.getSessionContextStatus(session.sessionId);
          expect(after.state['modelBoundary']).not.toHaveProperty('id');
        }
      } finally {
        releaseFirst();
        finishTurn();
        await bridge.shutdown();
      }
    },
  );

  it.each(['valid', 'stale', 'fails', 'times out'] as const)(
    'settles a restored pending intent when a newer guarded switch is %s',
    async (secondGuard) => {
      const turn = deferred<void>();
      const effortGate = deferred<void>();
      const effortStarted = deferred<void>();
      let currentModel = 'model-a';
      const setModelCalls: string[] = [];
      const handle = makeChannel({
        promptImpl: async () => {
          await turn.promise;
          return { stopReason: 'end_turn' };
        },
        extMethodImpl: async (_method, params) =>
          guardedStatusPayload(params, currentModel, [
            'model-a',
            'model-b',
            'gamma',
          ]),
      });
      Object.assign(handle.agent, {
        unstable_setSessionModel: async (req: RecordedSetModelCall) => {
          setModelCalls.push(req.modelId);
          if (secondGuard === 'fails') throw new Error('agent down');
          if (secondGuard === 'times out') await new Promise(() => {});
          currentModel = req.modelId;
          return {};
        },
      });
      vi.spyOn(handle.agent, 'setSessionConfigOption').mockImplementationOnce(
        async () => {
          effortStarted.resolve(undefined);
          await effortGate.promise;
          return {} as never;
        },
      );
      const bridge = makeBridge({
        channelFactory: async () => handle.channel,
        ...(secondGuard === 'times out' ? { initializeTimeoutMs: 60 } : {}),
      });
      try {
        const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
        const prompt = bridge.sendPrompt(session.sessionId, {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'work' }],
        });
        await vi.waitFor(() =>
          expect(handle.agent.promptCalls).toHaveLength(1),
        );
        const status = await bridge.getSessionContextStatus(session.sessionId);
        const guard = (status as { modelSwitchGuard?: { token?: string } })
          .modelSwitchGuard;
        expect(guard?.token).toBeTruthy();
        await bridge.setSessionModel(session.sessionId, {
          sessionId: session.sessionId,
          modelId: 'model-b',
          _meta: boundaryMeta(),
        });
        const effort = bridge.setSessionConfigOption(
          session.sessionId,
          {
            sessionId: session.sessionId,
            configId: 'reasoning_effort',
            value: 'high',
          } as never,
          { clientId: session.clientId },
        );
        await effortStarted.promise;
        const guarded = (token: string | undefined) =>
          bridge.setSessionModel(session.sessionId, {
            sessionId: session.sessionId,
            modelId: 'gamma',
            _meta: {
              [SESSION_MODEL_PERSIST_DEFAULT_META_KEY]: false,
              [MODEL_SWITCH_GUARD_META_KEY]: token,
            },
          });
        const stale = guarded('stale-token');
        const second = guarded(
          secondGuard === 'stale' ? 'stale-token' : guard?.token,
        );
        void stale.catch(() => {});
        void second.catch(() => {});
        turn.resolve(undefined);
        await prompt;
        effortGate.resolve(undefined);
        await effort;
        await expect(stale).rejects.toMatchObject({ name: 'SessionBusyError' });
        if (secondGuard === 'valid') {
          await expect(second).resolves.toBeDefined();
        } else if (secondGuard === 'stale') {
          await expect(second).rejects.toMatchObject({
            name: 'SessionBusyError',
          });
        } else {
          await expect(second).rejects.toThrow();
        }
        const failed = secondGuard === 'fails' || secondGuard === 'times out';
        const expected = secondGuard === 'stale' ? ['model-b'] : ['gamma'];
        await vi.waitFor(() => expect(setModelCalls).toEqual(expected));
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(setModelCalls).toEqual(expected);
        const after = await bridge.getSessionContextStatus(session.sessionId);
        expect(after.state['modelBoundary']).not.toHaveProperty('id');
        expect(
          (after.state['models'] as { currentModelId?: string } | undefined)
            ?.currentModelId,
        ).toBe(failed ? 'model-a' : expected[0]);
      } finally {
        turn.resolve(undefined);
        effortGate.resolve(undefined);
        await bridge.shutdown();
      }
    },
  );

  it('clears a pending intent when the child promotes a model update', async () => {
    const { promise: turn, release: finishTurn } = gate();
    const setModelCalls: string[] = [];
    const handle = makeChannel({
      promptImpl: async () => {
        await turn;
        return { stopReason: 'end_turn' };
      },
      extMethodImpl: async (_method, params) => statusPayload(params),
    });
    Object.assign(handle.agent, {
      unstable_setSessionModel: async (req: RecordedSetModelCall) => {
        setModelCalls.push(req.modelId);
        return {};
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const prompt = bridge.sendPrompt(session.sessionId, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'first' }],
      });
      await vi.waitFor(() => expect(handle.agent.promptCalls).toHaveLength(1));
      await bridge.setSessionModel(session.sessionId, {
        sessionId: session.sessionId,
        modelId: 'beta',
        _meta: boundaryMeta(),
      });
      const before = await bridge.getSessionContextStatus(session.sessionId);
      expect(before.state['modelBoundary']).toMatchObject({ modelId: 'beta' });
      await handle.agentConnection.extNotification(
        'qwen/notify/session/model-update',
        {
          v: 1,
          sessionId: session.sessionId,
          currentModelId: 'gamma',
        },
      );
      await vi.waitFor(async () => {
        const after = await bridge.getSessionContextStatus(session.sessionId);
        expect(after.state['modelBoundary']).not.toHaveProperty('id');
      });
      finishTurn();
      await prompt;
      expect(setModelCalls).toEqual([]);
    } finally {
      finishTurn();
      await bridge.shutdown();
    }
  });

  it('waits for an applying boundary switch before admitting a Goal start', async () => {
    const { promise: turn, release: finishTurn } = gate();
    const { promise: applyGate, release: releaseApply } = gate();
    const setModelCalls: string[] = [];
    const handle = makeChannel({
      promptImpl: async () => {
        await turn;
        return { stopReason: 'end_turn' };
      },
      extMethodImpl: async (_method, params) => statusPayload(params),
    });
    Object.assign(handle.agent, {
      unstable_setSessionModel: async (req: RecordedSetModelCall) => {
        setModelCalls.push(req.modelId);
        await applyGate;
        return {};
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const prompt = bridge.sendPrompt(session.sessionId, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'first' }],
      });
      await vi.waitFor(() => expect(handle.agent.promptCalls).toHaveLength(1));
      await bridge.setSessionModel(session.sessionId, {
        sessionId: session.sessionId,
        modelId: 'beta',
        _meta: boundaryMeta(),
      });
      finishTurn();
      await prompt;
      await vi.waitFor(() => expect(setModelCalls).toEqual(['beta']));
      let goalSettled = false;
      const goalStart = handle.agentConnection
        .extMethod('_qwencode/start_turn', {
          sessionId: session.sessionId,
          source: 'goal',
          turnId: 'goal-turn-2',
        })
        .then((result) => {
          goalSettled = true;
          return result;
        });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(goalSettled).toBe(false);
      expect(bridge.getSessionSummary(session.sessionId).hasActivePrompt).toBe(
        false,
      );
      releaseApply();
      await expect(goalStart).resolves.toEqual({ accepted: true });
      expect(bridge.getSessionSummary(session.sessionId).hasActivePrompt).toBe(
        true,
      );
    } finally {
      releaseApply();
      finishTurn();
      await bridge.shutdown();
    }
  });

  it('drains a pending model switch before dispatching a prompt that preempts a Goal turn', async () => {
    const { promise: applyGate, release: releaseApply } = gate();
    const setModelCalls: string[] = [];
    const handle = makeChannel({
      promptImpl: async () => ({ stopReason: 'end_turn' }),
      extMethodImpl: async (_method, params) => statusPayload(params),
    });
    Object.assign(handle.agent, {
      unstable_setSessionModel: async (req: RecordedSetModelCall) => {
        setModelCalls.push(req.modelId);
        await applyGate;
        return {};
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await handle.agentConnection.extNotification('_qwencode/start_turn', {
        sessionId: session.sessionId,
        source: 'goal',
        turnId: 'goal-1',
      });
      await vi.waitFor(() =>
        expect(
          bridge.getSessionSummary(session.sessionId).hasActivePrompt,
        ).toBe(true),
      );
      await bridge.setSessionModel(session.sessionId, {
        sessionId: session.sessionId,
        modelId: 'beta',
        _meta: boundaryMeta(),
      });
      expect(setModelCalls).toEqual([]);
      const prompt = bridge.sendPrompt(session.sessionId, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'preempt' }],
      });
      await vi.waitFor(() => expect(setModelCalls).toEqual(['beta']));
      expect(handle.agent.promptCalls).toHaveLength(0);
      releaseApply();
      await prompt;
      expect(handle.agent.promptCalls).toHaveLength(1);
    } finally {
      releaseApply();
      await bridge.shutdown();
    }
  });

  it.each([
    { source: 'goal', abort: 'deadline' },
    { source: 'goal', abort: 'caller' },
    { source: 'background', abort: 'deadline' },
    { source: 'background', abort: 'caller' },
  ] as const)(
    'keeps a pending switch until an automatic $source turn ends when its prompt aborts by $abort',
    async ({ source, abort }) => {
      const setModelCalls: string[] = [];
      const handle = makeChannel({
        promptImpl: async () => ({ stopReason: 'end_turn' }),
        extMethodImpl: async (_method, params) => statusPayload(params),
      });
      Object.assign(handle.agent, {
        unstable_setSessionModel: async (req: RecordedSetModelCall) => {
          setModelCalls.push(req.modelId);
          return {};
        },
      });
      const resolveGate =
        deferred<
          Awaited<ReturnType<SessionAttachmentStore['resolveContent']>>
        >();
      const resolveSpy = vi
        .spyOn(SessionAttachmentStore.prototype, 'resolveContent')
        .mockReturnValueOnce(resolveGate.promise);
      const bridge = makeBridge({ channelFactory: async () => handle.channel });
      const callerAbort = new AbortController();
      try {
        const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
        await expect(
          handle.agentConnection.extMethod('_qwencode/start_turn', {
            sessionId: session.sessionId,
            ...(source === 'goal'
              ? { source, turnId: 'goal-1' }
              : {
                  source: 'background_notification',
                  turnId: 'bg-turn-1',
                  taskId: 'Explore-1',
                  kind: 'agent',
                  sourceTurnId: 'user-1',
                  toolUseId: 'call-1',
                  label: 'Explore',
                  startedAt: 1000,
                }),
          }),
        ).resolves.toEqual({ accepted: true });
        await bridge.setSessionModel(session.sessionId, {
          sessionId: session.sessionId,
          modelId: 'beta',
          _meta: boundaryMeta(),
        });
        expect(setModelCalls).toEqual([]);
        const prompt = bridge.sendPrompt(
          session.sessionId,
          {
            sessionId: session.sessionId,
            prompt: [{ type: 'text', text: 'preempt' }],
          },
          abort === 'caller' ? callerAbort.signal : undefined,
          abort === 'deadline'
            ? { promptId: 'user-1', deadlineMs: 50 }
            : { promptId: 'user-1' },
        );
        await vi.waitFor(() => expect(resolveSpy).toHaveBeenCalled());
        if (abort === 'deadline') {
          await vi.waitFor(() =>
            expect(
              bridge.getSessionSummary(session.sessionId).hasTurnError,
            ).toBe(true),
          );
        } else {
          callerAbort.abort();
        }
        resolveGate.resolve([{ type: 'text', text: 'preempt' }]);
        if (abort === 'deadline') {
          await expect(prompt).rejects.toBeInstanceOf(
            PromptDeadlineExceededError,
          );
        } else {
          await expect(prompt).rejects.toMatchObject({ name: 'AbortError' });
        }
        expect(handle.agent.promptCalls).toHaveLength(0);
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(setModelCalls).toEqual([]);
        const before = await bridge.getSessionContextStatus(session.sessionId);
        expect(before.state['modelBoundary']).toMatchObject({
          modelId: 'beta',
        });
        await handle.agentConnection.extNotification('_qwencode/end_turn', {
          sessionId: session.sessionId,
          ...(source === 'goal'
            ? {
                source,
                turnId: 'goal-1',
                promptId: 'goal-prompt-1',
                reason: 'end_turn',
              }
            : {
                source: 'background_notification',
                turnId: 'bg-turn-1',
                reason: 'end_turn',
              }),
        });
        await vi.waitFor(() => expect(setModelCalls).toEqual(['beta']));
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(setModelCalls).toEqual(['beta']);
        const after = await bridge.getSessionContextStatus(session.sessionId);
        expect(after.state['modelBoundary']).not.toHaveProperty('id');
      } finally {
        resolveSpy.mockRestore();
        resolveGate.resolve([{ type: 'text', text: 'preempt' }]);
        await bridge.shutdown();
      }
    },
  );

  it('refuses Goal start while the session is closing', async () => {
    await expect(
      admitGoalStart({ closing: true }, () => true, 10),
    ).resolves.toBe(false);
  });

  describe('ModelTurnBoundary', () => {
    const makeOwner = (promptActive = true) =>
      ({
        sessionId: 'session-1',
        events: { publish: vi.fn() },
        promptActive,
      }) as unknown as ModelTurnBoundaryOwner;
    const setupBeta = (
      dispatch: Parameters<ModelTurnBoundary['select']>[2] = async () => ({}),
    ) => {
      const boundary = new ModelTurnBoundary();
      const owner = makeOwner();
      void boundary.select(
        owner,
        {
          sessionId: 'session-1',
          modelId: 'beta',
          _meta: { modelAtTurnBoundary: true },
        },
        dispatch,
      );
      return { boundary, owner };
    };
    const setupLoggedBeta = () => {
      const published: Array<{
        type: string;
        data: Record<string, unknown>;
      }> = [];
      const boundary = new ModelTurnBoundary();
      const owner = {
        sessionId: 'session-1',
        events: {
          publish: (event: { type: string; data: Record<string, unknown> }) =>
            published.push(event),
        },
        promptActive: true,
      } as unknown as ModelTurnBoundaryOwner;
      void boundary.select(
        owner,
        {
          sessionId: 'session-1',
          modelId: 'beta',
          _meta: { modelAtTurnBoundary: true },
        },
        async () => ({}),
      );
      return { boundary, owner, published };
    };

    it('keeps the applying fence when a fast-failing newer apply follows a slow one', async () => {
      const boundary = new ModelTurnBoundary();
      const owner = makeOwner(false);
      const { promise: firstGate, release: releaseFirst } = gate();
      const first = boundary.select(
        owner,
        {
          sessionId: 'session-1',
          modelId: 'first',
          _meta: { modelAtTurnBoundary: true },
        },
        () => firstGate.then(() => ({})),
      );
      const failed = boundary.run(
        owner,
        {
          sessionId: 'session-1',
          modelId: 'second',
          _meta: { modelAtTurnBoundary: true },
        },
        undefined,
        undefined,
        () => {
          throw new Error('precheck');
        },
        async () => ({}),
      );
      await expect(failed).rejects.toThrow('precheck');
      let settled = false;
      const waiting = boundary.waitForApplying().then(() => {
        settled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(settled).toBe(false);
      releaseFirst();
      await first;
      await waiting;
      expect(settled).toBe(true);
    });

    it('rejects a queued boundary request when the precheck fails', async () => {
      const boundary = new ModelTurnBoundary();
      const owner = makeOwner();
      await expect(
        boundary.run(
          owner,
          {
            sessionId: 'session-1',
            modelId: 'beta',
            _meta: { modelAtTurnBoundary: true },
          },
          undefined,
          undefined,
          () => {
            throw new Error('closing');
          },
          async () => ({}),
        ),
      ).rejects.toThrow('closing');
      expect(boundary.snapshot()).not.toHaveProperty('id');
      expect(owner.events.publish).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'model_switch_failed' }),
      );
    });

    it('derives the Goal fence timeout from the configured model timeout', () => {
      expect(new ModelTurnBoundary().goalTurnFenceTimeoutMs).toBe(11_000);
      expect(new ModelTurnBoundary(30_000).goalTurnFenceTimeoutMs).toBe(31_000);
      expect(new ModelTurnBoundary(2_147_484_647).goalTurnFenceTimeoutMs).toBe(
        2_147_483_647,
      );
    });

    it('refuses Goal admission when a prompt becomes active during the fence', async () => {
      let promptActive = false;
      const entry = {
        get promptActive() {
          return promptActive;
        },
        modelBoundary: {
          waitForApplying: async () => {},
          waitForGoalStart: async () => {
            promptActive = true;
          },
        },
      };
      await expect(admitGoalStart(entry, () => true, 100)).resolves.toBe(false);
    });

    it('matches late timed-out model updates with canonical ACP selectors', async () => {
      const boundary = new ModelTurnBoundary();
      const owner = makeOwner();
      void boundary.select(
        owner,
        {
          sessionId: 'session-1',
          modelId: 'beta',
          _meta: { modelAtTurnBoundary: true },
        },
        async () => ({}),
      );
      boundary.settleTimeout(owner, undefined, 'gpt-x');
      boundary.promoteModel(owner, 'gpt-x(openai)');
      expect(boundary.snapshot()).toMatchObject({ modelId: 'beta' });
    });

    it('publishes monotonic revisions and clears the id on cancel', async () => {
      const { boundary, owner, published } = setupLoggedBeta();
      expect(published).toHaveLength(1);
      expect(published[0]).toMatchObject({
        type: 'model_pending_changed',
        data: {
          sessionId: 'session-1',
          revision: 1,
          id: expect.any(String),
          modelId: 'beta',
          epoch: expect.any(String),
        },
      });
      const epoch = published[0]!.data['epoch'];
      const id = published[0]!.data['id'] as string;
      await expect(
        boundary.select(
          owner,
          {
            sessionId: 'session-1',
            modelId: '',
            _meta: { cancelPendingModel: id },
          },
          async () => ({}),
        ),
      ).resolves.toMatchObject({
        _meta: { modelBoundaryCancelled: true },
      });
      expect(published).toHaveLength(2);
      expect(published[1]).toMatchObject({
        type: 'model_pending_changed',
        data: { sessionId: 'session-1', revision: 2, epoch },
      });
      expect(published[1]!.data).not.toHaveProperty('id');
      expect(published[1]!.data).not.toHaveProperty('modelId');
      expect(boundary.snapshot()).toEqual({ epoch, revision: 2 });
    });

    it('does not restore a taken pending intent cancelled while a guard holds it', () => {
      const { boundary, owner, published } = setupLoggedBeta();
      const id = published[0]!.data['id'] as string;
      const taken = boundary.takePending(owner);
      expect(taken?.modelId).toBe('beta');
      expect(boundary.snapshot().id).toBeUndefined();
      void boundary.select(
        owner,
        {
          sessionId: 'session-1',
          modelId: '',
          _meta: { cancelPendingModel: id },
        },
        async () => ({}),
      );
      boundary.restorePending(owner, taken);
      expect(boundary.snapshot().id).toBeUndefined();
      expect(boundary.snapshot().revision).toBe(2);
    });

    it('lets a newer switch supersede an intent held by a guarded switch', () => {
      const dispatch = vi.fn(async () => ({}));
      const { boundary, owner } = setupBeta(dispatch);
      const held = boundary.prepareSwitch(owner, true);
      expect(held?.modelId).toBe('beta');
      expect(boundary.prepareSwitch(owner, false)).toBeUndefined();
      boundary.settleSwitch(owner, held, true);
      expect(boundary.snapshot().id).toBeUndefined();
      owner.promptActive = false;
      boundary.drain(owner);
      expect(dispatch).not.toHaveBeenCalled();
    });

    it('lets a newer boundary switch supersede an intent held by a guarded switch', () => {
      const dispatch = vi.fn(async (_change: Record<string, unknown>) => ({}));
      const { boundary, owner } = setupBeta(dispatch);
      const held = boundary.prepareSwitch(owner, true);
      void boundary.select(
        owner,
        {
          sessionId: 'session-1',
          modelId: 'gamma',
          _meta: { modelAtTurnBoundary: true },
        },
        dispatch,
      );
      const gammaId = boundary.snapshot().id;
      expect(boundary.snapshot().modelId).toBe('gamma');
      boundary.settleSwitch(owner, held, true);
      expect(boundary.snapshot().id).toBe(gammaId);
      expect(boundary.snapshot().modelId).toBe('gamma');
      owner.promptActive = false;
      boundary.drain(owner);
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(dispatch.mock.calls[0]?.[0]).toMatchObject({ modelId: 'gamma' });
    });

    it('commits a failed explicit switch so its held intent cannot be restored', () => {
      const { boundary, owner } = setupBeta();
      const held = boundary.prepareSwitch(owner, true);
      expect(held?.modelId).toBe('beta');
      boundary.settleSwitch(owner, held, false);
      expect(boundary.snapshot().id).toBeUndefined();
      boundary.restorePending(owner, held);
      expect(boundary.snapshot().id).toBeUndefined();
    });

    it('keeps an older held intent when a second guarded switch is refused', () => {
      const { boundary, owner } = setupBeta();
      const first = boundary.prepareSwitch(owner, true);
      const second = boundary.prepareSwitch(owner, true);
      expect(first?.modelId).toBe('beta');
      expect(second).toBeUndefined();
      boundary.settleSwitch(owner, second, true);
      expect(boundary.snapshot().id).toBeUndefined();
      boundary.settleSwitch(owner, first, true);
      expect(boundary.snapshot()).toMatchObject({
        id: expect.any(String),
        modelId: 'beta',
      });
    });

    it('drops an older held intent when a newer guarded switch succeeds', () => {
      const dispatch = vi.fn(async () => ({}));
      const { boundary, owner } = setupBeta(dispatch);
      const first = boundary.prepareSwitch(owner, true);
      const second = boundary.prepareSwitch(owner, true);
      boundary.settleSwitch(owner, first, true);
      expect(boundary.snapshot().modelId).toBe('beta');
      boundary.settleSwitch(owner, second, false, true);
      expect(boundary.snapshot().id).toBeUndefined();
      owner.promptActive = false;
      boundary.drain(owner);
      expect(dispatch).not.toHaveBeenCalled();
    });

    it('prevents an older refused switch from restoring after a newer one succeeds', () => {
      const { boundary, owner } = setupBeta();
      const first = boundary.prepareSwitch(owner, true);
      const second = boundary.prepareSwitch(owner, true);
      boundary.settleSwitch(owner, second, false, true);
      expect(boundary.snapshot().id).toBeUndefined();
      boundary.settleSwitch(owner, first, true);
      expect(boundary.snapshot().id).toBeUndefined();
    });

    it('holds waitForApplying while a guarded switch owns the pending intent', async () => {
      const { boundary, owner } = setupBeta();
      const held = boundary.prepareSwitch(owner, true);
      let settled = false;
      const waiting = boundary.waitForApplying().then(() => {
        settled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(settled).toBe(false);
      boundary.settleSwitch(owner, held, true);
      await waiting;
      expect(settled).toBe(true);
    });

    it('keeps waiting for a guarded switch after its held intent is cancelled', async () => {
      const { boundary, owner } = setupBeta();
      const held = boundary.prepareSwitch(owner, true);
      let settled = false;
      const waiting = boundary.waitForApplying().then(() => {
        settled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(settled).toBe(false);
      void boundary.select(
        owner,
        {
          sessionId: 'session-1',
          modelId: '',
          _meta: { cancelPendingModel: held?.id },
        },
        async () => ({}),
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(settled).toBe(false);
      boundary.settleSwitch(owner, held, true);
      await waiting;
      expect(settled).toBe(true);
    });

    it('rejects waitForApplying as soon as its abort signal fires', async () => {
      const { boundary, owner } = setupBeta();
      const held = boundary.prepareSwitch(owner, true);
      const controller = new AbortController();
      const waiting = boundary.waitForApplying(controller.signal);
      controller.abort();
      await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
      boundary.settleSwitch(owner, held, true);
    });

    it('rechecks the fence after a microtask that starts a switch', async () => {
      const boundary = new ModelTurnBoundary();
      const owner = makeOwner(false);
      owner.goalTurnActive = true;
      const { promise: gatePromise, release } = gate();
      void Promise.resolve().then(() => {
        void boundary.select(
          owner,
          {
            sessionId: 'session-1',
            modelId: 'beta',
            _meta: { modelAtTurnBoundary: true },
          },
          () => gatePromise.then(() => ({})),
        );
      });
      let finished = false;
      const checked = boundary
        .waitForApplyingAndRecheck(
          'session-1',
          () => false,
          () => {},
          owner,
        )
        .then(() => {
          finished = true;
        });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(finished).toBe(false);
      release();
      await checked;
      expect(finished).toBe(true);
    });

    it('aborts a background wait while the preceding prompt terminal is pending', async () => {
      const controller = new AbortController();
      const waiting = waitForBackgroundModelBoundary(
        new ModelTurnBoundary(),
        { promptId: 'p1', promise: new Promise<void>(() => {}) },
        'p1',
        controller.signal,
      );
      controller.abort();
      await expect(waiting).resolves.toBe(false);
    });

    it('drains a pending intent and waits for it before Goal admission starts', async () => {
      const { promise: gatePromise, release } = gate();
      let applied = false;
      const { boundary, owner } = setupBeta(async () => {
        applied = true;
        await gatePromise;
        return {};
      });
      owner.promptActive = false;
      let admitted: boolean | undefined;
      const admission = admitGoalStart(
        { ...owner, modelBoundary: boundary, closing: false },
        () => true,
        500,
      ).then((value) => {
        admitted = value;
        return value;
      });
      await vi.waitFor(() => expect(applied).toBe(true));
      expect(admitted).toBeUndefined();
      release();
      await expect(admission).resolves.toBe(true);
      expect(boundary.snapshot().id).toBeUndefined();
    });

    it('enforces the admission timeout even when the host ignores the signal', async () => {
      const startedAt = Date.now();
      await expect(
        waitForAdmissionFence(
          () => new Promise((resolve) => setTimeout(() => resolve(true), 80)),
          10,
        ),
      ).resolves.toBe(false);
      expect(Date.now() - startedAt).toBeLessThan(60);
      const refusal = waitForAdmissionFence(() => Promise.resolve(false), 100);
      expect(await refusal).toBe(false);
    });
  });
});
