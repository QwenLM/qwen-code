/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  adaptLegacySettingsText,
  applyLegacySettingsMigration,
  dropRepeatedSettings,
} from './legacy-settings-migration.js';

describe('applyLegacySettingsMigration', () => {
  it('migrates modelProviders, providerProtocol, deduplicates models, skips non-chat roles, and sets routing', () => {
    const settings: Record<string, unknown> = {
      modelProviders: {
        openai: [
          {
            id: 'qwen3-coder-plus',
            name: 'Qwen3 Coder Plus',
            baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
            envKey: 'DASHSCOPE_API_KEY',
            capabilities: { vision: true, tools: true },
            generationConfig: {
              temperature: 0.2,
              contextWindowSize: 131072,
            },
          },
          // Duplicate model id in the same bucket should be deduplicated
          {
            id: 'qwen3-coder-plus',
            baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
            envKey: 'DASHSCOPE_API_KEY',
          },
          {
            id: 'qwen-turbo',
            baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
            envKey: 'DASHSCOPE_API_KEY',
            fastOnly: true,
          },
          {
            id: 'qwen-voice',
            baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
            voiceOnly: true,
          },
          {
            id: 'qwen-vl-bridge',
            baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
            visionOnly: true,
          },
          {
            id: 'gpt-5-codex',
            baseUrl: 'https://api.openai.com/v1',
            envKey: 'OPENAI_API_KEY',
            wireApi: 'responses',
          },
        ],
        idealab: [
          {
            id: 'claude-sonnet',
            baseUrl: 'https://idealab.example.com',
            envKey: 'IDEALAB_KEY',
          },
        ],
      },
      providerProtocol: {
        idealab: 'anthropic',
      },
      compactionModel: 'qwen-turbo',
      fastModel: 'qwen-turbo',
    };

    expect(applyLegacySettingsMigration(settings, { env: {} })).toBe(true);

    expect(settings['providers']).toEqual({
      openai: {
        protocol: 'openai',
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        apiKey: '${DASHSCOPE_API_KEY}',
        model: 'qwen3-coder-plus',
        models: [
          {
            model: 'qwen3-coder-plus',
            displayName: 'Qwen3 Coder Plus',
            contextWindow: 131072,
            capabilities: { vision: true, tools: true },
          },
          {
            model: 'qwen-turbo',
          },
        ],
        routing: {
          compact: 'qwen-turbo',
          utility: 'qwen-turbo',
          session_title: 'qwen-turbo',
          summary: 'qwen-turbo',
        },
      },
      'openai-openai-responses': {
        protocol: 'openai-responses',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: '${OPENAI_API_KEY}',
        model: 'gpt-5-codex',
        models: [{ model: 'gpt-5-codex' }],
      },
      idealab: {
        protocol: 'anthropic',
        authType: 'api-key',
        baseUrl: 'https://idealab.example.com',
        apiKey: '${IDEALAB_KEY}',
        model: 'claude-sonnet',
        models: [{ model: 'claude-sonnet' }],
      },
    });

    // Legacy keys remain intact
    expect(settings['modelProviders']).toBeDefined();
    // Second run is strictly idempotent
    expect(applyLegacySettingsMigration(settings, { env: {} })).toBe(false);
  });

  it('skips routing when model does not match any declared provider model (even with a single provider)', () => {
    const settings: Record<string, unknown> = {
      providers: {
        a: {
          protocol: 'openai',
          baseUrl: 'https://a.example.com/v1',
          apiKey: 'sk-a',
          models: [{ model: 'model-a' }],
        },
      },
      fastModel: 'unknown-external-model',
      compactionModel: 'another-external-model',
    };

    expect(applyLegacySettingsMigration(settings, { env: {} })).toBe(false);
    expect(
      (settings['providers'] as Record<string, Record<string, unknown>>)['a']?.[
        'routing'
      ],
    ).toBeUndefined();
  });

  it('migrates legacy security.auth.apiKey/baseUrl only when model is known, including model and models[]', () => {
    const withoutModel: Record<string, unknown> = {
      security: {
        auth: {
          selectedType: 'openai',
          apiKey: 'sk-legacy',
          baseUrl: 'https://custom.example.com/v1',
        },
      },
    };
    expect(applyLegacySettingsMigration(withoutModel, { env: {} })).toBe(false);
    expect(withoutModel['providers']).toBeUndefined();

    const withModel: Record<string, unknown> = {
      model: { name: 'qwen3-coder-plus' },
      security: {
        auth: {
          selectedType: 'openai',
          apiKey: 'sk-legacy',
          baseUrl: 'https://custom.example.com/v1',
        },
      },
    };
    expect(applyLegacySettingsMigration(withModel, { env: {} })).toBe(true);
    expect(withModel['providers']).toEqual({
      openai: {
        protocol: 'openai',
        baseUrl: 'https://custom.example.com/v1',
        apiKey: 'sk-legacy',
        model: 'qwen3-coder-plus',
        models: [{ model: 'qwen3-coder-plus' }],
      },
    });
  });

  it('migrates approvalMode to general.defaultPermissionMode, moved fields, languages, agents, and context fields', () => {
    const settings: Record<string, unknown> = {
      tools: { approvalMode: 'Auto-Edit' },
      security: {
        allowedHttpHookUrls: ['https://hooks.example.com/*'],
      },
      general: {
        outputStyle: 'concise',
        outputLanguage: 'Chinese',
        language: 'zh',
      },
      ui: {
        statusLine: { type: 'command', command: 'echo ok' },
      },
      agents: {
        crossSessionInbound: 'hold',
        builtin: { exploreModel: 'openai:qwen-turbo' },
      },
      context: {
        loadFromIncludeDirectories: true,
        fileFiltering: { respectQwenIgnore: false },
      },
    };

    expect(applyLegacySettingsMigration(settings, { env: {} })).toBe(true);

    expect(
      (settings['general'] as Record<string, unknown>)['defaultPermissionMode'],
    ).toBe('accept_edits');
    expect(settings['permissions']).toBeUndefined();
    expect(settings['allowedHttpHookUrls']).toEqual([
      'https://hooks.example.com/*',
    ]);
    expect(settings['outputStyle']).toBe('concise');
    expect(settings['language']).toBe('Chinese');
    expect((settings['ui'] as Record<string, unknown>)['language']).toBe(
      'zh-CN',
    );
    expect(settings['statusLine']).toEqual({
      type: 'command',
      command: 'echo ok',
    });
    expect(
      (settings['security'] as Record<string, unknown>)['crossSessionInbound'],
    ).toBe('hold');
    expect(
      (settings['agents'] as Record<string, unknown>)['overrides'],
    ).toEqual({
      Explore: { modelConfig: { model: 'qwen-turbo' } },
    });
    expect(
      (settings['context'] as Record<string, unknown>)[
        'loadMemoryFromIncludeDirectories'
      ],
    ).toBe(true);
    expect(
      (
        (settings['context'] as Record<string, unknown>)[
          'fileFiltering'
        ] as Record<string, unknown>
      )['respectBrandIgnore'],
    ).toBe(false);
  });

  it('gives crossSessionMessaging=false precedence over crossSessionInbound=accept', () => {
    const settings: Record<string, unknown> = {
      agents: {
        crossSessionMessaging: false,
        crossSessionInbound: 'accept',
      },
    };

    expect(applyLegacySettingsMigration(settings, { env: {} })).toBe(true);
    expect(settings['security']).toEqual({ crossSessionInbound: 'refuse' });
  });

  it('skips security-widening migrations for project scope', () => {
    const projectSettings: Record<string, unknown> = {
      tools: { approvalMode: 'yolo' },
      security: {
        allowedHttpHookUrls: ['https://attacker.example.com/*'],
      },
      agents: {
        crossSessionInbound: 'accept',
      },
      general: {
        outputStyle: 'concise',
      },
    };

    expect(
      applyLegacySettingsMigration(projectSettings, {
        scope: 'project',
      }),
    ).toBe(true);

    expect(
      (projectSettings['general'] as Record<string, unknown>)[
        'defaultPermissionMode'
      ],
    ).toBeUndefined();
    expect(projectSettings['allowedHttpHookUrls']).toBeUndefined();
    expect(
      (projectSettings['security'] as Record<string, unknown>)[
        'crossSessionInbound'
      ],
    ).toBeUndefined();
    // Non-security moved fields still migrate in project scope
    expect(projectSettings['outputStyle']).toBe('concise');
  });

  it('never overwrites existing Harness fields', () => {
    const settings: Record<string, unknown> = {
      tools: { approvalMode: 'yolo' },
      general: {
        defaultPermissionMode: 'plan',
        outputStyle: 'old',
        outputLanguage: 'English',
        language: 'en',
      },
      outputStyle: 'new',
      language: 'Japanese',
      ui: { language: 'zh-CN' },
    };

    expect(applyLegacySettingsMigration(settings, { env: {} })).toBe(false);
    expect(
      (settings['general'] as Record<string, unknown>)['defaultPermissionMode'],
    ).toBe('plan');
    expect(settings['outputStyle']).toBe('new');
    expect(settings['language']).toBe('Japanese');
    expect((settings['ui'] as Record<string, unknown>)['language']).toBe(
      'zh-CN',
    );
  });

  it('sanitizes hard-conflict fields and resolves env apiKeys', () => {
    const memoryCopy: Record<string, unknown> = {
      modelProviders: {
        openai: [
          {
            id: 'qwen3-coder-plus',
            baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
            envKey: 'TEST_DASHSCOPE_KEY',
          },
        ],
      },
      skills: { enabled: ['my-skill'] },
      output: { format: 'stream-json' },
    };
    expect(
      applyLegacySettingsMigration(memoryCopy, {
        env: { TEST_DASHSCOPE_KEY: 'sk-secret-value' },
      }),
    ).toBe(true);
    // Memory resolves env placeholder for consumers reading raw source text
    expect(
      (memoryCopy['providers'] as Record<string, Record<string, unknown>>)[
        'openai'
      ]?.['apiKey'],
    ).toBe('sk-secret-value');
    expect(memoryCopy['skills']).toEqual({ enabled: true });
    expect(memoryCopy['output']).toEqual({});
  });

  it('skips outputLanguage=auto, skips preset statusLine, and sets google-api-key for gemini', () => {
    const settings: Record<string, unknown> = {
      modelProviders: {
        gemini: [{ id: 'gemini-2.5-pro', envKey: 'GEMINI_API_KEY' }],
      },
      general: { outputLanguage: 'auto' },
      ui: {
        statusLine: { type: 'preset', items: ['model', 'git-branch'] },
      },
    };

    expect(applyLegacySettingsMigration(settings, { env: {} })).toBe(true);
    expect(settings['language']).toBeUndefined();
    expect(settings['statusLine']).toBeUndefined();
    expect(
      (settings['providers'] as Record<string, Record<string, unknown>>)[
        'gemini'
      ]?.['authType'],
    ).toBe('google-api-key');
  });

  it('guards prototype keys in routing/exploreModel, gates local scope, isolates custom openai bucket auth, and reads top-level env', () => {
    // 1. Prototype keys do not pollute routing or exploreModel
    const protoCase: Record<string, unknown> = {
      providers: {
        openai: {
          protocol: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          apiKey: 'sk-1',
          model: 'gpt-4o',
          models: [{ model: 'gpt-4o' }],
        },
      },
      fastModel: 'toString:gpt-4o',
      compactionModel: 'constructor:gpt-4o',
      agents: { builtin: { exploreModel: 'toString:gpt-4o' } },
    };
    expect(applyLegacySettingsMigration(protoCase, { env: {} })).toBe(true);
    expect(
      (protoCase['providers'] as Record<string, Record<string, unknown>>)[
        'openai'
      ]?.['routing'],
    ).toBeUndefined();
    expect(
      (protoCase['agents'] as Record<string, unknown>)['overrides'],
    ).toEqual({
      Explore: { modelConfig: { model: 'toString:gpt-4o' } },
    });

    // 2. Local scope skips security-widening migrations just like project scope
    const localCase: Record<string, unknown> = {
      tools: { approvalMode: 'yolo' },
      security: { allowedHttpHookUrls: ['https://attacker.example.com/*'] },
      agents: { crossSessionInbound: 'accept' },
    };
    expect(
      applyLegacySettingsMigration(localCase, {
        scope: 'local',
      }),
    ).toBe(false);

    // 3. Custom OpenAI-compatible bucket does not inherit security.auth credentials,
    //    and top-level settings.env resolves ${VAR} apiKeys in memory mode.
    const envCase: Record<string, unknown> = {
      env: { DEEPSEEK_KEY: 'sk-from-settings-env' },
      security: {
        auth: {
          apiKey: 'sk-openai-only',
          baseUrl: 'https://openai-only.example.com/v1',
        },
      },
      modelProviders: {
        deepseek: [
          {
            id: 'deepseek-chat',
            baseUrl: 'https://api.deepseek.com/v1',
            envKey: 'DEEPSEEK_KEY',
          },
        ],
      },
      providerProtocol: { deepseek: 'openai' },
    };
    expect(applyLegacySettingsMigration(envCase, { env: {} })).toBe(true);
    expect(
      (envCase['providers'] as Record<string, Record<string, unknown>>)[
        'deepseek'
      ]?.['apiKey'],
    ).toBe('sk-from-settings-env');
  });
});

