/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  QwenSubscriptionOAuthError,
  QwenSubscriptionSession,
  type Config,
} from '@qwen-code/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  handleWorkspaceModelProvidersReload,
  SUBSCRIPTION_MODELS_CACHED,
  SUBSCRIPTION_MODELS_UNAVAILABLE,
} from './workspace-model-providers-reload.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('handleWorkspaceModelProvidersReload', () => {
  it('reloads model config, persists refreshed subscription models across reloads, adopts saved model, and handles OAuth/transport warnings', async () => {
    let model1 = 'openai/gpt-4o';
    let savedModelName: string | undefined = undefined;
    let sessionModels: string[] = ['qwen-subscription/qwen3.8-max'];
    let cachedCredModels: string[] = [];
    const setModel1 = vi.fn(async (next: string) => {
      model1 = next;
      return true;
    });
    const replaceCustomProviderSettings1 = vi.fn(
      async (providers: Record<string, unknown>) => {
        const sub = providers['qwen-subscription'] as
          | { models?: Array<{ model: string }> }
          | undefined;
        if (sub?.models) {
          sessionModels = sub.models.map((m) => `qwen-subscription/${m.model}`);
        }
        return { status: 'active' as const };
      },
    );
    const listModels1 = vi.fn(async () => sessionModels);
    const getModel1 = vi.fn(async (id: string) =>
      sessionModels.includes(id) ? { key: id } : undefined,
    );
    const config1 = {
      getModel: () => model1,
      setModel: setModel1,
      getLoadedSettings: () => ({
        merged: {
          providers: { existing: { protocol: 'openai' } },
          ...(savedModelName ? { model: { name: savedModelName } } : {}),
        },
      }),
      reloadModelConfigFromDisk: vi.fn(async () => {
        // Disk still has stale providers; reload resets sessionModels to disk baseline.
        sessionModels = ['qwen-subscription/qwen3.8-max'];
        if (!savedModelName) model1 = 'anthropic/claude-sonnet';
      }),
      replaceCustomProviderSettings: replaceCustomProviderSettings1,
      getModelProviderManager: () => ({
        listModels: listModels1,
        getModel: getModel1,
      }),
    } as unknown as Config;

    let modelEmpty = 'openai/gpt-4o';
    const configEmpty = {
      getModel: () => modelEmpty,
      getLoadedSettings: () => ({ merged: { providers: {} } }),
      reloadModelConfigFromDisk: vi.fn(async () => {
        modelEmpty = '';
      }),
      getModelProviderManager: () => ({ listModels: vi.fn(async () => []) }),
    } as unknown as Config;

    const configFail = {
      getModel: () => 'openai/gpt-4o-mini',
      getLoadedSettings: () => ({ merged: {} }),
      reloadModelConfigFromDisk: vi.fn(async () => {
        throw new Error('malformed settings');
      }),
    } as unknown as Config;

    const map = new Map<string, Config>([
      ['s1', config1],
      ['sEmpty', configEmpty],
      ['sFail', configFail],
    ]);
    const emitModelUpdate = vi.fn();

    const isSignedInSpy = vi
      .spyOn(QwenSubscriptionSession.prototype, 'isSignedIn')
      .mockReturnValue(true);
    vi.spyOn(
      QwenSubscriptionSession.prototype,
      'getCachedModels',
    ).mockImplementation(() => [...cachedCredModels]);
    const getModelsSpy = vi
      .spyOn(QwenSubscriptionSession.prototype, 'getModels')
      .mockRejectedValueOnce(new Error('network down'));

    // Signed-in transport error returns SUBSCRIPTION_MODELS_UNAVAILABLE; empty nextModel does not emit.
    await expect(
      handleWorkspaceModelProvidersReload(
        { refreshModels: true },
        {
          getActiveSessionIds: () => ['s1', 'sEmpty', 'sFail'],
          getSessionConfig: (id) => map.get(id),
          emitModelUpdate,
        },
      ),
    ).resolves.toEqual({
      configsRefreshed: 2,
      configsFailed: 1,
      modelCatalogWarning: SUBSCRIPTION_MODELS_UNAVAILABLE,
    });
    expect(listModels1).toHaveBeenCalledWith({ skipCache: true });
    expect(emitModelUpdate).toHaveBeenCalledExactlyOnceWith('s1', {
      currentModelId: 'anthropic/claude-sonnet',
    });

    // Signed-in fresh catalog (cached: false) applies new models and adopts saved model from disk.
    savedModelName = 'qwen-subscription/qwen3.9-new';
    getModelsSpy.mockImplementationOnce(async () => {
      cachedCredModels = ['qwen3.8-max', 'qwen3.9-new'];
      return { models: [...cachedCredModels], cached: false };
    });
    await expect(
      handleWorkspaceModelProvidersReload(
        { refreshModels: true },
        {
          getActiveSessionIds: () => ['s1'],
          getSessionConfig: (id) => map.get(id),
        },
      ),
    ).resolves.toEqual({
      configsRefreshed: 1,
      configsFailed: 0,
    });
    expect(sessionModels).toContain('qwen-subscription/qwen3.9-new');
    expect(setModel1).toHaveBeenCalledWith(
      'qwen-subscription/qwen3.9-new',
      true,
    );

    // Follow-up reload WITHOUT refreshModels re-applies cached credentials catalog so refreshed models survive.
    getModelsSpy.mockClear();
    await expect(
      handleWorkspaceModelProvidersReload(
        {},
        {
          getActiveSessionIds: () => ['s1'],
          getSessionConfig: (id) => map.get(id),
        },
      ),
    ).resolves.toEqual({
      configsRefreshed: 1,
      configsFailed: 0,
    });
    expect(getModelsSpy).not.toHaveBeenCalled();
    expect(sessionModels).toContain('qwen-subscription/qwen3.9-new');

    // Signed-in cached catalog returns SUBSCRIPTION_MODELS_CACHED.
    getModelsSpy.mockResolvedValueOnce({
      models: ['qwen3.8-max'],
      cached: true,
    });
    await expect(
      handleWorkspaceModelProvidersReload(
        { refreshModels: true },
        {
          getActiveSessionIds: () => ['s1'],
          getSessionConfig: (id) => map.get(id),
        },
      ),
    ).resolves.toEqual({
      configsRefreshed: 1,
      configsFailed: 0,
      modelCatalogWarning: SUBSCRIPTION_MODELS_CACHED,
    });

    // Signed-in OAuth session_changed error surfaces OAuth hint instead of SUBSCRIPTION_MODELS_UNAVAILABLE.
    getModelsSpy.mockImplementationOnce(async () => {
      isSignedInSpy.mockReturnValue(false);
      throw new QwenSubscriptionOAuthError(
        'session_changed',
        401,
        'Your login credentials are no longer valid. Run /auth to sign in again.',
      );
    });
    emitModelUpdate.mockClear();
    await expect(
      handleWorkspaceModelProvidersReload(
        { refreshModels: true },
        {
          getActiveSessionIds: () => ['s1'],
          getSessionConfig: (id) => map.get(id),
          emitModelUpdate,
        },
      ),
    ).resolves.toEqual({
      configsRefreshed: 1,
      configsFailed: 0,
      modelCatalogWarning:
        'Your login credentials are no longer valid. Run /auth to sign in again.',
    });
    expect(emitModelUpdate).toHaveBeenCalledWith('s1', {
      currentModelId: 'qwen-subscription/qwen3.9-new',
      subscriptionSignedOut: true,
    });

    // Signed-in with both refreshModels and subscriptionSignedOut does not fetch catalog.
    isSignedInSpy.mockReturnValue(true);
    getModelsSpy.mockClear();
    await expect(
      handleWorkspaceModelProvidersReload(
        { refreshModels: true, subscriptionSignedOut: true },
        {
          getActiveSessionIds: () => ['s1'],
          getSessionConfig: (id) => map.get(id),
        },
      ),
    ).resolves.toEqual({
      configsRefreshed: 1,
      configsFailed: 0,
    });
    expect(getModelsSpy).not.toHaveBeenCalled();

    // Unsigned-in refreshModels still refreshes per-session listModels without a subscription warning.
    isSignedInSpy.mockReturnValue(false);
    listModels1.mockClear();
    await expect(
      handleWorkspaceModelProvidersReload(
        { refreshModels: true },
        {
          getActiveSessionIds: () => ['s1'],
          getSessionConfig: (id) => map.get(id),
        },
      ),
    ).resolves.toEqual({
      configsRefreshed: 1,
      configsFailed: 0,
    });
    expect(listModels1).toHaveBeenCalledWith({ skipCache: true });
    expect(getModelsSpy).not.toHaveBeenCalled();
  });

  it('reloads all sessions on subscriptionSignedOut while cancelling, stopping, and notifying only subscription sessions', async () => {
    const prefixOnlyReload = vi.fn(async () => {});
    const prefixOnlyListModels = vi.fn(async () => []);
    const prefixOnlyConfig = {
      getModel: () => 'qwen-subscription/qwen3.8-max',
      getLoadedSettings: () => ({
        merged: { security: { auth: { selectedType: 'openai' } } },
      }),
      reloadModelConfigFromDisk: prefixOnlyReload,
      getModelProviderManager: () => ({ listModels: prefixOnlyListModels }),
    } as unknown as Config;

    const authOnlyReload = vi.fn(async () => {});
    const authOnlyConfig = {
      getModel: () => 'openai/gpt-4o',
      getLoadedSettings: () => ({
        merged: { security: { auth: { selectedType: 'qwen-subscription' } } },
      }),
      reloadModelConfigFromDisk: authOnlyReload,
      getModelProviderManager: () => ({ listModels: vi.fn(async () => []) }),
    } as unknown as Config;

    const customReload = vi.fn(async () => {});
    const customListModels = vi.fn(async () => []);
    const customConfig = {
      getModel: () => 'openai/gpt-4o',
      getLoadedSettings: () => ({
        merged: { security: { auth: { selectedType: 'openai' } } },
      }),
      reloadModelConfigFromDisk: customReload,
      getModelProviderManager: () => ({ listModels: customListModels }),
    } as unknown as Config;

    const map = new Map<string, Config>([
      ['sub-prefix', prefixOnlyConfig],
      ['sub-auth', authOnlyConfig],
      ['custom', customConfig],
    ]);
    const cancelActiveTurn = vi.fn(async () => {});
    const stopBackgroundTasks = vi.fn(async () => {});
    const resetModelRouting = vi.fn();
    const emitModelUpdate = vi.fn();

    await expect(
      handleWorkspaceModelProvidersReload(
        { subscriptionSignedOut: true },
        {
          getActiveSessionIds: () => ['sub-prefix', 'sub-auth', 'custom'],
          getSessionConfig: (id) => map.get(id),
          cancelActiveTurn,
          stopBackgroundTasks,
          resetModelRouting,
          emitModelUpdate,
        },
      ),
    ).resolves.toEqual({
      configsRefreshed: 3,
      configsFailed: 0,
    });

    expect(resetModelRouting).toHaveBeenCalledTimes(3);
    expect(resetModelRouting).toHaveBeenCalledWith('sub-prefix');
    expect(resetModelRouting).toHaveBeenCalledWith('sub-auth');
    expect(resetModelRouting).toHaveBeenCalledWith('custom');

    expect(cancelActiveTurn).toHaveBeenCalledTimes(2);
    expect(cancelActiveTurn).toHaveBeenCalledWith('sub-prefix');
    expect(cancelActiveTurn).toHaveBeenCalledWith('sub-auth');
    expect(cancelActiveTurn).not.toHaveBeenCalledWith('custom');

    expect(stopBackgroundTasks).toHaveBeenCalledTimes(2);
    expect(stopBackgroundTasks).toHaveBeenCalledWith('sub-prefix');
    expect(stopBackgroundTasks).toHaveBeenCalledWith('sub-auth');

    expect(prefixOnlyReload).toHaveBeenCalledOnce();
    expect(authOnlyReload).toHaveBeenCalledOnce();
    expect(customReload).toHaveBeenCalledOnce();
    expect(prefixOnlyListModels).toHaveBeenCalledWith({ skipCache: true });
    expect(customListModels).toHaveBeenCalledWith({ skipCache: true });

    expect(emitModelUpdate).toHaveBeenCalledTimes(2);
    expect(emitModelUpdate).toHaveBeenCalledWith('sub-prefix', {
      currentModelId: 'qwen-subscription/qwen3.8-max',
      subscriptionSignedOut: true,
    });
    expect(emitModelUpdate).toHaveBeenCalledWith('sub-auth', {
      currentModelId: 'openai/gpt-4o',
      subscriptionSignedOut: true,
    });
  });

  it('preserves and re-projects auxiliary model routing on subscription refresh and resets model routing per session', async () => {
    const replaceCustomProviderSettings = vi.fn(async () => ({
      status: 'active' as const,
    }));
    const resetModelRouting = vi.fn();
    const config = {
      getModel: () => 'qwen-subscription/qwen3.8-max',
      getLoadedSettings: () => ({
        merged: {
          providers: {
            'qwen-subscription': {
              protocol: 'openai',
              routing: {
                summary: 'qwen-subscription/qwen3.8-max',
                subagent: 'qwen3.8-flash',
                stalePurpose: 'removed-model',
              },
            },
          },
          fastModel: 'qwen-subscription:qwen3.8-flash',
          compactionModel: 'qwen-subscription:qwen3.8-max',
        },
      }),
      reloadModelConfigFromDisk: vi.fn(async () => {}),
      replaceCustomProviderSettings,
      getModelProviderManager: () => ({ listModels: vi.fn(async () => []) }),
    } as unknown as Config;

    vi.spyOn(QwenSubscriptionSession.prototype, 'isSignedIn').mockReturnValue(
      true,
    );
    vi.spyOn(
      QwenSubscriptionSession.prototype,
      'getCachedModels',
    ).mockReturnValue(['qwen3.8-max', 'qwen3.8-flash']);

    await expect(
      handleWorkspaceModelProvidersReload(
        {},
        {
          getActiveSessionIds: () => ['s-aux'],
          getSessionConfig: () => config,
          resetModelRouting,
        },
      ),
    ).resolves.toEqual({ configsRefreshed: 1, configsFailed: 0 });

    expect(replaceCustomProviderSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        'qwen-subscription': expect.objectContaining({
          routing: {
            summary: 'qwen-subscription/qwen3.8-max',
            subagent: 'qwen3.8-flash',
            utility: 'qwen3.8-flash',
            session_title: 'qwen3.8-flash',
            compact: 'qwen3.8-max',
          },
        }),
      }),
    );
    expect(resetModelRouting).toHaveBeenCalledExactlyOnceWith('s-aux');
  });

  it('resets model routing for refreshed BYOK sessions and skips reset when reload fails', async () => {
    vi.spyOn(QwenSubscriptionSession.prototype, 'isSignedIn').mockReturnValue(
      false,
    );
    const resetModelRouting = vi.fn();
    const okConfig = {
      getModel: () => 'openai/gpt-4o',
      getLoadedSettings: () => ({ merged: {} }),
      reloadModelConfigFromDisk: vi.fn(async () => {}),
      getModelProviderManager: () => ({ listModels: vi.fn(async () => []) }),
    } as unknown as Config;
    const failConfig = {
      getModel: () => 'openai/gpt-4o',
      getLoadedSettings: () => ({ merged: {} }),
      reloadModelConfigFromDisk: vi.fn(async () => {
        throw new Error('bad settings');
      }),
    } as unknown as Config;

    const map = new Map<string, Config>([
      ['s-ok', okConfig],
      ['s-fail', failConfig],
    ]);

    await expect(
      handleWorkspaceModelProvidersReload(
        {},
        {
          getActiveSessionIds: () => ['s-ok', 's-fail'],
          getSessionConfig: (id) => map.get(id),
          resetModelRouting,
        },
      ),
    ).resolves.toEqual({ configsRefreshed: 1, configsFailed: 1 });

    expect(resetModelRouting).toHaveBeenCalledExactlyOnceWith('s-ok');
  });
});
