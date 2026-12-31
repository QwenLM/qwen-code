import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthType } from '@qwen-code/qwen-code-core/core/contentGenerator.js';
import { ModelsConfig } from '@qwen-code/qwen-code-core/models/modelsConfig.js';
import { loadSettings } from '@qwen-code/settings/config/settings.js';
import {
  MANAGED_LOCAL_MODEL_ROUTE_PREFIX,
  encodeManagedLocalModelId,
  hasCachedQwenOAuthCredentials,
  loadManagedLocalModels,
  matchesHostedConfiguredModel,
} from './managed-local-models.js';

const subscriptionSessionState = vi.hoisted(() => ({ signedIn: false }));

vi.mock('@qwen-code/settings/config/settings.js', () => ({
  loadSettings: vi.fn(),
}));

vi.mock('@qwen-code/qwen-code-core/qwen/subscription-session.js', () => ({
  QwenSubscriptionSession: class {
    isSignedIn(): boolean {
      return subscriptionSessionState.signedIn;
    }
  },
}));

let isolatedQwenHome: string;

beforeEach(() => {
  isolatedQwenHome = mkdtempSync(path.join(os.tmpdir(), 'qwen-local-models-'));
  vi.stubEnv('QWEN_HOME', isolatedQwenHome);
  subscriptionSessionState.signedIn = false;
  vi.mocked(loadSettings).mockReturnValue({ merged: {} } as ReturnType<
    typeof loadSettings
  >);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(isolatedQwenHome, { recursive: true, force: true });
});

