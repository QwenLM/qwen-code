/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import lockfile from 'proper-lockfile';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { QwenSubscriptionSession } from './subscription-session.js';
import { resolveVideoGenerationModel } from '../models/video-generation-capability.js';
import { ModelsConfig } from '../models/modelsConfig.js';
import { AuthType } from '../core/contentGenerator.js';
import { SubscriptionOAuthError } from './subscription-oauth-client.js';
import { QWEN_SUBSCRIPTION_BASE_URL } from './oauth-config.js';
import {
  selectSubscriptionModel,
  SUBSCRIPTION_MODELS_UNAVAILABLE,
} from './subscription-models.js';

const modelFetch = vi.hoisted(() => vi.fn());
vi.mock('../utils/fetch.js', () => ({ fetchWithPolicy: modelFetch }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, rm: vi.fn(actual.rm) };
});

const client = vi.hoisted(() => ({
  requestDeviceAuthorization: vi.fn(),
  pollForToken: vi.fn(),
  refreshToken: vi.fn(),
  revokeToken: vi.fn(),
  getUserInfo: vi.fn(),
}));
vi.mock('./subscription-oauth-client.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./subscription-oauth-client.js')>();
  return {
    ...actual,
    QwenSubscriptionOAuthClient: class {
      constructor() {
        return client;
      }
    },
  };
});

const user = {
  sub: 'user-one',
  name: 'User',
  email: 'user@example.test',
  member_type: 'free',
};
const tokens = {
  access_token: 'synthetic-access-one',
  refresh_token: 'synthetic-refresh-one',
  token_type: 'Bearer',
  expires_in: 900,
  scope: 'model:invoke profile:read',
};
const rotated = {
  ...tokens,
  access_token: 'synthetic-access-two',
  refresh_token: 'synthetic-refresh-two',
};
const device = {
  device_code: 'synthetic-device',
  user_code: 'ABCD-EFGH',
  verification_uri: 'https://oauth.example.test/device',
  verification_uri_complete:
    'https://oauth.example.test/device?user_code=ABCD-EFGH',
  expires_in: 600,
  interval: 5,
  expiresAt: Date.now() + 600_000,
};
let directory: string;
let file: string;

beforeEach(async () => {
  vi.clearAllMocks();
  modelFetch.mockReset();
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'subscription-session-'));
  file = path.join(directory, 'subscription_credentials.json');
  vi.stubEnv('QWEN_HOME', directory);
  client.requestDeviceAuthorization.mockResolvedValue(device);
  client.pollForToken.mockResolvedValue(tokens);
  client.getUserInfo.mockResolvedValue(user);
  client.refreshToken.mockResolvedValue(rotated);
  client.revokeToken.mockResolvedValue(undefined);
});

function modelResponse(ids: string[], status = 200) {
  return {
    kind: 'response',
    status,
    body: Buffer.from(JSON.stringify({ data: ids.map((id) => ({ id })) })),
  };
}

function sceneResponse(data: unknown, status = 200) {
  return {
    kind: 'response',
    status,
    body: Buffer.from(JSON.stringify({ data })),
  };
}

it('fetches usage with a single token refresh and keeps exhausted balances', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  const usage = { remainingPercent: 0, lowCredits: { zeroCredits: true } };
  modelFetch
    .mockResolvedValueOnce(modelResponse([], 401))
    .mockResolvedValueOnce({
      kind: 'response',
      status: 200,
      body: Buffer.from(JSON.stringify({ ...usage, email: user.email })),
    });
  await expect(session.getUsage()).resolves.toEqual(usage);
  expect(client.refreshToken).toHaveBeenCalledTimes(1);
  expect(modelFetch).toHaveBeenCalledTimes(2);
  expect(modelFetch).toHaveBeenLastCalledWith(
    'https://api.qwen.ai/api/v1/usage',
    expect.objectContaining({
      maxRedirects: 0,
      headers: expect.objectContaining({
        Authorization: `Bearer ${rotated.access_token}`,
      }),
    }),
  );
});

it.each([401, 503])(
  'reports usage HTTP %i without repeated retries',
  async (status) => {
    const session = new QwenSubscriptionSession();
    await session.signIn(() => {});
    modelFetch.mockResolvedValue(modelResponse([], status));
    await expect(session.getUsage()).rejects.toMatchObject({
      code: 'usage_unavailable',
      status,
    });
    expect(modelFetch).toHaveBeenCalledTimes(status === 401 ? 2 : 1);
  },
);

it('discards usage when the account changes during the request', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  modelFetch.mockImplementationOnce(async () => {
    await session.signIn(() => {});
    return {
      kind: 'response',
      status: 200,
      body: Buffer.from('{"remainingPercent":80}'),
    };
  });
  await expect(session.getUsage()).rejects.toMatchObject({
    code: 'session_changed',
  });
});

it('does not infer video generation from input_modalities, prior settings or another login', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  const selector = 'qwen-subscription:movie';
  const persisted = {
    'qwen-subscription': [
      {
        id: 'movie',
        subscriptionScenes: ['video' as const],
        baseUrl: QWEN_SUBSCRIPTION_BASE_URL,
      },
    ],
  };
  modelFetch.mockResolvedValueOnce(sceneResponse({ video: [{ id: 'movie' }] }));
  await session.getScenes();
  expect(resolveVideoGenerationModel(persisted, selector)?.model).toBe('movie');
  modelFetch.mockResolvedValueOnce(
    sceneResponse({ vision: [{ id: 'movie', input_modalities: ['video'] }] }),
  );
  await session.getScenes();
  expect(resolveVideoGenerationModel(persisted, selector)).toBeUndefined();
  modelFetch.mockResolvedValueOnce(sceneResponse({ video: [{ id: 'movie' }] }));
  await session.getScenes();
  modelFetch.mockResolvedValueOnce(
    sceneResponse({ video: [{ id: '' }], image: [{ id: 'image' }] }),
  );
  expect((await session.getScenes()).scenes.image).toEqual([{ id: 'image' }]);
  expect(resolveVideoGenerationModel(persisted, selector)).toBeUndefined();
  modelFetch.mockResolvedValueOnce(sceneResponse({ video: [{ id: 'movie' }] }));
  await session.getScenes();
  await session.signOut();
  expect(resolveVideoGenerationModel(persisted, selector)).toBeUndefined();
});

