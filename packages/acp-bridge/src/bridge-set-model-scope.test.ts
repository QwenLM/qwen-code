/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { SESSION_MODEL_PERSIST_DEFAULT_META_KEY } from './bridgeTypes.js';
import { makeBridge, makeChannel, WS_A } from './internal/testUtils.js';

interface RecordedSetModelCall {
  sessionId: string;
  modelId: string;
  _meta?: Record<string, unknown> | null;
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
            modelDefaultScope: 'User',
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
        ] as { id?: string; modelId?: string; defaultScope?: string };
      await select('a');
      const a = await pending();
      expect(a.modelId).toBe('a');
      expect(a.defaultScope).toBeUndefined();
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
          modelDefaultScope: 'User',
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
          modelDefaultScope: 'User',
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

  it('rejects a boundary default-scope opt-in without a visible scope before dispatch', async () => {
    const { bridge, setModelCalls } = setupSetModelBridge();
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await expect(
        bridge.setSessionModel(session.sessionId, {
          sessionId: session.sessionId,
          modelId: 'beta',
          _meta: {
            [SESSION_MODEL_PERSIST_DEFAULT_META_KEY]: true,
            modelAtTurnBoundary: true,
          },
        }),
      ).rejects.toThrow('Missing model default scope');
      await expect(
        bridge.setSessionModel(session.sessionId, {
          sessionId: session.sessionId,
          modelId: 'beta',
          _meta: {
            [SESSION_MODEL_PERSIST_DEFAULT_META_KEY]: true,
            modelAtTurnBoundary: true,
            modelDefaultScope: 'Everyone',
          },
        }),
      ).rejects.toThrow('Missing model default scope');
      expect(setModelCalls).toEqual([]);
    } finally {
      await bridge.shutdown();
    }
  });
});
