/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  findRecordedModel,
  resolveProviderEnvApiKeysInMemory,
  viewProviders,
} from './legacy-providers.js';
import { createModelLookup } from './legacy-settings-keys.js';

describe('findRecordedModel', () => {
  const settings = {
    modelProviders: {
      openai: [
        { id: 'shared', baseUrl: 'http://a/v1', envKey: 'A_KEY' },
        { id: 'implicit', baseUrl: 'http://a/v1', envKey: 'A_KEY' },
        { id: 'vendor/only-a', baseUrl: 'http://a/v1', envKey: 'A_KEY' },
        { id: 'gpt-4o', baseUrl: 'http://a/v1', envKey: 'A_KEY' },
        { id: 'shared', baseUrl: 'http://b/v1', envKey: 'B_KEY' },
        { id: 'openai/gpt-4o', baseUrl: 'http://b/v1', envKey: 'B_KEY' },
        { id: 'implicit', envKey: 'DEFAULT_KEY' },
      ],
      anthropic: [{ id: 'claude', baseUrl: 'http://c', envKey: 'C_KEY' }],
    },
  };
  const lookup = createModelLookup({
    ...settings,
    providers: viewProviders(settings),
  });

  afterEach(() => vi.unstubAllEnvs());

  it.each([
    [
      'the recorded endpoint',
      { modelId: 'shared', authType: 'openai', baseUrl: 'http://b/v1' },
      'openai-2/shared',
    ],
    [
      'an endpoint that is gone',
      { modelId: 'shared', authType: 'openai', baseUrl: 'http://old/v1' },
      'openai/shared',
    ],
    [
      'the implicit endpoint even when a same-id explicit endpoint is first',
      { modelId: 'implicit', authType: 'openai' },
      'openai-3/implicit',
    ],
    [
      'a model id with a slash',
      { modelId: 'vendor/only-a', authType: 'openai' },
      'openai/vendor/only-a',
    ],
    [
      'a slash in a reply model id that also looks like a provider/model pair',
      { modelId: 'openai/gpt-4o' },
      'openai-2/openai/gpt-4o',
    ],
    [
      'a model picked at runtime',
      { modelId: '$runtime|openai|shared', authType: 'openai' },
      'openai/shared',
    ],
    ['only the model of a reply', { modelId: 'claude' }, 'anthropic/claude'],
    ['a model several providers have', { modelId: 'shared' }, undefined],
    [
      'a model of another type',
      { modelId: 'claude', authType: 'openai' },
      undefined,
    ],
  ])('resolves %s', (_name, recorded, expected) => {
    expect(findRecordedModel(lookup, recorded)).toBe(expected);
  });

  it('keeps the registry entry when two entries share the same address', () => {
    const baseUrl = 'http://shared/v1';
    const sharedSettings = {
      modelProviders: {
        custom: [{ id: 'shared', baseUrl, envKey: 'CUSTOM_PROVIDER_KEY' }],
        openai: [{ id: 'shared', envKey: 'DEFAULT_PROVIDER_KEY' }],
      },
      providerProtocol: { custom: 'openai' },
      security: { auth: { selectedType: 'openai', baseUrl } },
      env: {
        CUSTOM_PROVIDER_KEY: 'other-test-key',
        DEFAULT_PROVIDER_KEY: 'default-test-key',
      },
    };
    const settings = {
      ...sharedSettings,
      providers: viewProviders(sharedSettings),
    };
    resolveProviderEnvApiKeysInMemory(settings, {});
    const lookup = createModelLookup(settings);
    const model = { modelId: 'shared', authType: 'openai' };

    expect(findRecordedModel(lookup, model)).toBe('openai/shared');
    expect(findRecordedModel(lookup, { ...model, baseUrl })).toBe(
      'custom/shared',
    );
  });

  it('keeps the credentials of the exact recorded address', () => {
    const baseUrl = 'http://shared/v1';
    const settings = {
      modelProviders: {
        openai: [
          { id: 'shared', baseUrl: `${baseUrl}/`, envKey: 'SLASH_KEY' },
          { id: 'shared', baseUrl, envKey: 'EXACT_KEY' },
        ],
      },
    };
    const lookup = createModelLookup({
      ...settings,
      providers: viewProviders(settings),
    });

    expect(
      findRecordedModel(lookup, {
        modelId: 'shared',
        authType: 'openai',
        baseUrl,
      }),
    ).toBe('openai-2/shared');
  });

  it('keeps the startup model when it is a loadable match', () => {
    const withDefault = { ...lookup, configuredModel: 'openai/shared' };
    const recorded = { modelId: 'shared', inferredProtocol: 'openai' };

    vi.stubEnv('QWEN_MODEL', 'openai-2/shared');
    expect(findRecordedModel(withDefault, recorded)).toBe('');
    expect(
      findRecordedModel(
        { ...withDefault, availableModelKeys: new Set(['openai/shared']) },
        recorded,
      ),
    ).toBe('openai/shared');

    vi.stubEnv('QWEN_MODEL', 'anthropic/claude');
    expect(findRecordedModel(withDefault, recorded)).toBe('openai/shared');
  });

  it.each(['http://shared/v1/', 'http://gateway/v1'])(
    'uses a registered provider at %s when the recorded address is unavailable',
    (gatewayUrl) => {
      const baseUrl = 'http://shared/v1';
      const lookup = createModelLookup({
        providers: {
          unavailable: { baseUrl, model: 'shared' },
          gateway: { baseUrl: gatewayUrl, model: 'shared' },
        },
      });

      expect(
        findRecordedModel(
          { ...lookup, availableModelKeys: new Set(['gateway/shared']) },
          { modelId: 'shared', authType: 'openai', baseUrl },
        ),
      ).toBe('gateway/shared');
    },
  );

  it('matches the account provider at the recorded address when custom providers have the same model', () => {
    const baseUrl = 'https://api.qwen.ai/compatible-mode/v1';
    const lookup = createModelLookup({
      providers: {
        'qwen-subscription': {
          baseUrl,
          protocol: 'openai',
          models: [{ model: 'shared' }],
        },
        openai: { baseUrl: 'http://other/v1', model: 'shared' },
      },
    });

    expect(
      findRecordedModel(
        { ...lookup, availableModelKeys: new Set(['openai/shared']) },
        { modelId: 'shared', authType: 'openai', baseUrl },
      ),
    ).toBe('qwen-subscription/shared');
  });
});