it('persists both catalogs and restores them without a startup request', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  const credentials = JSON.parse(await fs.readFile(file, 'utf8'));
  modelFetch.mockResolvedValueOnce(modelResponse(['chat-model']));
  expect(await session.getModels()).toEqual({
    models: ['chat-model'],
    cached: false,
  });
  const scenes = {
    image: [{ id: 'image-model', display_name: 'Image' }],
    video: [
      { id: 'video-alias', input_modalities: ['text', 'image'] },
      { id: 'chat-model' },
    ],
    voice: [{ id: 'future-asr' }],
  };
  modelFetch.mockResolvedValue(sceneResponse(scenes));
  expect(await session.getScenes(undefined, 'test-version')).toEqual({
    scenes,
    cached: false,
  });
  expect(await session.getScenes()).toEqual({ scenes, cached: false });
  expect(modelFetch).toHaveBeenCalledTimes(3);
  expect(modelFetch).toHaveBeenLastCalledWith(
    `${QWEN_SUBSCRIPTION_BASE_URL}/models/scenes`,
    expect.objectContaining({
      headers: expect.objectContaining({
        Authorization: `Bearer ${tokens.access_token}`,
      }),
    }),
  );
  expect(JSON.parse(await fs.readFile(file, 'utf8'))).toMatchObject({
    revision: credentials.revision,
    tokens: credentials.tokens,
    models: ['chat-model'],
    scenes,
  });
  const restored = new ModelsConfig({
    initialAuthType: AuthType.QWEN_SUBSCRIPTION,
  });
  expect(restored.hasSubscriptionCatalog()).toBe(true);
  expect(restored.hasSubscriptionCatalog('image')).toBe(true);
  expect(restored.getSubscriptionModelIds()).toEqual(['chat-model']);
  expect(restored.getSubscriptionModelIds('video')).toEqual([
    'video-alias',
    'chat-model',
  ]);
  expect(
    restored.getAvailableModelsForAuthType(AuthType.QWEN_SUBSCRIPTION),
  ).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: 'video-alias',
        subscriptionScenes: ['video'],
        subscriptionChatModel: false,
      }),
      expect.objectContaining({
        id: 'chat-model',
        subscriptionScenes: ['video'],
        subscriptionChatModel: true,
      }),
    ]),
  );
  expect(restored.getAvailableModels().map((m) => m.id)).toEqual([
    'chat-model',
  ]);
  const selector = 'qwen-subscription:video-alias';
  expect(resolveVideoGenerationModel({}, selector)).toEqual({
    model: 'video-alias',
    baseUrl: 'https://api.qwen.ai/api/v1',
    videoProtocol: 'dashscope-video',
    subscriptionIdentity: credentials.revision,
    inputModalities: ['text', 'image'],
  });
  expect(
    resolveVideoGenerationModel({}, selector + '\0https://other.example'),
  ).toBeUndefined();
  expect(restored.getSubscriptionModelIds('image')).toEqual(['image-model']);
  expect(modelFetch).toHaveBeenCalledTimes(3);
});

it('uses the cached scene directory after transient failure and replaces it with a successful empty directory', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  modelFetch.mockResolvedValueOnce(
    sceneResponse({ image: [{ id: 'image-model' }] }),
  );
  await session.getScenes();
  modelFetch.mockRejectedValue(new Error('offline'));
  const cached = { scenes: { image: [{ id: 'image-model' }] }, cached: true };
  expect(await session.getScenes()).toEqual(cached);
  expect(await new QwenSubscriptionSession().getScenes()).toEqual(cached);
  modelFetch.mockResolvedValueOnce(sceneResponse({}));
  expect(await session.getScenes()).toEqual({ cached: false, scenes: {} });
  expect(new ModelsConfig().getSubscriptionModelIds('image')).toEqual([]);
  expect(new ModelsConfig().hasSubscriptionCatalog('image')).toBe(true);
  expect(session.isSignedIn()).toBe(true);
});

it('refreshes scene credentials once after 401 without using cached permissions', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  modelFetch.mockResolvedValueOnce(
    sceneResponse({ voice: [{ id: 'voice-model' }] }),
  );
  await session.getScenes();
  modelFetch
    .mockResolvedValueOnce(sceneResponse({}, 401))
    .mockResolvedValueOnce(sceneResponse({}, 401));
  await expect(session.getScenes()).rejects.toMatchObject({ status: 401 });
  expect(client.refreshToken).toHaveBeenCalledOnce();
  expect(modelFetch).toHaveBeenLastCalledWith(
    expect.stringContaining('/models/scenes'),
    expect.objectContaining({
      headers: expect.objectContaining({
        Authorization: `Bearer ${rotated.access_token}`,
      }),
    }),
  );
});

it('does not commit old account scenes after signout and reauthorization', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  let finish!: (value: ReturnType<typeof sceneResponse>) => void;
  modelFetch.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const pending = session.getScenes().catch((error: unknown) => error);
  await vi.waitFor(() => expect(modelFetch).toHaveBeenCalledOnce());
  await session.signOut();
  await session.signIn(() => {});
  finish(sceneResponse({ image: [{ id: 'old-image' }] }));
  expect(await pending).toMatchObject({ code: 'session_changed' });
});

