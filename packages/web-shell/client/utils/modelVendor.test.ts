/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { resolveModelVendor } from './modelVendor';

describe('resolveModelVendor', () => {
  it.each([
    ['qwen3.8-max', 'qwen'],
    ['qwen-plus(openai)', 'qwen'],
    ['[IdeaLab] qwen3.8-max', 'qwen'],
    ['DeepSeek/deepseek-v4.1-flash', 'deepseek'],
    ['claude-sonnet-4-5', 'anthropic'],
    ['gpt-5-codex', 'openai'],
    ['OpenAI GPT-5', 'openai'],
    ['o4-mini', 'openai'],
    ['gemini-2.5-pro', 'gemini'],
    ['Google Gemini 2.5 Pro', 'gemini'],
    ['gemma-3-27b', 'gemini'],
    ['glm-4.6', 'zhipu'],
    ['kimi-k2-thinking', 'moonshot'],
    ['MiniMax-M2', 'minimax'],
    ['grok-4-fast', 'xai'],
    ['mistral-large-latest', 'mistral'],
    ['Meta-Llama-3.1-8B-Instruct', 'meta'],
    ['doubao-seed-1.6', 'doubao'],
    ['hunyuan-turbos-latest', 'hunyuan'],
  ])('resolves %s from the model name', (id, vendor) => {
    expect(resolveModelVendor({ id })).toBe(vendor);
  });

  it('prefers the model family over an anthropic-compatible relay', () => {
    expect(
      resolveModelVendor({
        id: 'deepseek-v4.1-flash',
        label: 'DeepSeek/deepseek-v4.1-flash',
        authType: 'anthropic',
        baseUrl: 'https://idealab.alibaba-inc.com/api/anthropic',
      }),
    ).toBe('deepseek');
  });

  it('falls back to the endpoint host, env key, then auth type', () => {
    expect(
      resolveModelVendor({
        id: 'opaque-model',
        baseUrl: 'https://api.deepseek.com/v1',
      }),
    ).toBe('deepseek');
    expect(
      resolveModelVendor({
        id: 'opaque-model',
        authType: 'openai',
        envKey: 'DASHSCOPE_API_KEY',
      }),
    ).toBe('qwen');
    expect(
      resolveModelVendor({ id: 'coder-model', authType: 'qwen-oauth' }),
    ).toBe('qwen');
  });

  it('does not attribute protocol-only auth types or gateways', () => {
    expect(
      resolveModelVendor({
        id: 'my-finetune',
        authType: 'openai',
        baseUrl: 'https://relay.example/v1',
      }),
    ).toBeUndefined();
    expect(
      resolveModelVendor({
        id: 'my-finetune',
        authType: 'anthropic',
        envKey: 'OPENROUTER_API_KEY',
      }),
    ).toBeUndefined();
    expect(
      resolveModelVendor({
        id: 'my-finetune',
        authType: 'anthropic',
        baseUrl: 'https://idealab.alibaba-inc.com/api/anthropic',
      }),
    ).toBeUndefined();
    expect(
      resolveModelVendor({
        id: 'opaque-model',
        authType: 'openai',
        baseUrl: 'https://idealab.alibaba-inc.com/api/openai/v1',
        envKey: 'OPENAI_API_KEY',
      }),
    ).toBeUndefined();
  });

  it('handles missing or invalid endpoints and label-only hints', () => {
    expect(
      resolveModelVendor({ id: 'deployment-7', label: 'Claude Sonnet 4' }),
    ).toBe('anthropic');
    expect(
      resolveModelVendor({ id: 'opaque', envKey: '  deepseek_api_key ' }),
    ).toBe('deepseek');
    expect(resolveModelVendor({ id: 'opaque', authType: 'vertex-ai' })).toBe(
      'gemini',
    );
    expect(
      resolveModelVendor({ id: 'opaque', baseUrl: 'not a url' }),
    ).toBeUndefined();
    expect(
      resolveModelVendor({
        id: 'opaque',
        baseUrl: '   ',
        envKey: 'DEEPSEEK_API_KEY',
      }),
    ).toBe('deepseek');
  });
});