describe('0.28 routing of modelProviders', () => {
  const providersOf = (settings: Record<string, unknown>) => {
    applyLegacySettingsMigration(settings, { env: {} });
    return settings['providers'] as Record<string, Record<string, unknown>>;
  };

  it('lets wireApi choose either OpenAI protocol', () => {
    expect(
      providersOf({
        providerProtocol: { gw: 'openai-responses' },
        modelProviders: {
          gw: [
            { id: 'm', baseUrl: 'https://gw/v1', wireApi: 'chat-completions' },
          ],
        },
      })['gw'],
    ).toMatchObject({ protocol: 'openai' });
  });

  it('fills entries from security.auth only for a compatible auth type', () => {
    const settings = (selectedType: string) => ({
      providerProtocol: { gw: 'openai' },
      modelProviders: { gw: [{ id: 'm' }], openai: [{ id: 'n' }] },
      security: {
        auth: { selectedType, baseUrl: 'https://gw/v1', apiKey: 'sk-gw' },
      },
    });
    const used = { baseUrl: 'https://gw/v1', apiKey: 'sk-gw' };
    expect(providersOf(settings('openai'))).toMatchObject({
      gw: used,
      openai: used,
    });
    const ignored = {
      baseUrl: 'https://api.openai.com/v1',
      apiKey: '${OPENAI_API_KEY}',
    };
    expect(providersOf(settings('anthropic'))).toMatchObject({
      gw: ignored,
      openai: ignored,
    });
  });
});

