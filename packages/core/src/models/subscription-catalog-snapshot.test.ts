/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '../config/storage.js';
import { AuthType } from '../core/contentGenerator.js';
import { getQwenOAuthConfig } from '../qwen/oauth-config.js';
import * as subscriptionModels from '../qwen/subscription-models.js';
import { QwenSubscriptionSession } from '../qwen/subscription-session.js';
import { ModelRegistry } from './modelRegistry.js';
import { ModelsConfig } from './modelsConfig.js';

const { readActualCachedSubscriptionCatalog } = vi.hoisted(() => ({
  readActualCachedSubscriptionCatalog: {
    current: undefined as
      | typeof subscriptionModels.readCachedSubscriptionCatalog
      | undefined,
  },
}));

vi.mock('../qwen/subscription-models.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../qwen/subscription-models.js')>();
  readActualCachedSubscriptionCatalog.current =
    actual.readCachedSubscriptionCatalog;
  return {
    ...actual,
    readCachedSubscriptionCatalog: vi.fn(() =>
      actual.readCachedSubscriptionCatalog(),
    ),
  };
});

describe('Subscription catalog shared snapshot', () => {
  let tmpDir: string;
  let credentialsPath: string;

  const writeCachedCredentials = (overrides: {
    revision: string;
    models?: string[];
    modelMetadata?: subscriptionModels.SubscriptionModelMetadata[];
    scenes?: subscriptionModels.SubscriptionSceneCatalog;
    clientId?: string;
  }): void => {
    const oauthConfig = getQwenOAuthConfig();
    fs.writeFileSync(
      credentialsPath,
      JSON.stringify({
        revision: overrides.revision,
        baseUrl: oauthConfig.baseUrl,
        clientId: overrides.clientId ?? oauthConfig.clientId,
        tokens: {
          access_token: `token-${overrides.revision}`,
          refresh_token: `refresh-${overrides.revision}`,
          token_type: 'Bearer',
          scope: 'openid',
          expires_in: 3600,
          expiresAt: Date.now() + 3600_000,
        },
        ...(overrides.models !== undefined ? { models: overrides.models } : {}),
        ...(overrides.modelMetadata !== undefined
          ? { modelMetadata: overrides.modelMetadata }
          : {}),
        ...(overrides.scenes !== undefined ? { scenes: overrides.scenes } : {}),
      }),
      'utf8',
    );
  };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-sub-snapshot-'));
    credentialsPath = path.join(tmpDir, 'subscription_credentials.json');
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(tmpDir);
    const readMock = vi.mocked(
      subscriptionModels.readCachedSubscriptionCatalog,
    );
    readMock.mockReset();
    readMock.mockImplementation(() =>
      readActualCachedSubscriptionCatalog.current!(),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('reads the cached subscription catalog only once during ModelsConfig initialization', () => {
    writeCachedCredentials({
      revision: 'rev-a',
      models: ['chat-a'],
      modelMetadata: [
        {
          id: 'chat-a',
          name: 'Chat A',
          description: 'Primary chat model',
          contextWindowSize: 262144,
        },
      ],
      scenes: {
        image: [{ id: 'image-a', display_name: 'Image A' }],
      },
    });

    const config = new ModelsConfig({
      initialAuthType: AuthType.QWEN_SUBSCRIPTION,
    });

    expect(
      subscriptionModels.readCachedSubscriptionCatalog,
    ).toHaveBeenCalledTimes(1);
    expect(config.hasSubscriptionCatalog()).toBe(true);
    expect(config.hasSubscriptionCatalog('image')).toBe(true);
    expect(config.getSubscriptionModelIds()).toEqual(['chat-a']);
    expect(config.getSubscriptionModelIds('image')).toEqual(['image-a']);
    expect(config.getAvailableModels()).toEqual([
      expect.objectContaining({
        id: 'chat-a',
        label: 'Chat A',
        description: 'Primary chat model',
        contextWindowSize: 262144,
      }),
    ]);
  });

  it('reads only once during ModelsConfig initialization when no cache file exists', () => {
    const getIdentitySpy = vi.spyOn(
      QwenSubscriptionSession.prototype,
      'getIdentity',
    );

    const config = new ModelsConfig({
      initialAuthType: AuthType.USE_OPENAI,
    });

    expect(
      subscriptionModels.readCachedSubscriptionCatalog,
    ).toHaveBeenCalledTimes(1);
    expect(config.getSubscriptionModelIds()).toEqual([]);
    expect(config.hasSubscriptionCatalog()).toBe(false);
    expect(getIdentitySpy).not.toHaveBeenCalled();
  });

  it('keeps revision identity and registry models consistent if the cache file mutates right after the read', () => {
    writeCachedCredentials({
      revision: 'rev-a',
      models: ['account-a-model'],
      scenes: { image: [{ id: 'account-a-image' }] },
    });

    vi.mocked(
      subscriptionModels.readCachedSubscriptionCatalog,
    ).mockImplementationOnce(() => {
      const snapshot = readActualCachedSubscriptionCatalog.current!();
      writeCachedCredentials({
        revision: 'rev-b',
        models: ['account-b-model'],
        scenes: { image: [{ id: 'account-b-image' }] },
      });
      return snapshot;
    });

    const config = new ModelsConfig({
      initialAuthType: AuthType.QWEN_SUBSCRIPTION,
    });

    expect(
      subscriptionModels.readCachedSubscriptionCatalog,
    ).toHaveBeenCalledTimes(1);
    expect(config.getSubscriptionModelIds()).toEqual(['account-a-model']);
    expect(config.getSubscriptionModelIds('image')).toEqual([
      'account-a-image',
    ]);
    // Disk now holds rev-b while ModelsConfig initialized from rev-a snapshot.
    expect(config.hasSubscriptionCatalog()).toBe(false);
    expect(config.hasSubscriptionCatalog('image')).toBe(false);

    // Restoring rev-a on disk confirms the captured revision matches the loaded models.
    writeCachedCredentials({
      revision: 'rev-a',
      models: ['account-a-model'],
      scenes: { image: [{ id: 'account-a-image' }] },
    });
    expect(config.hasSubscriptionCatalog()).toBe(true);
    expect(config.getSubscriptionModelIds()).toEqual(['account-a-model']);
  });

  it('does not load newly written credentials into ModelRegistry when the initial read saw no cache', () => {
    vi.mocked(
      subscriptionModels.readCachedSubscriptionCatalog,
    ).mockImplementationOnce(() => {
      const snapshot = readActualCachedSubscriptionCatalog.current!();
      writeCachedCredentials({
        revision: 'rev-late',
        models: ['late-model'],
      });
      return snapshot;
    });

    const config = new ModelsConfig({
      initialAuthType: AuthType.QWEN_SUBSCRIPTION,
    });

    expect(
      subscriptionModels.readCachedSubscriptionCatalog,
    ).toHaveBeenCalledTimes(1);
    expect(config.getSubscriptionModelIds()).toEqual([]);
    expect(config.hasSubscriptionCatalog()).toBe(false);
  });

  it('preserves standalone ModelRegistry disk-loading behavior and supports explicit snapshots', () => {
    writeCachedCredentials({
      revision: 'rev-standalone',
      models: ['standalone-chat'],
      scenes: { fast: [{ id: 'standalone-fast' }] },
    });

    const standalone = new ModelRegistry();
    expect(
      subscriptionModels.readCachedSubscriptionCatalog,
    ).toHaveBeenCalledTimes(1);
    expect(standalone.getSubscriptionModelIds()).toEqual(['standalone-chat']);
    expect(standalone.getSubscriptionModelIds('fast')).toEqual([
      'standalone-fast',
    ]);

    vi.mocked(subscriptionModels.readCachedSubscriptionCatalog).mockClear();

    const emptySnapshotRegistry = new ModelRegistry(
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { cachedSubscriptionCatalog: null },
    );
    expect(
      subscriptionModels.readCachedSubscriptionCatalog,
    ).not.toHaveBeenCalled();
    expect(emptySnapshotRegistry.getSubscriptionModelIds()).toEqual([]);

    const injectedSnapshotRegistry = new ModelRegistry(
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        cachedSubscriptionCatalog: {
          models: ['injected-chat'],
          scenes: { voice: [{ id: 'injected-voice' }] },
        },
      },
    );
    expect(
      subscriptionModels.readCachedSubscriptionCatalog,
    ).not.toHaveBeenCalled();
    expect(injectedSnapshotRegistry.getSubscriptionModelIds()).toEqual([
      'injected-chat',
    ]);
    expect(injectedSnapshotRegistry.getSubscriptionModelIds('voice')).toEqual([
      'injected-voice',
    ]);
  });

  it('does not re-read subscription cache during reloadModelProvidersConfig and preserves discovered models and reload atomicity', () => {
    writeCachedCredentials({
      revision: 'rev-a',
      models: ['cached-chat'],
      modelMetadata: [{ id: 'cached-chat', contextWindowSize: 512000 }],
      scenes: { image: [{ id: 'cached-image' }] },
    });

    const config = new ModelsConfig({
      initialAuthType: AuthType.USE_OPENAI,
      modelProvidersConfig: { openai: [{ id: 'gpt-4o' }] },
    });
    expect(
      subscriptionModels.readCachedSubscriptionCatalog,
    ).toHaveBeenCalledTimes(1);
    vi.mocked(subscriptionModels.readCachedSubscriptionCatalog).mockClear();

    // Mutate disk before hot-reload to ensure reload does not re-read disk.
    writeCachedCredentials({
      revision: 'rev-b',
      models: ['other-account-chat'],
    });

    config.reloadModelProvidersConfig({
      openai: [{ id: 'gpt-4.1' }],
    });

    expect(
      subscriptionModels.readCachedSubscriptionCatalog,
    ).not.toHaveBeenCalled();
    expect(
      config
        .getAvailableModelsForAuthType(AuthType.USE_OPENAI)
        .map((m) => m.id),
    ).toEqual(['gpt-4.1']);
    expect(config.getSubscriptionModelIds()).toEqual(['cached-chat']);
    expect(config.getSubscriptionModelIds('image')).toEqual(['cached-image']);
    expect(
      config.getResolvedModel(AuthType.QWEN_SUBSCRIPTION, 'cached-image'),
    ).toMatchObject({ imageOnly: true, supportsImageGeneration: true });
    expect(
      config.getResolvedModel(AuthType.QWEN_SUBSCRIPTION, 'cached-chat')
        ?.generationConfig.contextWindowSize,
    ).toBe(512000);

    // Invalid reload leaves existing registry intact without touching disk.
    expect(() =>
      config.reloadModelProvidersConfig({
        openai: [{ id: '' }],
      }),
    ).toThrow('missing required field: id');
    expect(
      subscriptionModels.readCachedSubscriptionCatalog,
    ).not.toHaveBeenCalled();
    expect(
      config
        .getAvailableModelsForAuthType(AuthType.USE_OPENAI)
        .map((m) => m.id),
    ).toEqual(['gpt-4.1']);
  });

  it('preserves scenes-only subscription routes across reloadModelProvidersConfig', async () => {
    writeCachedCredentials({ revision: 'rev-scenes-only' });

    const config = new ModelsConfig({
      initialAuthType: AuthType.USE_OPENAI,
      modelProvidersConfig: { openai: [{ id: 'gpt-4o' }] },
    });
    vi.spyOn(
      QwenSubscriptionSession.prototype,
      'getScenes',
    ).mockResolvedValueOnce({
      scenes: {
        image: [{ id: 'scene-only-image' }],
        fast: [{ id: 'scene-only-fast' }],
      },
      cached: false,
    });
    await config.refreshSubscriptionScenes();
    vi.mocked(subscriptionModels.readCachedSubscriptionCatalog).mockClear();

    writeCachedCredentials({
      revision: 'rev-other',
      models: ['other-account-chat'],
    });

    config.reloadModelProvidersConfig({
      openai: [{ id: 'gpt-4.1' }],
    });

    expect(
      subscriptionModels.readCachedSubscriptionCatalog,
    ).not.toHaveBeenCalled();
    expect(config.getSubscriptionModelIds()).toEqual([]);
    expect(config.getSubscriptionModelIds('image')).toEqual([
      'scene-only-image',
    ]);
    expect(
      config.getResolvedModel(AuthType.QWEN_SUBSCRIPTION, 'scene-only-image'),
    ).toMatchObject({ imageOnly: true, supportsImageGeneration: true });
    expect(
      config.getResolvedModel(AuthType.QWEN_SUBSCRIPTION, 'scene-only-fast'),
    ).toMatchObject({ fastOnly: true });
  });

  it('preserves models-only subscription routes and metadata across reloadModelProvidersConfig', async () => {
    writeCachedCredentials({ revision: 'rev-models-only' });

    const config = new ModelsConfig({
      initialAuthType: AuthType.USE_OPENAI,
      modelProvidersConfig: { openai: [{ id: 'gpt-4o' }] },
    });
    vi.spyOn(
      QwenSubscriptionSession.prototype,
      'getModels',
    ).mockResolvedValueOnce({
      models: ['models-only-chat'],
      modelMetadata: [
        {
          id: 'models-only-chat',
          name: 'Models Only Chat',
          contextWindowSize: 512000,
        },
      ],
      cached: false,
    });
    await config.refreshSubscriptionModels();
    vi.mocked(subscriptionModels.readCachedSubscriptionCatalog).mockClear();

    writeCachedCredentials({
      revision: 'rev-other',
      scenes: { image: [{ id: 'other-account-image' }] },
    });

    config.reloadModelProvidersConfig({
      openai: [{ id: 'gpt-4.1' }],
    });

    expect(
      subscriptionModels.readCachedSubscriptionCatalog,
    ).not.toHaveBeenCalled();
    expect(config.getSubscriptionModelIds()).toEqual(['models-only-chat']);
    expect(config.getSubscriptionModelIds('image')).toEqual([]);
    expect(
      config.getResolvedModel(AuthType.QWEN_SUBSCRIPTION, 'models-only-chat'),
    ).toMatchObject({
      name: 'Models Only Chat',
      generationConfig: expect.objectContaining({ contextWindowSize: 512000 }),
    });
    expect(
      config.getAvailableModelsForAuthType(AuthType.QWEN_SUBSCRIPTION),
    ).toEqual([
      expect.objectContaining({
        id: 'models-only-chat',
        label: 'Models Only Chat',
        contextWindowSize: 512000,
      }),
    ]);
  });

  it('preserves account switch detection and refreshSubscriptionModels / refreshSubscriptionScenes flows', async () => {
    writeCachedCredentials({
      revision: 'rev-a',
      models: ['account-a-chat'],
    });

    const config = new ModelsConfig({
      initialAuthType: AuthType.QWEN_SUBSCRIPTION,
    });
    expect(config.hasSubscriptionCatalog()).toBe(true);
    expect(config.getSubscriptionModelIds()).toEqual(['account-a-chat']);

    // Switch account on disk to rev-b.
    writeCachedCredentials({
      revision: 'rev-b',
      models: ['account-b-stale'],
    });
    expect(config.hasSubscriptionCatalog()).toBe(false);

    vi.spyOn(
      QwenSubscriptionSession.prototype,
      'getModels',
    ).mockResolvedValueOnce({
      models: ['account-b-chat'],
      cached: false,
    });
    vi.spyOn(
      QwenSubscriptionSession.prototype,
      'getScenes',
    ).mockResolvedValueOnce({
      scenes: { fast: [{ id: 'account-b-fast' }] },
      cached: false,
    });

    await config.refreshSubscriptionModels();
    await config.refreshSubscriptionScenes();

    expect(config.hasSubscriptionCatalog()).toBe(true);
    expect(config.hasSubscriptionCatalog('fast')).toBe(true);
    expect(config.getSubscriptionModelIds()).toEqual(['account-b-chat']);
    expect(config.getSubscriptionModelIds('fast')).toEqual(['account-b-fast']);

    // Concurrent account change during refresh still rejects with session_changed.
    vi.spyOn(
      QwenSubscriptionSession.prototype,
      'getModels',
    ).mockImplementationOnce(async () => {
      writeCachedCredentials({
        revision: 'rev-c',
        models: ['account-c-chat'],
      });
      return { models: ['stale-b-chat'], cached: false };
    });

    await expect(config.refreshSubscriptionModels()).rejects.toMatchObject({
      code: 'session_changed',
    });
    expect(config.hasSubscriptionCatalog()).toBe(false);
    expect(config.getSubscriptionModelIds()).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')(
    'preserves O_NOFOLLOW protection when subscription_credentials.json is a symlink',
    () => {
      const targetPath = path.join(tmpDir, 'real_credentials.json');
      const oauthConfig = getQwenOAuthConfig();
      fs.writeFileSync(
        targetPath,
        JSON.stringify({
          revision: 'rev-symlink',
          baseUrl: oauthConfig.baseUrl,
          clientId: oauthConfig.clientId,
          tokens: { access_token: 'tok' },
          models: ['symlink-model'],
        }),
        'utf8',
      );
      fs.symlinkSync(targetPath, credentialsPath);

      const config = new ModelsConfig({
        initialAuthType: AuthType.QWEN_SUBSCRIPTION,
      });

      expect(
        subscriptionModels.readCachedSubscriptionCatalog,
      ).toHaveBeenCalledTimes(1);
      expect(config.getSubscriptionModelIds()).toEqual([]);
      expect(config.hasSubscriptionCatalog()).toBe(false);
    },
  );
});
