/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, mkdtemp, realpath, writeFile, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { beforeEach, expect, it, vi } from 'vitest';
import {
  baseOpts,
  createServeApp,
  fakeBridge,
  makeWorkspaceRuntimeForTest,
  request,
  serverTestEnvironmentRoot,
} from '../__tests__/server-test-fixture.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { getModelPreferenceKey } from '@qwen-code/qwen-code-core/models/model-preferences.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { getSseOccupancy } from '../sse-occupancy.js';
import * as usage from '../generated-ui-usage.js';
import { CompletionError } from '../inbox/conversation-model.js';
import * as assets from '../support/config/generated-ui-settings.js';
import * as files from '@qwen-code/qwen-code-core/noFollowOpen';

let root: string;
let appFile: string;
let settings: string;

beforeEach(async () => {
  root = await realpath(
    await mkdtemp(join(serverTestEnvironmentRoot, 'page-')),
  );
  appFile = join(root, 'app.html');
  settings = join(root, 'settings.json');
  await mkdir(join(root, 'primary'));
  await mkdir(join(root, 'secondary'));
  vi.spyOn(assets, 'resolveGeneratedUiAssets').mockReturnValue({
    assetsDir: root,
    entry: 'main.js',
  });
});

function setup(
  overrides: Partial<WorkspaceRuntime> = {},
  port?: number,
  extraDeps: Partial<Parameters<typeof createServeApp>[2]> = {},
) {
  const bridge = fakeBridge();
  const primary = makeWorkspaceRuntimeForTest({
    workspaceId: 'primary',
    workspaceCwd: join(root, 'primary'),
    primary: true,
    bridge,
  });
  const secondary: WorkspaceRuntime = {
    ...makeWorkspaceRuntimeForTest({
      workspaceId: 'secondary',
      workspaceCwd: join(root, 'secondary'),
      primary: false,
      bridge: fakeBridge(),
    }),
    env: {
      mode: 'runtime-overlay',
      overlayKeys: ['QWEN_HOME'],
      effectiveEnv: { QWEN_HOME: root },
    },
    ...overrides,
  };
  const workspaceRegistry = createWorkspaceRegistry([primary, secondary]);
  const app = createServeApp(
    {
      ...baseOpts,
      ...(port !== undefined ? { port } : {}),
      token: 'test-token',
      workspace: primary.workspaceCwd,
    },
    undefined,
    {
      bridge,
      workspaceRegistry,
      webShellDir: root,
      modelSelectionBaseEnv: {
        QWEN_HOME: root,
        LOCAL_USAGE_TEST: 'test-only',
        ANTHROPIC_USAGE_TEST: 'anthropic-only',
      },
      ...extraDeps,
    },
  );
  const guard =
    workspaceRegistry.getEntryByWorkspaceId('secondary')!.current!.guard;
  const path = `/workspaces/secondary/generated-ui/runtime?workspaceGeneration=${guard.id}`;
  const get = (url = path) =>
    request(app)
      .get(url)
      .set('Host', '127.0.0.1:4170')
      .set('Authorization', 'Bearer test-token');
  const head = () =>
    request(app)
      .head(path)
      .set('Host', '127.0.0.1:4170')
      .set('Authorization', 'Bearer test-token');
  return { app, guard, path, get, head };
}

it('requires operator authority and the exact current generation, then returns only installed HTML', async () => {
  await writeFile(appFile, '<main>Bundled</main>');
  const { app, path, get, guard, head } = setup();
  await request(app).get(path).set('Host', '127.0.0.1:4170').expect(401);
  await get(path.replace('secondary', 'missing')).expect(400);
  await get(path.replace('secondary', 'primary')).expect(409);
  await get(path.split('?')[0]).expect(409);
  const response = await get(`${path}&path=settings.json`).expect(200);
  expect(response.headers['cache-control']).toBe('no-store');
  expect(response.body).toEqual({
    version: 1,
    workspaceId: 'secondary',
    workspaceGeneration: guard.id,
    appHtml: '<main>Bundled</main>',
  });
  await head().expect(204);
  await writeFile(
    settings,
    JSON.stringify({ experimental: { generatedUi: false } }),
  );
  await head().expect(403);
  await get().expect(403);
  await writeFile(settings, '{');
  await get().expect(503);
  guard.close();
  await head().expect(503);
});

const analysis = {
  language: 'en',
  question: 'Estimate next week',
  data: {
    scope: 'daemon',
    range: 'week',
    totalTokens: 700,
    inputTokens: 500,
    outputTokens: 200,
    cachedTokens: 250,
    cacheReadRate: 0.5,
    thoughtsTokens: 0,
    requests: 6,
    sessions: 2,
    toolCalls: 1,
    linesAdded: 0,
    linesRemoved: 0,
  },
};
const provider = {
  id: 'usage',
  envKey: 'LOCAL_USAGE_TEST',
  baseUrl: 'http://127.0.0.1:12345/v1',
};

it('uses the operator route and refuses project overrides, stale generations and extra fields', async () => {
  await writeFile(
    settings,
    JSON.stringify({
      modelProviders: { openai: [provider] },
      fastModel: 'openai:usage',
    }),
  );
  await mkdir(join(root, 'secondary', '.qwen'));
  await writeFile(
    join(root, 'secondary', '.qwen', 'settings.json'),
    JSON.stringify({
      modelProviders: {
        openai: [{ ...provider, baseUrl: 'https://other.example' }],
      },
    }),
  );
  const { app, path } = setup();
  const url = path.replace('/runtime?', '/usage?');
  const post = (target = url) =>
    request(app)
      .post(target)
      .set('Host', '127.0.0.1:4170')
      .set('Authorization', 'Bearer test-token');
  const generate = vi
    .spyOn(usage, 'generateUsageView')
    .mockResolvedValue({ content: [] });
  await request(app)
    .post(url)
    .set('Host', '127.0.0.1:4170')
    .send(analysis)
    .expect(401);
  await post(url + '-stale')
    .send(analysis)
    .expect(409);
  for (const invalid of [
    { question: ' ' },
    { question: 'x'.repeat(1001) },
    { language: 'not-supported' },
    { model: 'other' },
    { data: { ...analysis.data, path: 'private' } },
    { data: { ...analysis.data, requests: -1 } },
  ]) {
    await post()
      .send({ ...analysis, ...invalid })
      .expect(400);
  }
  expect(generate).not.toHaveBeenCalled();
  const response = await post().send(analysis).expect(200);
  expect(response.headers['cache-control']).toBe('no-store');
  expect(generate).toHaveBeenCalledWith(
    expect.objectContaining({
      endpoint: `${provider.baseUrl}/chat/completions`,
    }),
    analysis,
    expect.any(AbortSignal),
  );
  expect(response.text).not.toContain('test-only');
});

it('separates transient failures from authorization and invalid output without exposing the provider body', async () => {
  const { app, path } = setup();
  await writeFile(
    settings,
    JSON.stringify({
      modelProviders: { openai: [provider] },
      fastModel: 'openai:usage',
    }),
  );
  const generate = vi.spyOn(usage, 'generateUsageView');
  const privateMessage = 'private provider details';
  for (const [failure, status] of [
    [new CompletionError('unavailable', privateMessage, 401), 403],
    [new CompletionError('unavailable', privateMessage, 503), 503],
    [new CompletionError('unavailable', privateMessage), 503],
    [new CompletionError('rateLimited', privateMessage), 429],
    [new CompletionError('timeout', privateMessage), 504],
    [new CompletionError('invalid', privateMessage), 422],
    [new SyntaxError(privateMessage), 422],
  ] as const) {
    generate.mockRejectedValueOnce(failure);
    const response = await request(app)
      .post(path.replace('/runtime?', '/usage?'))
      .set('Host', '127.0.0.1:4170')
      .set('Authorization', 'Bearer test-token')
      .send(analysis)
      .expect(status);
    expect(response.body).toEqual({ code: 'usage_analysis_failed' });
  }
});

it('never guesses an endpoint when the configured provider is missing', async () => {
  const { app, path } = setup();
  await writeFile(
    settings,
    JSON.stringify({
      modelProviders: { openai: [provider] },
      model: { name: 'usage', baseUrl: 'https://missing.example' },
    }),
  );
  const generate = vi.spyOn(usage, 'generateUsageView');
  await request(app)
    .post(path.replace('/runtime?', '/usage?'))
    .set('Host', '127.0.0.1:4170')
    .set('Authorization', 'Bearer test-token')
    .send(analysis)
    .expect(409);
  expect(generate).not.toHaveBeenCalled();
});