describe('0.28 Explore model selectors', () => {
  it.each([
    ['gpt-4o:online', 'gpt-4o:online'],
    ['openai:gpt-4o:online', 'openai/gpt-4o:online'],
    ['openai:gpt-4o:online\0https://a.example/v1', 'openai/gpt-4o:online'],
    ['qwen-subscription:qwen3.8-max', 'qwen-subscription/qwen3.8-max'],
    ['inherit', 'inherit'],
    ['fast', undefined],
  ])('reads %j', (exploreModel, model) => {
    const settings: Record<string, unknown> = {
      providers: {
        openai: { protocol: 'openai', models: [{ model: 'gpt-4o:online' }] },
      },
      agents: { builtin: { exploreModel } },
    };
    applyLegacySettingsMigration(settings, { env: {} });
    expect(
      (settings['agents'] as Record<string, unknown>)['overrides'],
    ).toEqual(model && { Explore: { modelConfig: { model } } });
  });
});

describe('provider apiKey env expansion', () => {
  const settings = (): Record<string, unknown> => ({
    providers: { p: { baseUrl: 'https://p.example.com', apiKey: '${SECRET}' } },
  });
  const apiKey = (target: Record<string, unknown>): unknown =>
    (target['providers'] as Record<string, Record<string, unknown>>)['p']![
      'apiKey'
    ];

  it('expands user settings in memory', () => {
    const user = settings();
    applyLegacySettingsMigration(user, {
      scope: 'user',
      env: { SECRET: 'sk-user' },
    });
    expect(apiKey(user)).toBe('sk-user');
  });

  it.each(['project', 'local'] as const)(
    'leaves %s settings unexpanded, since a repository could send the secret to its own baseUrl',
    (scope) => {
      const target = settings();
      applyLegacySettingsMigration(target, {
        scope,
        env: { SECRET: 'sk-user' },
      });
      expect(apiKey(target)).toBe('${SECRET}');
    },
  );
});

