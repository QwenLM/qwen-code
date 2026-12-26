/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { Config, ContentGeneratorConfig } from '@qwen-code/qwen-code-core';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { resolveReasoningForModel } from '@qwen-code/qwen-code-core/core/reasoning-overrides.js';
import {
  buildModelReasoningRoutePreview,
  getDeclaredEffortState,
  getReasoningForDisplay,
} from './model-configuration.js';

const capability = {
  thinking: true,
  efforts: ['low', 'high'],
  defaultEffort: 'high',
  disableField: 'enable_thinking',
} as const;
const generation = {
  model: 'qwen3-27b',
  authType: AuthType.USE_OPENAI,
  baseUrl: 'https://one.example/v1',
  extra_body: { reasoning: { effort: 'low', summary: 'detailed' } },
} satisfies ContentGeneratorConfig;
const config = {
  getResolvedModelConfig: (_auth: AuthType, _id: string, url: string) =>
    url === generation.baseUrl
      ? { capabilities: { reasoning: capability } }
      : undefined,
} as unknown as Config;

describe('declared reasoning effort display', () => {
  it('matches the nested override only on the endpoint with the declaration', () => {
    const resolved = resolveReasoningForModel(config, generation);
    expect(getReasoningForDisplay(config, generation)).toEqual({
      effort: 'low',
    });
    expect(
      buildModelReasoningRoutePreview(
        generation,
        resolved,
        undefined,
        true,
      )?.[0].currentValue,
    ).toBe('low');
    const other = { ...generation, baseUrl: 'https://two.example/v1' };
    expect(getReasoningForDisplay(config, other)).toBeUndefined();
    expect(
      buildModelReasoningRoutePreview(
        other,
        resolveReasoningForModel(config, other),
        undefined,
        true,
      ),
    ).toBeUndefined();
  });

  it('shows an explicit nested disable only on routes that allow it', () => {
    const disabled = {
      ...generation,
      extra_body: { reasoning: { enabled: false } },
    };
    expect(getReasoningForDisplay(config, disabled)).toBe(false);
    expect(
      buildModelReasoningRoutePreview(
        disabled,
        capability,
        undefined,
        true,
      )?.[0].currentValue,
    ).toBe('none');
    expect(
      getDeclaredEffortState(
        { ...disabled, thinkingMandatory: true },
        capability,
      ),
    ).toBeUndefined();
    expect(
      getDeclaredEffortState(disabled, { ...capability, canDisable: false }),
    ).toBeUndefined();
  });

  it('offers only the fixed tier and exposes default to restore it after disabling', () => {
    const on = buildModelReasoningRoutePreview(
      generation,
      capability,
      undefined,
    )?.[0];
    expect(on?.currentValue).toBe('low');
    expect(on?.options).toMatchObject([{ value: 'none' }, { value: 'low' }]);
    expect(on?._meta?.['qwenCode/reasoning']).toEqual({
      enableValue: 'default',
    });
    const off = buildModelReasoningRoutePreview(
      generation,
      capability,
      'none',
    )?.[0];
    expect(off?.currentValue).toBe('none');
    expect(off?.options).toMatchObject([
      { value: 'none' },
      { value: 'default' },
    ]);
    expect(off?._meta?.['qwenCode/reasoning']).toEqual({ toggleOnly: true });
  });

  it('uses a supported saved tier over a replaceable flat field without mutating the provider', () => {
    const flat = { ...generation, extra_body: { reasoning_effort: 'low' } };
    const preview = buildModelReasoningRoutePreview(
      flat,
      capability,
      'high',
    )?.[0];
    expect(preview?.currentValue).toBe('high');
    expect(preview?.options).toMatchObject([
      { value: 'none' },
      { value: 'low' },
      { value: 'high' },
    ]);
    expect(flat.extra_body).toEqual({ reasoning_effort: 'low' });
  });

  it('does not offer restore when the configured default itself is off', () => {
    const option = buildModelReasoningRoutePreview(
      { ...generation, reasoning: false },
      capability,
      undefined,
    )?.[0];
    expect(option?.currentValue).toBe('none');
    expect(option?.options).toMatchObject([{ value: 'none' }]);
    expect(option?._meta?.['qwenCode/reasoning']).toMatchObject({
      canEnable: false,
    });
  });

  it('does not advertise tiers suppressed by a raw sampling object', () => {
    const option = buildModelReasoningRoutePreview(
      {
        ...generation,
        extra_body: undefined,
        samplingParams: { reasoning: { summary: 'detailed' } },
      },
      capability,
      undefined,
    )?.[0];
    expect(option?.currentValue).toBe('default');
    expect(option?.options).toMatchObject([
      { value: 'none' },
      { value: 'default' },
    ]);
  });

  it('keeps a dropped tier out of the preview and default metadata', () => {
    const stale = {
      ...generation,
      extra_body: undefined,
      reasoning: { effort: 'max' as const },
    };
    const option = buildModelReasoningRoutePreview(
      stale,
      capability,
      'max',
    )?.[0];
    expect(option?.currentValue).toBe('default');
    expect(option?.options).toContainEqual(
      expect.objectContaining({ value: 'default' }),
    );
    expect(option?._meta?.['qwenCode/reasoning']).not.toHaveProperty(
      'defaultEffort',
    );
    expect(getReasoningForDisplay(config, stale)).toEqual({
      effort: undefined,
    });
    expect(stale.reasoning.effort).toBe('max');
  });

  it.each([
    { extra_body: { reasoning_effort: 'low' } },
    { extra_body: undefined, samplingParams: { reasoning: { effort: 'low' } } },
    { reasoning: { effort: 'max' as const } },
  ])('reports the remaining raw tier for %j', (override) => {
    const current = { ...generation, ...override };
    expect(getReasoningForDisplay(config, current)).toEqual({ effort: 'low' });
    expect(
      buildModelReasoningRoutePreview(current, capability, 'max')?.[0]
        .currentValue,
    ).toBe('low');
  });

  it('keeps explicit off ahead of a saved tier', () => {
    const disabled = {
      ...generation,
      reasoning: false as const,
      extra_body: undefined,
    };
    expect(
      buildModelReasoningRoutePreview(disabled, capability, 'low')?.[0]
        .currentValue,
    ).toBe('none');
  });

  it('identifies custom fields without advertising the model default', () => {
    expect(
      getDeclaredEffortState(
        { ...generation, reasoning: { effort: 'high' } },
        capability,
      ),
    ).toMatchObject({ fallback: 'custom' });
    const custom = {
      ...generation,
      extra_body: { reasoning: { effort: 'max' } },
    };
    const option = buildModelReasoningRoutePreview(
      custom,
      capability,
      undefined,
    )?.[0];
    expect(option?.currentValue).toBe('default');
    expect(option?.options).toContainEqual(
      expect.objectContaining({ name: 'Custom override' }),
    );
    expect(option?._meta?.['qwenCode/reasoning']).not.toHaveProperty(
      'defaultEffort',
    );
    expect(
      getDeclaredEffortState(
        { ...generation, samplingParams: { reasoning_effort: 'high' } },
        capability,
      ),
    ).toMatchObject({ fallback: 'custom' });
  });

  it.each([
    { baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' },
    { baseUrl: 'https://openrouter.ai/api/v1' },
    { authType: AuthType.USE_ANTHROPIC },
    { model: 'deepseek-v4-pro' },
    { model: 'gpt-5.5' },
  ])('leaves other mappings and selections alone for %j', (override) => {
    expect(
      getDeclaredEffortState({ ...generation, ...override }, capability),
    ).toBeUndefined();
  });
});
