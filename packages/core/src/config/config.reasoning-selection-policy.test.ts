/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  AuthType,
  type ContentGeneratorConfig,
} from '../core/contentGenerator.js';
import { getModelPreferenceKey } from '../models/model-preferences.js';
import type { ResolvedModelConfig } from '../models/types.js';
import { requestLocalReasoning } from '../core/reasoning-effort-request.js';
import { Config } from './config.js';

const ENDPOINT = 'https://example.test/v1';
const OTHER_ENDPOINT = 'https://elsewhere.test/v1';

const key = (model: string, baseUrl = ENDPOINT): string =>
  getModelPreferenceKey(AuthType.USE_OPENAI, model, baseUrl);

function configFor(): Config {
  return new Config({
    sessionId: 'reasoning-selection-test',
    targetDir: process.cwd(),
    cwd: process.cwd(),
    debugMode: false,
  });
}

const route = (
  overrides: Partial<ContentGeneratorConfig> = {},
): ContentGeneratorConfig => ({
  authType: AuthType.USE_OPENAI,
  model: 'wire-main',
  baseUrl: ENDPOINT,
  ...overrides,
});

describe('invocation reasoning policy', () => {
  it.each([
    [key('configured'), true],
    [key('wire-main'), true],
    [key('attempt'), true],
    [key('wire-alt'), true],
    [key('wire-alt', OTHER_ENDPOINT), false],
    [getModelPreferenceKey(AuthType.USE_GEMINI, 'wire-main', ENDPOINT), false],
  ])(
    'checks the configured, attempt and redirected model keys (%s)',
    (pin, expected) => {
      const config = configFor();
      vi.spyOn(config, 'getModelPreferenceKey').mockReturnValue(
        key('configured'),
      );
      config.setReasoningSelection('low', (candidate) => candidate === pin);
      expect(
        config.isReasoningSelectionPinned(
          route({ extra_body: { model: 'wire-alt' } }),
          'attempt',
        ),
      ).toBe(expected);
    },
  );

  function savedOff() {
    const config = configFor();
    Object.assign(config, {
      contentGeneratorConfig: route({ reasoning: false }),
      contentGeneratorConfigSources: {
        reasoning: { kind: 'settings', settingsPath: 'model.preferences' },
      },
      modelPreferenceDefaults: {
        key: key('wire-main'),
        reasoning: { budget_tokens: 2048 },
      },
    });
    return config;
  }

  it.each([
    route({ model: 'fallback' }),
    route({ baseUrl: OTHER_ENDPOINT }),
    route({ authType: AuthType.USE_GEMINI }),
  ])(
    'does not apply the primary preference to $model on $authType at $baseUrl',
    (generation) => {
      expect(() =>
        requestLocalReasoning(
          savedOff(),
          { ...generation, reasoning: false },
          'low',
          generation.model,
        ),
      ).toThrow(/cannot lift/);
    },
  );

  it.each([false, { budget_tokens: 2048 }] as const)(
    'uses only the destination budget on redirect from %j',
    (reasoning) => {
      const config = savedOff();
      vi.spyOn(config, 'getResolvedModelConfig').mockReturnValue({
        generationConfig: { reasoning: { budget_tokens: 512 } },
      } as ResolvedModelConfig);
      expect(
        requestLocalReasoning(
          config,
          route({ reasoning, extra_body: { model: 'wire-alt' } }),
          'low',
          'wire-alt',
        ),
      ).toEqual({ effort: 'low', budget_tokens: 512 });
    },
  );
});
