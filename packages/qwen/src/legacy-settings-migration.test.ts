/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  adaptLegacySettingsText,
  applyLegacySettingsMigration,
} from './legacy-settings-migration.js';

describe('applyLegacySettingsMigration', () => {
  it('migrates modelProviders, providerProtocol, and routing for same-provider models', () => {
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

    expect(applyLegacySettingsMigration(settings, { mode: 'persist' })).toBe(
      true,
    );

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
    expect(applyLegacySettingsMigration(settings, { mode: 'persist' })).toBe(
      false,
    );
  });

  it('skips cross-provider routing when model does not belong to a unique provider', () => {
    const settings: Record<string, unknown> = {
      providers: {
        a: {
          protocol: 'openai',
          baseUrl: 'https://a.example.com/v1',
          apiKey: '${A_KEY}',
          models: [{ model: 'model-a' }],
        },
        b: {
          protocol: 'anthropic',
          baseUrl: 'https://b.example.com',
          apiKey: '${B_KEY}',
          models: [{ model: 'model-b' }],
        },
      },
      fastModel: 'unknown-external-model',
      compactionModel: 'another-external-model',
    };

    expect(applyLegacySettingsMigration(settings, { mode: 'persist' })).toBe(
      false,
    );
    expect(
      (settings['providers'] as Record<string, Record<string, unknown>>)['a']?.[
        'routing'
      ],
    ).toBeUndefined();
  });

  it('migrates legacy security.auth.apiKey/baseUrl when modelProviders is absent', () => {
    const settings: Record<string, unknown> = {
      security: {
        auth: {
          selectedType: 'openai',
          apiKey: 'sk-legacy',
          baseUrl: 'https://custom.example.com/v1',
        },
      },
    };

    expect(applyLegacySettingsMigration(settings, { mode: 'persist' })).toBe(
      true,
    );
    expect(settings['providers']).toEqual({
      openai: {
        protocol: 'openai',
        baseUrl: 'https://custom.example.com/v1',
        apiKey: 'sk-legacy',
      },
    });
  });

  it('migrates approvalMode, moved fields, language separation, agents, and context fields', () => {
    const settings: Record<string, unknown> = {
      tools: { approvalMode: 'auto-edit' },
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
        builtin: { exploreModel: 'qwen-turbo' },
      },
      context: {
        loadFromIncludeDirectories: true,
        fileFiltering: { respectQwenIgnore: false },
      },
    };

    expect(applyLegacySettingsMigration(settings, { mode: 'persist' })).toBe(
      true,
    );

    expect(settings['permissions']).toEqual({ defaultMode: 'acceptEdits' });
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

  it('maps crossSessionMessaging=false to security.crossSessionInbound=refuse when inbound is unset', () => {
    const settings: Record<string, unknown> = {
      agents: { crossSessionMessaging: false },
    };

    expect(applyLegacySettingsMigration(settings, { mode: 'persist' })).toBe(
      true,
    );
    expect(settings['security']).toEqual({ crossSessionInbound: 'refuse' });
  });

  it('never overwrites existing Harness fields', () => {
    const settings: Record<string, unknown> = {
      tools: { approvalMode: 'yolo' },
      permissions: { defaultMode: 'plan' },
      general: {
        outputStyle: 'old',
        outputLanguage: 'English',
        language: 'en',
      },
      outputStyle: 'new',
      language: 'Japanese',
      ui: { language: 'zh-CN' },
    };

    expect(applyLegacySettingsMigration(settings, { mode: 'persist' })).toBe(
      false,
    );
    expect(settings['permissions']).toEqual({ defaultMode: 'plan' });
    expect(settings['outputStyle']).toBe('new');
    expect(settings['language']).toBe('Japanese');
    expect((settings['ui'] as Record<string, unknown>)['language']).toBe(
      'zh-CN',
    );
  });

  it('sanitizes hard-conflict fields only in memory mode, leaving persist mode untouched', () => {
    const persistCopy: Record<string, unknown> = {
      skills: { enabled: ['my-skill'] },
      output: { format: 'stream-json' },
    };
    expect(applyLegacySettingsMigration(persistCopy, { mode: 'persist' })).toBe(
      false,
    );
    expect(persistCopy['skills']).toEqual({ enabled: ['my-skill'] });
    expect(persistCopy['output']).toEqual({ format: 'stream-json' });

    const memoryCopy: Record<string, unknown> = {
      skills: { enabled: ['my-skill'] },
      output: { format: 'stream-json' },
    };
    expect(applyLegacySettingsMigration(memoryCopy, { mode: 'memory' })).toBe(
      true,
    );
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

    expect(applyLegacySettingsMigration(settings, { mode: 'persist' })).toBe(
      true,
    );
    expect(settings['language']).toBeUndefined();
    expect(settings['statusLine']).toBeUndefined();
    expect(
      (settings['providers'] as Record<string, Record<string, unknown>>)[
        'gemini'
      ]?.['authType'],
    ).toBe('google-api-key');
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
    expect(parsed.permissions).toEqual({ defaultMode: 'bypassPermissions' });
    expect(parsed.allowedHttpHookUrls).toEqual(['https://hooks.example.com/*']);
  });

  it('returns invalid JSON untouched so upstream loader reports the original error', () => {
    const broken = '{ not valid json';
    expect(adaptLegacySettingsText(broken)).toBe(broken);
    expect(adaptLegacySettingsText(undefined)).toBeUndefined();
  });
});