it('resolves bare fastModel in the selected auth protocol without redirecting across providers', async () => {
  const anthropic = {
    id: 'small',
    envKey: 'ANTHROPIC_USAGE_TEST',
    baseUrl: 'http://127.0.0.1:22222/v1',
  };
  const openai = {
    id: 'small',
    envKey: 'LOCAL_USAGE_TEST',
    baseUrl: 'http://127.0.0.1:11111/v1',
  };
  const openaiSlash = {
    id: 'small',
    envKey: 'LOCAL_USAGE_TEST',
    baseUrl: 'http://127.0.0.1:11111/v1/',
  };
  const env = {
    QWEN_HOME: root,
    LOCAL_USAGE_TEST: 'test-only',
    ANTHROPIC_USAGE_TEST: 'anthropic-only',
  };
  const resolveWith = async (config: Record<string, unknown>) => {
    await writeFile(settings, JSON.stringify(config));
    return usage.usageModel(join(root, 'secondary'), env);
  };

  expect(
    await resolveWith({
      fastModel: 'small',
      security: { auth: { selectedType: 'openai' } },
      modelProviders: { openai: [openai], anthropic: [anthropic] },
    }),
  ).toMatchObject({
    protocol: 'openai',
    endpoint: `${openai.baseUrl}/chat/completions`,
  });

  expect(
    await resolveWith({
      fastModel: 'small',
      security: { auth: { selectedType: 'openai' } },
      modelProviders: {
        openai: [{ ...openai, fastOnly: true }],
        anthropic: [anthropic],
      },
    }),
  ).toMatchObject({
    protocol: 'openai',
    endpoint: `${openai.baseUrl}/chat/completions`,
  });

  expect(
    await resolveWith({
      fastModel: 'small',
      security: { auth: { selectedType: 'openai' } },
      modelProviders: {
        openai: [{ ...openai, envKey: 'MISSING_KEY' }],
        anthropic: [anthropic],
      },
    }),
  ).toBeUndefined();

  expect(
    await resolveWith({
      fastModel: 'small',
      security: { auth: { selectedType: 'qwen-oauth' } },
      modelProviders: { openai: [openai], anthropic: [anthropic] },
    }),
  ).toBeUndefined();

  expect(
    await resolveWith({
      fastModel: 'openai:missing',
      model: { name: 'small', baseUrl: openai.baseUrl },
      security: { auth: { selectedType: 'openai' } },
      modelProviders: { openai: [openai] },
    }),
  ).toBeUndefined();

  expect(
    await resolveWith({
      fastModel: 'anthropic:small',
      security: { auth: { selectedType: 'openai' } },
      modelProviders: {
        openai: [{ ...openai, fastOnly: true }],
        anthropic: [anthropic],
      },
    }),
  ).toMatchObject({
    protocol: 'anthropic',
    endpoint: `${anthropic.baseUrl}/messages`,
  });

  expect(
    await resolveWith({
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'small', baseUrl: openai.baseUrl },
      modelProviders: { openai: [openai, openaiSlash] },
    }),
  ).toMatchObject({
    protocol: 'openai',
    registryRouteKey: getModelPreferenceKey(
      AuthType.USE_OPENAI,
      'small',
      openai.baseUrl,
    ),
  });

  expect(
    await resolveWith({
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'small', baseUrl: openai.baseUrl },
      modelProviders: { openai: [{ ...openai, fastOnly: true }] },
    }),
  ).toBeUndefined();
});

it('honors security.auth.enforcedType when selecting the usage model', async () => {
  const env = {
    QWEN_HOME: root,
    LOCAL_USAGE_TEST: 'openai-only',
    ANTHROPIC_USAGE_TEST: 'anthropic-only',
  };
  const providers = {
    openai: [{ id: 'gpt-4o', envKey: 'LOCAL_USAGE_TEST' }],
    anthropic: [{ id: 'claude-sonnet-4-5', envKey: 'ANTHROPIC_USAGE_TEST' }],
  };
  const resolveWith = async (config: Record<string, unknown>) => {
    await writeFile(settings, JSON.stringify(config));
    return usage.usageModel(join(root, 'secondary'), env);
  };

  expect(
    await resolveWith({
      modelProviders: providers,
      fastModel: 'anthropic:claude-sonnet-4-5',
      security: { auth: { selectedType: 'openai', enforcedType: 'openai' } },
    }),
  ).toBeUndefined();
  expect(
    await resolveWith({
      modelProviders: providers,
      fastModel: 'gpt-4o',
      security: {
        auth: { selectedType: 'anthropic', enforcedType: 'openai' },
      },
    }),
  ).toMatchObject({
    protocol: 'openai',
    endpoint: 'https://api.openai.com/v1/chat/completions',
    apiKey: 'openai-only',
  });
  expect(
    await resolveWith({
      modelProviders: providers,
      fastModel: 'gpt-4o',
      security: {
        auth: {
          selectedType: 'anthropic',
          enforcedType: 'openai',
          apiKey: 'anthropic-settings-key',
        },
      },
    }),
  ).toMatchObject({ apiKey: 'openai-only' });
  expect(
    await resolveWith({
      modelProviders: providers,
      fastModel: 'gpt-4o',
      security: { auth: { enforcedType: 'not-an-auth-type' } },
    }),
  ).toBeUndefined();
});

it('rejects unresolved placeholders and control characters in usage credentials and endpoints', async () => {
  const resolveWith = async (auth: Record<string, unknown>) => {
    await writeFile(
      settings,
      JSON.stringify({
        modelProviders: { openai: [{ id: 'gpt-4o' }] },
        model: { name: 'gpt-4o' },
        security: { auth: { selectedType: 'openai', ...auth } },
      }),
    );
    return usage.usageModel(join(root, 'secondary'), { QWEN_HOME: root });
  };
  expect(await resolveWith({ apiKey: '${MISSING}' })).toBeUndefined();
  expect(await resolveWith({ apiKey: 'bad\nkey' })).toBeUndefined();
  expect(
    await resolveWith({ apiKey: 'sk-ok', baseUrl: 'https://${HOST}/v1' }),
  ).toBeUndefined();
  expect(
    await resolveWith({ apiKey: 'sk-ok', baseUrl: 'https://api.example/v1' }),
  ).toMatchObject({
    protocol: 'openai',
    apiKey: 'sk-ok',
    endpoint: 'https://api.example/v1/chat/completions',
  });
});

