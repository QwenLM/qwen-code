/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { AuthType } from '@qwen-code/qwen-code-core/core/contentGenerator.js';
import type { Settings } from '@qwen-code/settings/config/settings.js';
import { resolveCliGenerationConfig } from './modelConfigUtils.js';

describe('resolveCliGenerationConfig cross-protocol CLI -m resolution', () => {
  const multiProviderSettings = (): Settings =>
    ({
      security: {
        auth: {
          selectedType: AuthType.USE_GEMINI,
          baseUrl: 'https://idealab.example/api/anthropic',
          apiKey: 'stale-legacy-key',
        },
      },
      model: {
        name: 'gemini-4-neon-xhigh',
        baseUrl: 'http://47.77.219.17:8317',
      },
      modelProviders: {
        [AuthType.USE_GEMINI]: [
          {
            id: 'gemini-4-neon-xhigh',
            baseUrl: 'http://47.77.219.17:8317',
            envKey: 'GEMINI_KEY',
          },
        ],
        [AuthType.USE_OPENAI]: [
          {
            id: 'qwen4-35b-a3b',
            baseUrl: 'https://dashscope.example/compatible-mode/v1',
            envKey: 'DASH_KEY',
          },
          {
            id: 'gpt-6.2-sol',
            wireApi: 'responses',
            baseUrl: 'http://43.98.173.218:8317/v1',
            envKey: 'CLIPROXY_KEY',
          },
          {
            id: 'shared-cross-model',
            baseUrl: 'https://openai.example/v1',
            envKey: 'OPENAI_KEY',
          },
        ],
        [AuthType.USE_ANTHROPIC]: [
          {
            id: 'shared-cross-model',
            baseUrl: 'https://anthropic.example',
            envKey: 'ANTHROPIC_KEY',
          },
        ],
      },
    }) as unknown as Settings;

  it('resolves bare -m <model> across modelProviders when unique and avoids stale security.auth.baseUrl', () => {
    const result = resolveCliGenerationConfig({
      argv: { model: 'qwen4-35b-a3b' },
      settings: multiProviderSettings(),
      selectedAuthType: AuthType.USE_GEMINI,
      env: { DASH_KEY: 'dash-secret' },
    });

    expect(result.authType).toBe(AuthType.USE_OPENAI);
    expect(result.model).toBe('qwen4-35b-a3b');
    expect(result.baseUrl).toBe('https://dashscope.example/compatible-mode/v1');
    expect(result.apiKey).toBe('dash-secret');
  });

  it('resolves a cross-protocol responses model under modelProviders.openai to USE_OPENAI_RESPONSES', () => {
    const result = resolveCliGenerationConfig({
      argv: { model: 'gpt-6.2-sol' },
      settings: multiProviderSettings(),
      selectedAuthType: AuthType.USE_GEMINI,
      env: { CLIPROXY_KEY: 'cliproxy-secret' },
    });

    expect(result.authType).toBe(AuthType.USE_OPENAI_RESPONSES);
    expect(result.model).toBe('gpt-6.2-sol');
    expect(result.baseUrl).toBe('http://43.98.173.218:8317/v1');
    expect(result.apiKey).toBe('cliproxy-secret');
  });

  it.each([undefined, AuthType.USE_OPENAI])(
    'strips valid authType: prefix from -m openai:qwen4-35b-a3b (argv.authType=%s)',
    (cliAuthType) => {
      const result = resolveCliGenerationConfig({
        argv: { model: 'openai:qwen4-35b-a3b', authType: cliAuthType },
        settings: multiProviderSettings(),
        selectedAuthType: cliAuthType ?? AuthType.USE_GEMINI,
        env: { DASH_KEY: 'dash-secret' },
      });

      expect(result.authType).toBe(AuthType.USE_OPENAI);
      expect(result.model).toBe('qwen4-35b-a3b');
      expect(result.baseUrl).toBe(
        'https://dashscope.example/compatible-mode/v1',
      );
      expect(result.apiKey).toBe('dash-secret');
    },
  );

  it('does not strip non-authType colons such as Ollama tags', () => {
    const result = resolveCliGenerationConfig({
      argv: { model: 'qwen3:8b' },
      settings: {
        security: { auth: { selectedType: AuthType.USE_OPENAI } },
        modelProviders: {
          [AuthType.USE_OPENAI]: [
            {
              id: 'qwen3:8b',
              baseUrl: 'http://127.0.0.1:11434/v1',
            },
          ],
        },
      } as unknown as Settings,
      selectedAuthType: AuthType.USE_OPENAI,
      env: {},
    });

    expect(result.authType).toBe(AuthType.USE_OPENAI);
    expect(result.model).toBe('qwen3:8b');
    expect(result.baseUrl).toBe('http://127.0.0.1:11434/v1');
  });

  it('does not guess when a bare -m model matches multiple other protocols', () => {
    const result = resolveCliGenerationConfig({
      argv: { model: 'shared-cross-model' },
      settings: multiProviderSettings(),
      selectedAuthType: AuthType.USE_GEMINI,
      env: {},
    });

    expect(result.authType).toBe(AuthType.USE_GEMINI);
    expect(result.model).toBe('shared-cross-model');
  });

  it('does not inherit stale security.auth.baseUrl or apiKey when resolved authType differs from settings.security.auth.selectedType', () => {
    const result = resolveCliGenerationConfig({
      argv: {
        model: 'unregistered-openai-model',
        authType: AuthType.USE_OPENAI,
      },
      settings: multiProviderSettings(),
      selectedAuthType: AuthType.USE_OPENAI,
      env: {},
    });

    expect(result.authType).toBe(AuthType.USE_OPENAI);
    expect(result.model).toBe('unregistered-openai-model');
    expect(result.baseUrl).not.toBe('https://idealab.example/api/anthropic');
    expect(result.apiKey).not.toBe('stale-legacy-key');
  });
});
