import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ModelsConfig } from '@qwen-code/qwen-code-core/models/modelsConfig.js';
import {
  getQwenOAuthConfig,
  QWEN_SUBSCRIPTION_BASE_URL,
} from '@qwen-code/qwen-code-core/qwen/oauth-config.js';
import { modelChannelKey } from '@qwen-code/qwen-code-core/telemetry/model-channel.js';
import {
  loadSettings,
  SettingScope,
} from '@qwen-code/settings/config/settings.js';
import { trustedSystemSettingsDirs } from './test-utils/trusted-system-settings.js';
import {
  getModelConfigurationKey,
  isImageModelConfiguration,
  listImageModelConfigurations,
  listVideoModelConfigurations,
  buildGenerationModelSettingsWrites,
  findModelConfiguration,
  findModelConfigurationForDeletion,
  listModelConfigurations,
} from './model-configuration.js';
import { planModelConfigurationPatch } from './model-configuration-edit.js';

function applyContextWindowPatch(
  loaded: ReturnType<typeof loadSettings>,
  key: string,
  contextWindowSize: number | null,
  assertGenerationOpen?: () => void,
): 'user' | 'workspace' | undefined {
  const plan = planModelConfigurationPatch(loaded, key, {
    contextWindowSize,
  });
  if (!plan.ok) return undefined;
  loaded.setValues(plan.writes, undefined, assertGenerationOpen);
  return plan.settingScope === SettingScope.Workspace ? 'workspace' : 'user';
}

// The system settings overrides are only honored for a root-owned file,
// which a non-root test host cannot arrange for its temp fixtures; the
// fixtures stand in for administrator-created system files.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const { trustedSystemSettingsLstat, trustedSystemSettingsStat } =
    await import('./test-utils/trusted-system-settings.js');
  return {
    ...actual,
    lstatSync: trustedSystemSettingsLstat(actual.lstatSync.bind(actual)),
    statSync: trustedSystemSettingsStat(actual.statSync.bind(actual)),
  };
});
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  const { trustedSystemSettingsLstat, trustedSystemSettingsStat } =
    await import('./test-utils/trusted-system-settings.js');
  return {
    ...actual,
    lstatSync: trustedSystemSettingsLstat(actual.lstatSync.bind(actual)),
    statSync: trustedSystemSettingsStat(actual.statSync.bind(actual)),
  };
});