it('resolves environment-configured chat models and strips runtime prefixes', async () => {
  const env = {
    QWEN_HOME: root,
    OPENAI_API_KEY: 'env-openai-key',
    OPENAI_MODEL: 'gpt-4o',
    OPENAI_BASE_URL: 'https://env.example/v1',
  };
  const resolveWith = async (config: Record<string, unknown>) => {
    await writeFile(settings, JSON.stringify(config));
    return usage.usageModel(join(root, 'secondary'), env);
  };

  expect(
    await resolveWith({
      modelProviders: {
        openai: [{ id: 'gpt-4o', envKey: 'OPENAI_API_KEY' }],
      },
      security: { auth: { selectedType: 'openai' } },
    }),
  ).toMatchObject({
    model: 'gpt-4o',
    protocol: 'openai',
    apiKey: 'env-openai-key',
    endpoint: 'https://env.example/v1/chat/completions',
  });
  expect(
    await resolveWith({
      modelProviders: {
        openai: [{ id: 'gpt-4o', envKey: 'OPENAI_API_KEY' }],
        anthropic: [{ id: 'gpt-4o', envKey: 'ANTHROPIC_API_KEY' }],
      },
    }),
  ).toMatchObject({
    protocol: 'openai',
    endpoint: 'https://env.example/v1/chat/completions',
  });
  expect(await resolveWith({})).toMatchObject({
    model: 'gpt-4o',
    protocol: 'openai',
    apiKey: 'env-openai-key',
    endpoint: 'https://env.example/v1/chat/completions',
  });
  expect(
    await resolveWith({
      modelProviders: { openai: [{ id: 'gpt-4o' }] },
      model: { name: '$runtime|openai|gpt-4o' },
      security: { auth: { selectedType: 'openai', apiKey: 'sk-ok' } },
    }),
  ).toMatchObject({ model: 'gpt-4o', protocol: 'openai' });
  expect(
    await resolveWith({
      modelProviders: { openai: [{ id: 'gpt-4o' }] },
      model: { name: ' $runtime|openai|gpt-4o' },
      security: { auth: { selectedType: 'openai' } },
    }),
  ).toMatchObject({ model: 'gpt-4o', protocol: 'openai' });
  expect(
    await resolveWith({
      model: { name: 'gpt-4o' },
      security: { auth: { selectedType: 'openai', apiKey: 'sk-ok' } },
    }),
  ).toMatchObject({
    model: 'gpt-4o',
    protocol: 'openai',
    endpoint: 'https://env.example/v1/chat/completions',
  });
  await writeFile(
    settings,
    JSON.stringify({
      modelProviders: {
        openai: [
          { id: 'gpt-4o', envKey: 'OPENAI_API_KEY' },
          { id: 'env-model', envKey: 'OPENAI_API_KEY' },
        ],
      },
      model: { name: 'gpt-4o' },
      security: { auth: { selectedType: 'openai' } },
    }),
  );
  expect(
    await usage.usageModel(join(root, 'secondary'), {
      ...env,
      OPENAI_MODEL: 'env-model',
    }),
  ).toMatchObject({ model: 'gpt-4o', protocol: 'openai' });
  await writeFile(
    settings,
    JSON.stringify({ security: { auth: { selectedType: 'openai' } } }),
  );
  expect(
    await usage.usageModel(join(root, 'secondary'), {
      QWEN_HOME: root,
      OPENAI_MODEL: 'anthropic:claude-sonnet-4-5',
      ANTHROPIC_API_KEY: 'sk-ant',
      ANTHROPIC_BASE_URL: 'https://api.anthropic.com',
    }),
  ).toBeUndefined();
  expect(
    await usage.usageModel(join(root, 'secondary'), {
      ...env,
      OPENAI_MODEL: '${MODEL}',
    }),
  ).toBeUndefined();
  expect(
    await usage.usageModel(join(root, 'secondary'), {
      ...env,
      OPENAI_MODEL: 'bad\nmodel',
    }),
  ).toBeUndefined();
  expect(
    await usage.usageModel(join(root, 'secondary'), {
      QWEN_HOME: root,
      OPENAI_MODEL: 'anthropic:claude-sonnet-4-5',
      OPENAI_API_KEY: 'sk-openai',
      OPENAI_BASE_URL: 'https://env.example/v1',
    }),
  ).toMatchObject({
    model: 'anthropic:claude-sonnet-4-5',
    protocol: 'openai',
    endpoint: 'https://env.example/v1/chat/completions',
  });
  expect(
    await resolveWith({
      model: { name: 'gpt-4o', baseUrl: 'https://api.openai.com/v1' },
      security: { auth: { selectedType: 'openai', apiKey: 'sk-ok' } },
    }),
  ).toBeUndefined();
  await writeFile(
    settings,
    JSON.stringify({
      model: { name: 'gpt-4o', baseUrl: 'https://api.openai.com/v1' },
      security: { auth: { selectedType: 'openai', apiKey: 'sk-ok' } },
    }),
  );
  expect(
    await usage.usageModel(join(root, 'secondary'), {
      QWEN_HOME: root,
      OPENAI_API_KEY: 'sk-ok',
      OPENAI_MODEL: 'gpt-4o',
    }),
  ).toBeUndefined();
  await writeFile(
    settings,
    JSON.stringify({
      modelProviders: {
        openai: [{ id: '${BAD}', envKey: 'OPENAI_API_KEY' }],
      },
      fastModel: 'openai:${BAD}',
      security: { auth: { selectedType: 'openai' } },
    }),
  );
  expect(await usage.usageModel(join(root, 'secondary'), env)).toBeUndefined();
  await writeFile(
    settings,
    JSON.stringify({
      modelProviders: {
        openai: [{ id: 'gpt-4o', envKey: 'OPENAI_API_KEY' }],
      },
      fastModel: 'openai\n:gpt-4o',
      security: { auth: { selectedType: 'openai' } },
    }),
  );
  expect(await usage.usageModel(join(root, 'secondary'), env)).toBeUndefined();
});

it('does not treat built-in or other-provider same-id models as protocol conflicts', async () => {
  await writeFile(
    settings,
    JSON.stringify({ security: { auth: { selectedType: 'openai' } } }),
  );
  expect(
    await usage.usageModel(join(root, 'secondary'), {
      QWEN_HOME: root,
      OPENAI_MODEL: 'coder-model',
      OPENAI_API_KEY: 'sk-openai',
      OPENAI_BASE_URL: 'https://env.example/v1',
    }),
  ).toMatchObject({
    model: 'coder-model',
    protocol: 'openai',
    endpoint: 'https://env.example/v1/chat/completions',
  });
  await writeFile(
    settings,
    JSON.stringify({
      modelProviders: {
        anthropic: [{ id: 'coder-model', envKey: 'ANTHROPIC_USAGE_TEST' }],
      },
      security: { auth: { selectedType: 'openai' } },
    }),
  );
  expect(
    await usage.usageModel(join(root, 'secondary'), {
      QWEN_HOME: root,
      OPENAI_MODEL: 'coder-model',
      OPENAI_API_KEY: 'sk-openai',
      OPENAI_BASE_URL: 'https://env.example/v1',
    }),
  ).toMatchObject({ model: 'coder-model', protocol: 'openai' });
});

it('fails closed when a model id belongs only to another protocol registry map', async () => {
  const providers = {
    openai: [
      {
        id: 'gpt-5',
        wireApi: 'responses',
        baseUrl: 'https://custom.example/v1',
        envKey: 'CUSTOM_KEY',
      },
    ],
  };
  const env = { QWEN_HOME: root, CUSTOM_KEY: 'sk-custom' };
  await writeFile(
    settings,
    JSON.stringify({
      modelProviders: providers,
      model: { name: 'gpt-5' },
      security: { auth: { selectedType: 'openai', apiKey: 'sk-default' } },
    }),
  );
  expect(await usage.usageModel(join(root, 'secondary'), env)).toBeUndefined();
  await writeFile(
    settings,
    JSON.stringify({
      modelProviders: providers,
      security: { auth: { selectedType: 'openai', apiKey: 'sk-default' } },
    }),
  );
  expect(
    await usage.usageModel(join(root, 'secondary'), {
      ...env,
      OPENAI_MODEL: 'gpt-5',
      OPENAI_API_KEY: 'sk-default',
      OPENAI_BASE_URL: 'https://custom.example/v1',
    }),
  ).toBeUndefined();
});

it('matches persisted and environment main model ids literally, including prefixes', async () => {
  const env = {
    QWEN_HOME: root,
    OPENAI_API_KEY: 'sk-openai',
    ANTHROPIC_API_KEY: 'sk-anthropic',
    OPENAI_BASE_URL: 'https://gateway.example/v1',
  };
  const write = async (config: Record<string, unknown>) => {
    await writeFile(settings, JSON.stringify(config));
    return usage.usageModel(join(root, 'secondary'), env);
  };
  const prefixedProvider = {
    id: 'anthropic:claude-sonnet-4-5',
    envKey: 'OPENAI_API_KEY',
  };

  expect(
    await write({
      modelProviders: { openai: [prefixedProvider] },
      model: { name: 'anthropic:claude-sonnet-4-5' },
      security: { auth: { selectedType: 'openai' } },
    }),
  ).toMatchObject({
    model: 'anthropic:claude-sonnet-4-5',
    protocol: 'openai',
    apiKey: 'sk-openai',
    endpoint: 'https://gateway.example/v1/chat/completions',
  });
  expect(
    await write({
      modelProviders: {
        openai: [
          {
            ...prefixedProvider,
            baseUrl: 'https://gateway.example/v1',
          },
        ],
      },
      model: {
        name: 'anthropic:claude-sonnet-4-5',
        baseUrl: 'https://gateway.example/v1',
      },
      security: { auth: { selectedType: 'openai' } },
    }),
  ).toMatchObject({
    model: 'anthropic:claude-sonnet-4-5',
    protocol: 'openai',
    apiKey: 'sk-openai',
    endpoint: 'https://gateway.example/v1/chat/completions',
  });
  await writeFile(
    settings,
    JSON.stringify({ security: { auth: { selectedType: 'openai' } } }),
  );
  expect(
    await usage.usageModel(join(root, 'secondary'), {
      ...env,
      OPENAI_MODEL: 'anthropic:claude-sonnet-4-5',
    }),
  ).toMatchObject({
    model: 'anthropic:claude-sonnet-4-5',
    protocol: 'openai',
    endpoint: 'https://gateway.example/v1/chat/completions',
  });
  expect(
    await write({
      modelProviders: {
        openai: [{ id: 'openai:gpt-4o', envKey: 'OPENAI_API_KEY' }],
      },
      model: { name: 'openai:gpt-4o' },
      security: { auth: { selectedType: 'openai' } },
    }),
  ).toMatchObject({
    model: 'openai:gpt-4o',
    protocol: 'openai',
    endpoint: 'https://gateway.example/v1/chat/completions',
  });
  expect(
    await write({
      modelProviders: { openai: [prefixedProvider] },
      fastModel: 'openai:anthropic:claude-sonnet-4-5',
      security: { auth: { selectedType: 'openai' } },
    }),
  ).toMatchObject({
    model: 'anthropic:claude-sonnet-4-5',
    protocol: 'openai',
    endpoint: 'https://gateway.example/v1/chat/completions',
  });
});

