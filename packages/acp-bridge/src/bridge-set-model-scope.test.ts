/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { SESSION_MODEL_PERSIST_DEFAULT_META_KEY } from './bridgeTypes.js';
import { makeBridge, makeChannel, WS_A } from './internal/testUtils.js';
import {
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
} from './status.js';

interface RecordedSetModelCall {
  sessionId: string;
  modelId: string;
  _meta?: Record<string, unknown> | null;
}

const admittedBackgroundTurn = {
  turnId: 'bg-turn-1',
  taskId: 'Explore-1',
  kind: 'agent',
  sourceTurnId: 'user-1',
  toolUseId: 'call-1',
  label: 'Explore',
  startedAt: 1000,
};

function statusPayload(params: Record<string, unknown>) {
  return {
    v: 1,
    sessionId: params['sessionId'],
    workspaceCwd: WS_A,
    state: {},
  };
}

function setupSetModelBridge() {
  const setModelCalls: RecordedSetModelCall[] = [];
  const handle = makeChannel();
  (
    handle.agent as unknown as {
      unstable_setSessionModel: (
        params: RecordedSetModelCall,
      ) => Promise<Record<string, unknown>>;
    }
  ).unstable_setSessionModel = async (params) => {
    setModelCalls.push({
      sessionId: params.sessionId,
      modelId: params.modelId,
      _meta: params._meta,
    });
    return {};
  };
  const bridge = makeBridge({
    channelFactory: async () => handle.channel,
  });
  return { bridge, setModelCalls };
}

