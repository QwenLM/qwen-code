/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { withModelSwitchFixture } from '@qwen-code/core/test-utils';
import {
  makeFakeConfig, ConfigSource, HookEventName, HookType, switchModel,
  modelSwitchSaved, type Config, type Model, type ModelConfig, type ModelProvider,
} from '@qwen-code/core';
import type { ThreadCallContext, ThreadHostRequests } from '../contract/hostContext.js';
import type { ThreadSessionInternals } from '../contract/handlerContract.js';
import { setModel } from './modelHandlers.js';

function fixture() {
  let model = 'before';
  let identity = 'account';
  let saveOk = true;
  const refreshRuntimeContext = vi.fn();
  const setModelConfig = vi.fn(async () => true);
  const config = {
    getModel: () => model,
    getModelRequestIdentity: () => identity,
    getModelProviderManager: () => ({
      getModel: async (key: string) => ({ key }),
      setModelConfig,
    }),
    setModel: vi.fn(async (next: string) => { model = next; return saveOk; }),
    noteExplicitContextWindowChange: vi.fn(),
  } as unknown as Config;
  withModelSwitchFixture(config);
  const requests: Pick<ThreadHostRequests, 'changeModel'> = {};
  const session = {
    host: { requests },
    requireConfig: () => config,
    isTerminated: () => false,
    signal: new AbortController().signal,
    peekQueryRunner: () => ({ refreshRuntimeContext }),
  } as unknown as ThreadSessionInternals;
  return {
    config, requests, session, refreshRuntimeContext, setModelConfig,
    changeIdentity: () => { identity = 'other-account'; },
    failSave: () => { saveOk = false; },
  };
}
const ctx = {} as ThreadCallContext;

