/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { Settings } from '@qwen-code/settings/config/settings.js';
import { diagnoseFastModelSetting } from './fast-model-diagnostic.js';

function makeSettings(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    security: { auth: { selectedType: 'openai' } },
    model: { name: 'main-model' },
    modelProviders: {
      openai: [
        { id: 'main-model', name: 'Main model' },
        {
          id: 'fast-model',
          name: 'Fast model',
          baseUrl: 'https://fast.example/v1',
          envKey: 'FAST_API_KEY',
        },
        { id: 'voice-only', name: 'Voice only', voiceOnly: true },
      ],
    },
    ...overrides,
  } as unknown as Settings;
}

describe('diagnoseFastModelSetting', () => {
  it('reports unset for absent or blank fastModel values', () => {
    const settings = makeSettings();
    expect(
      diagnoseFastModelSetting({
        fastModel: undefined,
        settings,
        environment: {},
      }),
    ).toEqual({ state: 'unset' });
    expect(
      diagnoseFastModelSetting({
        fastModel: '  ',
        settings,
        environment: {},
      }),
    ).toEqual({ state: 'unset' });
  });

  it('reports malformed_selector for invalid values and self-reference', () => {
    const settings = makeSettings();
    expect(
      diagnoseFastModelSetting({
        fastModel: 42,
        settings,
        environment: {},
      }),
    ).toEqual({ state: 'invalid', issue: 'malformed_selector' });
    expect(
      diagnoseFastModelSetting({
        fastModel: 'openai:',
        settings,
        environment: {},
      }),
    ).toEqual({
      state: 'invalid',
      issue: 'malformed_selector',
    });
    expect(
      diagnoseFastModelSetting({
        fastModel: 'fast',
        settings,
        environment: {},
      }),
    ).toEqual({
      state: 'invalid',
      issue: 'malformed_selector',
    });
  });

  it('reports ok for a configured model with credentials', () => {
    expect(
      diagnoseFastModelSetting({
        fastModel: 'openai:fast-model',
        settings: makeSettings(),
        environment: { FAST_API_KEY: 'secret' },
      }),
    ).toEqual({ state: 'ok', model: 'openai:fast-model' });
  });

  it('reports model_not_found without echoing an unmatched selector', () => {
    expect(
      diagnoseFastModelSetting({
        fastModel: 'openai:missing',
        settings: makeSettings(),
        environment: { FAST_API_KEY: 'secret' },
      }),
    ).toEqual({
      state: 'invalid',
      issue: 'model_not_found',
    });
  });

  it('reports unsupported_role for voice/image/vision-only models', () => {
    expect(
      diagnoseFastModelSetting({
        fastModel: 'openai:voice-only',
        settings: makeSettings(),
        environment: { FAST_API_KEY: 'secret' },
      }),
    ).toEqual({
      state: 'invalid',
      issue: 'unsupported_role',
      model: 'openai:voice-only',
    });
  });

  it('falls back to the default same-id resolution for a stale pinned endpoint without leaking endpoint data', () => {
    const result = diagnoseFastModelSetting({
      fastModel:
        'openai:fast-model\0https://user:secret@stale.example/v1?token=abc',
      settings: makeSettings(),
      environment: { FAST_API_KEY: 'secret' },
    });
    expect(result).toEqual({ state: 'ok', model: 'openai:fast-model' });
    expect(JSON.stringify(result)).not.toContain('secret');
    expect(JSON.stringify(result)).not.toContain('stale.example');
  });

  it('omits URL-shaped and bare-secret malformed selectors from the diagnostic display', () => {
    const url = diagnoseFastModelSetting({
      fastModel: 'https://user:sk-url-secret@stale.example/v1?token=tok999',
      settings: makeSettings(),
      environment: { FAST_API_KEY: 'secret' },
    });
    expect(url).toEqual({
      state: 'invalid',
      issue: 'model_not_found',
    });
    expect(JSON.stringify(url)).not.toContain('sk-url-secret');
    expect(JSON.stringify(url)).not.toContain('stale.example');
    expect(JSON.stringify(url)).not.toContain('tok999');

    const bareSecret = diagnoseFastModelSetting({
      fastModel: 'sk-proj-bare-secret-token',
      settings: makeSettings(),
      environment: { FAST_API_KEY: 'secret' },
    });
    expect(bareSecret).toEqual({
      state: 'invalid',
      issue: 'model_not_found',
    });
    expect(JSON.stringify(bareSecret)).not.toContain('sk-proj-bare-secret');
  });

  it('omits an auth-qualified credential-shaped selector from the diagnostic display', () => {
    const result = diagnoseFastModelSetting({
      fastModel: 'openai:sk-proj-bare-secret-token',
      settings: makeSettings(),
      environment: { FAST_API_KEY: 'secret' },
    });
    expect(result).toEqual({ state: 'invalid', issue: 'model_not_found' });
    expect(JSON.stringify(result)).not.toContain('sk-proj-bare-secret');
  });

  it('omits matched catalog ids whose shape could carry credentials', () => {
    const unsafeIds = [
      'https://host/model',
      'model@v2',
      'model\u0001id',
      'x'.repeat(201),
    ];
    const settings = makeSettings({
      modelProviders: {
        openai: unsafeIds.map((id) => ({ id, name: id })),
      },
    });
    for (const id of unsafeIds) {
      expect(
        diagnoseFastModelSetting({
          fastModel: `openai:${id}`,
          settings,
          environment: {},
        }),
      ).toEqual({ state: 'ok' });
    }
  });

  it('accepts a pinned endpoint that matches the configured baseUrl', () => {
    expect(
      diagnoseFastModelSetting({
        fastModel: 'openai:fast-model\0https://fast.example/v1',
        settings: makeSettings(),
        environment: { FAST_API_KEY: 'secret' },
      }),
    ).toEqual({ state: 'ok', model: 'openai:fast-model' });
  });

  it('treats an empty endpoint suffix like an unpinned selector', () => {
    expect(
      diagnoseFastModelSetting({
        fastModel: 'openai:fast-model\0',
        settings: makeSettings(),
        environment: { FAST_API_KEY: 'secret' },
      }),
    ).toEqual({ state: 'ok', model: 'openai:fast-model' });
  });

  it('reports missing_credential when the envKey is absent from the environment snapshot', () => {
    expect(
      diagnoseFastModelSetting({
        fastModel: 'openai:fast-model',
        settings: makeSettings(),
        environment: { OTHER_KEY: 'value' },
      }),
    ).toEqual({
      state: 'invalid',
      issue: 'missing_credential',
      model: 'openai:fast-model',
    });
  });

  it('skips missing_credential when the environment snapshot is empty', () => {
    expect(
      diagnoseFastModelSetting({
        fastModel: 'openai:fast-model',
        settings: makeSettings(),
        environment: {},
      }),
    ).toEqual({ state: 'ok', model: 'openai:fast-model' });
  });

  it('accepts a fast model that inherits the main model credential from settings', () => {
    const settings = {
      security: {
        auth: { selectedType: 'openai', apiKey: 'settings-api-key' },
      },
      model: { name: 'main-model' },
      modelProviders: {
        openai: [
          {
            id: 'main-model',
            name: 'Main model',
            envKey: 'MAIN_API_KEY',
          },
          {
            id: 'fast-model',
            name: 'Fast model',
            envKey: 'FAST_API_KEY',
          },
        ],
      },
    } as unknown as Settings;
    expect(
      diagnoseFastModelSetting({
        fastModel: 'openai:fast-model',
        settings,
        environment: { OTHER_KEY: 'value' },
      }),
    ).toEqual({ state: 'ok', model: 'openai:fast-model' });
  });

  it('accepts a fast model that inherits the main model environment credential with a different envKey', () => {
    const settings = {
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'main-model' },
      modelProviders: {
        openai: [
          {
            id: 'main-model',
            name: 'Main model',
            envKey: 'MAIN_API_KEY',
          },
          {
            id: 'fast-model',
            name: 'Fast model',
            envKey: 'FAST_API_KEY',
          },
        ],
      },
    } as unknown as Settings;
    expect(
      diagnoseFastModelSetting({
        fastModel: 'openai:fast-model',
        settings,
        environment: {
          MAIN_API_KEY: 'main-env-key',
          OTHER_KEY: 'value',
        },
      }),
    ).toEqual({ state: 'ok', model: 'openai:fast-model' });
  });

  it('accepts a fast model when the main model resolves through the auth-type environment fallback', () => {
    const settings = {
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'main-model' },
      modelProviders: {
        openai: [
          {
            id: 'main-model',
            name: 'Main model',
            envKey: 'MAIN_API_KEY',
          },
          {
            id: 'fast-model',
            name: 'Fast model',
            envKey: 'FAST_API_KEY',
          },
        ],
      },
    } as unknown as Settings;
    expect(
      diagnoseFastModelSetting({
        fastModel: 'openai:fast-model',
        settings,
        environment: { OPENAI_API_KEY: 'auth-type-env-key' },
      }),
    ).toEqual({ state: 'ok', model: 'openai:fast-model' });
  });

  it('still reports missing_credential for a cross-auth-type fast model without its own key', () => {
    const settings = {
      security: {
        auth: { selectedType: 'openai', apiKey: 'settings-api-key' },
      },
      model: { name: 'main-model' },
      modelProviders: {
        openai: [{ id: 'main-model', name: 'Main model' }],
        anthropic: [
          {
            id: 'fast-model',
            name: 'Fast model',
            envKey: 'FAST_API_KEY',
          },
        ],
      },
    } as unknown as Settings;
    expect(
      diagnoseFastModelSetting({
        fastModel: 'anthropic:fast-model',
        settings,
        environment: { OTHER_KEY: 'value' },
      }),
    ).toEqual({
      state: 'invalid',
      issue: 'missing_credential',
      model: 'anthropic:fast-model',
    });
  });

  it('reports no_active_auth for a bare selector without an active auth type', () => {
    expect(
      diagnoseFastModelSetting({
        fastModel: 'fast-model',
        settings: makeSettings({ security: {} }),
        environment: {},
      }),
    ).toEqual({
      state: 'invalid',
      issue: 'no_active_auth',
    });
  });
});