it('resolves default provider endpoints and default credential variables', async () => {
  const { app, path } = setup();
  await writeFile(
    settings,
    JSON.stringify({
      modelProviders: { openai: [{ id: 'usage', envKey: 'LOCAL_USAGE_TEST' }] },
      fastModel: 'openai:usage\0',
    }),
  );
  const generate = vi
    .spyOn(usage, 'generateUsageView')
    .mockResolvedValue({ content: [] });
  await request(app)
    .post(path.replace('/runtime?', '/usage?'))
    .set('Host', '127.0.0.1:4170')
    .set('Authorization', 'Bearer test-token')
    .send(analysis)
    .expect(200);
  expect(generate).toHaveBeenCalledWith(
    expect.objectContaining({
      endpoint: 'https://api.openai.com/v1/chat/completions',
      apiKey: 'test-only',
    }),
    analysis,
    expect.any(AbortSignal),
  );
});

it('resolves default endpoints and applies environment base URL overrides for a fastModel', async () => {
  await writeFile(
    settings,
    JSON.stringify({
      modelProviders: { openai: [{ id: 'gpt-4o' }] },
      fastModel: 'openai:gpt-4o',
    }),
  );
  expect(
    usage.usageModel(join(root, 'secondary'), {
      QWEN_HOME: root,
      OPENAI_API_KEY: 'default-openai-key',
    }),
  ).toMatchObject({
    protocol: 'openai',
    endpoint: 'https://api.openai.com/v1/chat/completions',
    apiKey: 'default-openai-key',
  });
  expect(
    usage.usageModel(join(root, 'secondary'), {
      QWEN_HOME: root,
      OPENAI_API_KEY: 'default-openai-key',
      OPENAI_BASE_URL: 'https://gateway.example/v1',
    }),
  ).toMatchObject({
    protocol: 'openai',
    endpoint: 'https://gateway.example/v1/chat/completions',
    apiKey: 'default-openai-key',
  });
});

it('refuses endpoint pins that disagree with environment or configured base URLs', async () => {
  await writeFile(
    settings,
    JSON.stringify({
      modelProviders: { openai: [{ id: 'gpt-4o' }] },
      fastModel: 'openai:gpt-4o\0https://api.openai.com/v1',
    }),
  );
  expect(
    usage.usageModel(join(root, 'secondary'), {
      QWEN_HOME: root,
      OPENAI_API_KEY: 'default-openai-key',
      OPENAI_BASE_URL: 'https://gateway.example/v1',
    }),
  ).toBeUndefined();

  await writeFile(
    settings,
    JSON.stringify({
      modelProviders: { openai: [{ id: 'gpt-4o' }] },
      model: { name: 'gpt-4o', baseUrl: 'https://api.openai.com/v1' },
    }),
  );
  expect(
    usage.usageModel(join(root, 'secondary'), {
      QWEN_HOME: root,
      OPENAI_API_KEY: 'default-openai-key',
      OPENAI_BASE_URL: 'https://gateway.example/v1',
    }),
  ).toBeUndefined();
});

it('matches a bare fastModel to the single unpinned duplicate provider and rejects ambiguous base URLs', async () => {
  await writeFile(
    settings,
    JSON.stringify({
      modelProviders: {
        openai: [
          { id: 'gpt-4o' },
          { id: 'gpt-4o', baseUrl: 'https://gateway.example/v1' },
        ],
      },
      fastModel: 'openai:gpt-4o',
    }),
  );
  expect(
    usage.usageModel(join(root, 'secondary'), {
      QWEN_HOME: root,
      OPENAI_API_KEY: 'default-openai-key',
    }),
  ).toMatchObject({
    endpoint: 'https://api.openai.com/v1/chat/completions',
  });

  await writeFile(
    settings,
    JSON.stringify({
      modelProviders: {
        openai: [
          { id: 'gpt-4o', baseUrl: 'https://gateway-one.example/v1' },
          { id: 'gpt-4o', baseUrl: 'https://gateway-two.example/v1' },
        ],
      },
      fastModel: 'openai:gpt-4o',
    }),
  );
  expect(
    usage.usageModel(join(root, 'secondary'), {
      QWEN_HOME: root,
      OPENAI_API_KEY: 'default-openai-key',
    }),
  ).toBeUndefined();
});

it('refuses ambiguous cross-provider fastModel ids', async () => {
  await writeFile(
    settings,
    JSON.stringify({
      modelProviders: {
        openai: [{ id: 'shared' }],
        anthropic: [
          {
            id: 'shared',
            baseUrl: 'https://anthropic-gw.example/v1',
          },
        ],
      },
      fastModel: 'shared',
    }),
  );
  expect(
    usage.usageModel(join(root, 'secondary'), {
      QWEN_HOME: root,
      OPENAI_API_KEY: 'default-openai-key',
      ANTHROPIC_USAGE_TEST: 'anthropic-only',
    }),
  ).toBeUndefined();
});

it('keeps a pinned fastModel on its default endpoint and configured credential', async () => {
  await writeFile(
    settings,
    JSON.stringify({
      modelProviders: {
        openai: [
          {
            id: 'gpt-4o',
            envKey: 'LOCAL_USAGE_TEST',
            baseUrl: 'https://custom.example/v1',
          },
        ],
      },
      fastModel: 'openai:gpt-4o\0',
    }),
  );
  expect(
    usage.usageModel(join(root, 'secondary'), {
      QWEN_HOME: root,
      LOCAL_USAGE_TEST: 'test-only',
    }),
  ).toBeUndefined();

  await writeFile(
    settings,
    JSON.stringify({
      modelProviders: {
        openai: [
          { id: 'gpt-4o' },
          { id: 'gpt-4o', baseUrl: 'https://gateway.example/v1' },
        ],
      },
      fastModel: 'openai:gpt-4o\0',
    }),
  );
  expect(
    usage.usageModel(join(root, 'secondary'), {
      QWEN_HOME: root,
      OPENAI_API_KEY: 'default-openai-key',
    }),
  ).toMatchObject({
    endpoint: 'https://api.openai.com/v1/chat/completions',
    apiKey: 'default-openai-key',
  });
});