it('merges simultaneous chat and scene cache updates without changing credentials', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  const credentials = JSON.parse(await fs.readFile(file, 'utf8'));
  modelFetch.mockImplementation(async (url: string) =>
    url.endsWith('/scenes')
      ? sceneResponse({ voice: [{ id: 'voice-model' }] })
      : modelResponse(['chat-model']),
  );
  expect(await Promise.all([session.getModels(), session.getScenes()])).toEqual(
    [
      { models: ['chat-model'], cached: false },
      { scenes: { voice: [{ id: 'voice-model' }] }, cached: false },
    ],
  );
  expect(JSON.parse(await fs.readFile(file, 'utf8'))).toMatchObject({
    revision: credentials.revision,
    tokens: credentials.tokens,
    models: ['chat-model'],
    scenes: { voice: [{ id: 'voice-model' }] },
  });
});

it('does not rewrite an unchanged cache but still requests fresh models', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  modelFetch.mockResolvedValue(
    sceneResponse([
      {
        id: 'served',
        display_name: 'Served',
        input_modalities: ['text', 'image'],
        context_window_tokens: 1000000,
      },
    ]),
  );
  await session.getModels();
  await fs.utimes(file, 1, 1);
  const previous = await fs.readFile(file, 'utf8');
  await session.getModels();
  expect(modelFetch).toHaveBeenCalledTimes(2);
  expect(await fs.readFile(file, 'utf8')).toBe(previous);
  expect((await fs.stat(file)).mtimeMs).toBe(1000);
});

it('does not restore a directory after logout or for another OAuth environment', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  modelFetch.mockResolvedValue(modelResponse(['served']));
  await session.getModels();
  const credentials = JSON.parse(await fs.readFile(file, 'utf8'));
  await fs.writeFile(
    file,
    JSON.stringify({ ...credentials, clientId: 'other' }),
  );
  expect(new ModelsConfig().hasSubscriptionCatalog()).toBe(false);
  expect(new ModelsConfig().getSubscriptionModelIds()).toEqual([]);
  await fs.writeFile(file, JSON.stringify(credentials));
  await session.signOut();
  expect(new ModelsConfig().hasSubscriptionCatalog()).toBe(false);
  expect(new ModelsConfig().getSubscriptionModelIds()).toEqual([]);
});

it.each(['models', 'scenes'] as const)(
  'does not persist an older %s response after a newer request finishes',
  async (catalog) => {
    const session = new QwenSubscriptionSession();
    await session.signIn(() => {});
    let finish!: (value: ReturnType<typeof modelResponse>) => void;
    const response = (id: string) =>
      catalog === 'models'
        ? modelResponse([id])
        : sceneResponse({ image: [{ id }] });
    modelFetch.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const fetch = (source: QwenSubscriptionSession) =>
      catalog === 'models' ? source.getModels() : source.getScenes();
    const older = fetch(session).catch((error: unknown) => error);
    await vi.waitFor(() => expect(modelFetch).toHaveBeenCalledOnce());
    modelFetch.mockResolvedValueOnce(response('newest'));
    await fetch(new QwenSubscriptionSession());
    finish(response('stale'));
    expect(await older).toMatchObject(
      catalog === 'models'
        ? { models: ['stale'], cached: false }
        : { scenes: { image: [{ id: 'stale' }] }, cached: false },
    );
    expect(
      new ModelsConfig().getSubscriptionModelIds(
        catalog === 'models' ? undefined : 'image',
      ),
    ).toEqual(['newest']);
  },
);

it('checks persisted login independently of the selected provider and model cache', async () => {
  const session = new QwenSubscriptionSession();
  expect(session.isSignedIn()).toBe(false);
  await session.signIn(() => {});
  expect(session.isSignedIn()).toBe(true);
  await expire();
  expect(session.isSignedIn()).toBe(true);
  client.refreshToken.mockRejectedValue(
    new SubscriptionOAuthError('invalid_grant'),
  );
  await expect(session.getAccessToken()).rejects.toThrow();
  expect(session.isSignedIn()).toBe(false);
});

it('keeps the login identity across token refresh and replaces it on sign-in', async () => {
  const session = new QwenSubscriptionSession();
  expect(session.getIdentity()).toBeUndefined();
  await session.signIn(() => {});
  const identity = session.getIdentity();
  expect(identity).toEqual(expect.any(String));
  await expire();
  await session.getAccessToken();
  expect(session.getIdentity()).toBe(identity);
  await session.signIn(() => {});
  expect(session.getIdentity()).not.toBe(identity);
  await session.signOut();
  expect(session.getIdentity()).toBeUndefined();
});

it('notifies observers when credentials are created or removed by another session', async () => {
  const session = new QwenSubscriptionSession();
  const changed = vi.fn();
  const unsubscribe = session.onChange(changed);
  try {
    await new QwenSubscriptionSession().signIn(() => {});
    await vi.waitFor(
      () =>
        expect(changed).toHaveBeenCalledWith(
          expect.objectContaining({ nlink: 1 }),
          expect.anything(),
        ),
      {
        timeout: 2000,
      },
    );
    expect(session.isSignedIn()).toBe(true);
    changed.mockClear();
    await new QwenSubscriptionSession().signOut();
    await vi.waitFor(() => expect(changed).toHaveBeenCalled(), {
      timeout: 2000,
    });
    expect(session.isSignedIn()).toBe(false);
  } finally {
    unsubscribe();
  }
});

it('does not treat credentials for another OAuth environment as signed in', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  const credentials = JSON.parse(await fs.readFile(file, 'utf8'));
  await fs.writeFile(
    file,
    JSON.stringify({ ...credentials, clientId: 'another-client' }),
  );
  expect(session.isSignedIn()).toBe(false);
});

