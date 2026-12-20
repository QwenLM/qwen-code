/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SetSessionModelRequest } from '@agentclientprotocol/sdk';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { SessionBusyError, SessionNotFoundError } from '../../bridgeErrors.js';
import { makeBridge, makeChannel, WS_A } from '../../internal/testUtils.js';
import {
  guardedContext,
  modelSwitchTimeoutLabel,
  queueModelChange,
} from '../../model-switch-guard.js';
import {
  BridgeTimeoutError,
  SERVE_STATUS_EXT_METHODS,
  type ServeSessionContextStatus,
} from '../../status.js';
import {
  MODEL_SWITCH_GUARD_META_KEY,
  SESSION_MODEL_PERSIST_DEFAULT_META_KEY,
  SESSION_MODEL_SWITCH_ROUTE_META_KEY,
} from '../../bridgeTypes.js';

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  onTestFinished(release);
  return { wait, release };
}

async function setup(initializeTimeoutMs = 10_000) {
  const target = {
    modelId: 'route:b',
    _meta: {
      authType: 'openai',
      baseModelId: 'b',
      baseUrl: 'https://one.invalid',
      isRuntime: false,
    },
  };
  const models = {
    currentModelId: 'route:a',
    availableModels: [
      { ...target, modelId: 'route:a', _meta: { ...target._meta } },
      target,
    ],
  };
  const read = vi.fn(async () => {});
  const write = vi.fn(async (request: SetSessionModelRequest) => {
    models.currentModelId = request.modelId;
    return {};
  });
  const handle = makeChannel({
    extMethodImpl: async (method, params) => {
      if (method !== SERVE_STATUS_EXT_METHODS.sessionContext) return {};
      await read();
      return {
        v: 1,
        sessionId: params['sessionId'],
        workspaceCwd: `${WS_A}/worktree`,
        state: { models },
      };
    },
  });
  Object.assign(handle.agent, { unstable_setSessionModel: write });
  const bridge = makeBridge({
    initializeTimeoutMs,
    channelFactory: async () => handle.channel,
  });
  onTestFinished(async () => {
    await bridge.shutdown();
  });
  const { sessionId, clientId } = await bridge.spawnOrAttach({
    workspaceCwd: WS_A,
  });
  const context = () => bridge.getSessionContextStatus(sessionId);
  const prompt = () =>
    bridge.sendPrompt(
      sessionId,
      { sessionId, prompt: [{ type: 'text', text: 'hi' }] },
      undefined,
      { clientId },
    );
  const change = (
    token: unknown,
    modelId = target.modelId,
    persistDefault = false,
  ) =>
    bridge.setSessionModel(
      sessionId,
      {
        sessionId,
        modelId,
        _meta: {
          [MODEL_SWITCH_GUARD_META_KEY]: token,
          [SESSION_MODEL_PERSIST_DEFAULT_META_KEY]: persistDefault,
        },
      },
      { clientId },
    );
  const guard = async () => {
    const status = await context();
    expect(status.workspaceCwd).toBe(`${WS_A}/worktree`);
    expect(status.modelSwitchGuard?.workspaceCwd).toBe(WS_A);
    return status.modelSwitchGuard!.token;
  };
  return {
    guard,
    change,
    prompt,
    write,
    read,
    models,
    target,
    agent: handle.agent,
    bridge,
    clientId,
    sessionId,
  };
}