let temp: string;
let previousHome: string | undefined;
const models = [
  {
    id: 'shared',
    baseUrl: 'https://one.example/v1',
    envKey: 'ONE',
    apiKey: 'secret-one',
    generationConfig: {
      contextWindowSize: 8192,
      samplingParams: { max_tokens: 4000 },
      customHeaders: { 'X-Secret': 'private' },
    },
  },
  {
    id: 'shared',
    baseUrl: 'https://two.example/v1',
    envKey: 'TWO',
    voiceOnly: true,
  },
  {
    id: 'image-01',
    baseUrl: 'https://images.example/v1',
    envKey: 'IMAGE',
    imageOnly: true,
  },
];
function load(trusted = true) {
  return loadSettings(temp, {
    skipLoadEnvironment: true,
    skipWorkspaceSettings: !trusted,
    workspaceTrusted: trusted,
  });
}
function read() {
  return JSON.parse(fs.readFileSync(path.join(temp, 'settings.json'), 'utf8'));
}
beforeEach(() => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), 'model-config-'));
  trustedSystemSettingsDirs.add(temp);
  previousHome = process.env['QWEN_HOME'];
  process.env['QWEN_HOME'] = temp;
  fs.writeFileSync(
    path.join(temp, 'settings.json'),
    JSON.stringify({
      modelProviders: { openai: models },
      env: { ONE: 'env-secret' },
    }),
  );
});
afterEach(() => {
  if (previousHome === undefined) delete process.env['QWEN_HOME'];
  else process.env['QWEN_HOME'] = previousHome;
  trustedSystemSettingsDirs.delete(temp);
  fs.rmSync(temp, { recursive: true, force: true });
});
describe('persisted model configuration', () => {
  it('lists video-only selectors without creating image or advisor candidates', () => {
    const route = {
      id: 'studio-alias',
      videoProtocol: 'dashscope-video',
      videoOnly: true,
      envKey: 'VIDEO_KEY',
      baseUrl: 'https://video.example/api/v1',
    };
    fs.writeFileSync(
      path.join(temp, 'settings.json'),
      JSON.stringify({
        modelProviders: {
          openai: [route, { ...route, id: 'bad', baseUrl: 'http://invalid' }],
        },
      }),
    );
    const [first, bad] = listModelConfigurations(load());
    expect(first).toMatchObject({
      purpose: 'video',
      videoProtocol: 'dashscope-video',
      videoModel: 'openai:studio-alias\0https://video.example/api/v1',
    });
    expect(first?.advisorModel).toBeUndefined();
    expect(first?.imageModel).toBeUndefined();
    expect(bad?.videoModel).toBeUndefined();
  });

  it('edits only the requested API when both routes share a model and URL', () => {
    const chat = {
      id: 'same',
      baseUrl: 'https://one.example/v1',
      envKey: 'ONE',
    };
    fs.writeFileSync(
      path.join(temp, 'settings.json'),
      JSON.stringify({
        modelProviders: {
          openai: [chat, { ...chat, wireApi: 'responses' }],
        },
      }),
    );
    const loaded = load();
    const configs = listModelConfigurations(loaded);
    expect(configs).toHaveLength(2);
    expect(configs[0]!.key).not.toBe(configs[1]!.key);
    const responses = findModelConfigurationForDeletion(loaded, {
      authType: 'openai-responses',
      modelId: 'same',
      baseUrl: chat.baseUrl,
    });
    expect(responses).toMatchObject({ authType: 'openai-responses', index: 1 });
    if (!responses || responses === 'ambiguous')
      throw new Error('missing response route');
    expect(findModelConfiguration(loaded, responses.key)?.model.wireApi).toBe(
      'responses',
    );
  });

  it.each([0, -1, '128000', 1.5])(
    'omits invalid stored context window %s from the wire',
    (size) => {
      fs.writeFileSync(
        path.join(temp, 'settings.json'),
        JSON.stringify({
          modelProviders: {
            openai: [
              { id: 'custom', generationConfig: { contextWindowSize: size } },
            ],
          },
        }),
      );
      expect(
        listModelConfigurations(load())[0]?.contextWindowSize,
      ).toBeUndefined();
    },
  );

  it('does not offer ambiguous routes or fast/voice-only entries as image choices', () => {
    const image = {
      id: 'image',
      baseUrl: 'https://media.example/v1',
      supportsImageGeneration: true,
      envKey: 'IMAGE_KEY',
    };
    fs.writeFileSync(
      path.join(temp, 'settings.json'),
      JSON.stringify({
        providerProtocol: { gateway: 'openai' },
        modelProviders: {
          openai: [
            image,
            { ...image, id: 'fast', fastOnly: true },
            { ...image, id: 'voice', voiceOnly: true },
            { ...image, id: 'no-key', envKey: undefined },
            { ...image, id: 'blank-key', envKey: ' ' },
            { ...image, id: 'numeric-key', envKey: 5 },
          ],
          gateway: [image],
        },
      }),
    );
    const configs = listModelConfigurations(load());
    expect(configs).toHaveLength(7);
    expect(
      configs.find((config) => config.modelId === 'numeric-key')?.envKey,
    ).toBeUndefined();
    expect(configs.every((config) => config.imageModel === undefined)).toBe(
      true,
    );
    expect(
      configs
        .filter((config) => config.modelId === 'image')
        .every((config) => config.advisorModel === undefined),
    ).toBe(true);
  });
  it.each([{ openai: 'gpt-4o' }, { openai: [null] }])(
    'keeps valid models readable and editable beside malformed providers ($openai)',
    ({ openai }) => {
      fs.writeFileSync(
        path.join(temp, 'settings.json'),
        JSON.stringify({
          modelProviders: { openai, gemini: [{ id: 'g' }] },
        }),
      );
      const configs = listModelConfigurations(load());
      expect(
        configs.map(({ authType, modelId }) => ({ authType, modelId })),
      ).toEqual([{ authType: 'gemini', modelId: 'g' }]);
      expect(applyContextWindowPatch(load(), configs[0]!.key, 32768)).toBe(
        'user',
      );
      expect(read().modelProviders).toEqual({
        openai,
        gemini: [{ id: 'g', generationConfig: { contextWindowSize: 32768 } }],
      });
    },
  );

  it('computes channelKey from the resolved default endpoint', () => {
    fs.writeFileSync(
      path.join(temp, 'settings.json'),
      JSON.stringify({
        modelProviders: {
          openai: [{ id: 'm', envKey: 'K' }],
          gemini: [{ id: 'g' }],
        },
      }),
    );
    const configs = listModelConfigurations(load());
    expect(configs.find((config) => config.modelId === 'm')?.channelKey).toBe(
      modelChannelKey('openai', 'm', 'https://api.openai.com/v1', 'K'),
    );
    expect(configs.find((config) => config.modelId === 'g')?.channelKey).toBe(
      modelChannelKey('gemini', 'g', '', undefined),
    );
  });

  it('projects service models and explicit windows without credentials', () => {
    const configs = listModelConfigurations(load());
    expect(configs).toHaveLength(3);
    expect(configs[0]?.contextWindowSize).toBe(8192);
    expect(configs[1]).toMatchObject({
      purpose: 'voice',
      contextWindowSize: undefined,
    });
    expect(configs[2]).toMatchObject({
      purpose: 'image',
      imageModel: 'openai:image-01\0https://images.example/v1',
      channelKey: modelChannelKey(
        'openai',
        'image-01',
        'https://images.example/v1',
        'IMAGE',
      ),
    });
    expect(JSON.stringify(configs)).not.toMatch(
      /secret-one|env-secret|X-Secret|private/,
    );
  });
  it('does not expose credential-bearing URL query or fragment values', () => {
    fs.writeFileSync(
      path.join(temp, 'settings.json'),
      JSON.stringify({
        modelProviders: {
          openai: [
            {
              id: 'image',
              baseUrl:
                'https://user:password@api.example/v1?api_key=secret#private',
              imageOnly: true,
              envKey: 'IMAGE',
            },
          ],
        },
      }),
    );
    const configs = listModelConfigurations(load());
    expect(configs[0]?.baseUrl).toBe('https://api.example/v1');
    expect(configs[0]?.imageModel).toBeUndefined();
    expect(JSON.stringify(configs)).not.toMatch(
      /password|api_key|secret|private/,
    );
  });
  it.each([
    ['QWEN_CODE_SYSTEM_SETTINGS_PATH', false],
    ['QWEN_CODE_SYSTEM_DEFAULTS_PATH', true],
  ] as const)(
    'only edits user entries when not overridden by %s',
    (variable, editable) => {
      const filename = path.join(temp, 'system-models.json');
      fs.writeFileSync(
        filename,
        JSON.stringify({
          $version: 4,
          modelProviders: {
            openai: [
              { ...models[0], generationConfig: { contextWindowSize: 65536 } },
            ],
          },
        }),
      );
      vi.stubEnv(variable, filename);
      try {
        const loaded = load();
        expect(
          loaded.merged.modelProviders?.['openai']?.[0]?.generationConfig
            ?.contextWindowSize,
        ).toBe(editable ? 8192 : 65536);
        expect(listModelConfigurations(loaded)).toHaveLength(editable ? 3 : 0);
        expect(
          Boolean(
            getModelConfigurationKey(
              loaded,
              'openai',
              'shared',
              models[0]!.baseUrl,
            ),
          ),
        ).toBe(editable);
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it.each([
    ['QWEN_CODE_SYSTEM_SETTINGS_PATH', 'openai'],
    ['QWEN_CODE_SYSTEM_DEFAULTS_PATH', 'managed'],
  ] as const)(
    'does not pair a writable alias with a read-only route from %s',
    (variable, provider) => {
      const model = { ...models[0], supportsImageGeneration: true };
      fs.writeFileSync(
        path.join(temp, 'settings.json'),
        JSON.stringify({
          providerProtocol: { gateway: 'openai', managed: 'openai' },
          modelProviders: { openai: [], gateway: [model] },
        }),
      );
      const filename = path.join(temp, 'system-models.json');
      fs.writeFileSync(
        filename,
        JSON.stringify({
          $version: 4,
          modelProviders: {
            [provider]: [
              { ...model, generationConfig: { contextWindowSize: 32768 } },
            ],
          },
        }),
      );
      vi.stubEnv(variable, filename);
      try {
        const loaded = load();
        const registry = new ModelsConfig({
          modelProvidersConfig: loaded.merged.modelProviders,
          providerProtocolConfig: loaded.merged.providerProtocol,
        });
        const configured = registry
          .getAllConfiguredModels()
          .filter((entry) => entry.id === model.id);
        expect(configured).toHaveLength(1);
        expect(configured[0]?.contextWindowSize).toBe(32768);
        expect(
          getModelConfigurationKey(loaded, 'openai', model.id, model.baseUrl),
        ).toBeUndefined();
        const configs = listModelConfigurations(loaded);
        expect(configs).toHaveLength(1);
        expect(configs[0]?.contextWindowSize).toBe(8192);
        expect(configs[0]?.advisorModel).toBeUndefined();
        expect(configs[0]?.imageModel).toBeUndefined();
        expect(configs[0]?.canEditContextWindow).toBe(false);
        const before = fs.readFileSync(
          path.join(temp, 'settings.json'),
          'utf8',
        );
        expect(
          applyContextWindowPatch(loaded, configs[0]!.key, 65536),
        ).toBeUndefined();
        expect(fs.readFileSync(path.join(temp, 'settings.json'), 'utf8')).toBe(
          before,
        );
        expect(findModelConfiguration(loaded, configs[0]!.key)?.provider).toBe(
          'gateway',
        );
        expect(
          findModelConfigurationForDeletion(loaded, {
            authType: 'openai',
            modelId: model.id,
            baseUrl: model.baseUrl,
          }),
        ).toBe('ambiguous');
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it.each([{}, { gemini: [{ id: 'gem' }] }])(
    'edits inherited provider buckets in their own scope (%j)',
    (workspaceProviders) => {
      fs.mkdirSync(path.join(temp, '.qwen'));
      const filename = path.join(temp, '.qwen/settings.json');
      fs.writeFileSync(
        filename,
        JSON.stringify({ modelProviders: workspaceProviders }),
      );
      load();
      const before = fs.readFileSync(filename, 'utf8');
      const configs = listModelConfigurations(load());
      const key = getModelConfigurationKey(
        load(),
        'openai',
        'shared',
        models[0]!.baseUrl,
      );
      expect(key).toBe(
        configs.find((model) => model.baseUrl === models[0]!.baseUrl)?.key,
      );
      expect(key).toBeDefined();
      expect(applyContextWindowPatch(load(), key!, 65536)).toBe('user');
      expect(
        read().modelProviders.openai[0].generationConfig.contextWindowSize,
      ).toBe(65536);
      expect(fs.readFileSync(filename, 'utf8')).toBe(before);
    },
  );

  it.each(['user', 'workspace'])(
    'preserves raw environment placeholders when editing %s settings',
    (scope) => {
      process.env['MODEL_CONFIG_TEST_SECRET'] = 'resolved-test-secret';
      const filename =
        scope === 'user'
          ? path.join(temp, 'settings.json')
          : path.join(temp, '.qwen/settings.json');
      fs.mkdirSync(path.dirname(filename), { recursive: true });
      const model = {
        id: 'private',
        apiKey: '${MODEL_CONFIG_TEST_SECRET}',
        generationConfig: {
          customHeaders: { Authorization: '$MODEL_CONFIG_TEST_SECRET' },
        },
      };
      fs.writeFileSync(
        filename,
        JSON.stringify({
          modelProviders: { openai: [model, { ...model, id: 'sibling' }] },
        }),
      );
      try {
        const key = listModelConfigurations(load())[0]!.key;
        expect(applyContextWindowPatch(load(), key, 65536)).toBe(scope);
        const saved = JSON.parse(fs.readFileSync(filename, 'utf8'));
        expect(saved.modelProviders.openai).toEqual([
          {
            ...model,
            generationConfig: {
              ...model.generationConfig,
              contextWindowSize: 65536,
            },
          },
          { ...model, id: 'sibling' },
        ]);
        expect(JSON.stringify(saved)).not.toContain('resolved-test-secret');
      } finally {
        delete process.env['MODEL_CONFIG_TEST_SECRET'];
      }
    },
  );

  it('offers exact advisor routes while excluding service and vision-only roles', () => {
    fs.writeFileSync(
      path.join(temp, 'settings.json'),
      JSON.stringify({
        modelProviders: {
          openai: [
            { id: 'implicit' },
            { id: 'explicit', baseUrl: 'https://chat.example/v1' },
            { id: 'vision', visionOnly: true },
            { id: 'voice', voiceOnly: true },
            {
              id: 'image',
              imageOnly: true,
              baseUrl: 'http://image.example/v1',
              envKey: 'IMAGE',
            },
            { id: 'fast', fastOnly: true },
          ],
        },
      }),
    );
    const configs = listModelConfigurations(load());
    expect(configs.map((model) => model.advisorModel)).toEqual([
      'openai:implicit\0',
      'openai:explicit\0https://chat.example/v1',
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    expect(
      configs.find((model) => model.modelId === 'image')?.imageModel,
    ).toBeUndefined();
  });

  it('edits the exact endpoint and resets only the window field', () => {
    const key = listModelConfigurations(load())[0]!.key;
    expect(applyContextWindowPatch(load(), key, 65536)).toBe('user');
    expect(read().modelProviders.openai[0]).toEqual({
      ...models[0],
      generationConfig: {
        ...models[0]!.generationConfig,
        contextWindowSize: 65536,
      },
    });
    expect(read().modelProviders.openai.slice(1)).toEqual(models.slice(1));
    expect(read().env).toEqual({ ONE: 'env-secret' });
    applyContextWindowPatch(load(), key, null);
    expect(read().modelProviders.openai[0].generationConfig).toEqual({
      samplingParams: { max_tokens: 4000 },
      customHeaders: { 'X-Secret': 'private' },
    });
  });
  it('rejects stale scope and duplicate identities without writes', () => {
    const key = listModelConfigurations(load())[0]!.key;
    fs.mkdirSync(path.join(temp, '.qwen'));
    const filename = path.join(temp, '.qwen/settings.json');
    fs.writeFileSync(
      filename,
      JSON.stringify({ modelProviders: { openai: [models[0], models[0]] } }),
    );
    load();
    const before = fs.readFileSync(filename, 'utf8');
    expect(applyContextWindowPatch(load(), key, 1)).toBeUndefined();
    const duplicatedKey = listModelConfigurations(load())[0]!.key;
    expect(applyContextWindowPatch(load(), duplicatedKey, 1)).toBeUndefined();
    expect(fs.readFileSync(filename, 'utf8')).toBe(before);
  });
  it('does not load untrusted workspace providers or write after generation closes', () => {
    fs.mkdirSync(path.join(temp, '.qwen'));
    fs.writeFileSync(
      path.join(temp, '.qwen/settings.json'),
      JSON.stringify({ modelProviders: { openai: [{ id: 'untrusted' }] } }),
    );
    const configs = listModelConfigurations(load(false));
    expect(configs.map((model) => model.modelId)).not.toContain('untrusted');
    const before = read();
    expect(() =>
      applyContextWindowPatch(load(false), configs[0]!.key, 10, () => {
        throw new Error('closed');
      }),
    ).toThrow('closed');
    expect(read()).toEqual(before);
  });
});

describe('subscription generation configuration', () => {
  const image = {
    id: 'qwen-image-3.0',
    baseUrl: QWEN_SUBSCRIPTION_BASE_URL,
    subscriptionScenes: ['image'] as const,
    imageOnly: true,
    supportsImageGeneration: true,
  };
  function catalog(ids = ['qwen-image-3.0'], videoIds: string[] = []) {
    fs.writeFileSync(
      path.join(temp, 'subscription_credentials.json'),
      JSON.stringify({
        ...getQwenOAuthConfig(),
        revision: 'test-account',
        tokens: {
          access_token: 'test-token',
          refresh_token: 'test-refresh',
          token_type: 'Bearer',
          scope: 'model:invoke',
          expires_in: 3600,
          expiresAt: Date.now() + 3600000,
        },
        scenes: {
          video: videoIds.map((id) => ({ id })),
          image: ids.map((id) => ({
            id,
            display_name: 'Qwen Image',
            input_modalities: ['text'],
          })),
        },
      }),
    );
  }
  it('persists a discovered video independently and ignores it once withdrawn', () => {
    catalog([], ['sub-video']);
    const loaded = load();
    const selector = 'qwen-subscription:sub-video';
    expect(listVideoModelConfigurations(loaded)).toMatchObject([
      { videoModel: selector, videoProtocol: 'dashscope-video' },
    ]);
    const writes = buildGenerationModelSettingsWrites(
      loaded,
      SettingScope.User,
      selector,
      'videoModel',
    );
    loaded.setValues(writes);
    expect(read().videoModel).toBe(selector);
    expect(read().imageModel).toBeUndefined();
    expect(read().modelProviders['qwen-subscription'][0]).toMatchObject({
      id: 'sub-video',
      subscriptionScenes: ['video'],
      subscriptionChatModel: false,
    });
    catalog([]);
    expect(listVideoModelConfigurations(load())).toEqual([]);
    expect(() =>
      buildGenerationModelSettingsWrites(
        load(),
        SettingScope.User,
        selector,
        'videoModel',
      ),
    ).toThrow();
  });
  it('retains all roles of a video model and excludes ambiguous subscription entries', () => {
    catalog(['shared'], ['shared', 'duplicate', 'duplicate']);
    const file = path.join(temp, 'subscription_credentials.json');
    const credentials = JSON.parse(fs.readFileSync(file, 'utf8'));
    credentials.models = ['shared'];
    fs.writeFileSync(file, JSON.stringify(credentials));
    const loaded = load();
    expect(listVideoModelConfigurations(loaded)).toMatchObject([
      { videoModel: 'qwen-subscription:shared' },
    ]);
    expect(() =>
      buildGenerationModelSettingsWrites(
        loaded,
        SettingScope.User,
        'qwen-subscription:duplicate',
        'videoModel',
      ),
    ).toThrow();
    loaded.setValues(
      buildGenerationModelSettingsWrites(
        loaded,
        SettingScope.User,
        'qwen-subscription:shared',
        'videoModel',
      ),
    );
    expect(read().modelProviders['qwen-subscription'][0]).toMatchObject({
      subscriptionChatModel: true,
      subscriptionScenes: ['image', 'video'],
      supportsImageGeneration: true,
    });
  });
  it('requires an explicit account route for keyless image models', () => {
    const model = { ...image, subscriptionScenes: ['image' as const] };
    expect(isImageModelConfiguration(model, 'qwen-subscription')).toBe(true);
    expect(isImageModelConfiguration(model, 'openai')).toBe(false);
    expect(
      isImageModelConfiguration(
        { ...model, baseUrl: 'https://third-party.example/v1' },
        'qwen-subscription',
      ),
    ).toBe(false);
  });
  it('saves a user subscription image independently of the primary workspace provider', () => {
    catalog();
    fs.mkdirSync(path.join(temp, '.qwen'), { recursive: true });
    fs.writeFileSync(
      path.join(temp, '.qwen/settings.json'),
      JSON.stringify({
        modelProviders: {
          'qwen-subscription': [
            { id: 'primary-chat', baseUrl: QWEN_SUBSCRIPTION_BASE_URL },
          ],
        },
      }),
    );
    const loaded = load();
    const writes = buildGenerationModelSettingsWrites(
      loaded,
      SettingScope.User,
      'qwen-subscription:qwen-image-3.0',
    );
    loaded.setValues(writes);
    expect(read().modelProviders['qwen-subscription']).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'qwen-image-3.0' }),
      ]),
    );
    expect(
      loaded.workspace.settings.modelProviders?.['qwen-subscription']?.[0]?.id,
    ).toBe('primary-chat');
  });
  it('discovers a subscription image without saving the catalog as configured models', () => {
    catalog();
    expect(
      listImageModelConfigurations(load()).map((m) => m.imageModel),
    ).toEqual([
      'qwen-subscription:qwen-image-3.0',
      'openai:image-01\0https://images.example/v1',
    ]);
    expect(read().modelProviders['qwen-subscription']).toBeUndefined();
  });
  it('persists the selected definition and selector together and restores them after cache removal', () => {
    catalog();
    const loaded = load();
    const writes = buildGenerationModelSettingsWrites(
      loaded,
      SettingScope.User,
      'qwen-subscription:qwen-image-3.0',
    );
    loaded.setValues(writes);
    expect(read().imageModel).toBe('qwen-subscription:qwen-image-3.0');
    expect(read().modelProviders['qwen-subscription'][0]).toMatchObject({
      id: 'qwen-image-3.0',
      subscriptionScenes: ['image'],
      baseUrl: QWEN_SUBSCRIPTION_BASE_URL,
    });
    const credentials = JSON.parse(
      fs.readFileSync(path.join(temp, 'subscription_credentials.json'), 'utf8'),
    );
    delete credentials.scenes;
    fs.writeFileSync(
      path.join(temp, 'subscription_credentials.json'),
      JSON.stringify(credentials),
    );
    expect(listImageModelConfigurations(load())[0].imageModel).toBe(
      'qwen-subscription:qwen-image-3.0',
    );
    expect(read().modelProviders.openai).toEqual(
      expect.arrayContaining([expect.objectContaining({ envKey: 'ONE' })]),
    );
  });
  it('honors an empty refreshed catalog and preserves the saved selection', () => {
    catalog();
    load().setValues(
      buildGenerationModelSettingsWrites(
        load(),
        SettingScope.User,
        'qwen-subscription:qwen-image-3.0',
      ),
    );
    catalog([]);
    expect(
      listImageModelConfigurations(load()).every(
        (m) => m.authType !== 'qwen-subscription',
      ),
    ).toBe(true);
    expect(read().imageModel).toBe('qwen-subscription:qwen-image-3.0');
    expect(() =>
      buildGenerationModelSettingsWrites(
        load(),
        SettingScope.User,
        'qwen-subscription:qwen-image-3.0',
      ),
    ).toThrow();
  });
  it('keeps API-key selection and disable writes unchanged', () => {
    for (const value of ['', 'openai:image-01\0https://images.example/v1']) {
      expect(
        buildGenerationModelSettingsWrites(load(), SettingScope.User, value),
      ).toEqual([{ scope: SettingScope.User, key: 'imageModel', value }]);
    }
  });
  it('does not offer or reselect a logged-out account route', () => {
    catalog();
    load().setValues(
      buildGenerationModelSettingsWrites(
        load(),
        SettingScope.User,
        'qwen-subscription:qwen-image-3.0',
      ),
    );
    fs.unlinkSync(path.join(temp, 'subscription_credentials.json'));
    expect(
      listImageModelConfigurations(load()).every(
        (m) => m.authType !== 'qwen-subscription',
      ),
    ).toBe(true);
    expect(() =>
      buildGenerationModelSettingsWrites(
        load(),
        SettingScope.User,
        'qwen-subscription:qwen-image-3.0',
      ),
    ).toThrow('/auth');
    expect(read().imageModel).toBe('qwen-subscription:qwen-image-3.0');
  });
});