it('retains the directory across token refresh', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  const ids = ['qwen3.8-max', 'qwen3.7-flash', 'future-model'];
  modelFetch.mockResolvedValue(modelResponse(ids));
  expect(await session.getModels()).toEqual({ models: ids, cached: false });
  expect(modelFetch).toHaveBeenCalledWith(
    expect.stringMatching(/\/models$/),
    expect.objectContaining({ maxRedirects: 0, timeoutMs: 5000 }),
  );
  await expire();
  await session.getAccessToken();
  expect(JSON.parse(await fs.readFile(file, 'utf8')).models).toEqual(ids);
});

it('restores an existing directory through credential writes', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  const credentials = JSON.parse(await fs.readFile(file, 'utf8'));
  await fs.writeFile(
    file,
    JSON.stringify({
      ...credentials,
      models: ['legacy'],
      modelMetadata: [{ id: 'legacy' }],
      scenes: { image: [{ id: 'legacy-image' }] },
    }),
  );
  modelFetch.mockRejectedValue(new Error('network failure'));
  expect(await session.getModels()).toMatchObject({
    models: ['legacy'],
    cached: true,
  });
  expect(await session.getScenes()).toEqual({
    scenes: { image: [{ id: 'legacy-image' }] },
    cached: true,
  });
  await expire();
  await session.getAccessToken();
  const saved = JSON.parse(await fs.readFile(file, 'utf8'));
  expect(saved.models).toEqual(['legacy']);
  expect(saved.scenes).toEqual({ image: [{ id: 'legacy-image' }] });
});

it.each(['network failure', 'empty response', 'server failure'])(
  'uses the cached directory for %s after a previously successful request',
  async (failure) => {
    const session = new QwenSubscriptionSession();
    await session.signIn(() => {});
    modelFetch.mockResolvedValueOnce(modelResponse(['served']));
    await session.getModels();
    if (failure === 'network failure')
      modelFetch.mockRejectedValue(new Error('network failure'));
    else
      modelFetch.mockResolvedValue(
        modelResponse([], failure === 'server failure' ? 503 : 200),
      );
    expect(await session.getModels()).toMatchObject({
      models: ['served'],
      cached: true,
    });
    expect(await session.getUserInfo()).toEqual(user);
  },
);

it('validates optional metadata per field on every model response', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  modelFetch.mockResolvedValue({
    kind: 'response',
    status: 200,
    body: Buffer.from(
      JSON.stringify({
        data: [
          {
            id: ' qwen3.8-max ',
            input_modalities: ['text'],
            context_window_tokens: 262144,
          },
          { id: 'qwen3.8-max', input_modalities: ['text', 'video'] },
          {
            id: 'vision',
            input_modalities: ['text', 'image', 'video', 'audio', 'pdf'],
            context_window_tokens: '1000000',
          },
          {
            id: 'window-only',
            input_modalities: 'text',
            context_window_tokens: 1000000,
          },
          { id: 'legacy' },
        ],
      }),
    ),
  });

  const catalog = {
    models: ['qwen3.8-max', 'vision', 'window-only', 'legacy'],
    modelMetadata: [
      { id: 'qwen3.8-max', modalities: {}, contextWindowSize: 262144 },
      {
        id: 'vision',
        modalities: { image: true, video: true, audio: true, pdf: true },
      },
      { id: 'window-only', contextWindowSize: 1000000 },
    ],
  };
  expect(await session.getModels()).toEqual({ ...catalog, cached: false });

  modelFetch.mockResolvedValue(modelResponse([], 503));
  expect(await session.getModels()).toEqual({ ...catalog, cached: true });

  modelFetch.mockResolvedValue(modelResponse(catalog.models));
  expect(await session.getModels()).toEqual({
    models: catalog.models,
    cached: false,
  });

  await session.signOut();
});

it('validates thinking strengths without rejecting unknown levels', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  const thinkingStrength = [
    { level: 'low', budget_tokens: 4096 },
    { level: 'high', budget_tokens: 16384 },
  ];
  modelFetch.mockResolvedValue(
    sceneResponse([
      {
        id: 'reasoner',
        thinking_strength: [
          thinkingStrength[0],
          { level: 'future', budget_tokens: 32768 },
          { level: 'medium', budget_tokens: -1 },
          { level: 'max', budget_tokens: '32768' },
          null,
          thinkingStrength[1],
          { level: 'low', budget_tokens: 8192 },
        ],
      },
      { id: 'legacy' },
      { id: 'empty', thinking_strength: [] },
      { id: 'invalid', thinking_strength: 'high' },
      {
        id: 'unknown',
        thinking_strength: [{ level: 'future', budget_tokens: 32768 }],
      },
    ]),
  );
  const catalog = {
    models: ['reasoner', 'legacy', 'empty', 'invalid', 'unknown'],
    modelMetadata: [{ id: 'reasoner', thinkingStrength }],
  };
  expect(await session.getModels()).toEqual({ ...catalog, cached: false });
  modelFetch.mockResolvedValue(modelResponse([], 503));
  expect(await new QwenSubscriptionSession().getModels()).toEqual({
    ...catalog,
    cached: true,
  });
  modelFetch.mockResolvedValue(modelResponse(catalog.models));
  await session.getModels();
});

it('keeps the latest default paired with its levels across both cached catalogs', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  const row = {
    id: 'shared',
    thinking_strength: [
      { level: 'low', budget_tokens: 4096 },
      { level: 'high', budget_tokens: 131072 },
    ],
  };
  modelFetch
    .mockResolvedValueOnce(sceneResponse({ fast: [row] }))
    .mockResolvedValueOnce(sceneResponse([{ ...row, default_effort: 'high' }]));
  await session.getScenes();
  await session.getModels();
  modelFetch.mockResolvedValueOnce(sceneResponse({}, 503));
  expect(await new QwenSubscriptionSession().getScenes()).toMatchObject({
    cached: true,
    scenes: { fast: [{ ...row, default_effort: 'high' }] },
  });
  modelFetch
    .mockResolvedValueOnce(
      sceneResponse({ fast: [{ ...row, default_effort: 'low' }] }),
    )
    .mockResolvedValueOnce(modelResponse([], 503));
  await session.getScenes();
  expect(await session.getModels()).toMatchObject({
    cached: true,
    modelMetadata: [{ id: 'shared', defaultEffort: 'low' }],
  });
  modelFetch.mockResolvedValueOnce(
    sceneResponse([{ ...row, default_effort: 'future' }]),
  );
  expect((await session.getModels()).modelMetadata).toEqual([
    { id: 'shared', thinkingStrength: row.thinking_strength },
  ]);
});