describe('overview model switch guard', () => {
  it('labels guarded switch timeouts separately from legacy calls', () => {
    const request = (meta?: Record<string, unknown>) => ({
      sessionId: 's',
      modelId: 'b',
      ...(meta ? { _meta: meta } : {}),
    });
    expect(
      modelSwitchTimeoutLabel(
        request({ [MODEL_SWITCH_GUARD_META_KEY]: 'token' }),
      ),
    ).toBe('guardedSetSessionModel');
    expect(modelSwitchTimeoutLabel(request())).toBe('setSessionModel');
    expect(modelSwitchTimeoutLabel(request({}))).toBe('setSessionModel');
  });

  it('omits guards for qwen-live and realtime voice sessions', () => {
    const status = {
      v: 1,
      sessionId: 's',
      workspaceCwd: WS_A,
      state: {
        models: {
          currentModelId: 'a',
          availableModels: [
            {
              modelId: 'a',
              _meta: {
                authType: 'openai',
                baseModelId: 'a',
                baseUrl: 'https://one.invalid/v1',
                isRuntime: false,
              },
            },
          ],
        },
      },
    } as unknown as ServeSessionContextStatus;
    expect(
      guardedContext({ sessionId: 's', workspaceCwd: WS_A }, status)
        .modelSwitchGuard,
    ).toBeDefined();
    for (const owner of [
      { sourceType: 'qwen-live' },
      { sourceId: 'realtime_voice:s' },
      { sourceType: 'standalone' },
    ])
      expect(
        guardedContext({ sessionId: 's', workspaceCwd: WS_A, ...owner }, status)
          .modelSwitchGuard,
      ).toBeUndefined();
    const malformed = {
      ...status,
      state: { models: { currentModelId: 'a', availableModels: null } },
      modelSwitchGuard: { workspaceCwd: WS_A, token: 'injected' },
    } as unknown as ServeSessionContextStatus;
    const clean = guardedContext(
      { sessionId: 's', workspaceCwd: WS_A },
      malformed,
    );
    expect(clean.modelSwitchGuard).toBeUndefined();
    const mismatched = guardedContext(
      { sessionId: 's', workspaceCwd: WS_A },
      { ...status, sessionId: 'other' },
    );
    expect(mismatched.modelSwitchGuard).toBeUndefined();
    expect(
      guardedContext({ sessionId: 's', workspaceCwd: WS_A }, status)
        .modelSwitchGuard?.token,
    ).not.toBe('injected');
  });

  it('refuses guarded writes for voice and standalone sources', async () => {
    const status = {
      v: 1,
      sessionId: 's',
      workspaceCwd: WS_A,
      state: {
        models: {
          currentModelId: 'a',
          availableModels: [
            {
              modelId: 'a',
              _meta: {
                authType: 'openai',
                baseModelId: 'a',
                baseUrl: 'https://one.invalid/v1',
                isRuntime: false,
              },
            },
          ],
        },
      },
    } as unknown as ServeSessionContextStatus;
    const request: SetSessionModelRequest = {
      sessionId: 's',
      modelId: 'a',
      _meta: {
        [MODEL_SWITCH_GUARD_META_KEY]: 'token',
        [SESSION_MODEL_PERSIST_DEFAULT_META_KEY]: false,
      },
    };
    const deps = {
      beginSideRequest: () => () => {},
      transportClosed: new Promise<never>(() => {}),
      readContext: async () => status,
      assertOwner: () => {},
      busy: () => false,
    };
    for (const owner of [
      { sourceType: 'qwen-live' },
      { sourceId: 'realtime_voice:s' },
      { sourceType: 'standalone' },
    ]) {
      const apply = vi.fn(async () => undefined);
      const entry = {
        sessionId: 's',
        workspaceCwd: WS_A,
        ...owner,
        modelChangeQueue: Promise.resolve(),
        promptQueue: Promise.resolve(),
        pendingPromptCount: 0,
        pendingAgentNotificationCount: 0,
        sideRequestCount: 0,
      };
      await expect(
        queueModelChange(entry, { ...request }, apply, deps),
      ).rejects.toBeInstanceOf(SessionBusyError);
      expect(apply).not.toHaveBeenCalled();
    }
  });

  it('refuses guarded switches when notification, background, side work or busy is active', async () => {
    const base = {
      sessionId: 's',
      workspaceCwd: WS_A,
      modelChangeQueue: Promise.resolve(),
      promptQueue: Promise.resolve(),
      pendingPromptCount: 0,
      pendingAgentNotificationCount: 0,
      sideRequestCount: 0,
    };
    const req: SetSessionModelRequest = {
      sessionId: 's',
      modelId: 'route:b',
      _meta: {
        [MODEL_SWITCH_GUARD_META_KEY]: 'token',
        [SESSION_MODEL_PERSIST_DEFAULT_META_KEY]: false,
      },
    };
    const deps = {
      beginSideRequest: () => () => {},
      transportClosed: new Promise<never>(() => {}),
      readContext: async () => {
        throw new Error('unexpected context read');
      },
      assertOwner: () => {},
      busy: () => false,
    };
    const cases = [
      [{ ...base, pendingAgentNotificationCount: 1 }, false],
      [{ ...base, backgroundTurn: {} }, false],
      [{ ...base, sideRequestCount: 1 }, false],
      [base, true],
    ] as const;
    for (const [entry, busy] of cases) {
      const apply = vi.fn(async () => undefined);
      await expect(
        queueModelChange(entry, { ...req }, apply, {
          ...deps,
          busy: () => busy,
        }),
      ).rejects.toBeInstanceOf(SessionBusyError);
      expect(apply).not.toHaveBeenCalled();
    }
    const apply = vi.fn(async () => undefined);
    await expect(
      queueModelChange(base, { ...req }, apply, {
        ...deps,
        assertOwner: () => {
          throw new Error('owner changed');
        },
      }),
    ).rejects.toBeInstanceOf(SessionBusyError);
    expect(apply).not.toHaveBeenCalled();
  });

  it('does not publish model_switch_failed for pre-apply guard refusals', async () => {
    const { guard, change, bridge, sessionId } = await setup();
    const token = await guard();
    await expect(change(`${token}stale`)).rejects.toBeInstanceOf(
      SessionBusyError,
    );
    const abort = new AbortController();
    const events: unknown[] = [];
    const consumer = (async () => {
      for await (const event of bridge.subscribeEvents(sessionId, {
        signal: abort.signal,
        lastEventId: 0,
      }))
        events.push(event);
    })().catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 50));
    abort.abort();
    await consumer;
    expect(
      events.some(
        (event) => (event as { type?: string }).type === 'model_switch_failed',
      ),
    ).toBe(false);
  });

  it('omits guards for runtime, missing, invalid or duplicate current routes', () => {
    const entry = { sessionId: 's', workspaceCwd: WS_A };
    const base = {
      v: 1,
      sessionId: 's',
      workspaceCwd: WS_A,
      state: {
        models: {
          currentModelId: 'a',
          availableModels: [
            {
              modelId: 'a',
              _meta: {
                authType: 'openai',
                baseModelId: 'a',
                baseUrl: 'https://one.invalid/v1',
                isRuntime: false,
              },
            },
          ],
        },
      },
    };
    const context = (mutate?: (value: typeof base) => void) => {
      const value = structuredClone(base);
      mutate?.(value);
      return guardedContext(entry, value as ServeSessionContextStatus)
        .modelSwitchGuard;
    };
    expect(context()).toBeDefined();
    expect(
      context((v) => {
        v.state.models.availableModels[0]!._meta.authType = 'qwen-subscription';
      }),
    ).toBeDefined();
    const invalid = [
      (v: typeof base) => {
        v.state.models.availableModels[0]!._meta.isRuntime = true;
      },
      (v: typeof base) => {
        v.state.models.currentModelId = 'missing';
      },
      (v: typeof base) => {
        v.state.models.availableModels.push(
          structuredClone(v.state.models.availableModels[0]!),
        );
      },
      (v: typeof base) => {
        v.state.models.availableModels[0]!._meta.baseUrl =
          'https://user:pass@one.invalid/v1';
      },
      (v: typeof base) => {
        v.state.models.availableModels[0]!._meta.baseUrl =
          'https://one.invalid/v1?key=hidden';
      },
      (v: typeof base) => {
        v.state.models.availableModels[0]!._meta.baseModelId = '';
      },
    ];
    for (const mutate of invalid) expect(context(mutate)).toBeUndefined();
  });

  it('treats malformed _meta as a legacy request', async () => {
    const { bridge, sessionId, clientId, target, write } = await setup();
    await expect(
      bridge.setSessionModel(
        sessionId,
        { sessionId, modelId: target.modelId, _meta: 'bad' as never },
        { clientId },
      ),
    ).resolves.toEqual({});
    expect(write).toHaveBeenCalledOnce();
    await expect(
      bridge.setSessionModel('missing', {
        sessionId: 'missing',
        modelId: 'x',
        _meta: 'oops' as never,
      }),
    ).rejects.toBeInstanceOf(SessionNotFoundError);
  });

  it('binds the live instance even across identical sessions and catalogs', async () => {
    const first = await setup();
    const next = await setup();
    expect(first.sessionId).toBe(next.sessionId);
    const token = await first.guard();
    expect(await next.guard()).not.toBe(token);
    await expect(next.change(token)).rejects.toBeInstanceOf(SessionBusyError);
    expect(next.write).not.toHaveBeenCalled();
  });

  it('rejects a retired owner without changing the legacy not-found response', async () => {
    const { guard, change, bridge, sessionId, clientId, write } = await setup();
    const token = await guard();
    await bridge.closeSession(sessionId, { clientId });
    await expect(change(token)).rejects.toBeInstanceOf(SessionBusyError);
    await expect(
      bridge.setSessionModel(sessionId, { sessionId, modelId: 'route:b' }),
    ).rejects.toBeInstanceOf(SessionNotFoundError);
    expect(write).not.toHaveBeenCalled();
  });

  it('rereads the whole catalog, not just the selection or cached context', async () => {
    const { guard, change, read, write, target } = await setup();
    const token = await guard();
    target._meta.baseUrl = 'https://two.invalid';
    expect(await guard()).toBe(token);
    expect(read).toHaveBeenCalledTimes(1);
    await expect(change(token)).rejects.toBeInstanceOf(SessionBusyError);
    expect(read).toHaveBeenCalledTimes(2);
    expect(write).not.toHaveBeenCalled();
  });

  it('refuses invalid metadata, persistence and unadvertised selectors', async () => {
    const { guard, change, write } = await setup();
    const token = await guard();
    await expect(change(null)).rejects.toBeInstanceOf(SessionBusyError);
    await expect(change(token, undefined, true)).rejects.toBeInstanceOf(
      SessionBusyError,
    );
    await expect(change(token, 'b')).rejects.toBeInstanceOf(SessionBusyError);
    expect(write).not.toHaveBeenCalled();
  });

  it.each(['ambiguous', 'runtime', 'subscription'])(
    'refuses a %s target even with a fresh token',
    async (kind) => {
      const { models, target, guard, change, write } = await setup();
      if (kind === 'ambiguous') models.availableModels.push(target);
      if (kind === 'runtime') target._meta.isRuntime = true;
      if (kind === 'subscription') target._meta.authType = 'qwen-subscription';
      await expect(change(await guard())).rejects.toBeInstanceOf(
        SessionBusyError,
      );
      expect(write).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      'missing base model',
      (meta: Record<string, unknown>) => delete meta['baseModelId'],
    ],
    [
      'endpoint query',
      (meta: Record<string, unknown>) => {
        meta['baseUrl'] = 'https://two.invalid/v1?key=hidden';
      },
    ],
    [
      'endpoint credentials',
      (meta: Record<string, unknown>) => {
        meta['baseUrl'] = 'https://user:pass@two.invalid/v1';
      },
    ],
    [
      'invalid env key',
      (meta: Record<string, unknown>) => {
        meta['envKey'] = 'bad-key';
      },
    ],
  ])('refuses an unsafe target: %s', async (_kind, mutate) => {
    const { target, guard, change, write } = await setup();
    mutate(target._meta as unknown as Record<string, unknown>);
    await expect(change(await guard())).rejects.toBeInstanceOf(
      SessionBusyError,
    );
    expect(write).not.toHaveBeenCalled();
  });

  it('serializes simultaneous writes and rejects the stale second selection without a queue cycle', async () => {
    const { guard, change, write, prompt, agent } = await setup();
    const token = await guard();
    const [first, second] = await Promise.allSettled([
      change(token),
      change(token),
    ]);
    expect(first.status).toBe('fulfilled');
    expect(second).toMatchObject({
      status: 'rejected',
      reason: expect.any(SessionBusyError),
    });
    expect(write).toHaveBeenCalledTimes(1);
    expect(
      write.mock.calls[0]?.[0]._meta?.[SESSION_MODEL_PERSIST_DEFAULT_META_KEY],
    ).toBe(false);
    expect(
      write.mock.calls[0]?.[0]._meta?.[SESSION_MODEL_SWITCH_ROUTE_META_KEY],
    ).toEqual({
      authType: 'openai',
      baseModelId: 'b',
      baseUrl: 'https://one.invalid',
      isRuntime: false,
    });
    await prompt();
    expect(agent.promptCalls).toHaveLength(1);
  });

  it('skips a prompt already running', async () => {
    const { guard, change, write, prompt, agent } = await setup();
    const token = await guard();
    const block = gate();
    const active = vi
      .spyOn(agent, 'prompt')
      .mockImplementationOnce(async () => {
        await block.wait;
        return { stopReason: 'end_turn' };
      });
    const turn = prompt();
    await vi.waitFor(() => expect(active).toHaveBeenCalled());
    await expect(change(token)).rejects.toBeInstanceOf(SessionBusyError);
    expect(write).not.toHaveBeenCalled();
    block.release();
    await turn;
  });

  it('rechecks busy after the fresh read if a prompt arrives meanwhile', async () => {
    const { guard, change, write, prompt, read } = await setup();
    const token = await guard();
    const block = gate();
    read.mockImplementationOnce(() => block.wait);
    const switching = change(token);
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    const turn = prompt();
    block.release();
    await expect(switching).rejects.toBeInstanceOf(SessionBusyError);
    expect(write).not.toHaveBeenCalled();
    await turn;
  });

  it('surfaces a fresh context read failure without writing and allows retry', async () => {
    const { guard, change, write, read } = await setup();
    const token = await guard();
    read.mockRejectedValueOnce(new Error('context temporarily unavailable'));
    await expect(change(token)).rejects.not.toBeInstanceOf(SessionBusyError);
    expect(write).not.toHaveBeenCalled();
    await change(token);
    expect(write).toHaveBeenCalledOnce();
  });

  it('holds a later prompt through timeout until ACP completes', async () => {
    const { guard, change, write, prompt, agent, models } = await setup(500);
    const block = gate();
    write.mockImplementationOnce(async (request) => {
      await block.wait;
      models.currentModelId = request.modelId;
      return {};
    });
    await expect(change(await guard())).rejects.toBeInstanceOf(
      BridgeTimeoutError,
    );
    expect(write).toHaveBeenCalledTimes(1);
    const turn = prompt();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(agent.promptCalls).toHaveLength(0);
    block.release();
    await turn;
    expect(agent.promptCalls).toHaveLength(1);
    await change(await guard());
    expect(write).toHaveBeenCalledTimes(2);
  });
});