describe('bridge session/set_model persistDefault metadata', () => {
  it('sends explicit persistDefault: true when applying modelServiceId on spawnOrAttach', async () => {
    const { bridge, setModelCalls } = setupSetModelBridge();
    try {
      const session = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        modelServiceId: 'qwen-route:v1:abcdefghijklmnop',
      });
      expect(session.modelApplied).toBe(true);
      expect(setModelCalls).toEqual([
        {
          sessionId: session.sessionId,
          modelId: 'qwen-route:v1:abcdefghijklmnop',
          _meta: {
            [SESSION_MODEL_PERSIST_DEFAULT_META_KEY]: true,
          },
        },
      ]);
    } finally {
      await bridge.shutdown();
    }
  });

  it('cancels only the selected intent and fences an already queued prompt on the replacement', async () => {
    let finish!: () => void;
    let release!: () => void;
    const turn = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const switching = new Promise<void>((resolve) => {
      release = resolve;
    });
    const order: string[] = [];
    const handle = makeChannel({
      promptImpl: async () => {
        order.push('prompt');
        await turn;
        return { stopReason: 'end_turn' };
      },
      extMethodImpl: async (_method, params) => ({
        v: 1,
        sessionId: params['sessionId'],
        workspaceCwd: WS_A,
        state: {},
      }),
    });
    Object.assign(handle.agent, {
      unstable_setSessionModel: async (req: RecordedSetModelCall) => {
        order.push(req.modelId);
        await switching;
        order.push('confirmed');
        return {};
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    try {
      const { sessionId } = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const send = () =>
        bridge.sendPrompt(sessionId, {
          sessionId,
          prompt: [{ type: 'text', text: 'test' }],
        });
      const select = (modelId: string, cancelPendingModel?: string) =>
        bridge.setSessionModel(sessionId, {
          sessionId,
          modelId,
          _meta: {
            modelAtTurnBoundary: true,
            cancelPendingModel,
            [SESSION_MODEL_PERSIST_DEFAULT_META_KEY]: false,
          },
        });
      const first = send();
      await vi.waitFor(() => expect(order).toEqual(['prompt']));
      const second = send();
      const pending = async () =>
        (await bridge.getSessionContextStatus(sessionId)).state[
          'modelBoundary'
        ] as { id?: string; modelId?: string };
      await select('a');
      const a = await pending();
      expect(a.modelId).toBe('a');
      await select('', a.id);
      expect((await pending()).id).toBeUndefined();
      await select('b');
      await select('c');
      await select('', a.id);
      expect((await pending()).modelId).toBe('c');
      expect(handle.agent.cancelCalls).toHaveLength(0);
      expect(order).toEqual(['prompt']);
      finish();
      await first;
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(order).toEqual(['prompt', 'c']);
      release();
      await second;
      expect(order).toEqual(['prompt', 'c', 'confirmed', 'prompt']);
      expect((await pending()).id).toBeUndefined();
    } finally {
      finish();
      release();
      await bridge.shutdown();
    }
  });

  it('clears an older pending intent when a legacy immediate switch is applied', async () => {
    let finish!: () => void;
    const turn = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const order: string[] = [];
    const handle = makeChannel({
      promptImpl: async () => {
        order.push('prompt');
        await turn;
        return { stopReason: 'end_turn' };
      },
      extMethodImpl: async (_method, params) => ({
        v: 1,
        sessionId: params['sessionId'],
        workspaceCwd: WS_A,
        state: {},
      }),
    });
    Object.assign(handle.agent, {
      unstable_setSessionModel: async (req: RecordedSetModelCall) => {
        order.push(req.modelId);
        return {};
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const abort = new AbortController();
    const pendingEvents: Array<{ data?: Record<string, unknown> }> = [];
    let consumer: Promise<unknown> | undefined;
    try {
      const { sessionId } = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      consumer = (async () => {
        for await (const event of bridge.subscribeEvents(sessionId, {
          signal: abort.signal,
          lastEventId: 0,
        })) {
          const typed = event as {
            type?: string;
            data?: Record<string, unknown>;
          };
          if (typed.type === 'model_pending_changed') pendingEvents.push(typed);
        }
      })().catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 50));
      const pending = async () =>
        (await bridge.getSessionContextStatus(sessionId)).state[
          'modelBoundary'
        ] as { id?: string; modelId?: string };
      const prompt = bridge.sendPrompt(sessionId, {
        sessionId,
        prompt: [{ type: 'text', text: 'test' }],
      });
      await vi.waitFor(() => expect(order).toEqual(['prompt']));
      await bridge.setSessionModel(sessionId, {
        sessionId,
        modelId: 'beta',
        _meta: {
          modelAtTurnBoundary: true,
          [SESSION_MODEL_PERSIST_DEFAULT_META_KEY]: false,
        },
      });
      await vi.waitFor(() => expect(pendingEvents).toHaveLength(1));
      await bridge.setSessionModel(sessionId, { sessionId, modelId: 'gamma' });
      await vi.waitFor(() => expect(pendingEvents).toHaveLength(2));
      expect(pendingEvents[1]?.data?.['id']).toBeUndefined();
      expect((await pending()).id).toBeUndefined();
      expect(order).toEqual(['prompt', 'gamma']);
      await bridge.setSessionModel(sessionId, { sessionId, modelId: 'delta' });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(pendingEvents).toHaveLength(2);
      finish();
      await prompt;
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(order).toEqual(['prompt', 'gamma', 'delta']);
    } finally {
      abort.abort();
      await consumer;
      finish();
      await bridge.shutdown();
    }
  });

  it('clears pending intent when an attach applies modelServiceId', async () => {
    let finish!: () => void;
    const turn = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const order: string[] = [];
    const handle = makeChannel({
      promptImpl: async () => {
        order.push('prompt');
        await turn;
        return { stopReason: 'end_turn' };
      },
      extMethodImpl: async (_method, params) => ({
        v: 1,
        sessionId: params['sessionId'],
        workspaceCwd: WS_A,
        state: {},
      }),
    });
    Object.assign(handle.agent, {
      unstable_setSessionModel: async (req: RecordedSetModelCall) => {
        order.push(req.modelId);
        return {};
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    try {
      const first = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const pending = async () =>
        (await bridge.getSessionContextStatus(first.sessionId)).state[
          'modelBoundary'
        ] as { id?: string; modelId?: string };
      const prompt = bridge.sendPrompt(first.sessionId, {
        sessionId: first.sessionId,
        prompt: [{ type: 'text', text: 'test' }],
      });
      await vi.waitFor(() => expect(order).toEqual(['prompt']));
      await bridge.setSessionModel(first.sessionId, {
        sessionId: first.sessionId,
        modelId: 'beta',
        _meta: {
          modelAtTurnBoundary: true,
          [SESSION_MODEL_PERSIST_DEFAULT_META_KEY]: false,
        },
      });
      expect((await pending()).id).toBeDefined();
      const attached = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        modelServiceId: 'gamma',
      });
      expect(attached.attached).toBe(true);
      expect(attached.sessionId).toBe(first.sessionId);
      expect((await pending()).id).toBeUndefined();
      expect(order).toEqual(['prompt', 'gamma']);
      finish();
      await prompt;
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(order).toEqual(['prompt', 'gamma']);
    } finally {
      finish();
      await bridge.shutdown();
    }
  });

  it('defaults persistDefault to true on setSessionModel and honors explicit false', async () => {
    const { bridge, setModelCalls } = setupSetModelBridge();
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await bridge.setSessionModel(session.sessionId, {
        sessionId: session.sessionId,
        modelId: 'qwen3-coder',
      });
      await bridge.setSessionModel(session.sessionId, {
        sessionId: session.sessionId,
        modelId: 'qwen3-coder-transient',
        _meta: {
          [SESSION_MODEL_PERSIST_DEFAULT_META_KEY]: false,
          source: 'override',
        },
      });
      expect(setModelCalls).toEqual([
        {
          sessionId: session.sessionId,
          modelId: 'qwen3-coder',
          _meta: {
            [SESSION_MODEL_PERSIST_DEFAULT_META_KEY]: true,
          },
        },
        {
          sessionId: session.sessionId,
          modelId: 'qwen3-coder-transient',
          _meta: {
            [SESSION_MODEL_PERSIST_DEFAULT_META_KEY]: false,
            source: 'override',
          },
        },
      ]);
    } finally {
      await bridge.shutdown();
    }
  });
});

describe('bridge session/set_model turn-boundary drain guards', () => {
  it('publishes model_switch_failed and skips dispatch when the drain precheck rejects', async () => {
    let finish!: () => void;
    const turn = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let releaseClose!: () => void;
    const closeGate = new Promise<Record<string, unknown>>((resolve) => {
      releaseClose = () => resolve({ closed: true });
    });
    const setModelCalls: string[] = [];
    const handle = makeChannel({
      promptImpl: async () => {
        await turn;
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
        return {};
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const abort = new AbortController();
    const events: Array<{
      type?: string;
      data?: Record<string, unknown>;
      originatorClientId?: string;
    }> = [];
    let consumer: Promise<unknown> | undefined;
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      consumer = (async () => {
        for await (const event of bridge.subscribeEvents(session.sessionId, {
          signal: abort.signal,
          lastEventId: 0,
        })) {
          events.push(event as (typeof events)[number]);
        }
      })().catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 20));

      const prompt = bridge.sendPrompt(session.sessionId, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'test' }],
      });
      await vi.waitFor(() => expect(handle.agent.promptCalls).toHaveLength(1));
      const queued = await bridge.setSessionModel(
        session.sessionId,
        {
          sessionId: session.sessionId,
          modelId: 'beta',
          _meta: {
            modelAtTurnBoundary: true,
            [SESSION_MODEL_PERSIST_DEFAULT_META_KEY]: false,
          },
        },
        { clientId: session.clientId },
      );
      expect(
        (queued._meta as Record<string, unknown> | null | undefined)?.[
          'modelBoundary'
        ],
      ).toMatchObject({ modelId: 'beta' });

      // Hold the agent's close acknowledgement so the prompt settles while
      // entry.closing is already true.
      const closing = bridge.closeSession(session.sessionId);
      await vi.waitFor(() =>
        expect(handle.agent.extMethodCalls).toContainEqual(
          expect.objectContaining({
            method: SERVE_CONTROL_EXT_METHODS.sessionClose,
          }),
        ),
      );
      finish();
      await prompt;
      await vi.waitFor(() =>
        expect(events.some((e) => e.type === 'model_switch_failed')).toBe(true),
      );
      const failed = events.find((e) => e.type === 'model_switch_failed');
      expect(failed?.data).toMatchObject({
        sessionId: session.sessionId,
        requestedModelId: 'beta',
        error: `No session with id "${session.sessionId}"`,
      });
      expect(failed?.originatorClientId).toBe(session.clientId);
      expect(setModelCalls).toEqual([]);

      releaseClose();
      await closing;
    } finally {
      releaseClose();
      finish();
      abort.abort();
      await consumer;
      await bridge.shutdown();
    }
  });

  it('drops a detached originator when a pending switch drains and keeps an attached one', async () => {
    const turns: Array<() => void> = [];
    const setModelCalls: string[] = [];
    const handle = makeChannel({
      promptImpl: async () => {
        await new Promise<void>((resolve) => turns.push(resolve));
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
    const abort = new AbortController();
    const switched: Array<{ modelId?: string; originatorClientId?: string }> =
      [];
    let consumer: Promise<unknown> | undefined;
    try {
      const owner = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const attacher = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      expect(attacher.sessionId).toBe(owner.sessionId);
      consumer = (async () => {
        for await (const event of bridge.subscribeEvents(owner.sessionId, {
          signal: abort.signal,
          lastEventId: 0,
        })) {
          const typed = event as {
            type?: string;
            data?: Record<string, unknown>;
            originatorClientId?: string;
          };
          if (typed.type === 'model_switched') {
            switched.push({
              modelId: typed.data?.['modelId'] as string | undefined,
              originatorClientId: typed.originatorClientId,
            });
          }
        }
      })().catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 20));

      const send = () =>
        bridge.sendPrompt(owner.sessionId, {
          sessionId: owner.sessionId,
          prompt: [{ type: 'text', text: 'test' }],
        });

      // First turn: the attacher queues the switch and detaches before it drains.
      const firstPrompt = send();
      await vi.waitFor(() => expect(turns).toHaveLength(1));
      await bridge.setSessionModel(
        owner.sessionId,
        {
          sessionId: owner.sessionId,
          modelId: 'beta',
          _meta: {
            modelAtTurnBoundary: true,
            [SESSION_MODEL_PERSIST_DEFAULT_META_KEY]: false,
          },
        },
        { clientId: attacher.clientId },
      );
      await bridge.detachClient(owner.sessionId, attacher.clientId);
      turns[0]!();
      await firstPrompt;
      await vi.waitFor(() =>
        expect(switched.map((s) => s.modelId)).toEqual(['beta']),
      );
      expect(switched[0]?.originatorClientId).toBeUndefined();

      // Second turn: the still-attached owner queues the next switch.
      const secondPrompt = send();
      await vi.waitFor(() => expect(turns).toHaveLength(2));
      await bridge.setSessionModel(
        owner.sessionId,
        {
          sessionId: owner.sessionId,
          modelId: 'gamma',
          _meta: {
            modelAtTurnBoundary: true,
            [SESSION_MODEL_PERSIST_DEFAULT_META_KEY]: false,
          },
        },
        { clientId: owner.clientId },
      );
      turns[1]!();
      await secondPrompt;
      await vi.waitFor(() =>
        expect(switched.map((s) => s.modelId)).toEqual(['beta', 'gamma']),
      );
      expect(switched[1]?.originatorClientId).toBe(owner.clientId);
      expect(setModelCalls).toEqual(['beta', 'gamma']);
    } finally {
      for (const release of turns) release();
      abort.abort();
      await consumer;
      await bridge.shutdown();
    }
  });

  it('queues a switch during a goal turn and applies it when the goal ends', async () => {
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
      await handle.agentConnection.extNotification('_qwencode/start_turn', {
        sessionId: session.sessionId,
        source: 'goal',
        turnId: 'goal-turn-1',
      });
      const queued = await bridge.setSessionModel(session.sessionId, {
        sessionId: session.sessionId,
        modelId: 'beta',
        _meta: {
          modelAtTurnBoundary: true,
          [SESSION_MODEL_PERSIST_DEFAULT_META_KEY]: false,
        },
      });
      expect(
        (queued._meta as Record<string, unknown> | null | undefined)?.[
          'modelBoundary'
        ],
      ).toMatchObject({ modelId: 'beta' });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(setModelCalls).toEqual([]);

      await handle.agentConnection.extNotification('_qwencode/end_turn', {
        sessionId: session.sessionId,
        source: 'goal',
        turnId: 'goal-turn-1',
        promptId: 'goal-prompt-1',
        reason: 'end_turn',
      });
      await vi.waitFor(() => expect(setModelCalls).toEqual(['beta']));
    } finally {
      await bridge.shutdown();
    }
  });

  it('queues a switch during an admitted background turn and applies it when the turn ends', async () => {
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
      await expect(
        handle.agentConnection.extMethod('_qwencode/start_turn', {
          sessionId: session.sessionId,
          source: 'background_notification',
          ...admittedBackgroundTurn,
        }),
      ).resolves.toEqual({ accepted: true });
      const queued = await bridge.setSessionModel(session.sessionId, {
        sessionId: session.sessionId,
        modelId: 'beta',
        _meta: {
          modelAtTurnBoundary: true,
          [SESSION_MODEL_PERSIST_DEFAULT_META_KEY]: false,
        },
      });
      expect(
        (queued._meta as Record<string, unknown> | null | undefined)?.[
          'modelBoundary'
        ],
      ).toMatchObject({ modelId: 'beta' });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(setModelCalls).toEqual([]);

      await handle.agentConnection.extNotification('_qwencode/end_turn', {
        sessionId: session.sessionId,
        source: 'background_notification',
        reason: 'end_turn',
        turnId: admittedBackgroundTurn.turnId,
      });
      await vi.waitFor(() => expect(setModelCalls).toEqual(['beta']));
    } finally {
      await bridge.shutdown();
    }
  });

  it('holds background turn admission until a draining model switch finishes applying', async () => {
    let finish!: () => void;
    const turn = new Promise<void>((resolve) => {
      finish = resolve;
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
      const prompt = bridge.sendPrompt(
        session.sessionId,
        {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'test' }],
        },
        undefined,
        { promptId: 'user-1' },
      );
      await vi.waitFor(() => expect(handle.agent.promptCalls).toHaveLength(1));
      await bridge.setSessionModel(session.sessionId, {
        sessionId: session.sessionId,
        modelId: 'beta',
        _meta: {
          modelAtTurnBoundary: true,
          [SESSION_MODEL_PERSIST_DEFAULT_META_KEY]: false,
        },
      });
      finish();
      await prompt;
      // The prompt settled, so the pending switch is now applying (and hangs).
      await vi.waitFor(() => expect(setModelCalls).toEqual(['beta']));

      const start = handle.agentConnection.extMethod('_qwencode/start_turn', {
        sessionId: session.sessionId,
        source: 'background_notification',
        afterPromptId: 'user-1',
        ...admittedBackgroundTurn,
      });
      const early = await Promise.race([
        start.then(() => 'settled'),
        new Promise<string>((resolve) =>
          setTimeout(() => resolve('waiting'), 30),
        ),
      ]);
      expect(early).toBe('waiting');
      expect(
        bridge.getSessionSummary(session.sessionId).backgroundTurn,
      ).toBeUndefined();

      releaseApply();
      await expect(start).resolves.toEqual({ accepted: true });
      expect(
        bridge.getSessionSummary(session.sessionId).backgroundTurn,
      ).toMatchObject({ turnId: admittedBackgroundTurn.turnId });
    } finally {
      releaseApply();
      finish();
      await bridge.shutdown();
    }
  });

  it('refuses background admission without leaving backgroundTurn when the model fence outlives the wait budget', async () => {
    let finish!: () => void;
    const turn = new Promise<void>((resolve) => {
      finish = resolve;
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
      const prompt = bridge.sendPrompt(
        session.sessionId,
        {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'test' }],
        },
        undefined,
        { promptId: 'user-1' },
      );
      await vi.waitFor(() => expect(handle.agent.promptCalls).toHaveLength(1));
      await bridge.setSessionModel(session.sessionId, {
        sessionId: session.sessionId,
        modelId: 'beta',
        _meta: {
          modelAtTurnBoundary: true,
          [SESSION_MODEL_PERSIST_DEFAULT_META_KEY]: false,
        },
      });
      finish();
      await prompt;
      await vi.waitFor(() => expect(setModelCalls).toEqual(['beta']));

      const start = handle.agentConnection.extMethod('_qwencode/start_turn', {
        sessionId: session.sessionId,
        source: 'background_notification',
        afterPromptId: 'user-1',
        ...admittedBackgroundTurn,
      });
      await expect(start).resolves.toEqual({ accepted: false });
      expect(
        bridge.getSessionSummary(session.sessionId).backgroundTurn,
      ).toBeUndefined();
      releaseApply();
      await new Promise((resolve) => setTimeout(resolve, 10));
    } finally {
      releaseApply();
      finish();
      await bridge.shutdown();
    }
  });

  it('rejects a context status read that raced with the session closing', async () => {
    let releaseStatus!: () => void;
    const statusGate = new Promise<void>((resolve) => {
      releaseStatus = resolve;
    });
    let statusReads = 0;
    const handle = makeChannel({
      extMethodImpl: async (method, params) => {
        if (method === SERVE_STATUS_EXT_METHODS.sessionContext) {
          statusReads++;
          await statusGate;
        }
        if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
          return { closed: true };
        }
        return statusPayload(params);
      },
    });
    // Keep a sibling session on the channel so closing the target removes
    // its live entry without tearing down the shared transport.
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      sessionScope: 'thread',
    });
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const before = statusReads;
      const read = bridge.getSessionContextStatus(session.sessionId);
      await vi.waitFor(() => expect(statusReads).toBe(before + 1));
      await bridge.closeSession(session.sessionId);
      releaseStatus();
      await expect(read).rejects.toMatchObject({
        name: 'SessionNotFoundError',
      });
    } finally {
      releaseStatus();
      await bridge.shutdown();
    }
  });
});
