/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SetSessionModelRequest } from '@agentclientprotocol/sdk';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { SessionBusyError, SessionNotFoundError } from './bridgeErrors.js';
import { SESSION_MODEL_PERSIST_DEFAULT_META_KEY } from './bridgeTypes.js';
import { makeBridge, makeChannel, WS_A } from './internal/testUtils.js';
import { BridgeTimeoutError, SERVE_STATUS_EXT_METHODS } from './status.js';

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
    availableModels: [{ ...target, modelId: 'route:a' }, target],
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
          qwenModelSwitchGuard: token,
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
  });
});