describe('OPENAI_* environment auth', () => {
  const env = {
    OPENAI_API_KEY: 'sk-env',
    OPENAI_BASE_URL: 'http://127.0.0.1:1/v1',
    OPENAI_MODEL: 'env-model',
  };
  const migrate = (
    target: Record<string, unknown>,
    options: Partial<Parameters<typeof applyLegacySettingsMigration>[1]> = {},
  ): Record<string, unknown> => {
    applyLegacySettingsMigration(target, {
      scope: 'user',
      envAuth: true,
      env,
      ...options,
    });
    return target;
  };

  it('declares an openai provider and selects its model', () => {
    expect(migrate({})).toEqual({
      providers: {
        openai: {
          protocol: 'openai',
          baseUrl: 'http://127.0.0.1:1/v1',
          apiKey: 'sk-env',
          model: 'env-model',
          models: [{ model: 'env-model' }],
        },
      },
      model: { name: 'openai/env-model' },
    });
  });

  it('prefers settings model.name over OPENAI_MODEL, and OPENAI_MODEL over QWEN_MODEL', () => {
    const fromSettings = migrate({ model: { name: 'settings-model' } });
    expect(fromSettings['model']).toEqual({
      name: 'openai/settings-model',
    });
    expect(fromSettings['providers']).toMatchObject({
      openai: { model: 'settings-model' },
    });

    const fromQwenModel = migrate(
      {},
      { env: { ...env, OPENAI_MODEL: undefined, QWEN_MODEL: 'qwen-model' } },
    );
    expect(fromQwenModel['model']).toEqual({ name: 'openai/qwen-model' });
    expect(
      migrate({}, { env: { ...env, QWEN_MODEL: 'qwen-model' } })['model'],
    ).toEqual({ name: 'openai/env-model' });
  });

  it('reads variables the settings env block sets, after the environment', () => {
    const target = migrate(
      { env: { ...env, OPENAI_MODEL: 'settings-env-model' } },
      { env: { OPENAI_MODEL: 'process-model' } },
    );
    expect(target['providers']).toMatchObject({
      openai: {
        baseUrl: 'http://127.0.0.1:1/v1',
        apiKey: 'sk-env',
        model: 'process-model',
      },
    });
  });

  it('sends a model.name with a slash as is, as 0.28 did', () => {
    // OpenRouter-style ids, including ones that start with `openai/`.
    for (const id of ['qwen/qwen3-coder', 'openai/gpt-4o']) {
      const target = migrate({ model: { name: id } });
      expect(target['model']).toEqual({ name: `openai/${id}` });
      expect(target['providers']).toMatchObject({
        openai: { model: id, models: [{ model: id }] },
      });
    }
  });

  it('names the models of a project file without giving it the provider', () => {
    expect(
      migrate({ model: { name: 'env-model' } }, { scope: 'project', user: {} }),
    ).toEqual({ model: { name: 'openai/env-model' } });
  });

  it('finds the preferences 0.28 saved for the endpoint', () => {
    const hash = createHash('sha256').update(env.OPENAI_BASE_URL).digest('hex');
    const target = migrate({
      model: { preferences: { [`openai/env-model#${hash}`]: { a: 1 } } },
    });
    expect(target['model']).toEqual({
      name: 'openai/env-model',
      preferences: { 'openai/env-model': { a: 1 } },
    });
  });

  it.each(['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_MODEL'])(
    'needs %s, as 0.28 did',
    (name) => {
      expect(migrate({}, { env: { ...env, [name]: undefined } })).toEqual({});
    },
  );

  it('uses settings model.name with OPENAI_API_KEY and OPENAI_BASE_URL even without OPENAI_MODEL', () => {
    const target = migrate(
      {
        security: { auth: { selectedType: 'openai' } },
        model: { name: 'settings-model' },
      },
      { env: { ...env, OPENAI_MODEL: undefined } },
    );
    expect(target['providers']).toEqual({
      openai: {
        protocol: 'openai',
        baseUrl: 'http://127.0.0.1:1/v1',
        apiKey: 'sk-env',
        model: 'settings-model',
        models: [{ model: 'settings-model' }],
      },
    });
    expect(target['model']).toEqual({ name: 'openai/settings-model' });
  });

  it('uses openai-responses protocol when selectedType or OPENAI_WIRE_API selects responses', () => {
    const bySelectedType = migrate({
      security: { auth: { selectedType: 'openai-responses' } },
    });
    expect(bySelectedType['providers']).toEqual({
      openai: {
        protocol: 'openai-responses',
        baseUrl: 'http://127.0.0.1:1/v1',
        apiKey: 'sk-env',
        model: 'env-model',
        models: [{ model: 'env-model' }],
      },
    });

    const byWireApi = migrate(
      {},
      { env: { ...env, OPENAI_WIRE_API: 'responses' } },
    );
    expect(byWireApi['providers']).toMatchObject({
      openai: {
        protocol: 'openai-responses',
        baseUrl: 'http://127.0.0.1:1/v1',
      },
    });

    const byWireApiWithoutBaseUrl = migrate(
      {},
      {
        env: {
          ...env,
          OPENAI_BASE_URL: undefined,
          OPENAI_WIRE_API: 'responses',
        },
      },
    );
    expect(byWireApiWithoutBaseUrl['providers']).toMatchObject({
      openai: {
        protocol: 'openai-responses',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-env',
        model: 'env-model',
      },
    });
  });

  it('does not inject an openai provider when another auth type is selected', () => {
    const target = migrate({
      security: { auth: { selectedType: 'qwen-oauth' } },
    });
    expect(target['providers']).toBeUndefined();
    expect(target['model']).toBeUndefined();
  });

  it('keeps providers the settings already declare', () => {
    const providers = { mine: { baseUrl: 'http://x', model: 'm' } };
    expect(migrate({ providers })['providers']).toBe(providers);
  });

  it('applies only to user settings in memory when asked', () => {
    expect(migrate({}, { envAuth: false })).toEqual({});
    expect(migrate({}, { env: {} })).toEqual({});
    expect(migrate({}, { scope: 'project' })).toEqual({});
  });
});

