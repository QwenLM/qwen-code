/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import {
  buildAcpModelOptions,
  getCurrentAcpModelId,
  getModelConfigurationPurpose,
  isInlineModelOverrideAllowed,
  channelEndpointDigest,
  parseAcpBaseModelId,
  parseAcpModelOption,
  publicProviderBaseUrl,
  resolveAcpModelOption,
  resolveAcpFastModelSelector,
  sanitizeProviderBaseUrl,
} from './acpModelUtils.js';

describe('acpModelUtils', () => {
  it('keeps subscription models in gateway order without changing routes or input', () => {
    const models = [
      {
        id: 'runtime',
        label: 'Runtime',
        authType: AuthType.USE_OPENAI,
        isRuntimeModel: true,
        runtimeSnapshotId: '$runtime|openai|runtime',
      },
      { id: 'api-first', label: 'API first', authType: AuthType.USE_ANTHROPIC },
      {
        id: 'coder-model',
        label: 'Legacy OAuth',
        authType: AuthType.QWEN_OAUTH,
      },
      {
        id: 'qwen4',
        label: 'Qwen4',
        authType: AuthType.QWEN_SUBSCRIPTION,
      },
      {
        id: 'qwen3.8-flash',
        label: 'Flash',
        authType: AuthType.QWEN_SUBSCRIPTION,
      },
      { id: 'qwen3.8-max', label: 'Max', authType: AuthType.QWEN_SUBSCRIPTION },
      {
        id: 'future-second',
        label: 'Future second',
        authType: AuthType.QWEN_SUBSCRIPTION,
      },
      { id: 'qwen3.8-max', label: 'API Max', authType: AuthType.USE_OPENAI },
    ];
    const original = [...models];
    const options = buildAcpModelOptions(models);
    expect(options.map(({ model }) => model.label)).toEqual([
      'Qwen4',
      'Flash',
      'Max',
      'Future second',
      'Legacy OAuth',
      'Runtime',
      'API first',
      'API Max',
    ]);
    expect(models).toEqual(original);
    expect(
      getCurrentAcpModelId(
        options,
        '$runtime|openai|runtime',
        AuthType.USE_OPENAI,
      ),
    ).toBe('$runtime|openai|runtime(openai)');
    expect(
      resolveAcpModelOption('qwen3.8-max(qwen-subscription)', models),
    ).toMatchObject({
      modelId: 'qwen3.8-max',
      authType: AuthType.QWEN_SUBSCRIPTION,
    });
    expect(resolveAcpModelOption('qwen3.8-max(openai)', models)).toMatchObject({
      modelId: 'qwen3.8-max',
      authType: AuthType.USE_OPENAI,
    });
  });

  it('preserves ordering without an authorized membership catalog', () => {
    const models = [
      { id: 'api', label: 'API', authType: AuthType.USE_OPENAI },
      {
        id: 'qwen3.8-max',
        label: 'Runtime Max',
        authType: AuthType.QWEN_SUBSCRIPTION,
        isRuntimeModel: true,
        runtimeSnapshotId: '$runtime|qwen-subscription|max',
      },
      {
        id: 'coder-model',
        label: 'Legacy OAuth',
        authType: AuthType.QWEN_OAUTH,
      },
    ];
    expect(buildAcpModelOptions(models).map(({ model }) => model)).toEqual(
      models,
    );
  });

  it.each(['qwen3.8-max', 'qwen3.8-flash', 'future-model'])(
    'does not invent missing membership models when only %s is available',
    (id) => {
      const models = [
        { id: 'api', label: 'API', authType: AuthType.USE_OPENAI },
        { id, label: 'Membership', authType: AuthType.QWEN_SUBSCRIPTION },
      ];
      expect(buildAcpModelOptions(models).map(({ model }) => model.id)).toEqual(
        [id, 'api'],
      );
    },
  );

  it('resolves fast-model ACP rows without exposing or losing endpoint identity', () => {
    const privateUrl = 'https://user:secret@two.example/v1?token=value';
    const models = [
      {
        id: 'shared',
        label: 'First',
        authType: AuthType.USE_OPENAI,
        registryBaseUrl: 'https://one.example/v1',
      },
      {
        id: 'shared',
        label: 'Second',
        authType: AuthType.USE_OPENAI,
        registryBaseUrl: privateUrl,
      },
      { id: 'implicit', label: 'Implicit', authType: AuthType.USE_OPENAI },
      { id: 'oauth', label: 'OAuth', authType: AuthType.QWEN_OAUTH },
      {
        id: 'vision',
        label: 'Vision only',
        authType: AuthType.USE_OPENAI,
        visionOnly: true,
      },
      {
        id: 'runtime',
        label: 'Runtime',
        authType: AuthType.USE_OPENAI,
        isRuntimeModel: true,
      },
    ];
    const second = buildAcpModelOptions(models)[1]!.modelId;
    expect(resolveAcpFastModelSelector(second, models)).toBe(
      `openai:shared\0${privateUrl}`,
    );
    expect(resolveAcpFastModelSelector('implicit(openai)', models)).toBe(
      'openai:implicit\0',
    );
    expect(resolveAcpFastModelSelector('oauth(qwen-oauth)', models)).toBe(
      'qwen-oauth:oauth',
    );
    for (const input of [
      'qwen-route:v1:stale',
      'vision(openai)',
      'runtime(openai)',
    ]) {
      expect(resolveAcpFastModelSelector(input, models)).toBeNull();
    }
  });

  it('uses opaque ids only to disambiguate colliding model routes', () => {
    const models = [
      {
        id: 'shared-model',
        label: 'Provider One',
        authType: AuthType.USE_OPENAI,
        baseUrl: 'https://one.example/v1',
        registryBaseUrl: 'https://one.example/v1',
      },
      {
        id: 'shared-model',
        label: 'Provider Two',
        authType: AuthType.USE_OPENAI,
        baseUrl: 'https://user:secret@two.example/v1?token=value',
        registryBaseUrl: 'https://user:secret@two.example/v1?token=value',
      },
      {
        id: 'unique-model',
        label: 'Unique',
        authType: AuthType.USE_OPENAI,
        baseUrl: 'https://three.example/v1',
        registryBaseUrl: 'https://three.example/v1',
      },
    ];

    const options = buildAcpModelOptions(models);
    const [first, second, unique] = options;

    expect(first?.modelId).toMatch(/^qwen-route:v1:/);
    expect(second?.modelId).toMatch(/^qwen-route:v1:/);
    expect(first?.modelId).not.toBe(second?.modelId);
    expect(unique?.modelId).toBe(`unique-model(${AuthType.USE_OPENAI})`);
    expect(options.map((option) => option.modelId).join(' ')).not.toContain(
      'secret',
    );
    expect(resolveAcpModelOption(second!.modelId, models)).toMatchObject({
      modelId: 'shared-model',
      authType: AuthType.USE_OPENAI,
      baseUrl: 'https://user:secret@two.example/v1?token=value',
    });
    expect(
      getCurrentAcpModelId(
        options,
        'shared-model',
        AuthType.USE_OPENAI,
        'https://user:secret@two.example/v1?token=value',
      ),
    ).toBe(second?.modelId);
    expect(
      buildAcpModelOptions([...models].reverse()).find(
        (option) =>
          option.model.baseUrl ===
          'https://user:secret@two.example/v1?token=value',
      )?.modelId,
    ).toBe(second?.modelId);
  });

  it('keeps opaque ids unique when colliding routes have identical metadata', () => {
    const models = [
      {
        id: 'shared-model',
        label: 'shared-model',
        authType: AuthType.USE_OPENAI,
        baseUrl: 'https://one.example/v1',
        registryBaseUrl: 'https://one.example/v1',
      },
      {
        id: 'shared-model',
        label: 'shared-model',
        authType: AuthType.USE_OPENAI,
        baseUrl: 'https://two.example/v1',
        registryBaseUrl: 'https://two.example/v1',
      },
    ];

    const options = buildAcpModelOptions(models);

    expect(new Set(options.map((option) => option.modelId))).toHaveLength(2);
    expect(resolveAcpModelOption(options[0]!.modelId, models)?.baseUrl).toBe(
      'https://one.example/v1',
    );
    expect(resolveAcpModelOption(options[1]!.modelId, models)?.baseUrl).toBe(
      'https://two.example/v1',
    );
    const reversed = buildAcpModelOptions([...models].reverse());
    expect(
      reversed.find(
        (option) => option.model.baseUrl === 'https://one.example/v1',
      )?.modelId,
    ).toBe(options[0]?.modelId);
  });

  it('binds opaque ids to credential-free endpoint identity', () => {
    const makeModels = (suffix: string) => [
      {
        id: 'shared-model',
        label: 'Provider One',
        authType: AuthType.USE_OPENAI,
        baseUrl: `https://one.example/${suffix}`,
        registryBaseUrl: `https://one.example/${suffix}`,
      },
      {
        id: 'shared-model',
        label: 'Provider Two',
        authType: AuthType.USE_OPENAI,
        baseUrl: `https://two.example/${suffix}`,
        registryBaseUrl: `https://two.example/${suffix}`,
      },
    ];

    expect(
      buildAcpModelOptions(makeModels('first')).map((option) => option.modelId),
    ).not.toEqual(
      buildAcpModelOptions(makeModels('changed')).map(
        (option) => option.modelId,
      ),
    );

    const withSecrets = makeModels('first').map((model, index) => ({
      ...model,
      baseUrl: model.baseUrl
        .replace('https://', `https://user:secret-${index}@`)
        .concat(`?token=${index}`),
      registryBaseUrl: model.registryBaseUrl
        .replace('https://', `https://user:secret-${index}@`)
        .concat(`?token=${index}`),
    }));
    expect(
      buildAcpModelOptions(withSecrets).map((option) => option.modelId),
    ).toEqual(
      buildAcpModelOptions(makeModels('first')).map((option) => option.modelId),
    );
  });

  it('rejects colliding routes that differ only by secret URL parts', () => {
    const models = ['one', 'two'].map((token) => ({
      id: 'shared-model',
      label: 'Shared',
      authType: AuthType.USE_OPENAI,
      envKey: 'SHARED_KEY',
      baseUrl: `https://user:${token}@api.example/v1?token=${token}`,
      registryBaseUrl: `https://user:${token}@api.example/v1?token=${token}`,
    }));

    expect(() => buildAcpModelOptions(models)).toThrow(
      'need distinct names, envKey values, or public endpoints',
    );
  });

  it('keeps resolved defaults separate from the registry route key', () => {
    const models = [
      {
        id: 'shared-model',
        label: 'Default Route',
        authType: AuthType.USE_OPENAI,
        baseUrl: 'https://default.example/v1',
      },
      {
        id: 'shared-model',
        label: 'Explicit Route',
        authType: AuthType.USE_OPENAI,
        baseUrl: 'https://default.example/v1',
        registryBaseUrl: 'https://default.example/v1',
      },
    ];
    const options = buildAcpModelOptions(models);

    expect(options[0]?.modelId).not.toBe(options[1]?.modelId);
    expect(
      resolveAcpModelOption(options[0]!.modelId, models),
    ).not.toHaveProperty('baseUrl');
    expect(
      getCurrentAcpModelId(options, 'shared-model', AuthType.USE_OPENAI, null),
    ).toBe(options[0]?.modelId);
    expect(
      getCurrentAcpModelId(
        options,
        'shared-model',
        AuthType.USE_OPENAI,
        'https://default.example/v1',
      ),
    ).toBe(options[1]?.modelId);
    expect(
      getCurrentAcpModelId(
        options,
        'shared-model',
        AuthType.USE_OPENAI,
        'https://outside.example/v1',
      ),
    ).toBe('shared-model');
  });

  it('extracts base model id when string ends with parentheses', () => {
    expect(parseAcpBaseModelId(`qwen3(${AuthType.USE_OPENAI})`)).toBe('qwen3');
  });

  it('does not strip when parentheses are not a trailing suffix', () => {
    expect(parseAcpBaseModelId('qwen3(x) y')).toBe('qwen3(x) y');
  });

  it('parses modelId and validates authType', () => {
    expect(parseAcpModelOption(` qwen3(${AuthType.USE_OPENAI}) `)).toEqual({
      modelId: 'qwen3',
      authType: AuthType.USE_OPENAI,
    });
  });

  it('returns trimmed input as modelId when authType is invalid', () => {
    expect(parseAcpModelOption('qwen3(not-a-real-auth)')).toEqual({
      modelId: 'qwen3(not-a-real-auth)',
    });
  });

  it.each([
    ['not-a-url', 'not-a-url'],
    ['https://api.example/v1', 'https://api.example/v1'],
    ['https://api.example/v1/@scope', 'https://api.example/v1/@scope'],
    ['https://host:99999/path@domain', 'https://host:99999/path@domain'],
    ['https://user@api.example/v1', 'https://api.example/v1'],
    ['https://user@host:99999', 'https://host:99999'],
    ['https://user:secret@api.example/v1', 'https://api.example/v1'],
    [
      'https://user:secret@api.example/v1/@scope',
      'https://api.example/v1/@scope',
    ],
    ['https://user:p ass@api.example/v1', 'https://api.example/v1'],
    [`https://user:p'ass@api.example/v1`, 'https://api.example/v1'],
    ['https://user:p%2Fx@api.example/v1', 'https://api.example/v1'],
    ['https://user:p/x@api.example/v1', 'https://api.example/v1'],
    ['https://user:p?x@api.example/v1', 'https://api.example/v1'],
    ['https://user:p#x@api.example/v1', 'https://api.example/v1'],
    ['https://user:secret@api.example', 'https://api.example'],
  ])('sanitizes provider base URL credentials for %s', (input, expected) => {
    expect(sanitizeProviderBaseUrl(input)).toBe(expected);
  });

  describe('publicProviderBaseUrl', () => {
    it.each([
      ['a clean endpoint byte-identically', 'https://api.example/v1'],
      ['userinfo stripped', 'https://user:sk-secret@api.example/v1'],
      ['query and hash dropped', 'https://api.example/v1?a=sk-secret#frag'],
    ])('publishes %s without the credential', (_label, input) => {
      expect(publicProviderBaseUrl(input) ?? '').not.toContain('sk-secret');
    });

    it.each([
      ['a plain slash', 'https://gw.example/v1/https://user:sk-secret@o.e/v1'],
      ['a semicolon', 'https://gw.example/v1;https://user:sk-secret@o.e/v1'],
      ['a brace', 'https://gw.example/v1{https://user:sk-secret@o.e/v1'],
    ])('refuses a second authority joined behind %s', (_label, input) => {
      // Clearing username/password/search/hash never touches `pathname`, so
      // all four read empty on these shapes while the credential is still in
      // the string `url.href` returns. A caller that reads a defined result as
      // "provably public" — `shareableAuxSelector`'s identity check at the
      // workspace-scope persist point — would then keep the suffix and write
      // the secret into the committable `.qwen/settings.json`. Enumerating
      // join characters does not converge: the slash case involves no folding
      // at all, and the brace case only differed by percent-encoding luck.
      expect(publicProviderBaseUrl(input)).toBeUndefined();
    });

    it.each(['localhost:11434', 'ftp://user:sk@host/v1', 'not a url'])(
      'refuses the non-http(s) shape %s',
      (input) => {
        expect(publicProviderBaseUrl(input)).toBeUndefined();
      },
    );

    it.each([
      [
        'percent-encoded scheme',
        'https://gw.example/v1/https:%2F%2Fuser:sk-secret@other.example/v1',
      ],
      [
        'double-encoded scheme',
        'https://gw.example/v1/https:%253A%252F%252Fuser:sk-secret@other.example/v1',
      ],
      [
        'quadruple-encoded scheme',
        'https://gw.example/v1/https%2525253A%2525252F%2525252Fuser%2525253Ask-secret%25252540other.example%2525252Fv1',
      ],
      ['backslash authority', 'https://host\\user:sk-secret@other.example/v1'],
    ])('refuses %s smuggling credentials in the path', (_label, input) => {
      expect(publicProviderBaseUrl(input)).toBeUndefined();
    });
  });

  describe('channelEndpointDigest', () => {
    it('binds the full sanitized endpoint without exposing it', () => {
      const digest = channelEndpointDigest(
        'https://user:secret@api.example/v1?tenant=a#fragment',
      );
      expect(digest).toMatch(/^sha256:[a-f0-9]{64}$/);
      expect(digest).not.toContain('secret');
      expect(
        channelEndpointDigest(
          'https://other:password@api.example/v1?tenant=a#fragment',
        ),
      ).toBe(digest);
      expect(channelEndpointDigest('https://api.example/v1?tenant=b')).not.toBe(
        digest,
      );
    });

    it('treats a missing or blank endpoint as absent', () => {
      expect(channelEndpointDigest(undefined)).toBeUndefined();
      expect(channelEndpointDigest('   ')).toBeUndefined();
    });

    it('keeps unpublicizable endpoints opaque and distinct', () => {
      const invalidA = channelEndpointDigest(
        'ftp://user:secret@a.example/v1?token=query',
      );
      const invalidB = channelEndpointDigest(
        'ftp://user:secret@b.example/v1?token=query',
      );
      const nested = channelEndpointDigest(
        'https://gw.example/v1/https://user:secret@other.example/v1',
      );
      expect(invalidA).toMatch(/^sha256:[a-f0-9]{64}$/);
      expect(invalidB).toMatch(/^sha256:[a-f0-9]{64}$/);
      expect(nested).toMatch(/^sha256:[a-f0-9]{64}$/);
      expect(new Set([invalidA, invalidB, nested]).size).toBe(3);
      expect(invalidA).not.toContain('secret');
    });
  });

  describe('isInlineModelOverrideAllowed', () => {
    const makeConfig = (
      contentGeneratorConfig: unknown,
      available: unknown[],
    ): Config =>
      ({
        getContentGeneratorConfig: () => contentGeneratorConfig,
        getAvailableModelsForAuthType: () => available,
      }) as unknown as Config;

    it('allows a model that matches the active provider identity', () => {
      const config = makeConfig(
        {
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://provider-a.example/v1',
          apiKeyEnvKey: 'PROVIDER_A_KEY',
        },
        [
          {
            id: 'shared-id',
            authType: AuthType.USE_OPENAI,
            baseUrl: 'https://provider-a.example/v1',
            envKey: 'PROVIDER_A_KEY',
          },
        ],
      );
      expect(isInlineModelOverrideAllowed(config, 'shared-id')).toBe(true);
    });

    it('allows a model when both sides have no baseUrl/envKey (e.g. qwen-oauth)', () => {
      const config = makeConfig({ authType: AuthType.QWEN_OAUTH }, [
        { id: 'qwen-max', authType: AuthType.QWEN_OAUTH },
      ]);
      expect(isInlineModelOverrideAllowed(config, 'qwen-max')).toBe(true);
    });

    it('rejects a same-id model with a different baseUrl', () => {
      const config = makeConfig(
        {
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://provider-a.example/v1',
          apiKeyEnvKey: 'PROVIDER_A_KEY',
        },
        [
          {
            id: 'shared-id',
            authType: AuthType.USE_OPENAI,
            baseUrl: 'https://provider-b.example/v1',
            envKey: 'PROVIDER_A_KEY',
          },
        ],
      );
      expect(isInlineModelOverrideAllowed(config, 'shared-id')).toBe(false);
    });

    it('rejects a same-id model with a different credential env key', () => {
      const config = makeConfig(
        {
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://provider-a.example/v1',
          apiKeyEnvKey: 'PROVIDER_A_KEY',
        },
        [
          {
            id: 'shared-id',
            authType: AuthType.USE_OPENAI,
            baseUrl: 'https://provider-a.example/v1',
            envKey: 'PROVIDER_B_KEY',
          },
        ],
      );
      expect(isInlineModelOverrideAllowed(config, 'shared-id')).toBe(false);
    });

    it('rejects an unknown model id', () => {
      const config = makeConfig({ authType: AuthType.QWEN_OAUTH }, [
        { id: 'qwen-max', authType: AuthType.QWEN_OAUTH },
      ]);
      expect(isInlineModelOverrideAllowed(config, 'missing')).toBe(false);
    });

    it('does not match selector-only models', () => {
      const config = makeConfig({ authType: AuthType.QWEN_OAUTH }, [
        { id: 'qwen-fast', authType: AuthType.QWEN_OAUTH, fastOnly: true },
        { id: 'qwen-voice', authType: AuthType.QWEN_OAUTH, voiceOnly: true },
        { id: 'qwen-image', authType: AuthType.QWEN_OAUTH, imageOnly: true },
      ]);
      expect(isInlineModelOverrideAllowed(config, 'qwen-fast')).toBe(false);
      expect(isInlineModelOverrideAllowed(config, 'qwen-voice')).toBe(false);
      expect(isInlineModelOverrideAllowed(config, 'qwen-image')).toBe(false);
    });

    it('rejects when no active auth type is available', () => {
      const config = makeConfig(undefined, []);
      expect(isInlineModelOverrideAllowed(config, 'anything')).toBe(false);
    });
  });

  describe('getModelConfigurationPurpose', () => {
    it.each([
      [{ imageOnly: true, voiceOnly: true }, 'image'],
      [{ voiceOnly: true, realtimeOnly: true }, 'voice'],
      [{ realtimeOnly: true, fastOnly: true }, 'realtime'],
      [{ fastOnly: true, visionOnly: true }, 'fast'],
      [{ visionOnly: true }, 'vision'],
      [{}, 'chat'],
      [{ visionOnly: false }, 'chat'],
    ] as const)('maps %j to %s', (model, expected) => {
      expect(getModelConfigurationPurpose(model)).toBe(expected);
    });
  });
});