it('retains scene thinking strengths in the directory cache', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  const scenes = {
    fast: [
      {
        id: 'scene-reasoner',
        thinking_strength: [{ level: 'medium', budget_tokens: 8192 }],
      },
    ],
  };
  modelFetch.mockResolvedValue(sceneResponse(scenes));
  expect(await session.getScenes()).toEqual({ scenes, cached: false });
  modelFetch.mockResolvedValue(sceneResponse({}, 503));
  expect(await new QwenSubscriptionSession().getScenes()).toEqual({
    scenes,
    cached: true,
  });
  modelFetch.mockResolvedValue(
    sceneResponse({ fast: [{ id: 'scene-reasoner' }] }),
  );
  expect(await session.getScenes()).toEqual({
    scenes: { fast: [{ id: 'scene-reasoner' }] },
    cached: false,
  });
});

it('does not hide a repeated unauthorized response behind the cached catalog', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  modelFetch.mockResolvedValue(modelResponse(['served']));
  await session.getModels();
  modelFetch.mockReset().mockResolvedValue(modelResponse([], 401));
  await expect(
    session.getModels(undefined, '0.0.0-test'),
  ).rejects.toMatchObject({
    code: 'invalid_token',
    status: 401,
  });
  expect(client.refreshToken).toHaveBeenCalledOnce();
  expect(modelFetch.mock.calls.map(([, options]) => options.headers)).toEqual(
    [tokens.access_token, rotated.access_token].map((token) => ({
      Accept: 'application/json',
      Authorization: `Bearer ${token}`,
      'User-Agent': `QwenCode/0.0.0-test (${process.platform}; ${process.arch})`,
    })),
  );
});

it.each([false, true])(
  'preserves a backend model permission error (previous successful request: %s)',
  async (cached) => {
    const session = new QwenSubscriptionSession();
    await session.signIn(() => {});
    if (cached) {
      modelFetch.mockResolvedValue(modelResponse(['served']));
      await session.getModels();
    }
    modelFetch.mockResolvedValue({
      kind: 'response',
      status: 403,
      body: Buffer.from(
        JSON.stringify({
          error: 'access_denied',
          error_description: 'Your account cannot access this model catalog.',
        }),
      ),
    });
    await expect(session.getModels()).rejects.toMatchObject({
      code: 'request_failed',
      status: 403,
      description: 'Your account cannot access this model catalog.',
    });
  },
);

it('does not hide a refresh service failure behind the cached catalog', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  modelFetch.mockResolvedValue(modelResponse(['served']));
  await session.getModels();
  modelFetch.mockResolvedValue(modelResponse([], 401));
  client.refreshToken.mockRejectedValue(
    new SubscriptionOAuthError(
      'service_unavailable',
      503,
      'Refresh service temporarily unavailable.',
      undefined,
      'refresh',
    ),
  );
  await expect(session.getModels()).rejects.toMatchObject({
    code: 'service_unavailable',
    stage: 'refresh',
    status: 503,
  });
});

it.each(['empty response', 'network failure'])(
  'reports %s as an unavailable catalog without clearing login or inventing models',
  async (failure) => {
    const session = new QwenSubscriptionSession();
    await session.signIn(() => {});
    if (failure === 'network failure')
      modelFetch.mockRejectedValue(new TypeError('fetch failed'));
    else modelFetch.mockResolvedValue(modelResponse([]));
    const error = await session.getModels().catch((error: unknown) => error);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(SubscriptionOAuthError);
    expect(error).toMatchObject({ message: SUBSCRIPTION_MODELS_UNAVAILABLE });

    expect(await session.getUserInfo()).toEqual(user);
  },
);

it('does not commit a late catalog after logout or a new login', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  let resolve!: (value: ReturnType<typeof modelResponse>) => void;
  modelFetch.mockImplementation(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  const pending = session.getModels();
  const outcome = pending.then(
    () => undefined,
    (error: unknown) => error,
  );
  await vi.waitFor(() => expect(modelFetch).toHaveBeenCalled());
  await session.signOut();
  await session.signIn(() => {});
  resolve(modelResponse(['old-account-model']));
  expect(await outcome).toMatchObject({ code: 'session_changed' });
});

it.each(['response', 'network failure'])(
  'rejects an old account catalog %s requested before reauthorization',
  async (outcome) => {
    const session = new QwenSubscriptionSession();
    await session.signIn(() => {});
    const identity = session.getIdentity();
    modelFetch.mockResolvedValueOnce(modelResponse(['old-account-model']));
    await session.getModels();
    modelFetch.mockClear();
    let finishAuthorization!: (value: typeof rotated) => void;
    client.pollForToken.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishAuthorization = resolve;
        }),
    );
    client.getUserInfo.mockResolvedValueOnce({ ...user, sub: 'new-account' });
    const onDevice = vi.fn();

    let finishCatalog!: (value: ReturnType<typeof modelResponse>) => void;
    let failCatalog!: (error: Error) => void;
    modelFetch.mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          finishCatalog = resolve;
          failCatalog = reject;
        }),
    );
    const catalog = session.getModels().catch((error: unknown) => error);
    await vi.waitFor(() => expect(modelFetch).toHaveBeenCalledOnce());
    expect(modelFetch).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: `Bearer ${tokens.access_token}`,
        }),
      }),
    );
    const authorization = session.signIn(onDevice);
    await vi.waitFor(() => expect(onDevice).toHaveBeenCalledOnce());
    expect(session.getIdentity()).toBe(identity);
    expect(await session.getAccessToken()).toBe(tokens.access_token);

    expect(modelFetch).toHaveBeenCalledOnce();
    finishAuthorization(rotated);
    await authorization;
    expect(session.getIdentity()).not.toBe(identity);
    if (outcome === 'response')
      finishCatalog(modelResponse(['old-account-model']));
    else failCatalog(new TypeError('offline'));
    expect(await catalog).toMatchObject({ code: 'session_changed' });
    expect(await session.getAccessToken()).toBe(rotated.access_token);
  },
);