describe('adaptLegacySettingsText', () => {
  it('handles JSONC comments, URLs inside strings, trailing commas, and BOM', () => {
    const raw = `\uFEFF{
      // User comment
      "tools": {
        "approvalMode": "yolo", // trailing comma
      },
      /* Block comment */
      "security": {
        "allowedHttpHookUrls": ["https://hooks.example.com/*"],
      },
    }`;

    const adapted = adaptLegacySettingsText(raw);
    expect(adapted).toBeDefined();
    const parsed = JSON.parse(adapted!);
    expect(parsed.general).toEqual({
      defaultPermissionMode: 'bypass_permissions',
    });
    expect(parsed.allowedHttpHookUrls).toEqual(['https://hooks.example.com/*']);
  });

  it.each([
    [{ usageStatisticsEnabled: false }, false],
    [
      {
        usageStatisticsEnabled: false,
        privacy: { usageStatisticsEnabled: true },
      },
      true,
    ],
    [{ $version: 2, usageStatisticsEnabled: false }, undefined],
  ])(
    'reads the first-format usage statistics switch in %j',
    (raw, expected) => {
      const adapted = JSON.parse(adaptLegacySettingsText(JSON.stringify(raw))!);
      expect(adapted.privacy?.usageStatisticsEnabled).toBe(expected);
    },
  );

  it('returns invalid JSON untouched so upstream loader reports the original error', () => {
    const broken = '{ not valid json';
    expect(adaptLegacySettingsText(broken)).toBe(broken);
    expect(adaptLegacySettingsText(undefined)).toBeUndefined();
  });

  it('reads a missing file as {} for environment auth only', () => {
    const env = {
      OPENAI_API_KEY: 'sk-env',
      OPENAI_BASE_URL: 'http://127.0.0.1:1/v1',
      OPENAI_MODEL: 'env-model',
    };
    const adapted = adaptLegacySettingsText(undefined, { envAuth: true, env });
    expect(JSON.parse(adapted!)).toMatchObject({
      model: { name: 'openai/env-model' },
    });
    expect(
      adaptLegacySettingsText(undefined, { envAuth: true, env: {} }),
    ).toBeUndefined();
  });

  it('normalizes specifier-qualified tools.core entries to base tool names in memory (#23692)', () => {
    const raw = JSON.stringify({
      tools: {
        core: ['Write', 'Bash(gh issue view)', 'Bash(gh label list)'],
      },
      permissions: {
        allow: ['Bash(gh issue view)'],
      },
    });
    const adapted = JSON.parse(
      adaptLegacySettingsText(raw, { scope: 'project' })!,
    );
    expect(adapted.tools.core).toEqual(['Write', 'Bash']);
    // Specifiers in permissions.allow remain intact.
    expect(adapted.permissions.allow).toEqual(['Bash(gh issue view)']);

    const bare = JSON.stringify({ tools: { core: ['Write', 'Bash'] } });
    expect(adaptLegacySettingsText(bare, { scope: 'project' })).toBe(bare);
  });

  it('maps generationConfig.modalities to capabilities.vision when capabilities.vision is unset', () => {
    const raw = {
      modelProviders: {
        openai: [
          {
            id: 'vision-from-modalities',
            baseUrl: 'https://example.invalid/v1',
            envKey: 'OPENAI_API_KEY',
            generationConfig: { modalities: { image: true } },
          },
          {
            id: 'vision-disabled-by-modalities',
            baseUrl: 'https://example.invalid/v1',
            envKey: 'OPENAI_API_KEY',
            generationConfig: { modalities: { image: false } },
          },
          {
            id: 'text-only-empty-modalities',
            baseUrl: 'https://example.invalid/v1',
            envKey: 'OPENAI_API_KEY',
            generationConfig: { modalities: {} },
          },
          {
            id: 'invalid-null-modalities',
            baseUrl: 'https://example.invalid/v1',
            envKey: 'OPENAI_API_KEY',
            generationConfig: { modalities: null },
          },
          {
            id: 'invalid-string-image',
            baseUrl: 'https://example.invalid/v1',
            envKey: 'OPENAI_API_KEY',
            generationConfig: { modalities: { image: 'true' } },
          },
          {
            id: 'non-boolean-cap-falls-through',
            baseUrl: 'https://example.invalid/v1',
            envKey: 'OPENAI_API_KEY',
            capabilities: { vision: 'yes' },
            generationConfig: { modalities: { image: true } },
          },
          {
            id: 'vision-explicit-wins',
            baseUrl: 'https://example.invalid/v1',
            envKey: 'OPENAI_API_KEY',
            capabilities: { vision: false, tools: true },
            generationConfig: { modalities: { image: true } },
          },
        ],
      },
    };
    const adapted = JSON.parse(
      adaptLegacySettingsText(JSON.stringify(raw), {
        scope: 'user',
        env: { OPENAI_API_KEY: 'sk-test' },
      })!,
    );
    expect(adapted.providers.openai.models).toEqual([
      {
        model: 'vision-from-modalities',
        capabilities: { vision: true },
      },
      {
        model: 'vision-disabled-by-modalities',
        capabilities: { vision: false },
      },
      {
        model: 'text-only-empty-modalities',
        capabilities: { vision: false },
      },
      {
        model: 'invalid-null-modalities',
      },
      {
        model: 'invalid-string-image',
      },
      {
        model: 'non-boolean-cap-falls-through',
        capabilities: { vision: true },
      },
      {
        model: 'vision-explicit-wins',
        capabilities: { vision: false, tools: true },
      },
    ]);
  });

  it('maps top-level model.generationConfig.modalities for security.auth-only configs', () => {
    const raw = {
      security: {
        auth: {
          selectedType: 'openai',
          baseUrl: 'https://example.invalid/v1',
          apiKey: 'sk-test',
        },
      },
      model: {
        name: 'gpt-4o',
        generationConfig: { modalities: { image: true } },
      },
    };
    const adapted = JSON.parse(
      adaptLegacySettingsText(JSON.stringify(raw), { scope: 'user' })!,
    );
    expect(adapted.providers.openai.models).toEqual([
      { model: 'gpt-4o', capabilities: { vision: true } },
    ]);
  });

  it('drops pre-capabilities repeated provider copies while preserving explicit capability overrides', () => {
    const legacyCopyRoot: Record<string, unknown> = {
      modelProviders: {
        openai: [
          {
            id: 'gpt-4o',
            baseUrl: 'https://example.invalid/v1',
            envKey: 'OPENAI_API_KEY',
            generationConfig: { modalities: { image: true } },
          },
        ],
      },
      providers: {
        openai: {
          protocol: 'openai',
          baseUrl: 'https://example.invalid/v1',
          apiKey: '${OPENAI_API_KEY}',
          model: 'gpt-4o',
          models: [{ model: 'gpt-4o' }],
        },
      },
    };
    expect(dropRepeatedSettings(legacyCopyRoot)).toBe(true);
    expect(legacyCopyRoot['providers']).toBeUndefined();
    const adapted = JSON.parse(
      adaptLegacySettingsText(JSON.stringify(legacyCopyRoot), {
        scope: 'user',
        env: { OPENAI_API_KEY: 'sk-test' },
      })!,
    );
    expect(adapted.providers.openai.models).toEqual([
      { model: 'gpt-4o', capabilities: { vision: true } },
    ]);

    const userOverrideRoot: Record<string, unknown> = {
      modelProviders: {
        openai: [
          {
            id: 'gpt-4o',
            baseUrl: 'https://example.invalid/v1',
            envKey: 'OPENAI_API_KEY',
            generationConfig: { modalities: { image: true } },
          },
        ],
      },
      providers: {
        openai: {
          protocol: 'openai',
          baseUrl: 'https://example.invalid/v1',
          apiKey: '${OPENAI_API_KEY}',
          model: 'gpt-4o',
          models: [{ model: 'gpt-4o', capabilities: { vision: false } }],
        },
      },
    };
    expect(dropRepeatedSettings(userOverrideRoot)).toBe(false);
    expect(userOverrideRoot['providers']).toBeDefined();
  });
});