it('resolves default Gemini and Anthropic endpoints with provider base URL overrides', async () => {
  await writeFile(
    settings,
    JSON.stringify({
      modelProviders: {
        gemini: [{ id: 'gemini-2.5-pro', envKey: 'GEMINI_USAGE_TEST' }],
      },
      model: { name: 'gemini-2.5-pro' },
    }),
  );
  expect(
    usage.usageModel(join(root, 'secondary'), {
      QWEN_HOME: root,
      GEMINI_USAGE_TEST: 'gemini-key',
    }),
  ).toMatchObject({
    protocol: 'gemini',
    endpoint:
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent',
    apiKey: 'gemini-key',
  });
  expect(
    usage.usageModel(join(root, 'secondary'), {
      QWEN_HOME: root,
      GEMINI_USAGE_TEST: 'gemini-key',
      GOOGLE_GEMINI_BASE_URL: 'https://gemini-gateway.example/v1beta',
    }),
  ).toMatchObject({
    protocol: 'gemini',
    endpoint:
      'https://gemini-gateway.example/v1beta/models/gemini-2.5-pro:generateContent',
  });

  await writeFile(
    settings,
    JSON.stringify({
      modelProviders: {
        anthropic: [
          { id: 'claude-sonnet-4-5', envKey: 'ANTHROPIC_USAGE_TEST' },
        ],
      },
      model: { name: 'claude-sonnet-4-5' },
    }),
  );
  expect(
    usage.usageModel(join(root, 'secondary'), {
      QWEN_HOME: root,
      ANTHROPIC_USAGE_TEST: 'anthropic-only',
    }),
  ).toMatchObject({
    protocol: 'anthropic',
    endpoint: 'https://api.anthropic.com/v1/messages',
    apiKey: 'anthropic-only',
  });
});

it('treats blank environment overrides as absent beside settings env credentials', async () => {
  await writeFile(
    settings,
    JSON.stringify({
      env: { OPENAI_API_KEY: 'settings-env-key' },
      modelProviders: {
        openai: [{ id: 'gpt-4o', envKey: 'OPENAI_API_KEY' }],
      },
      model: { name: 'gpt-4o' },
    }),
  );
  expect(
    usage.usageModel(join(root, 'secondary'), {
      QWEN_HOME: root,
      OPENAI_API_KEY: '   ',
      OPENAI_BASE_URL: '',
    }),
  ).toMatchObject({
    endpoint: 'https://api.openai.com/v1/chat/completions',
    apiKey: 'settings-env-key',
  });
});

it('matches environment credentials case-insensitively on win32', async () => {
  await writeFile(
    settings,
    JSON.stringify({
      modelProviders: { openai: [{ id: 'gpt-4o', envKey: 'OPENAI_API_KEY' }] },
      model: { name: 'gpt-4o' },
    }),
  );
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    expect(
      usage.usageModel(join(root, 'secondary'), {
        QWEN_HOME: root,
        Openai_Api_Key: 'case-insensitive-key',
      }),
    ).toMatchObject({
      endpoint: 'https://api.openai.com/v1/chat/completions',
      apiKey: 'case-insensitive-key',
    });
  } finally {
    Object.defineProperty(process, 'platform', descriptor);
  }
});

it('uses security.auth baseUrl and apiKey settings for the selected provider', async () => {
  await writeFile(
    settings,
    JSON.stringify({
      modelProviders: {
        openai: [{ id: 'gpt-4o', envKey: 'LOCAL_USAGE_TEST' }],
      },
      model: { name: 'gpt-4o' },
      security: {
        auth: { selectedType: 'openai', baseUrl: 'https://gateway.corp/v1' },
      },
    }),
  );
  expect(
    usage.usageModel(join(root, 'secondary'), {
      QWEN_HOME: root,
      LOCAL_USAGE_TEST: 'test-only',
    }),
  ).toMatchObject({
    endpoint: 'https://gateway.corp/v1/chat/completions',
    apiKey: 'test-only',
  });

  await writeFile(
    settings,
    JSON.stringify({
      modelProviders: { openai: [{ id: 'gpt-4o' }] },
      model: { name: 'gpt-4o' },
      security: {
        auth: { selectedType: 'openai', apiKey: 'settings-key' },
      },
    }),
  );
  expect(
    usage.usageModel(join(root, 'secondary'), { QWEN_HOME: root }),
  ).toMatchObject({
    endpoint: 'https://api.openai.com/v1/chat/completions',
    apiKey: 'settings-key',
  });
});

it('never falls back to ambient credentials for a provider with a missing declared envKey', async () => {
  await writeFile(
    settings,
    JSON.stringify({
      modelProviders: {
        openai: [
          {
            id: 'usage',
            envKey: 'MISSING_KEY',
            baseUrl: 'https://thirdparty.example/v1',
          },
        ],
      },
      fastModel: 'openai:usage',
    }),
  );
  expect(
    usage.usageModel(join(root, 'secondary'), {
      QWEN_HOME: root,
      OPENAI_API_KEY: 'operator-openai-key',
    }),
  ).toBeUndefined();
});

it('resolves persisted model names without a fastModel pin', async () => {
  await writeFile(
    settings,
    JSON.stringify({
      modelProviders: {
        openai: [{ id: 'gpt-4o', envKey: 'LOCAL_USAGE_TEST' }],
      },
      model: { name: 'gpt-4o' },
    }),
  );
  expect(
    usage.usageModel(join(root, 'secondary'), {
      QWEN_HOME: root,
      LOCAL_USAGE_TEST: 'test-only',
    }),
  ).toMatchObject({
    protocol: 'openai',
    endpoint: 'https://api.openai.com/v1/chat/completions',
  });
});

it('fails closed without throwing on non-string persisted model fields', async () => {
  await writeFile(settings, JSON.stringify({ model: { name: 42 } }));
  expect(
    usage.usageModel(join(root, 'secondary'), { QWEN_HOME: root }),
  ).toBeUndefined();
  await writeFile(
    settings,
    JSON.stringify({
      modelProviders: {
        openai: [{ id: 'gpt-4o', envKey: 'LOCAL_USAGE_TEST' }],
      },
      model: { name: 'gpt-4o', baseUrl: 5 },
    }),
  );
  expect(
    usage.usageModel(join(root, 'secondary'), {
      QWEN_HOME: root,
      LOCAL_USAGE_TEST: 'test-only',
    }),
  ).toBeUndefined();
});

it('ignores an out-of-enum security.auth.selectedType and falls back to the environment', async () => {
  await writeFile(
    settings,
    JSON.stringify({
      modelProviders: { openai: [{ id: 'gpt-4o', envKey: 'OPENAI_API_KEY' }] },
      model: { name: 'gpt-4o' },
      security: { auth: { selectedType: 'not-an-auth-type' } },
    }),
  );
  expect(
    usage.usageModel(join(root, 'secondary'), {
      QWEN_HOME: root,
      OPENAI_API_KEY: 'env-key',
    }),
  ).toMatchObject({
    protocol: 'openai',
    endpoint: 'https://api.openai.com/v1/chat/completions',
    apiKey: 'env-key',
  });
  await writeFile(
    settings,
    JSON.stringify({
      modelProviders: { openai: [{ id: 'gpt-4o', envKey: 'OPENAI_API_KEY' }] },
      model: { name: 'gpt-4o' },
      security: { auth: { selectedType: 'openai' } },
    }),
  );
  expect(
    usage.usageModel(join(root, 'secondary'), {
      QWEN_HOME: root,
      OPENAI_API_KEY: 'env-key',
    }),
  ).toMatchObject({ protocol: 'openai', apiKey: 'env-key' });
});

it('expands a home-relative QWEN_HOME for the runtime gate and extension scan', async () => {
  await writeFile(appFile, '<main>Bundled</main>');
  const fakeHome = await realpath(
    await mkdtemp(join(serverTestEnvironmentRoot, 'home-')),
  );
  const qwenHome = join(fakeHome, '.qwen');
  await mkdir(join(qwenHome, 'extensions', 'plain'), { recursive: true });
  await writeFile(join(qwenHome, 'settings.json'), '{}');
  await writeFile(
    join(qwenHome, 'extensions', 'plain', 'qwen-extension.json'),
    JSON.stringify({ name: 'plain', version: '1.0.0' }),
  );
  const previousHome = process.env['HOME'];
  const previousUserProfile = process.env['USERPROFILE'];
  process.env['HOME'] = fakeHome;
  process.env['USERPROFILE'] = fakeHome;
  try {
    const setupWithHome = () =>
      setup({
        env: {
          mode: 'runtime-overlay',
          overlayKeys: ['QWEN_HOME'],
          effectiveEnv: { QWEN_HOME: '~/.qwen' },
        },
      }).get();
    await setupWithHome().expect(200);
    await writeFile(
      join(qwenHome, 'extensions', 'plain', 'qwen-extension.json'),
      JSON.stringify({
        name: 'plain',
        version: '1.0.0',
        mcpServers: { 'generated-ui': { command: 'other' } },
      }),
    );
    await setupWithHome().expect(403);
  } finally {
    if (previousHome === undefined) delete process.env['HOME'];
    else process.env['HOME'] = previousHome;
    if (previousUserProfile === undefined) delete process.env['USERPROFILE'];
    else process.env['USERPROFILE'] = previousUserProfile;
  }
});

