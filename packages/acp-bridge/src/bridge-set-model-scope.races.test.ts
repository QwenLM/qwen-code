/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  MODEL_SWITCH_GUARD_META_KEY,
  PROMPT_CANCEL_METHOD,
  PROMPT_CANCEL_REASON_META_KEY,
  SESSION_MODEL_PERSIST_DEFAULT_META_KEY,
} from './bridgeTypes.js';
import { makeBridge, makeChannel, WS_A } from './internal/testUtils.js';
import {
  ModelTurnBoundary,
  type ModelTurnBoundaryOwner,
} from './session/model-turn-boundary.js';
import { SERVE_CONTROL_EXT_METHODS } from './status.js';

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
  it('preserves pre-dispatch cancellation intent while waiting for a model switch', async () => {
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
      // A cancellation that lands before forward still reaches the child:
      // the prompt is forwarded and the cancel handshake carries the intent.
      void second.catch(() => {});
      await vi.waitFor(() => expect(handle.agent.promptCalls).toHaveLength(2));
      await vi.waitFor(() =>
        expect(handle.agent.extMethodCalls).toContainEqual({
          method: PROMPT_CANCEL_METHOD,
          params: {
            sessionId: session.sessionId,
            _meta: { [PROMPT_CANCEL_REASON_META_KEY]: 'user' },
          },
        }),
      );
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

  it('keeps deadline settlement while a queued prompt waits for a model switch', async () => {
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
      // Let the second prompt block on the applying switch until its deadline.
      await new Promise((resolve) => setTimeout(resolve, 260));
      releaseApply();
      await expect(second).rejects.toMatchObject({
        name: 'PromptDeadlineExceededError',
      });
      await vi.waitFor(() => expect(handle.agent.promptCalls).toHaveLength(2));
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

  describe('ModelTurnBoundary', () => {
    it('keeps the applying fence when a fast-failing newer apply follows a slow one', async () => {
      const boundary = new ModelTurnBoundary();
      const owner = {
        sessionId: 'session-1',
        events: { publish: vi.fn() },
        promptActive: false,
      } as unknown as ModelTurnBoundaryOwner;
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
  });
});