it('replaces a successful catalog and never silently replaces a removed selection', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  modelFetch.mockResolvedValue(modelResponse(['old-model', 'next-model']));
  await session.getModels();
  modelFetch.mockResolvedValue(modelResponse(['next-model']));
  const result = await session.getModels();
  expect(result.models).toEqual(['next-model']);
  expect(() => selectSubscriptionModel(result.models, 'old-model')).toThrow(
    'Run /model',
  );
  expect(selectSubscriptionModel(result.models)).toBe('next-model');
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(directory, { recursive: true, force: true });
});

async function expire() {
  const saved = JSON.parse(await fs.readFile(file, 'utf8'));
  saved.tokens.expiresAt = 1;
  await fs.writeFile(file, JSON.stringify(saved));
}

it('persists private credentials before identity lookup and restores them in a new instance', async () => {
  client.getUserInfo.mockImplementation(async () => {
    expect(
      JSON.parse(await fs.readFile(file, 'utf8')).tokens.access_token,
    ).toBe(tokens.access_token);
    return user;
  });
  const session = new QwenSubscriptionSession();
  const onDevice = vi.fn();
  expect(await session.signIn(onDevice)).toEqual(user);
  expect(onDevice).toHaveBeenCalledWith(device);
  expect(await new QwenSubscriptionSession().getUserInfo()).toEqual(user);
  expect(client.requestDeviceAuthorization).toHaveBeenCalledTimes(1);
  expect(client.refreshToken).not.toHaveBeenCalled();
  if (process.platform !== 'win32')
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
  await expect(
    fs.stat(path.join(directory, 'oauth_creds.json')),
  ).rejects.toMatchObject({ code: 'ENOENT' });
});

it('returns null for no session without requesting device authorization', async () => {
  expect(await new QwenSubscriptionSession().getUserInfo()).toBeNull();
  expect(client.requestDeviceAuthorization).not.toHaveBeenCalled();
});

it.each(['baseUrl', 'clientId'])(
  'does not reuse or revoke credentials for a different %s',
  async (key) => {
    await new QwenSubscriptionSession().signIn(() => {});
    const saved = JSON.parse(await fs.readFile(file, 'utf8'));
    saved[key] =
      key === 'baseUrl' ? 'https://other.example.test' : 'other-client';
    await fs.writeFile(file, JSON.stringify(saved));
    client.getUserInfo.mockClear();
    const other = new QwenSubscriptionSession();
    expect(await other.getUserInfo()).toBeNull();
    await other.signOut();
    expect(client.getUserInfo).not.toHaveBeenCalled();
    expect(client.revokeToken).not.toHaveBeenCalled();
    expect(JSON.parse(await fs.readFile(file, 'utf8')).tokens).toBeDefined();
  },
);

it('serializes concurrent refreshes and replaces the complete token pair', async () => {
  await new QwenSubscriptionSession().signIn(() => {});
  await expire();
  const a = new QwenSubscriptionSession();
  const b = new QwenSubscriptionSession();
  expect(await Promise.all([a.getUserInfo(), b.getUserInfo()])).toEqual([
    user,
    user,
  ]);
  expect(client.refreshToken).toHaveBeenCalledTimes(1);
  expect(client.refreshToken).toHaveBeenCalledWith(
    tokens.refresh_token,
    undefined,
  );
  const saved = JSON.parse(await fs.readFile(file, 'utf8'));
  expect(saved.tokens).toMatchObject(rotated);
  expect(saved.tokens.expiresAt).toBeGreaterThan(Date.now());
  expect(client.getUserInfo).toHaveBeenLastCalledWith(
    rotated.access_token,
    undefined,
  );
});

it('refreshes once after a 401 without opening a new authorization flow', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  client.getUserInfo.mockRejectedValueOnce(
    new SubscriptionOAuthError('invalid_token', 401),
  );
  expect(await session.getUserInfo()).toEqual(user);
  expect(client.refreshToken).toHaveBeenCalledTimes(1);
  expect(client.requestDeviceAuthorization).toHaveBeenCalledTimes(1);
});

it('clears an invalid refresh grant and leaves reauthorization to the caller', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  await expire();
  client.refreshToken.mockRejectedValueOnce(
    new SubscriptionOAuthError('invalid_grant', 400),
  );
  await expect(session.getUserInfo()).rejects.toMatchObject({
    code: 'invalid_grant',
  });
  expect(await session.getUserInfo()).toBeNull();
  expect(client.requestDeviceAuthorization).toHaveBeenCalledTimes(1);
});

it('preserves credentials on transient refresh failure', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  await expire();
  client.refreshToken.mockRejectedValueOnce(new TypeError('fetch failed'));
  await expect(session.getUserInfo()).rejects.toThrow('fetch failed');
  expect(JSON.parse(await fs.readFile(file, 'utf8')).tokens.refresh_token).toBe(
    tokens.refresh_token,
  );
  expect(await session.getUserInfo()).toEqual(user);
});