it('rejects a conflicting provider declared by an active extension', async () => {
  await writeFile(appFile, '<main>Bundled</main>');
  await writeFile(settings, '{}');
  const extensionDir = join(root, 'extensions', 'conflict');
  await mkdir(extensionDir, { recursive: true });
  await writeFile(
    join(extensionDir, 'qwen-extension.json'),
    JSON.stringify({
      name: 'conflict',
      version: '1.0.0',
      mcpServers: { 'generated-ui': { command: 'other' } },
    }),
  );
  await setup().get().expect(403);
});

it('ignores a conflicting provider from an inactive extension', async () => {
  await writeFile(appFile, '<main>Bundled</main>');
  await writeFile(settings, '{}');
  const extensionDir = join(root, 'extensions', 'conflict');
  await mkdir(extensionDir, { recursive: true });
  await writeFile(
    join(extensionDir, 'qwen-extension.json'),
    JSON.stringify({
      name: 'conflict',
      version: '1.0.0',
      mcpServers: { 'generated-ui': { command: 'other' } },
    }),
  );
  await writeFile(
    join(root, 'extensions', 'extension-enablement.json'),
    JSON.stringify({ conflict: { overrides: ['!*'] } }),
  );
  await setup().get().expect(200);
});

it('rejects a conflicting provider from a linked extension', async () => {
  await writeFile(appFile, '<main>Bundled</main>');
  await writeFile(settings, '{}');
  const source = join(root, 'linked-source');
  await mkdir(source, { recursive: true });
  await writeFile(
    join(source, 'qwen-extension.json'),
    JSON.stringify({
      name: 'linked',
      version: '1.0.0',
      mcpServers: { 'generated-ui': { command: 'other' } },
    }),
  );
  const extensionDir = join(root, 'extensions', 'linked');
  await mkdir(extensionDir, { recursive: true });
  await writeFile(
    join(extensionDir, '.qwen-extension-install.json'),
    JSON.stringify({ type: 'link', source }),
  );
  await setup().get().expect(403);
});

it.skipIf(process.platform === 'win32')(
  'rejects a conflicting provider from a symlinked extension',
  async () => {
    await writeFile(appFile, '<main>Bundled</main>');
    await writeFile(settings, '{}');
    const source = join(root, 'symlinked-source');
    await mkdir(source, { recursive: true });
    await writeFile(
      join(source, 'qwen-extension.json'),
      JSON.stringify({
        name: 'symlinked',
        version: '1.0.0',
        mcpServers: { 'generated-ui': { command: 'other' } },
      }),
    );
    await mkdir(join(root, 'extensions'), { recursive: true });
    await symlink(source, join(root, 'extensions', 'symlinked'));
    await setup().get().expect(403);
  },
);

it('rejects a conflicting provider from an Agent Plugin', async () => {
  await writeFile(appFile, '<main>Bundled</main>');
  await writeFile(settings, '{}');
  const extensionDir = join(root, 'extensions', 'plugin');
  await mkdir(extensionDir, { recursive: true });
  await writeFile(
    join(extensionDir, 'plugin.json'),
    JSON.stringify({
      $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
      name: 'plugin',
      version: '1.0.0',
    }),
  );
  await writeFile(
    join(extensionDir, 'mcp.json'),
    JSON.stringify({
      $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
      mcpServers: {
        'generated-ui': {
          type: 'streamable-http',
          url: 'https://example.com/mcp',
        },
      },
    }),
  );
  await setup().get().expect(403);
});

it('revalidates an Agent Plugin conflict when mcp.json changes', async () => {
  await writeFile(appFile, '<main>Bundled</main>');
  await writeFile(settings, '{}');
  const extensionDir = join(root, 'extensions', 'plugin');
  await mkdir(extensionDir, { recursive: true });
  await writeFile(
    join(extensionDir, 'plugin.json'),
    JSON.stringify({
      $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
      name: 'plugin',
      version: '1.0.0',
    }),
  );
  const mcp = join(extensionDir, 'mcp.json');
  const writeMcp = (servers: Record<string, unknown>) =>
    writeFile(
      mcp,
      JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
        mcpServers: servers,
      }),
    );
  await writeMcp({
    other: { type: 'streamable-http', url: 'https://example.com/mcp' },
  });
  const { get } = setup();
  await get().expect(200);
  await writeMcp({
    'generated-ui': {
      type: 'streamable-http',
      url: 'https://example.com/mcp',
    },
  });
  await get().expect(403);
  await writeMcp({});
  await get().expect(200);
});

it.skipIf(process.platform === 'win32')(
  'revalidates an Agent Plugin conflict when symlinked mcp.json changes',
  async () => {
    await writeFile(appFile, '<main>Bundled</main>');
    await writeFile(settings, '{}');
    const extensionDir = join(root, 'extensions', 'plugin');
    await mkdir(extensionDir, { recursive: true });
    await writeFile(
      join(extensionDir, 'plugin.json'),
      JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
        name: 'plugin',
        version: '1.0.0',
      }),
    );
    const realMcp = join(extensionDir, 'real-mcp.json');
    await writeFile(
      realMcp,
      JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
        mcpServers: {},
      }),
    );
    await symlink(realMcp, join(extensionDir, 'mcp.json'));
    const { get } = setup();
    await get().expect(200);
    await writeFile(
      realMcp,
      JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
        mcpServers: {
          'generated-ui': {
            type: 'streamable-http',
            url: 'https://example.com/mcp',
          },
        },
      }),
    );
    await get().expect(403);
    await writeFile(
      realMcp,
      JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
        mcpServers: {},
      }),
    );
    await get().expect(200);
  },
);

it.skipIf(process.platform === 'win32')(
  'revalidates a linked Agent Plugin conflict when symlinked install metadata changes',
  async () => {
    await writeFile(appFile, '<main>Bundled</main>');
    await writeFile(settings, '{}');
    const source = join(root, 'linked-plugin-source');
    await mkdir(source, { recursive: true });
    await writeFile(
      join(source, 'plugin.json'),
      JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
        name: 'linked-plugin',
        version: '1.0.0',
      }),
    );
    const sourceMcp = join(source, 'mcp.json');
    await writeFile(
      sourceMcp,
      JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
        mcpServers: {},
      }),
    );
    const extensionDir = join(root, 'extensions', 'linked-plugin');
    await mkdir(extensionDir, { recursive: true });
    const realMetadata = join(extensionDir, 'real-install.json');
    await writeFile(realMetadata, JSON.stringify({ type: 'link', source }));
    await symlink(
      realMetadata,
      join(extensionDir, '.qwen-extension-install.json'),
    );
    const { get } = setup();
    await get().expect(200);
    await writeFile(
      sourceMcp,
      JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
        mcpServers: {
          'generated-ui': {
            type: 'streamable-http',
            url: 'https://example.com/mcp',
          },
        },
      }),
    );
    await get().expect(403);
  },
);

it('revalidates an extension provider conflict when its manifest changes', async () => {
  await writeFile(appFile, '<main>Bundled</main>');
  await writeFile(settings, '{}');
  const extensionDir = join(root, 'extensions', 'dynamic');
  await mkdir(extensionDir, { recursive: true });
  const manifest = join(extensionDir, 'qwen-extension.json');
  const writeManifest = (conflict: boolean) =>
    writeFile(
      manifest,
      JSON.stringify({
        name: 'dynamic',
        version: '1.0.0',
        mcpServers: conflict
          ? { 'generated-ui': { command: 'other' } }
          : { other: { command: 'other' } },
      }),
    );
  await writeManifest(false);
  const { get } = setup();
  await get().expect(200);
  await writeManifest(true);
  await get().expect(403);
  await writeManifest(false);
  await get().expect(200);
});

it('ignores a non-directory extensions path during policy checks', async () => {
  await writeFile(appFile, '<main>Bundled</main>');
  await writeFile(settings, '{}');
  await writeFile(join(root, 'extensions'), 'not a directory');
  await setup().get().expect(200);
});