describe('local Managed model catalog', () => {
  it('preserves unique conversation IDs and disambiguates multi-provider duplicates without dropping them', () => {
    const merged = {
      model: { name: 'selected' },
      security: { auth: { selectedType: 'openai' } },
      providerProtocol: { custom: 'openai' },
      modelProviders: {
        custom: [
          { id: 'other', apiKey: 'secret-key', baseUrl: 'https://private/v1' },
          { id: 'selected', name: 'Selected model' },
          { id: 'shared', baseUrl: 'https://one/v1' },
          { id: 'shared', baseUrl: 'https://two/v1' },
          { id: 'cross-wire' },
          { id: 'fast', fastOnly: true },
          { id: 'image', imageOnly: true },
          { id: 'vision', visionOnly: true },
          { id: 'voice', voiceOnly: true },
          { id: 'realtime', realtimeOnly: true },
        ],
        anthropic: [{ id: 'cross-wire' }],
      },
    };
    vi.mocked(loadSettings).mockReturnValue({ merged } as unknown as ReturnType<
      typeof loadSettings
    >);
    const result = loadManagedLocalModels();
    expect(result.defaultModelId).toBe('selected');
    expect(result.models[0]).toEqual({
      modelId: 'selected',
      label: 'Selected model',
    });
    expect(result.models).toContainEqual({
      modelId: 'other',
      label: 'other',
    });

    const sharedOneId = encodeManagedLocalModelId({
      id: 'shared',
      authType: AuthType.USE_OPENAI,
      registryBaseUrl: 'https://one/v1',
    });
    const sharedTwoId = encodeManagedLocalModelId({
      id: 'shared',
      authType: AuthType.USE_OPENAI,
      registryBaseUrl: 'https://two/v1',
    });
    const crossOpenAiId = encodeManagedLocalModelId({
      id: 'cross-wire',
      authType: AuthType.USE_OPENAI,
    });
    const crossAnthropicId = encodeManagedLocalModelId({
      id: 'cross-wire',
      authType: AuthType.USE_ANTHROPIC,
    });
    expect(result.models).toContainEqual({
      modelId: sharedOneId,
      label: 'shared (openai · one)',
    });
    expect(result.models).toContainEqual({
      modelId: sharedTwoId,
      label: 'shared (openai · two)',
    });
    expect(result.models).toContainEqual({
      modelId: crossOpenAiId,
      label: 'cross-wire (openai)',
    });
    expect(result.models).toContainEqual({
      modelId: crossAnthropicId,
      label: 'cross-wire (anthropic)',
    });
    expect(result.models).toHaveLength(6);
    expect(JSON.stringify(result.models)).not.toContain('secret-key');

    expect(loadSettings).toHaveBeenCalledWith(process.cwd(), {
      skipLoadEnvironment: true,
      skipWorkspaceSettings: true,
      workspaceTrusted: false,
    });
    const harnessModels = new ModelsConfig({
      modelProvidersConfig: merged.modelProviders,
      providerProtocolConfig: merged.providerProtocol,
    }).getAllConfiguredModels();
    for (const model of result.models) {
      expect(model.modelId.length).toBeLessThanOrEqual(128);
      expect(
        harnessModels.filter((entry) =>
          matchesHostedConfiguredModel(entry, model.modelId),
        ),
      ).toHaveLength(1);
    }
  });

  it('keeps the existing default fallback when no provider models or cached OAuth credentials exist', () => {
    expect(loadManagedLocalModels()).toEqual({
      models: [],
      defaultModelId: undefined,
    });
  });

  it('exposes QWEN_OAUTH models when valid cached OAuth credentials exist and selects default', () => {
    writeFileSync(
      path.join(isolatedQwenHome, 'oauth_creds.json'),
      JSON.stringify({
        access_token: 'tok-live',
        refresh_token: 'ref-live',
        token_type: 'Bearer',
        expiry_date: Date.now() + 60_000,
      }),
      { mode: 0o600 },
    );
    vi.mocked(loadSettings).mockReturnValue({
      merged: {
        security: { auth: { selectedType: AuthType.QWEN_OAUTH } },
        model: { name: 'coder-model' },
      },
    } as unknown as ReturnType<typeof loadSettings>);

    expect(hasCachedQwenOAuthCredentials()).toBe(true);
    const result = loadManagedLocalModels();
    expect(result).toEqual({
      defaultModelId: 'coder-model',
      models: [{ modelId: 'coder-model', label: 'coder-model' }],
    });
  });

  it('rejects incomplete, expired non-refreshable, and symlinked OAuth credential files', () => {
    const credsPath = path.join(isolatedQwenHome, 'oauth_creds.json');
    writeFileSync(
      credsPath,
      JSON.stringify({
        access_token: 'tok-expired',
        token_type: 'Bearer',
        expiry_date: Date.now() - 5_000,
      }),
    );
    expect(hasCachedQwenOAuthCredentials()).toBe(false);
    expect(loadManagedLocalModels().models).toEqual([]);

    writeFileSync(
      credsPath,
      JSON.stringify({
        access_token: 'tok-missing-refresh',
        token_type: 'Bearer',
        expiry_date: Date.now() + 60_000,
      }),
    );
    expect(hasCachedQwenOAuthCredentials()).toBe(false);

    writeFileSync(
      credsPath,
      JSON.stringify({
        access_token: 'tok-missing-token-type',
        refresh_token: 'ref',
        expiry_date: Date.now() + 60_000,
      }),
    );
    expect(hasCachedQwenOAuthCredentials()).toBe(false);

    writeFileSync(
      credsPath,
      JSON.stringify({
        access_token: 'tok-missing-expiry',
        refresh_token: 'ref',
        token_type: 'Bearer',
      }),
    );
    expect(hasCachedQwenOAuthCredentials()).toBe(false);

    writeFileSync(
      credsPath,
      JSON.stringify({
        access_token: 'tok-expired-with-refresh',
        refresh_token: 'ref-live',
        token_type: 'Bearer',
        expiry_date: Date.now() - 5_000,
      }),
    );
    expect(hasCachedQwenOAuthCredentials()).toBe(true);

    const outside = path.join(isolatedQwenHome, 'outside');
    mkdirSync(outside);
    const realFile = path.join(outside, 'creds.json');
    writeFileSync(
      realFile,
      JSON.stringify({
        access_token: 'tok-live',
        refresh_token: 'ref-token',
        token_type: 'Bearer',
        expiry_date: Date.now() + 60_000,
      }),
    );
    rmSync(credsPath);
    symlinkSync(realFile, credsPath);
    expect(hasCachedQwenOAuthCredentials()).toBe(false);
  });

  it('disambiguates a custom coder-model against the built-in qwen-oauth entry even when OAuth is signed out', () => {
    const merged = {
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'coder-model' },
      modelProviders: {
        openai: [{ id: 'coder-model', name: 'Custom Coder' }],
      },
    };
    vi.mocked(loadSettings).mockReturnValue({ merged } as unknown as ReturnType<
      typeof loadSettings
    >);
    const result = loadManagedLocalModels();
    expect(result.models).toHaveLength(1);
    expect(
      result.models[0]!.modelId.startsWith(MANAGED_LOCAL_MODEL_ROUTE_PREFIX),
    ).toBe(true);
    expect(result.defaultModelId).toBe(result.models[0]!.modelId);
    const harnessModels = new ModelsConfig({
      modelProvidersConfig: merged.modelProviders,
    }).getAllConfiguredModels();
    expect(
      harnessModels.filter((entry) =>
        matchesHostedConfiguredModel(entry, result.models[0]!.modelId),
      ),
    ).toHaveLength(1);
  });

  it('encodes model IDs longer than 128 chars, strips control characters from labels, and drops control-char IDs', () => {
    const longId = `gateway/${'segment-'.repeat(20)}end`;
    expect(longId.length).toBeGreaterThan(128);
    const merged = {
      modelProviders: {
        openai: [
          { id: longId, name: 'Long\nLabel\u0007' },
          { id: 'bad\nid', name: 'Bad ID' },
        ],
      },
    };
    vi.mocked(loadSettings).mockReturnValue({ merged } as unknown as ReturnType<
      typeof loadSettings
    >);
    const result = loadManagedLocalModels();
    expect(result.models).toHaveLength(1);
    const [entry] = result.models;
    expect(entry!.modelId.startsWith(MANAGED_LOCAL_MODEL_ROUTE_PREFIX)).toBe(
      true,
    );
    expect(entry!.modelId.length).toBeLessThanOrEqual(128);
    expect(entry!.label).toBe('Long Label');
    const harnessModels = new ModelsConfig({
      modelProvidersConfig: merged.modelProviders,
    }).getAllConfiguredModels();
    expect(
      harnessModels.filter((candidate) =>
        matchesHostedConfiguredModel(candidate, entry!.modelId),
      ),
    ).toHaveLength(1);
  });

  it('encodes raw model IDs that use the reserved route prefix and resolves them back', () => {
    const reservedRaw = `${MANAGED_LOCAL_MODEL_ROUTE_PREFIX}0123456789abcdef:legacy`;
    const merged = {
      modelProviders: {
        openai: [{ id: reservedRaw, name: 'Reserved Prefix' }],
      },
    };
    vi.mocked(loadSettings).mockReturnValue({ merged } as unknown as ReturnType<
      typeof loadSettings
    >);
    const result = loadManagedLocalModels();
    expect(result.models).toHaveLength(1);
    const [entry] = result.models;
    expect(entry!.modelId).not.toBe(reservedRaw);
    expect(entry!.modelId.startsWith(MANAGED_LOCAL_MODEL_ROUTE_PREFIX)).toBe(
      true,
    );
    expect(entry!.modelId.length).toBeLessThanOrEqual(128);
    const harnessModels = new ModelsConfig({
      modelProvidersConfig: merged.modelProviders,
    }).getAllConfiguredModels();
    expect(
      harnessModels.some((candidate) => candidate.id === reservedRaw),
    ).toBe(true);
    expect(
      harnessModels.filter((candidate) =>
        matchesHostedConfiguredModel(candidate, entry!.modelId),
      ),
    ).toHaveLength(1);
  });

  it.each(['qwen-oauth', 'openai'])(
    'keeps an unmatched %s default instead of silently selecting another provider',
    (authType) => {
      vi.mocked(loadSettings).mockReturnValue({
        merged: {
          security: { auth: { selectedType: authType } },
          model: { name: 'default-not-in-catalog' },
          modelProviders: { openai: [{ id: 'other' }] },
        },
      } as unknown as ReturnType<typeof loadSettings>);
      expect(loadManagedLocalModels()).toEqual({
        models: [{ modelId: 'other', label: 'other' }],
        defaultModelId: undefined,
      });
    },
  );

  it('recognizes an environment-selected configured model using the CLI resolver', () => {
    vi.stubEnv('OPENAI_MODEL', 'model-b');
    vi.mocked(loadSettings).mockReturnValue({
      merged: {
        security: { auth: { selectedType: 'openai' } },
        modelProviders: { openai: [{ id: 'model-a' }, { id: 'model-b' }] },
      },
    } as unknown as ReturnType<typeof loadSettings>);
    expect(loadManagedLocalModels()).toEqual({
      models: [
        { modelId: 'model-b', label: 'model-b' },
        { modelId: 'model-a', label: 'model-a' },
      ],
      defaultModelId: 'model-b',
    });
  });

  it('disambiguates defaultModelId by settings.model.baseUrl when the same provider defines duplicate model IDs', () => {
    const merged = {
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'shared', baseUrl: 'https://two/v1' },
      modelProviders: {
        openai: [
          { id: 'shared', baseUrl: 'https://one/v1' },
          { id: 'shared', baseUrl: 'https://two/v1' },
        ],
      },
    };
    vi.mocked(loadSettings).mockReturnValue({ merged } as unknown as ReturnType<
      typeof loadSettings
    >);
    const expectedDefault = encodeManagedLocalModelId({
      id: 'shared',
      authType: AuthType.USE_OPENAI,
      registryBaseUrl: 'https://two/v1',
    });
    const result = loadManagedLocalModels();
    expect(result.defaultModelId).toBe(expectedDefault);
    expect(result.models[0]?.modelId).toBe(expectedDefault);
  });

  it('gates subscription models on cached sign-in and drops non-chat entries', () => {
    const merged = {
      security: { auth: { selectedType: AuthType.QWEN_SUBSCRIPTION } },
      model: { name: 'sub-chat' },
      modelProviders: {
        [AuthType.QWEN_SUBSCRIPTION]: [
          { id: 'sub-chat', name: 'Sub Chat' },
          { id: 'qwen4-max', name: 'Qwen4 Max' },
          {
            id: 'sub-image',
            name: 'Sub Image',
            subscriptionChatModel: false,
          },
        ],
      },
    };
    vi.mocked(loadSettings).mockReturnValue({ merged } as unknown as ReturnType<
      typeof loadSettings
    >);

    subscriptionSessionState.signedIn = false;
    expect(loadManagedLocalModels()).toEqual({
      models: [],
      defaultModelId: undefined,
    });

    subscriptionSessionState.signedIn = true;
    const result = loadManagedLocalModels();
    expect(result.models).toEqual([
      { modelId: 'sub-chat', label: 'Sub Chat' },
      {
        modelId: 'qwen4-max',
        label: 'Qwen4 Max',
        reasoningEfforts: ['low', 'high', 'xhigh'],
      },
    ]);
    expect(result.defaultModelId).toBe('sub-chat');
  });

  it('derives reasoningEfforts only for tiered reasoning models and omits them for toggle-only, non-reasoning, or disabled routes', () => {
    const merged = {
      security: { auth: { selectedType: 'openai' } },
      modelProviders: {
        openai: [
          { id: 'gpt-5.4', name: 'GPT 5.4' },
          {
            id: 'gpt-5.4-disabled',
            name: 'GPT 5.4 Disabled',
            generationConfig: { reasoning: false },
          },
          { id: 'qwen4-max', name: 'Qwen4 Max' },
          { id: 'qwen3.5-plus', name: 'Qwen 3.5 Plus' },
          { id: 'qwen3-coder-plus', name: 'Qwen 3 Coder Plus' },
          {
            id: 'custom-tiered',
            name: 'Custom Tiered',
            capabilities: {
              reasoning: {
                profile: 'openai-effort',
                efforts: ['low', 'high'],
                defaultEffort: 'high',
              },
            },
          },
        ],
        anthropic: [
          { id: 'claude-opus-4-7', name: 'Claude Opus 4.7' },
          { id: 'claude-opus-4-5', name: 'Claude Opus 4.5' },
        ],
        gemini: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
      },
    };
    vi.mocked(loadSettings).mockReturnValue({ merged } as unknown as ReturnType<
      typeof loadSettings
    >);

    const byId = new Map(
      loadManagedLocalModels().models.map((entry) => [entry.modelId, entry]),
    );
    expect(byId.get('gpt-5.4')?.reasoningEfforts).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
    ]);
    expect(byId.get('gpt-5.4-disabled')).not.toHaveProperty('reasoningEfforts');
    expect(byId.get('qwen4-max')?.reasoningEfforts).toEqual([
      'low',
      'high',
      'xhigh',
    ]);
    expect(byId.get('qwen3.5-plus')).not.toHaveProperty('reasoningEfforts');
    expect(byId.get('qwen3-coder-plus')).not.toHaveProperty('reasoningEfforts');
    expect(byId.get('custom-tiered')?.reasoningEfforts).toEqual([
      'low',
      'high',
    ]);
    expect(byId.get('claude-opus-4-7')?.reasoningEfforts).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);
    expect(byId.get('claude-opus-4-5')?.reasoningEfforts).toEqual([
      'low',
      'medium',
      'high',
    ]);
    expect(byId.get('gemini-4-neon')?.reasoningEfforts).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
    ]);
  });
});