it('keeps newly exchanged tokens when identity lookup fails so retry does not authorize again', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  client.pollForToken.mockResolvedValueOnce(rotated);
  client.getUserInfo.mockRejectedValueOnce(
    new SubscriptionOAuthError('invalid_response', 503),
  );
  await expect(session.signIn(() => {})).rejects.toMatchObject({ status: 503 });
  const restored = new QwenSubscriptionSession();
  expect(await restored.getAccessToken()).toBe(rotated.access_token);
  expect(await restored.getUserInfo()).toEqual(user);
  expect(client.pollForToken).toHaveBeenCalledTimes(2);
});

it('revokes the rotated refresh token and clears local credentials even on network failure', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  await expire();
  await session.getUserInfo();
  client.revokeToken.mockRejectedValueOnce(new TypeError('fetch failed'));
  await expect(session.signOut()).rejects.toThrow('fetch failed');
  expect(client.revokeToken).toHaveBeenCalledWith(
    rotated.refresh_token,
    'refresh_token',
    undefined,
  );
  expect(await session.getUserInfo()).toBeNull();
});

it('does not resurrect an in-flight login after another session signs out', async () => {
  let finish!: (value: typeof tokens) => void;
  let started!: () => void;
  const polling = new Promise<void>((resolve) => {
    started = resolve;
  });
  client.pollForToken.mockImplementationOnce(() => {
    started();
    return new Promise((resolve) => {
      finish = resolve;
    });
  });
  const result = new QwenSubscriptionSession().signIn(() => {});
  const outcome = result.then(
    () => null,
    (error: unknown) => error,
  );
  await polling;
  await new QwenSubscriptionSession().signOut();
  finish(tokens);
  expect(await outcome).toMatchObject({ code: 'session_changed' });
  expect(await new QwenSubscriptionSession().getUserInfo()).toBeNull();
});

it.each(['new sign-in', 'invalid refresh grant'])(
  'handles a %s while reauthorizing',
  async (event) => {
    const session = new QwenSubscriptionSession();
    await session.signIn(() => {});
    let finish!: (value: typeof rotated) => void;
    client.pollForToken.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const authorization = session.signIn(() => {});
    const outcome = authorization.catch((error: unknown) => error);
    await vi.waitFor(() =>
      expect(client.pollForToken).toHaveBeenCalledTimes(2),
    );

    const other = new QwenSubscriptionSession();
    if (event === 'new sign-in') {
      await other.signIn(() => {});
      finish(rotated);
      expect(await outcome).toMatchObject({ code: 'session_changed' });
      expect(await other.getAccessToken()).toBe(tokens.access_token);
    } else {
      await expire();
      client.refreshToken.mockRejectedValueOnce(
        new SubscriptionOAuthError('invalid_grant', 400),
      );
      await expect(other.getAccessToken()).rejects.toMatchObject({
        code: 'invalid_grant',
      });
      expect(other.isSignedIn()).toBe(false);
      finish(rotated);
      await expect(outcome).resolves.toEqual(user);
      expect(await other.getAccessToken()).toBe(rotated.access_token);
    }
  },
);

it('does not write tokens when login was cancelled before polling completed', async () => {
  const abort = new AbortController();
  client.pollForToken.mockImplementationOnce(async () => {
    abort.abort();
    return tokens;
  });
  await expect(
    new QwenSubscriptionSession().signIn(() => {}, abort.signal),
  ).rejects.toThrow();
  expect(JSON.parse(await fs.readFile(file, 'utf8')).tokens).toBeUndefined();
  expect(client.getUserInfo).not.toHaveBeenCalled();
});

it.each(['cancel', 'device failure', 'access_denied', 'expired_token'])(
  'preserves the previous account after authorization %s',
  async (failure) => {
    const session = new QwenSubscriptionSession();
    await session.signIn(() => {});
    const identity = session.getIdentity();
    modelFetch.mockResolvedValue(modelResponse(['served']));
    await session.getModels();
    const abort = new AbortController();
    client.requestDeviceAuthorization.mockImplementationOnce(async () => {
      if (failure === 'device failure') {
        throw new SubscriptionOAuthError(
          'network_error',
          undefined,
          undefined,
          undefined,
          'device',
        );
      }
      return device;
    });
    if (failure === 'cancel') {
      client.pollForToken.mockImplementationOnce(async () => {
        abort.abort();
        return rotated;
      });
    } else if (failure !== 'device failure') {
      client.pollForToken.mockRejectedValueOnce(
        new SubscriptionOAuthError(
          failure,
          400,
          undefined,
          undefined,
          'exchange',
        ),
      );
    }
    await expect(session.signIn(() => {}, abort.signal)).rejects.toMatchObject(
      failure === 'cancel'
        ? { name: 'AbortError' }
        : { code: failure === 'device failure' ? 'network_error' : failure },
    );
    expect(session.getIdentity()).toBe(identity);
    expect(await session.getAccessToken()).toBe(tokens.access_token);

    expect(client.revokeToken).not.toHaveBeenCalled();
  },
);

it('serializes sign-out after an in-flight refresh so refreshed credentials are removed', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  await expire();
  let finish!: (value: typeof rotated) => void;
  let started!: () => void;
  const refreshing = new Promise<void>((resolve) => {
    started = resolve;
  });
  client.refreshToken.mockImplementationOnce(() => {
    started();
    return new Promise((resolve) => {
      finish = resolve;
    });
  });
  const query = session.getUserInfo();
  await refreshing;
  const signOut = new QwenSubscriptionSession().signOut();
  finish(rotated);
  await query;
  await signOut;
  expect(client.revokeToken).toHaveBeenLastCalledWith(
    rotated.refresh_token,
    'refresh_token',
    undefined,
  );
  expect(await session.getUserInfo()).toBeNull();
});

it('does not disclose malformed credential contents in errors', async () => {
  await fs.writeFile(file, '{"access_token":"synthetic-secret",BROKEN');
  await expect(new QwenSubscriptionSession().getUserInfo()).rejects.toThrow(
    'Invalid Qwen Subscription credentials.',
  );
});