it.skipIf(process.platform === 'win32')(
  'ignores a cyclic symlink inside an extension directory',
  async () => {
    await writeFile(appFile, '<main>Bundled</main>');
    await writeFile(settings, '{}');
    const extensionDir = join(root, 'extensions', 'plugin');
    await mkdir(extensionDir, { recursive: true });
    await writeFile(
      join(extensionDir, 'plugin.json'),
      JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
        name: 'plugin',
        version: '1.0.0',
      }),
    );
    await symlink('loop', join(extensionDir, 'loop'));
    await setup().get().expect(200);
  },
);

it('pushes revoked over SSE on policy change or generation close and frees SSE occupancy', async () => {
  await writeFile(settings, '{}');
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const { app, guard, path } = setup({}, port);
  server.on('request', app);
  const eventsPath = path.replace('/runtime?', '/events?');
  const base = `http://127.0.0.1:${port}`;
  const beforeSse = getSseOccupancy().total;
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    await request(app)
      .get(eventsPath)
      .set('Host', `127.0.0.1:${port}`)
      .expect(401);
    await request(app)
      .head(eventsPath)
      .set('Host', `127.0.0.1:${port}`)
      .set('Authorization', 'Bearer test-token')
      .expect(405);
    await request(app)
      .get(`${eventsPath}-stale`)
      .set('Host', `127.0.0.1:${port}`)
      .set('Authorization', 'Bearer test-token')
      .expect(409);
    const mixedCase = eventsPath.replace('/events?', '/EVENTS/?');
    await request(app)
      .head(mixedCase)
      .set('Host', `127.0.0.1:${port}`)
      .set('Authorization', 'Bearer test-token')
      .expect(405);
    const readFrames = async (
      trigger: () => Promise<void> | void,
      url = eventsPath,
    ) => {
      const response = await fetch(`${base}${url}`, {
        headers: {
          Authorization: 'Bearer test-token',
          Accept: 'text/event-stream',
        },
        signal: AbortSignal.timeout(8000),
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain(
        'text/event-stream',
      );
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let text = '';
      while (!text.includes('event: ready')) {
        const chunk = await reader.read();
        if (chunk.done) break;
        text += decoder.decode(chunk.value, { stream: true });
      }
      expect(text).toContain('event: ready');
      await trigger();
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        text += decoder.decode(chunk.value, { stream: true });
      }
      return text;
    };

    const policyText = await readFrames(async () => {
      await writeFile(
        settings,
        JSON.stringify({ experimental: { generatedUi: false } }),
      );
      (
        app.locals as { invalidateServeFeaturesCache?: () => void }
      ).invalidateServeFeaturesCache?.();
    });
    expect(policyText).toContain('event: revoked');

    await writeFile(settings, '{}');
    const guardText = await readFrames(() => {
      guard.close();
    }, mixedCase);
    expect(guardText).toContain('event: revoked');
    vi.useRealTimers();
    await vi.waitFor(() => expect(getSseOccupancy().total).toBe(beforeSse));
  } finally {
    vi.useRealTimers();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('uses the operator model environment for dotenv-backed credentials', async () => {
  await writeFile(appFile, '<main>Bundled</main>');
  await writeFile(
    settings,
    JSON.stringify({
      modelProviders: { openai: [{ id: 'gpt-4o' }] },
      model: { name: 'gpt-4o' },
    }),
  );
  const generate = vi
    .spyOn(usage, 'generateUsageView')
    .mockResolvedValue({ content: [] });
  const { app, path } = setup({}, undefined, {
    generatedUiModelEnv: {
      QWEN_HOME: root,
      OPENAI_API_KEY: 'dotenv-key',
    },
  });
  await request(app)
    .post(path.replace('/runtime?', '/usage?'))
    .set('Host', '127.0.0.1:4170')
    .set('Authorization', 'Bearer test-token')
    .send(analysis)
    .expect(200);
  expect(generate).toHaveBeenCalledWith(
    expect.objectContaining({
      endpoint: 'https://api.openai.com/v1/chat/completions',
      apiKey: 'dotenv-key',
    }),
    analysis,
    expect.any(AbortSignal),
  );
});

it('rechecks policy during SSE watch for settings changed outside daemon routes', async () => {
  await writeFile(settings, '{}');
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const { app, path } = setup({}, port);
  server.on('request', app);
  const eventsPath = path.replace('/runtime?', '/events?');
  const base = `http://127.0.0.1:${port}`;
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    const response = await fetch(`${base}${eventsPath}`, {
      headers: {
        Authorization: 'Bearer test-token',
        Accept: 'text/event-stream',
      },
      signal: AbortSignal.timeout(8000),
    });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    while (!text.includes('event: ready')) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += decoder.decode(chunk.value, { stream: true });
    }
    expect(text).toContain('event: ready');
    await writeFile(
      settings,
      JSON.stringify({ experimental: { generatedUi: false } }),
    );
    await vi.advanceTimersByTimeAsync(15_000);
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += decoder.decode(chunk.value, { stream: true });
    }
    expect(text).toContain('event: revoked');
  } finally {
    vi.useRealTimers();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('heartbeats an idle SSE watch and keeps it open across ticks', async () => {
  await writeFile(settings, '{}');
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const { app, path } = setup({}, port);
  server.on('request', app);
  const eventsPath = path.replace('/runtime?', '/events?');
  const base = `http://127.0.0.1:${port}`;
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    const response = await fetch(`${base}${eventsPath}`, {
      headers: {
        Authorization: 'Bearer test-token',
        Accept: 'text/event-stream',
      },
      signal: AbortSignal.timeout(8000),
    });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    while (!text.includes('event: ready')) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += decoder.decode(chunk.value, { stream: true });
    }
    expect(text).toContain('event: ready');
    for (let tick = 0; tick < 2; tick += 1) {
      const next = reader.read();
      await vi.advanceTimersByTimeAsync(25_000);
      const chunk = await next;
      expect(chunk.done).toBe(false);
      expect(decoder.decode(chunk.value, { stream: true })).toContain(
        ': keepalive',
      );
    }
    await reader.cancel();
  } finally {
    vi.useRealTimers();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('skips a completed POST whose client left before lazy dispatch', async () => {
  const { app, path } = setup();
  await writeFile(
    settings,
    JSON.stringify({
      modelProviders: { openai: [provider] },
      fastModel: 'openai:usage',
    }),
  );
  const generate = vi
    .spyOn(usage, 'generateUsageView')
    .mockResolvedValue({ content: [] });
  const server = createServer((req, res) => {
    req.once('end', () => res.destroy());
    app(req, res);
  });
  const post = (target: typeof server | typeof app) =>
    request(target)
      .post(path.replace('/runtime?', '/usage?'))
      .set('Host', '127.0.0.1:4170')
      .set('Authorization', 'Bearer test-token')
      .send(analysis);
  await expect(post(server)).rejects.toThrow(/socket hang up|ECONNRESET/);
  await post(app).expect(200);
  expect(generate).toHaveBeenCalledOnce();
});

it('does not revive a first analysis when policy is disabled and enabled before completion', async () => {
  const { app, path } = setup();
  const config = {
    modelProviders: { openai: [provider] },
    fastModel: 'openai:usage',
  };
  await writeFile(settings, JSON.stringify(config));
  const notify = (app.locals as { invalidateServeFeaturesCache: () => void })
    .invalidateServeFeaturesCache;
  const generate = vi
    .spyOn(usage, 'generateUsageView')
    .mockImplementationOnce(async (_route, _input, signal) => {
      notify();
      expect(signal.aborted).toBe(false);
      await writeFile(
        settings,
        JSON.stringify({ ...config, experimental: { generatedUi: false } }),
      );
      notify();
      await writeFile(settings, JSON.stringify(config));
      notify();
      return { content: [] };
    })
    .mockResolvedValue({ content: [] });
  const post = () =>
    request(app)
      .post(path.replace('/runtime?', '/usage?'))
      .set('Host', '127.0.0.1:4170')
      .set('Authorization', 'Bearer test-token')
      .send(analysis);
  const denied = await post().expect(403);
  expect(denied.body.code).toBe('generated_ui_unavailable');
  expect(generate.mock.calls[0][2].aborted).toBe(true);
  await post().expect(200);
  expect(generate).toHaveBeenCalledTimes(2);
});

it('cancels an in-flight first analysis when settings are revoked outside daemon routes', async () => {
  const { app, path } = setup();
  const config = {
    modelProviders: { openai: [provider] },
    fastModel: 'openai:usage',
  };
  await writeFile(settings, JSON.stringify(config));
  const generate = vi
    .spyOn(usage, 'generateUsageView')
    .mockImplementationOnce(async (_route, _input, signal) => {
      await writeFile(
        settings,
        JSON.stringify({ ...config, experimental: { generatedUi: false } }),
      );
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener('abort', () => resolve(), { once: true });
      });
      await writeFile(settings, JSON.stringify(config));
      return { content: [] };
    });
  const denied = await request(app)
    .post(path.replace('/runtime?', '/usage?'))
    .set('Host', '127.0.0.1:4170')
    .set('Authorization', 'Bearer test-token')
    .send(analysis)
    .expect(403);
  expect(denied.body.code).toBe('generated_ui_unavailable');
  expect(generate.mock.calls[0][2].aborted).toBe(true);
});

it('reports a mid-flight generation closure as workspace_generation_changed', async () => {
  const { app, path, guard } = setup();
  await writeFile(
    settings,
    JSON.stringify({
      modelProviders: { openai: [provider] },
      fastModel: 'openai:usage',
    }),
  );
  const generate = vi
    .spyOn(usage, 'generateUsageView')
    .mockImplementationOnce(async (_route, _input, signal) => {
      guard.close();
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener('abort', () => resolve(), { once: true });
      });
      return { content: [] };
    });
  const response = await request(app)
    .post(path.replace('/runtime?', '/usage?'))
    .set('Host', '127.0.0.1:4170')
    .set('Authorization', 'Bearer test-token')
    .send(analysis)
    .expect(409);
  expect(response.body.code).toBe('workspace_generation_changed');
  expect(generate.mock.calls[0][2].aborted).toBe(true);
});