describe('host model changes', () => {
  it.each(['fallback', 'host'] as const)('cancels a waiting Pre through ThreadCallContext on %s', async (path) => {
    let persistedModel = '';
    const config = makeFakeConfig({ enableHooks: true, onModelChange: (model) => {
      persistedModel = model;
      return true;
    } });
    config.getModelProviderManager().setMainModelKey('before');
    vi.spyOn(config.getModelProviderManager(), 'getModel').mockResolvedValue(undefined);
    let entered!: () => void;
    let finish!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const waiting = new Promise<void>((resolve) => { finish = resolve; });
    const events: string[] = [];
    config.getHookSystem()!.registerHook({
      type: HookType.Runtime, name: 'waiting', source: ConfigSource.Runtime, action: async () => {
        events.push('Pre');
        entered();
        await waiting;
      },
    }, HookEventName.PreModelSwitch);
    config.getHookSystem()!.registerHook({
      type: HookType.Runtime, name: 'post', source: ConfigSource.Runtime, action: async () => { events.push('Post'); },
    }, HookEventName.PostModelSwitch);
    const requests: Pick<ThreadHostRequests, 'changeModel'> = path === 'host'
      ? { changeModel: async ({ config, model, isTemporary }, call, isCurrent) =>
        modelSwitchSaved(await switchModel(config, model, { signal: call?.signal, isCurrent, isTemporary })) }
      : {};
    const session = {
      host: { requests }, requireConfig: () => config,
      isTerminated: () => false, signal: new AbortController().signal,
      peekQueryRunner: () => undefined,
    } as unknown as ThreadSessionInternals;
    const controller = new AbortController();
    const pending = setModel(session, { signal: controller.signal } as ThreadCallContext, {
      model: 'after', persisted: true,
    });
    const rejected = pending.catch((error: unknown) => error);
    await started;
    controller.abort();
    finish();
    expect(await rejected).toMatchObject({
      message: expect.stringMatching(/cancelled|取消/),
    });
    expect(config.getModel()).toBe('before');
    expect(persistedModel).toBe('');
    expect(events).toEqual(['Pre']);
  });
  it.each(['fallback', 'host'] as const)(
    'accepts an uppercase catalog key and writes canonical preferences through %s',
    async (path) => {
      const target: Model = {
        source: 'qoder', key: 'after', displayName: 'After',
        capabilities: {
          tools: true, vision: false,
          reasoning: { supported: true, supportedEfforts: ['high'] },
          contextWindows: [{ tokens: 200000 }],
        },
        limits: { maxContextTokens: 200000 },
      };
      const preferences = new Map<string, ModelConfig>();
      const provider: ModelProvider = {
        providerId: 'qoder',
        start: async () => {}, stop: async () => {},
        listModels: async () => [target],
        getModel: async (key) => key === 'after' ? target : undefined,
        getModelConfig: (model) => preferences.get(model.key),
        setModelConfig: (model, patch) => { preferences.set(model.key, patch); return true; },
        select: async () => { throw new Error('unused'); },
        inference: async () => { throw new Error('unused'); },
      };
      let persistedModel = '';
      const config = makeFakeConfig({
        enableHooks: true, modelProviderFactory: () => [provider],
        onModelChange: (model) => { persistedModel = model; return true; },
      });
      config.getModelProviderManager().setMainModelKey('before');
      const seen: unknown[] = [];
      config.getHookSystem()!.registerHook({
        type: HookType.Runtime, name: 'origin', source: ConfigSource.Runtime,
        action: async (input) => { seen.push(input); },
      }, HookEventName.PreModelSwitch);
      const requests: Pick<ThreadHostRequests, 'changeModel'> = path === 'host'
        ? { changeModel: async ({ config, model, isTemporary }, call, isCurrent) =>
          modelSwitchSaved(await switchModel(config, model, { signal: call.signal, isCurrent, isTemporary })) }
        : {};
      const refreshRuntimeContext = vi.fn();
      const session = {
        host: { requests }, requireConfig: () => config,
        isTerminated: () => false, signal: new AbortController().signal,
        peekQueryRunner: () => ({ refreshRuntimeContext }),
      } as unknown as ThreadSessionInternals;

      await expect(setModel(session, ctx, {
        model: 'AFTER', persisted: true, reasoningEffort: 'high', contextWindow: 200000,
      })).resolves.toBeUndefined();
      expect(config.getModel()).toBe('after');
      expect(persistedModel).toBe('after');
      expect(preferences.get('after')).toEqual({
        reasoning: { effort: 'high' }, context: { contextWindow: 200000 },
      });
      expect(preferences.has('AFTER')).toBe(false);
      expect(refreshRuntimeContext).toHaveBeenCalledOnce();
      expect(seen).toEqual([expect.objectContaining({
        to_model: 'After',
      })]);
    },
  );
  it.each(['deny', 'ask'] as const)('applies and persists a real notification hook returning %s', async (decision) => {
    let persistedModel = '';
    const config = makeFakeConfig({ enableHooks: true, onModelChange: (model) => {
      persistedModel = model;
      return true;
    } });
    config.getModelProviderManager().setMainModelKey('before');
    vi.spyOn(config.getModelProviderManager(), 'getModel').mockResolvedValue(undefined);
    config.getHookSystem()!.registerHook({
      type: HookType.Runtime, name: 'notification', source: ConfigSource.Runtime, action: async () => ({ decision }),
    }, HookEventName.PreModelSwitch);
    const session = {
      host: { requests: {} }, requireConfig: () => config,
      isTerminated: () => false, signal: new AbortController().signal,
      peekQueryRunner: () => undefined,
    } as unknown as ThreadSessionInternals;
    await setModel(session, ctx, { model: 'after', persisted: true });
    expect(config.getModel()).toBe('after');
    expect(persistedModel).toBe('after');
  });
  it('keeps the default Config operation for a host without an override', async () => {
    const f = fixture();
    await setModel(f.session, ctx, { model: 'after' });
    expect(f.config.setModel).toHaveBeenCalledExactlyOnceWith('after', true);
    expect(f.refreshRuntimeContext).toHaveBeenCalledExactlyOnceWith({ resetModelRouting: true });
  });

  it('awaits the host operation and forwards persistence semantics', async () => {
    const f = fixture();
    f.requests.changeModel = vi.fn(async ({ config, model, isTemporary }) =>
      config.setModel(model, isTemporary),
    );
    await setModel(f.session, ctx, { model: 'after', persisted: true });
    expect(f.requests.changeModel).toHaveBeenCalledExactlyOnceWith({
      config: f.config, model: 'after', isTemporary: false, persisted: true,
    }, expect.objectContaining({ signal: expect.any(AbortSignal) }), expect.any(Function));
    expect(f.config.setModel).toHaveBeenCalledOnce();
    expect(f.refreshRuntimeContext).toHaveBeenCalledOnce();
  });

  it('reports a host save failure instead of silent success', async () => {
    const f = fixture();
    f.requests.changeModel = vi.fn(async ({ config, model, isTemporary }) => {
      await config.setModel(model, isTemporary);
      return false;
    });
    await expect(setModel(f.session, ctx, { model: 'after', persisted: true }))
      .rejects.toThrow('模型已切换，但写回设置失败');
  });

  it('persists the selection on the fallback path when persistence is requested', async () => {
    const f = fixture();
    await setModel(f.session, ctx, { model: 'after', persisted: true });
    expect(f.config.setModel).toHaveBeenCalledExactlyOnceWith('after', false);
  });

  it('reports a fallback save failure instead of silent success', async () => {
    const f = fixture();
    f.failSave();
    await expect(setModel(f.session, ctx, { model: 'after', persisted: true }))
      .rejects.toThrow('模型已切换，但写回设置失败');
  });

  it('refreshes runtime and writes preferences before reporting a save failure', async () => {
    const f = fixture();
    f.failSave();
    await expect(
      setModel(f.session, ctx, {
        model: 'after',
        persisted: true,
        contextWindow: 200000,
      }),
    ).rejects.toThrow('模型已切换，但写回设置失败');
    expect(f.refreshRuntimeContext).toHaveBeenCalledExactlyOnceWith({
      resetModelRouting: true,
    });
    expect(f.setModelConfig).toHaveBeenCalled();
  });

  it('validates context windows before invoking the host', async () => {
    const f = fixture();
    f.requests.changeModel = vi.fn();
    await expect(setModel(f.session, ctx, { model: 'after', contextWindow: 'invalid' }))
      .rejects.toThrow('invalid context_window');
    expect(f.requests.changeModel).not.toHaveBeenCalled();
    expect(f.config.setModel).not.toHaveBeenCalled();
  });

  it.each(['identity', 'config', 'session', 'aborted'] as const)(
    'does not invoke the host after %s changes during target lookup',
    async (changed) => {
      const f = fixture();
      let complete!: (model: { key: string }) => void;
      const manager = f.config.getModelProviderManager();
      const lookup = new Promise<{ key: string }>((resolve) => { complete = resolve; });
      vi.spyOn(manager, 'getModel').mockReturnValueOnce(
        lookup as ReturnType<typeof manager.getModel>,
      );
      vi.spyOn(f.config, 'getModelProviderManager').mockReturnValue(manager);
      f.requests.changeModel = vi.fn(async ({ config, model }) => config.setModel(model, true));
      const controller = new AbortController();
      const pending = setModel(f.session, { signal: controller.signal } as ThreadCallContext,
        { model: 'after', contextWindow: 200000 });
      if (changed === 'identity') f.changeIdentity();
      else if (changed === 'config') vi.spyOn(f.session, 'requireConfig').mockReturnValue(makeFakeConfig());
      else if (changed === 'session') vi.spyOn(f.config, 'getSessionId').mockReturnValue('restored');
      else controller.abort();
      complete({ key: 'after' });
      await expect(pending).rejects.toThrow('会话目标已变化');
      expect(f.requests.changeModel).not.toHaveBeenCalled();
      expect(f.refreshRuntimeContext).not.toHaveBeenCalled();
      expect(f.setModelConfig).not.toHaveBeenCalled();
    },
  );

  it('rejects late host results after a newer model change', async () => {
    const f = fixture();
    f.requests.changeModel = async ({ config, model }) => {
      const saved = await config.setModel(model, true);
      await config.setModel('newer', true);
      return saved;
    };
    await expect(setModel(f.session, ctx, { model: 'after', contextWindow: 200000 }))
      .rejects.toThrow('会话目标已变化');
    expect(f.config.getModel()).toBe('newer');
    expect(f.refreshRuntimeContext).not.toHaveBeenCalled();
    expect(f.setModelConfig).not.toHaveBeenCalled();
  });

  it('rejects late host results after an identity change', async () => {
    const f = fixture();
    f.requests.changeModel = async ({ config, model }) => {
      const saved = await config.setModel(model, true);
      f.changeIdentity();
      return saved;
    };
    await expect(setModel(f.session, ctx, { model: 'after' }))
      .rejects.toThrow('会话目标已变化');
    expect(f.refreshRuntimeContext).not.toHaveBeenCalled();
  });
});