it('cancels while another process holds the credential lock without issuing a request', async () => {
  const release = await lockfile.lock(file, { realpath: false });
  const lock = vi.spyOn(lockfile, 'lock');
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const outcome = new QwenSubscriptionSession()
      .getUserInfo(abort.signal)
      .then(
        () => 'unexpected-success',
        (error: unknown) => error,
      );
    await vi.waitFor(() => expect(lock).toHaveBeenCalled());
    abort.abort();
    const result = await Promise.race([
      outcome,
      new Promise<string>((resolve) => {
        timer = setTimeout(() => resolve('still-waiting-for-lock'), 500);
      }),
    ]);
    expect(result).toMatchObject({ name: 'AbortError' });
    expect(client.getUserInfo).not.toHaveBeenCalled();
    expect(client.refreshToken).not.toHaveBeenCalled();
    expect(await lockfile.check(file, { realpath: false })).toBe(true);
  } finally {
    clearTimeout(timer);
    await release();
  }
});

it.each(['userinfo', 'refresh'] as const)(
  'persists %s Retry-After across session instances',
  async (stage) => {
    const session = new QwenSubscriptionSession();
    await session.signIn(() => {});
    if (stage === 'refresh') await expire();
    const request =
      stage === 'refresh' ? client.refreshToken : client.getUserInfo;
    request.mockClear();
    request.mockRejectedValueOnce(
      new SubscriptionOAuthError('rate_limited', 429, 'private detail', 60_000),
    );
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      await expect(session.getUserInfo()).rejects.toMatchObject({
        code: 'rate_limited',
        stage,
      });
      await expect(
        new QwenSubscriptionSession().getUserInfo(),
      ).rejects.toMatchObject({
        code: 'rate_limited',
        stage,
        retryAfterMs: 60_000,
      });
      expect(request).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(now + 60_000);
      expect(await new QwenSubscriptionSession().getUserInfo()).toEqual(user);
      expect(request).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }
  },
);

it('tags a failed first identity query and can recover without another token exchange', async () => {
  client.getUserInfo.mockRejectedValueOnce(new TypeError('fetch failed'));
  const session = new QwenSubscriptionSession();
  await expect(session.signIn(() => {})).rejects.toMatchObject({
    code: 'network_error',
    stage: 'userinfo',
  });
  expect(await new QwenSubscriptionSession().getUserInfo()).toEqual(user);
  expect(client.pollForToken).toHaveBeenCalledTimes(1);
});

it('distinguishes remote revocation failure from local credential cleanup failure', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  client.revokeToken.mockRejectedValueOnce(new TypeError('fetch failed'));
  await expect(session.signOut()).rejects.toMatchObject({ stage: 'revoke' });
  await session.signIn(() => {});
  vi.mocked(fs.rm).mockRejectedValueOnce(
    Object.assign(new Error('permission denied'), { code: 'EACCES' }),
  );
  await expect(session.signOut()).rejects.toMatchObject({
    stage: 'cleanup',
    code: 'credentials_error',
  });
  expect(JSON.parse(await fs.readFile(file, 'utf8')).tokens).toBeDefined();
  expect(client.revokeToken).toHaveBeenCalledTimes(1);
});

it('honors device authorization Retry-After when a new session retries login', async () => {
  client.requestDeviceAuthorization.mockRejectedValueOnce(
    new SubscriptionOAuthError('rate_limited', 429, undefined, 60_000),
  );
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  try {
    await expect(
      new QwenSubscriptionSession().signIn(() => {}),
    ).rejects.toMatchObject({ stage: 'device', retryAfterMs: 60_000 });
    await expect(
      new QwenSubscriptionSession().signIn(() => {}),
    ).rejects.toMatchObject({ stage: 'device', retryAfterMs: 60_000 });
    expect(client.requestDeviceAuthorization).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(now + 60_000);
    expect(await new QwenSubscriptionSession().signIn(() => {})).toEqual(user);
    expect(client.requestDeviceAuthorization).toHaveBeenCalledTimes(2);
  } finally {
    clock.mockRestore();
  }
});

it('obtains an inference token without repeating membership requests', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  client.getUserInfo.mockClear();
  expect(await session.getAccessToken()).toBe(tokens.access_token);
  expect(client.getUserInfo).not.toHaveBeenCalled();
  expect(client.refreshToken).not.toHaveBeenCalled();
});

it('refreshes an expired inference token and persists the rotated pair', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  await expire();
  expect(await session.getAccessToken()).toBe(rotated.access_token);
  expect(JSON.parse(await fs.readFile(file, 'utf8')).tokens.refresh_token).toBe(
    rotated.refresh_token,
  );
  expect(client.refreshToken).toHaveBeenCalledTimes(1);
});

it('only rotates once for concurrent inference failures using the same rejected token', async () => {
  await new QwenSubscriptionSession().signIn(() => {});
  expect(
    await Promise.all([
      new QwenSubscriptionSession().getAccessToken(
        undefined,
        tokens.access_token,
      ),
      new QwenSubscriptionSession().getAccessToken(
        undefined,
        tokens.access_token,
      ),
    ]),
  ).toEqual([rotated.access_token, rotated.access_token]);
  expect(client.refreshToken).toHaveBeenCalledTimes(1);
});

it('does not return cached inference credentials after signout', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  expect(await session.getAccessToken()).toBe(tokens.access_token);
  await session.signOut();
  await expect(session.getAccessToken()).rejects.toMatchObject({
    code: 'session_changed',
  });
});

it('rejects inference token access in a different authentication environment', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  const credentials = JSON.parse(await fs.readFile(file, 'utf8'));
  credentials.baseUrl = 'https://other.example';
  await fs.writeFile(file, JSON.stringify(credentials));
  await expect(session.getAccessToken()).rejects.toMatchObject({
    code: 'session_changed',
  });
  expect(client.refreshToken).not.toHaveBeenCalled();
});