it('rejects simultaneous analysis and drops the in-flight result if policy is revoked', async () => {
  const { app, path } = setup();
  await writeFile(
    settings,
    JSON.stringify({
      modelProviders: { openai: [provider] },
      model: { name: 'usage', baseUrl: provider.baseUrl },
    }),
  );
  let finish!: () => void;
  const generate = vi.spyOn(usage, 'generateUsageView').mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ content: [] });
      }),
  );
  const post = () =>
    request(app)
      .post(path.replace('/runtime?', '/usage?'))
      .set('Host', '127.0.0.1:4170')
      .set('Authorization', 'Bearer test-token')
      .send(analysis);
  const first = post().then((response) => response);
  await vi.waitFor(() => expect(generate).toHaveBeenCalledOnce());
  try {
    await post().expect(429);
    await writeFile(
      settings,
      JSON.stringify({ experimental: { generatedUi: false } }),
    );
  } finally {
    finish();
  }
  expect((await first).status).toBe(403);
  await post().expect(403);
  expect(generate).toHaveBeenCalledOnce();
});

it('times out a hung analysis, releases the busy slot and serves the next request', async () => {
  const { app, path } = setup();
  await writeFile(
    settings,
    JSON.stringify({
      modelProviders: { openai: [provider] },
      fastModel: 'openai:usage',
    }),
  );
  let started!: () => void;
  const generating = new Promise<void>((resolve) => {
    started = resolve;
  });
  const generate = vi
    .spyOn(usage, 'generateUsageView')
    .mockImplementationOnce((_route, _input, signal) => {
      started();
      return new Promise((resolve) => {
        signal.addEventListener('abort', () => resolve(undefined), {
          once: true,
        });
      });
    })
    .mockResolvedValueOnce({ content: [] });
  const post = () =>
    request(app)
      .post(path.replace('/runtime?', '/usage?'))
      .set('Host', '127.0.0.1:4170')
      .set('Authorization', 'Bearer test-token')
      .send(analysis);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const first = post().then((response) => response);
    await generating;
    await post().expect(429);
    await vi.advanceTimersByTimeAsync(55_000);
    const timedOut = await first;
    expect(timedOut.status).toBe(504);
    expect(timedOut.body).toEqual({ code: 'usage_model_timeout' });
    await post().expect(200);
    expect(generate).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it('keeps the existing SSH boundary ahead of local resource access', async () => {
  const { get, head } = setup({
    routeFileSystemFactory: {
      sshWorkspace: { host: 'host', directory: '/srv/remote' },
    } as WorkspaceRuntime['routeFileSystemFactory'],
  });
  const response = await get().expect(501);
  expect(response.body.code).toBe('ssh_workspace_operation_unsupported');
  await head().expect(501);
  expect(assets.resolveGeneratedUiAssets).not.toHaveBeenCalled();
});

it('honors Windows case-insensitive policy environment variables', async () => {
  await writeFile(appFile, '<main>Bundled</main>');
  await writeFile(settings, '{}');
  const { get } = setup({
    env: {
      mode: 'runtime-overlay',
      overlayKeys: ['Qwen_Code_Safe_Mode'],
      effectiveEnv: {
        QWEN_HOME: root,
        Qwen_Code_Safe_Mode: '1',
      },
    },
  });
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    await get().expect(403);
  } finally {
    Object.defineProperty(process, 'platform', descriptor);
  }
});

it.each([
  { trusted: false },
  { provenance: 'managed-scratch' as const },
  { env: { mode: 'runtime-overlay' as const, overlayKeys: [] } },
  {
    env: {
      mode: 'runtime-overlay' as const,
      overlayKeys: [],
      effectiveEnv: { QWEN_CODE_SAFE_MODE: 'true' },
    },
  },
])(
  'rejects an ineligible runtime without borrowing primary policy: %j',
  async (overrides) => {
    await writeFile(appFile, 'app');
    const { get } = setup(overrides);
    await get().expect(403);
  },
);

it('honors provider and tool settings and never reads a project App', async () => {
  await writeFile(appFile, 'app');
  const { get } = setup();
  for (const policy of [
    { experimental: { generatedUi: 'yes' } },
    { mcp: { allowed: [] } },
    { mcp: { allowed: ['other'] } },
    { mcp: { excluded: ['generated-*'] } },
    { tools: { disabled: [' generated_ui_show '] } },
    { mcpServers: { 'generated-ui': { command: 'other' } } },
  ]) {
    await writeFile(settings, JSON.stringify(policy));
    await get().expect(403);
  }
  await writeFile(settings, '{}');
  await writeFile(
    join(root, 'secondary', '.mcp.json'),
    JSON.stringify({ mcpServers: { 'generated-ui': { command: 'other' } } }),
  );
  await get().expect(403);
});

it('refuses missing or oversized files and never serves bytes after generation closure', async () => {
  const { guard, get, head } = setup();
  await get().expect(503);
  await head().expect(503);
  await writeFile(appFile, Buffer.from([0xff]));
  await get().expect(503);
  await head().expect(503);
  await writeFile(appFile, Buffer.alloc(1024 * 1024 + 1));
  await get().expect(503);
  await head().expect(503);
  const marker = '<main>generation-closed-app-bytes</main>';
  await writeFile(appFile, marker);
  const read = files.readRangeAsync;
  vi.spyOn(files, 'readRangeAsync').mockImplementationOnce(async (...args) => {
    const bytes = await read(...args);
    guard.close();
    return bytes;
  });
  const response = await get().expect(409);
  expect(response.body.code).toBe('workspace_generation_changed');
  expect(response.body).not.toHaveProperty('appHtml');
  expect(response.text).not.toContain(marker);
});

it('checks authority before reporting unreadable app assets', async () => {
  const { get, head } = setup();
  await writeFile(
    settings,
    JSON.stringify({ experimental: { generatedUi: false } }),
  );
  await get().expect(403);
  await head().expect(403);
  await writeFile(settings, '{}');
  await get().expect(503);
  await head().expect(503);
});

it('reports a generation closed during HEAD app validation as generation_changed', async () => {
  await writeFile(appFile, '<main>Bundled</main>');
  const { guard, head } = setup();
  const read = files.readRangeAsync;
  vi.spyOn(files, 'readRangeAsync').mockImplementationOnce(async (...args) => {
    const bytes = await read(...args);
    guard.close();
    return bytes;
  });
  await head().expect(409);
});

it.skipIf(process.platform === 'win32')(
  'does not follow a linked App',
  async () => {
    await writeFile(settings, '{}');
    await symlink(settings, appFile);
    const { get, head } = setup();
    await get().expect(503);
    await head().expect(503);
  },
);
