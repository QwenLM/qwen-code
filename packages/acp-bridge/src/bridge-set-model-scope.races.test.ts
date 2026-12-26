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
import { admitGoalStart, waitForAdmissionFence } from './admission-fence.js';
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

function guardedStatusPayload(params: Record<string, unknown>) {
  return {
    v: 1,
    sessionId: params['sessionId'],
    workspaceCwd: WS_A,
    state: {
      models: {
        currentModelId: 'model-a',
        availableModels: [
          {
            modelId: 'model-a',
            _meta: { authType: 'openai', baseModelId: 'model-a' },
          },
          {
            modelId: 'model-b',
            _meta: { authType: 'openai', baseModelId: 'model-b' },
          },
        ],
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

describe('bridge session/set_model turn-boundary races', () => {
  it('blocks a queued prompt cancelled while waiting for a model switch', async () => {
    let finishFirst!: () => void;
    const firstTurn = new Promise<void>((resolve) => {
      finishFirst = resolve;
    });
    let releaseApply!: () => void;
    const applyGate = new Promise<void>((resolve) => {
      releaseApply = resolve;
    });
    const setModelCalls: string[] = [];
    const handle = makeChannel({
      promptImpl: async () => {
        await firstTurn;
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
    const abort = new AbortController();
    const started: string[] = [];
    let consumer: Promise<unknown> | undefined;
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      consumer = (async () => {
        for await (const event of bridge.subscribeEvents(session.sessionId, {
          signal: abort.signal,
          lastEventId: 0,
        })) {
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

      const first = bridge.sendPrompt(
        session.sessionId,
        {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'first' }],
        },
        undefined,
        { promptId: 'first' },
      );
      await vi.waitFor(() => expect(handle.agent.promptCalls).toHaveLength(1));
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
        { promptId: 'second' },
      );
      finishFirst();
      await first;
      // The queued prompt is promoted, then blocks on the applying switch.
      await vi.waitFor(() => expect(started).toContain('second'));
      await expect(
        bridge.removePendingPrompt(session.sessionId, 'second'),
      ).toEqual({ removed: true });
      releaseApply();
      await vi.waitFor(() => expect(setModelCalls).toEqual(['beta']));
      await expect(second).rejects.toMatchObject({ name: 'AbortError' });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(handle.agent.promptCalls).toHaveLength(1);
    } finally {
      releaseApply();
      finishFirst();
      abort.abort();
      await consumer;
      await bridge.shutdown();
    }
  });

  it('clears a pending intent when a legacy switch is requested behind a busy model FIFO', async () => {
    let finishTurn!: () => void;
    const turn = new Promise<void>((resolve) => {
      finishTurn = resolve;
    });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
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
      await bridge.setSessionModel(session.sessionId, {
        sessionId: session.sessionId,
        modelId: 'queued-at-boundary',
        _meta: boundaryMeta(),
      });
      const legacy = bridge.setSessionModel(session.sessionId, {
        sessionId: session.sessionId,
        modelId: 'legacy',
      });
      finishTurn();
      await prompt;
      await new Promise((resolve) => setTimeout(resolve, 10));
      releaseFirst();
      await occupying;
      await legacy;
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(order).toEqual(['first', 'prompt', 'legacy']);
    } finally {
      releaseFirst();
      finishTurn();
      await bridge.shutdown();
    }
  });

  it('ignores a malformed cancelPendingModel value and still applies the model', async () => {
    const setModelCalls: string[] = [];
    const handle = makeChannel({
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
      for (const invalid of [null, '', false, 0]) {
        setModelCalls.length = 0;
        await bridge.setSessionModel(session.sessionId, {
          sessionId: session.sessionId,
          modelId: 'beta',
          _meta: { cancelPendingModel: invalid },
        });
        expect(setModelCalls).toEqual(['beta']);
      }
    } finally {
      await bridge.shutdown();
    }
  });

  it('applies the model immediately when modelAtTurnBoundary is explicitly false', async () => {
    let finish!: () => void;
    const turn = new Promise<void>((resolve) => {
      finish = resolve;
    });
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
      await bridge.setSessionModel(session.sessionId, {
        sessionId: session.sessionId,
        modelId: 'beta',
        _meta: { modelAtTurnBoundary: false },
      });
      expect(setModelCalls).toEqual(['beta']);
      const status = await bridge.getSessionContextStatus(session.sessionId);
      expect(status.state['modelBoundary']).toMatchObject({
        revision: 0,
      });
      expect(status.state['modelBoundary']).not.toHaveProperty('id');
      finish();
      await prompt;
    } finally {
      finish();
      await bridge.shutdown();
    }
  });

  it('blocks a queued prompt whose deadline expired while waiting for a model switch', async () => {
    let finishFirst!: () => void;
    const firstTurn = new Promise<void>((resolve) => {
      finishFirst = resolve;
    });
    let releaseApply!: () => void;
    const applyGate = new Promise<void>((resolve) => {
      releaseApply = resolve;
    });
    const setModelCalls: string[] = [];
    const handle = makeChannel({
      promptImpl: async () => {
        await firstTurn;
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
      const first = bridge.sendPrompt(
        session.sessionId,
        {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'first' }],
        },
        undefined,
        { promptId: 'first' },
      );
      await vi.waitFor(() => expect(handle.agent.promptCalls).toHaveLength(1));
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
        { promptId: 'second', deadlineMs: 200 },
      );
      finishFirst();
      await first;
      await vi.waitFor(() => expect(setModelCalls).toEqual(['beta']));
      // The prompt's deadline rejects it while the applying switch is held.
      await expect(second).rejects.toMatchObject({
        name: 'PromptDeadlineExceededError',
      });
      releaseApply();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(handle.agent.promptCalls).toHaveLength(1);
    } finally {
      releaseApply();
      finishFirst();
      await bridge.shutdown();
    }
  });

  it('does not dispatch a queued prompt when its session starts closing while waiting for a model switch', async () => {
    let finishFirst!: () => void;
    const firstTurn = new Promise<void>((resolve) => {
      finishFirst = resolve;
    });
    let releaseApply!: () => void;
    const applyGate = new Promise<void>((resolve) => {
      releaseApply = resolve;
    });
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
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const first = bridge.sendPrompt(
        session.sessionId,
        {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'first' }],
        },
        undefined,
        { promptId: 'first' },
      );
      await vi.waitFor(() => expect(handle.agent.promptCalls).toHaveLength(1));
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
        { promptId: 'second' },
      );
      finishFirst();
      await first;
      await vi.waitFor(() => expect(setModelCalls).toEqual(['beta']));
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
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(handle.agent.promptCalls).toHaveLength(1);
      releaseClose();
      await closing;
    } finally {
      releaseClose();
      releaseApply();
      finishFirst();
      await bridge.shutdown();
    }
  });

  it('clears a held intent when a guarded switch fails with a non-refusal error', async () => {
    let finishTurn!: () => void;
    const turn = new Promise<void>((resolve) => {
      finishTurn = resolve;
    });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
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

  it('restores a pending intent when a config-driven model change fails', async () => {
    let finishTurn!: () => void;
    const turn = new Promise<void>((resolve) => {
      finishTurn = resolve;
    });
    const order: string[] = [];
    const handle = makeChannel({
      promptImpl: async () => {
        await turn;
        return { stopReason: 'end_turn' };
      },
      extMethodImpl: async (_method, params) => statusPayload(params),
    });
    vi.spyOn(handle.agent, 'setSessionConfigOption').mockRejectedValueOnce(
      new Error('config denied'),
    );
    Object.assign(handle.agent, {
      unstable_setSessionModel: async (req: RecordedSetModelCall) => {
        order.push(req.modelId);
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
      await expect(
        bridge.setSessionConfigOption(
          session.sessionId,
          {
            sessionId: session.sessionId,
            configId: 'model',
            value: 'model-a',
          } as never,
          { clientId: session.clientId },
        ),
      ).rejects.toThrow();
      const after = await bridge.getSessionContextStatus(session.sessionId);
      const pendingAfter = after.state['modelBoundary'] as {
        id?: string;
        modelId?: string;
      };
      expect(pendingAfter.id).toBe(pendingBefore.id);
      expect(pendingAfter.modelId).toBe('beta');
      finishTurn();
      await prompt;
      await vi.waitFor(() => expect(order).toEqual(['beta']));
    } finally {
      finishTurn();
      await bridge.shutdown();
    }
  });

  it('drops a held intent when a config-driven model change times out', async () => {
    let finishTurn!: () => void;
    const turn = new Promise<void>((resolve) => {
      finishTurn = resolve;
    });
    const order: string[] = [];
    const handle = makeChannel({
      promptImpl: async () => {
        await turn;
        return { stopReason: 'end_turn' };
      },
      extMethodImpl: async (_method, params) => statusPayload(params),
    });
    vi.spyOn(handle.agent, 'setSessionConfigOption').mockImplementation(
      () => new Promise(() => {}),
    );
    Object.assign(handle.agent, {
      unstable_setSessionModel: async (req: RecordedSetModelCall) => {
        order.push(req.modelId);
        return {};
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      initializeTimeoutMs: 60,
    });
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const prompt = bridge.sendPrompt(session.sessionId, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'test' }],
      });
      await vi.waitFor(() => expect(handle.agent.promptCalls).toHaveLength(1));
      await bridge.setSessionModel(session.sessionId, {
        sessionId: session.sessionId,
        modelId: 'beta',
        _meta: boundaryMeta(),
      });
      await expect(
        bridge.setSessionConfigOption(
          session.sessionId,
          {
            sessionId: session.sessionId,
            configId: 'model',
            value: 'model-a',
          } as never,
          { clientId: session.clientId },
        ),
      ).rejects.toMatchObject({ name: 'BridgeTimeoutError' });
      const after = await bridge.getSessionContextStatus(session.sessionId);
      expect(after.state['modelBoundary']).not.toHaveProperty('id');
      finishTurn();
      await prompt;
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(order).toEqual([]);
    } finally {
      finishTurn();
      await bridge.shutdown();
    }
  });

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

  it('clears a pending intent for a guarded switch requested behind a busy model FIFO', async () => {
    let finishTurn!: () => void;
    const turn = new Promise<void>((resolve) => {
      finishTurn = resolve;
    });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const order: string[] = [];
    let modelCalls = 0;
    const handle = makeChannel({
      promptImpl: async () => {
        order.push('prompt');
        await turn;
        return { stopReason: 'end_turn' };
      },
      extMethodImpl: async (_method, params) => guardedStatusPayload(params),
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
      expect(guard?.token).toBeTruthy();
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
      finishTurn();
      await prompt;
      await new Promise((resolve) => setTimeout(resolve, 10));
      releaseFirst();
      await occupying;
      await guarded;
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(order).toEqual(['first', 'prompt', 'model-a']);
    } finally {
      releaseFirst();
      finishTurn();
      await bridge.shutdown();
    }
  });

  it('keeps a newer pending intent queued while an immediate switch applies', async () => {
    let finishTurn!: () => void;
    const turn = new Promise<void>((resolve) => {
      finishTurn = resolve;
    });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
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

  it('restores a pending intent when a guarded switch is refused while a turn is busy', async () => {
    let finish!: () => void;
    const turn = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const setModelCalls: string[] = [];
    const handle = makeChannel({
      promptImpl: async () => {
        await turn;
        return { stopReason: 'end_turn' };
      },
      extMethodImpl: async (_method, params) => guardedStatusPayload(params),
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
      await expect(
        bridge.setSessionModel(session.sessionId, {
          sessionId: session.sessionId,
          modelId: 'model-a',
          _meta: {
            [SESSION_MODEL_PERSIST_DEFAULT_META_KEY]: false,
            [MODEL_SWITCH_GUARD_META_KEY]: guard?.token,
          },
        }),
      ).rejects.toMatchObject({ name: 'SessionBusyError' });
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
      finish();
      await prompt;
      await vi.waitFor(() => expect(setModelCalls).toEqual(['model-b']));
    } finally {
      finish();
      await bridge.shutdown();
    }
  });

  it('drains a restored pending intent when a guarded switch is refused after the turn ends', async () => {
    let finishTurn!: () => void;
    const turn = new Promise<void>((resolve) => {
      finishTurn = resolve;
    });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let modelsAvailable = true;
    const order: string[] = [];
    let modelCalls = 0;
    const handle = makeChannel({
      promptImpl: async () => {
        order.push('prompt');
        await turn;
        return { stopReason: 'end_turn' };
      },
      extMethodImpl: async (_method, params) =>
        modelsAvailable ? guardedStatusPayload(params) : statusPayload(params),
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
      expect(guard?.token).toBeTruthy();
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
      // The guarded switch takes the pending intent and waits behind the
      // busy FIFO; the turn ends before its slot starts and its token then
      // mismatches.
      const guarded = bridge.setSessionModel(session.sessionId, {
        sessionId: session.sessionId,
        modelId: 'model-a',
        _meta: {
          [SESSION_MODEL_PERSIST_DEFAULT_META_KEY]: false,
          [MODEL_SWITCH_GUARD_META_KEY]: guard?.token,
        },
      });
      finishTurn();
      await prompt;
      modelsAvailable = false;
      await new Promise((resolve) => setTimeout(resolve, 10));
      releaseFirst();
      await occupying;
      await expect(guarded).rejects.toMatchObject({ name: 'SessionBusyError' });
      await vi.waitFor(() =>
        expect(order).toEqual(['first', 'prompt', 'model-b']),
      );
      const after = await bridge.getSessionContextStatus(session.sessionId);
      expect(after.state['modelBoundary']).not.toHaveProperty('id');
    } finally {
      releaseFirst();
      finishTurn();
      await bridge.shutdown();
    }
  });

  it('clears a pending intent when the child promotes a model update', async () => {
    let finishTurn!: () => void;
    const turn = new Promise<void>((resolve) => {
      finishTurn = resolve;
    });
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
    let finishTurn!: () => void;
    const turn = new Promise<void>((resolve) => {
      finishTurn = resolve;
    });
    let releaseApply!: () => void;
    const applyGate = new Promise<void>((resolve) => {
      releaseApply = resolve;
    });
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
    let releaseApply!: () => void;
    const applyGate = new Promise<void>((resolve) => {
      releaseApply = resolve;
    });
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
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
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

    it('publishes monotonic revisions and clears the id on cancel', () => {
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
      void boundary.select(
        owner,
        {
          sessionId: 'session-1',
          modelId: '',
          _meta: { cancelPendingModel: id },
        },
        async () => ({}),
      );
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
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      void Promise.resolve().then(() => {
        void boundary.select(
          owner,
          {
            sessionId: 'session-1',
            modelId: 'beta',
            _meta: { modelAtTurnBoundary: true },
          },
          () => gate.then(() => ({})),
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
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let applied = false;
      const { boundary, owner } = setupBeta(async () => {
        applied = true;
        await gate;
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
