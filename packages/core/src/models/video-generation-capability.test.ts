/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, describe, it, expect, vi } from 'vitest';
import { readCachedSubscriptionCatalog } from '../qwen/subscription-models.js';
import { QwenSubscriptionSession } from '../qwen/subscription-session.js';
import { AuthType } from '../utils/auth-type.js';
import { isImageGenerationCapable } from './image-generation-capability.js';
import { ModelRegistry } from './modelRegistry.js';
import {
  listVideoGenerationModels,
  resolveVideoGenerationModel,
} from './video-generation-capability.js';
import type { ModelConfig } from './types.js';

vi.mock('../qwen/subscription-models.js', async (original) => ({
  ...(await original<typeof import('../qwen/subscription-models.js')>()),
  readCachedSubscriptionCatalog: vi.fn(),
}));
afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(readCachedSubscriptionCatalog).mockReset();
});

const model: ModelConfig = {
  id: 'demo',
  videoOnly: true,
  videoProtocol: 'openai-videos',
  baseUrl: 'https://example.org/v1/',
  envKey: 'DEMO_KEY',
};
describe('video model selection', () => {
  it('keeps the model description separate from the video protocol', () => {
    const [entry] = listVideoGenerationModels({
      openai: [{ ...model, description: 'Studio demo' }],
    });
    expect(entry).toMatchObject({
      description: 'Studio demo',
      videoProtocol: 'openai-videos',
    });
  });

  it('accepts a full DashScope create URL and keeps the original selector and gateway prefix', () => {
    const root = 'https://example.org/proxy/api/v1';
    const baseUrl = root + '/services/aigc/video-generation/video-synthesis/';
    const selector = 'openai:demo\0' + baseUrl;
    const route = {
      ...model,
      baseUrl,
      videoProtocol: 'dashscope-video' as const,
    };
    expect(
      resolveVideoGenerationModel({ openai: [route] }, selector)?.baseUrl,
    ).toBe(root);
    expect(
      resolveVideoGenerationModel({ openai: [{ ...model, baseUrl }] }, selector)
        ?.baseUrl,
    ).toBe(baseUrl.slice(0, -1));
  });

  it('keeps the image capability dormant while video is the dedicated purpose', () => {
    const route = { ...model, supportsImageGeneration: true };
    expect(isImageGenerationCapable(route)).toBe(false);
    expect(
      resolveVideoGenerationModel({ openai: [route] }, 'openai:demo')?.model,
    ).toBe('demo');
  });

  it('builds an unambiguous list in one catalog read, preserving distinct endpoints', () => {
    vi.spyOn(QwenSubscriptionSession.prototype, 'getIdentity').mockReturnValue(
      'login',
    );
    vi.mocked(readCachedSubscriptionCatalog).mockReturnValue({
      revision: 'login',
      scenes: { video: [{ id: 'one' }, { id: 'two' }, { id: 'one' }] },
    });
    const list = listVideoGenerationModels({
      openai: [model, model, { ...model, baseUrl: 'https://other.example/v1' }],
    });
    expect(list.map((m) => m.id)).toEqual(['two', 'demo']);
    expect(list[1].baseUrl).toBe('https://other.example/v1');
    expect(readCachedSubscriptionCatalog).toHaveBeenCalledTimes(1);
  });
  it('requires a qualified selector for a shared alias and leaves explicit API keys independent of the login', () => {
    vi.spyOn(QwenSubscriptionSession.prototype, 'getIdentity').mockReturnValue(
      'login',
    );
    vi.mocked(readCachedSubscriptionCatalog).mockReturnValue({
      revision: 'login',
      scenes: { video: [{ id: 'demo' }] },
    });
    const models = { openai: [model] };
    expect(resolveVideoGenerationModel(models, 'openai:demo')).toMatchObject({
      apiKeyEnv: 'DEMO_KEY',
    });
    expect(readCachedSubscriptionCatalog).not.toHaveBeenCalled();
    expect(resolveVideoGenerationModel(models, 'demo')).toBeUndefined();
    expect(
      resolveVideoGenerationModel(models, 'qwen-subscription:demo'),
    ).toMatchObject({ subscriptionIdentity: 'login' });
  });
  it('resolves a custom provider via its auth mapping and pins the raw endpoint', () => {
    const models = {
      custom: [
        model,
        {
          ...model,
          baseUrl: 'https://other.com/api/v1',
          videoProtocol: 'dashscope-video' as const,
        },
      ],
    };
    const mapping = { custom: 'openai' };
    expect(
      resolveVideoGenerationModel(models, 'demo', mapping),
    ).toBeUndefined();
    expect(
      resolveVideoGenerationModel(
        models,
        'openai:demo\0https://example.org/v1',
        mapping,
      ),
    ).toBeUndefined();
    expect(
      resolveVideoGenerationModel(
        models,
        'openai:demo\0https://example.org/v1/',
        mapping,
      ),
    ).toEqual({
      model: 'demo',
      baseUrl: 'https://example.org/v1',
      apiKeyEnv: 'DEMO_KEY',
      videoProtocol: 'openai-videos',
    });
  });
  it.each([
    { videoProtocol: undefined },
    { videoOnly: false },
    { fastOnly: true },
    { realtimeOnly: true },
    { imageOnly: true },
    { envKey: '' },
    { id: 'bad\0id' },
    { baseUrl: 'https://gw.example/v1/https://user:secret@other.io' },
    { baseUrl: 'http://wrong.io' },
    { baseUrl: 'https://user:secret@example.org' },
    { baseUrl: 'https://example.org?secret' },
  ])('rejects bad routes %o', (change) => {
    expect(
      listVideoGenerationModels({ openai: [{ ...model, ...change }] }),
    ).toEqual([]);
  });
  it('never promotes a video model to the chat list or default', () => {
    const models = { openai: [model, { id: 'chat' }] };
    const registry = new ModelRegistry(models);
    expect(
      registry.getModelsForAuthType(AuthType.USE_OPENAI).map((m) => m.id),
    ).toEqual(['chat']);
    expect(registry.getDefaultModelForAuthType(AuthType.USE_OPENAI)?.id).toBe(
      'chat',
    );
    expect(registry.getModel(AuthType.USE_OPENAI, 'demo')?.videoOnly).toBe(
      true,
    );
    expect(listVideoGenerationModels(models)).toMatchObject([{ id: 'demo' }]);
  });
});
