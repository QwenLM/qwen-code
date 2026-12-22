/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { modelRouteKeys } from '../components/model-shortcuts';
import { reasoningPreviewSupports } from '../components/use-composer-effort';
import {
  captureActiveSessionSelection,
  computeModelRouteDigest,
  matchInheritedModel,
  matchLastUsedModel,
  newSessionLastUsedStorageKey,
  readLastUsedSessionSelection,
  recordLastUsedSessionSelection,
  resolveEffortPolicyForPreview,
  resolveWelcomeNewSessionDraft,
  type ActiveSessionPolicySnapshot,
  type NewSessionEffortPolicyMode,
  type NewSessionReasoningPreview,
  type NewSessionReasoningSelection,
  type ResolvedEffortPolicy,
  type WelcomePolicyModelCandidate,
} from './new-session-policy';

function makePreview(
  efforts: readonly NewSessionReasoningPreview['efforts'][number][],
  extra: Partial<NewSessionReasoningPreview> = {},
): NewSessionReasoningPreview {
  return {
    enabled: true,
    effort: efforts[0] ?? 'default',
    efforts,
    ...extra,
  };
}

const FULL_TIERS = makePreview(['low', 'medium', 'high', 'xhigh', 'max'], {
  effort: 'medium',
  defaultEffort: 'medium',
});
const THREE_TIERS = makePreview(['low', 'medium', 'high'], {
  effort: 'medium',
  defaultEffort: 'medium',
});
const MANDATORY_PRO = makePreview(['medium', 'high', 'xhigh'], {
  defaultEffort: 'medium',
  canDisable: false,
});
const TWO_TIERS = makePreview(['low', 'high'], { defaultEffort: 'low' });
const TOGGLE_ONLY = makePreview([]);
const TOGGLE_MANDATORY = makePreview([], { canDisable: false });
const ENABLE_DEFAULT_ONLY = makePreview(['low', 'medium', 'high'], {
  effort: 'default',
  enableValue: 'default',
});
const CANNOT_ENABLE_OFF = makePreview(['low', 'medium', 'high'], {
  enabled: false,
  effort: 'none',
  canEnable: false,
});
const CANNOT_ENABLE_ON = makePreview(['low', 'medium', 'high'], {
  effort: 'default',
  canEnable: false,
});

const MODELS: WelcomePolicyModelCandidate[] = [
  {
    id: 'model-default(openai)',
    authType: 'openai',
    baseUrl: 'https://default.example/v1',
    envKey: 'OPENAI_API_KEY',
    reasoningPreview: THREE_TIERS,
  },
  {
    id: 'model-pro(anthropic)',
    authType: 'anthropic',
    baseUrl: 'https://pro.example/v1',
    envKey: 'ANTHROPIC_API_KEY',
    reasoningPreview: MANDATORY_PRO,
  },
  {
    id: 'model-toggle(dashscope)',
    authType: 'openai',
    baseUrl: 'https://toggle.example/v1',
    envKey: 'DASHSCOPE_API_KEY',
    reasoningPreview: TOGGLE_ONLY,
  },
  {
    id: 'model-plain(openai)',
    authType: 'openai',
    baseUrl: 'https://plain.example/v1',
    envKey: 'PLAIN_API_KEY',
  },
  {
    id: 'model-offline(openai)',
    authType: 'openai',
    baseUrl: 'https://offline.example/v1',
    envKey: 'OFFLINE_API_KEY',
    disabled: true,
    reasoningPreview: THREE_TIERS,
  },
];

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: (key: string) => store.get(key) ?? null,
    key: (index: number) => [...store.keys()][index] ?? null,
    removeItem: (key: string) => {
      store.delete(key);
    },
    setItem: (key: string, value: string) => {
      store.set(key, String(value));
    },
  };
}

let memoryStorage: Storage;

beforeEach(() => {
  memoryStorage = createMemoryStorage();
  vi.stubGlobal('localStorage', memoryStorage);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('newSessionLastUsedStorageKey & privacy', () => {
  it('generates isolated SHA-256 keys for daemon and managed scopes without leaking secrets or paths', () => {
    const daemonBaseUrl =
      'https://user:supersecret@daemon.example/api/?token=topsecret#frag';
    const workspaceCwd = '/Users/alice/private-repo';
    const daemonKey = newSessionLastUsedStorageKey({
      daemonBaseUrl,
      workspaceCwd,
    });
    expect(daemonKey).toMatch(
      /^qwen:new-session-last-used:daemon:[a-f0-9]{64}$/,
    );
    expect(daemonKey).not.toMatch(
      /supersecret|topsecret|daemon\.example|alice|private-repo/,
    );
    expect(
      newSessionLastUsedStorageKey({
        daemonBaseUrl: 'https://daemon.example/api',
        workspaceCwd,
      }),
    ).toBe(daemonKey);

    const managedA = newSessionLastUsedStorageKey({
      providerKey: 'provider-secret-1',
      workspaceId: 'ws-alpha',
    });
    expect(managedA).toMatch(
      /^qwen:new-session-last-used:managed:[a-f0-9]{64}$/,
    );
    expect(managedA).not.toMatch(/provider-secret|ws-alpha/);

    const distinctKeys = [
      daemonKey,
      newSessionLastUsedStorageKey({
        daemonBaseUrl: 'https://other.example/api',
        workspaceCwd,
      }),
      newSessionLastUsedStorageKey({
        daemonBaseUrl: 'https://daemon.example/other',
        workspaceCwd,
      }),
      newSessionLastUsedStorageKey({
        daemonBaseUrl,
        workspaceCwd: '/Users/alice/other-repo',
      }),
      managedA,
      newSessionLastUsedStorageKey({
        providerKey: 'provider-secret-2',
        workspaceId: 'ws-alpha',
      }),
      newSessionLastUsedStorageKey({
        providerKey: 'provider-secret-1',
        workspaceId: 'ws-beta',
      }),
    ];
    expect(new Set(distinctKeys).size).toBe(distinctKeys.length);
  });

  it('normalizes relative and blank daemon base URLs and rejects incomplete scopes', () => {
    const original =
      window.location.pathname + window.location.search + window.location.hash;
    try {
      window.history.pushState({}, '', '/tenant-a/index.html');
      const relativeA = newSessionLastUsedStorageKey({
        daemonBaseUrl: 'daemon/',
        workspaceCwd: '/repo',
      });
      expect(relativeA).toBe(
        newSessionLastUsedStorageKey({
          daemonBaseUrl: new URL('daemon', window.location.href).href,
          workspaceCwd: '/repo',
        }),
      );

      window.history.pushState({}, '', '/tenant-b/index.html');
      expect(
        newSessionLastUsedStorageKey({
          daemonBaseUrl: 'daemon',
          workspaceCwd: '/repo',
        }),
      ).not.toBe(relativeA);

      expect(
        newSessionLastUsedStorageKey({
          daemonBaseUrl: '   ',
          workspaceCwd: '/repo',
        }),
      ).toBe(
        newSessionLastUsedStorageKey({
          daemonBaseUrl: window.location.origin,
          workspaceCwd: '/repo',
        }),
      );
    } finally {
      window.history.pushState({}, '', original || '/');
    }

    expect(newSessionLastUsedStorageKey({})).toBeUndefined();
    expect(
      newSessionLastUsedStorageKey({ providerKey: 'only-provider' }),
    ).toBeUndefined();
    expect(
      newSessionLastUsedStorageKey({ workspaceCwd: '/repo' }),
    ).toBeUndefined();
    expect(
      newSessionLastUsedStorageKey({
        daemonBaseUrl: 'http://[invalid',
        workspaceCwd: '/repo',
      }),
    ).toBeUndefined();
  });

  it('matches modelRouteKeys digests bit-for-bit and ignores query/hash secrets in baseUrl', () => {
    const routes = modelRouteKeys(MODELS);
    for (const model of MODELS) {
      expect(computeModelRouteDigest(model)).toBe(routes.get(model.id));
    }
    const base = {
      id: 'shared-model(openai)',
      authType: 'openai',
      baseUrl: 'https://provider-a.example/v1',
      envKey: 'KEY_A',
    };
    const original = computeModelRouteDigest(base);
    expect(
      computeModelRouteDigest({
        ...base,
        baseUrl: `${base.baseUrl}?api_key=secret#frag`,
      }),
    ).toBe(original);
    expect(
      computeModelRouteDigest({
        ...base,
        baseUrl: 'https://provider-b.example/v1',
      }),
    ).not.toBe(original);
    expect(
      computeModelRouteDigest({ ...base, authType: 'anthropic' }),
    ).not.toBe(original);
    expect(computeModelRouteDigest({ ...base, envKey: 'KEY_B' })).not.toBe(
      original,
    );
  });
});

describe('last-used storage read/record/match', () => {
  const key = newSessionLastUsedStorageKey({
    daemonBaseUrl: 'https://daemon.example/service',
    workspaceCwd: '/repo/secret-workspace',
  })!;

  it('supports partial updates without persisting sensitive metadata', () => {
    const proDigest = computeModelRouteDigest(MODELS[1]!);
    expect(
      recordLastUsedSessionSelection(key, {
        model: {
          id: 'model-pro(anthropic)',
          authType: 'anthropic',
          baseUrl: 'https://pro.example/v1?token=sk-live-secret',
          envKey: 'ANTHROPIC_API_KEY',
        },
        updatedAt: 1000,
      }),
    ).toEqual({
      modelRouteDigest: proDigest,
      modelId: 'model-pro(anthropic)',
      updatedAt: 1000,
    });
    expect(memoryStorage.getItem(key)!).not.toMatch(
      /pro\.example|sk-live-secret|ANTHROPIC_API_KEY|secret-workspace|daemon\.example/,
    );

    expect(
      recordLastUsedSessionSelection(key, {
        reasoningEffort: 'xhigh',
        updatedAt: 2000,
      }),
    ).toEqual({
      modelRouteDigest: proDigest,
      modelId: 'model-pro(anthropic)',
      reasoningEffort: 'xhigh',
      updatedAt: 2000,
    });

    // Same digest without modelId preserves modelId; different digest drops stale modelId
    expect(
      recordLastUsedSessionSelection(key, {
        modelRouteDigest: proDigest,
        updatedAt: 2500,
      }),
    ).toEqual({
      modelRouteDigest: proDigest,
      modelId: 'model-pro(anthropic)',
      reasoningEffort: 'xhigh',
      updatedAt: 2500,
    });
    const toggleDigest = computeModelRouteDigest(MODELS[2]!);
    expect(
      recordLastUsedSessionSelection(key, {
        modelRouteDigest: toggleDigest,
        updatedAt: 3000,
      }),
    ).toEqual({
      modelRouteDigest: toggleDigest,
      reasoningEffort: 'xhigh',
      updatedAt: 3000,
    });

    const both = recordLastUsedSessionSelection(key, {
      model: MODELS[1]!,
      reasoningEffort: 'low',
      updatedAt: 4000,
    });
    expect(both).toEqual({
      modelRouteDigest: proDigest,
      modelId: 'model-pro(anthropic)',
      reasoningEffort: 'low',
      updatedAt: 4000,
    });
    expect(readLastUsedSessionSelection(key)).toEqual(both);
  });

  it('matches enabled models strictly by routeDigest and rejects endpoint changes or disabled models', () => {
    const stored = recordLastUsedSessionSelection(key, {
      model: MODELS[1]!,
      reasoningEffort: 'high',
      updatedAt: 100,
    });
    expect(matchLastUsedModel(stored, MODELS)?.id).toBe('model-pro(anthropic)');
    expect(
      matchLastUsedModel(stored, [
        { ...MODELS[1]!, baseUrl: 'https://different-provider.example/v1' },
      ]),
    ).toBeUndefined();
    expect(
      matchLastUsedModel(stored, [{ ...MODELS[1]!, disabled: true }]),
    ).toBeUndefined();
    expect(
      matchLastUsedModel(
        { modelId: 'model-pro(anthropic)', updatedAt: 100 },
        MODELS,
      ),
    ).toBeUndefined();
    expect(
      matchLastUsedModel(
        {
          modelRouteDigest: 'not-a-sha256',
          modelId: 'model-pro(anthropic)',
          updatedAt: 100,
        },
        MODELS,
      ),
    ).toBeUndefined();
  });

  it('tolerates disabled storage, quota errors, malformed JSON, and invalid payloads', () => {
    memoryStorage.setItem(key, '{bad json');
    expect(readLastUsedSessionSelection(key)).toBeUndefined();
    memoryStorage.setItem(key, '[]');
    expect(readLastUsedSessionSelection(key)).toBeUndefined();
    memoryStorage.setItem(
      key,
      JSON.stringify({
        modelRouteDigest: 'ZZZZ'.repeat(16),
        modelId: 'model-pro(anthropic)',
        reasoningEffort: 'ultra',
        updatedAt: 10,
      }),
    );
    expect(readLastUsedSessionSelection(key)).toBeUndefined();

    memoryStorage.setItem(
      key,
      JSON.stringify({
        modelRouteDigest: 'bad',
        modelId: 'should-be-dropped',
        reasoningEffort: 'high',
        updatedAt: 42,
      }),
    );
    expect(readLastUsedSessionSelection(key)).toEqual({
      reasoningEffort: 'high',
      updatedAt: 42,
    });

    expect(recordLastUsedSessionSelection(key, {})).toBeUndefined();
    expect(
      recordLastUsedSessionSelection(key, { modelId: 'no-digest' }),
    ).toBeUndefined();
    expect(
      recordLastUsedSessionSelection(key, { model: { id: '   ' } }),
    ).toBeUndefined();

    const throwingStorage = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    };
    expect(readLastUsedSessionSelection(key, throwingStorage)).toBeUndefined();
    expect(
      recordLastUsedSessionSelection(
        key,
        { model: MODELS[0]!, reasoningEffort: 'medium' },
        throwingStorage,
      ),
    ).toBeUndefined();

    vi.stubGlobal('localStorage', throwingStorage);
    expect(readLastUsedSessionSelection(key)).toBeUndefined();
    expect(
      recordLastUsedSessionSelection(key, { reasoningEffort: 'low' }),
    ).toBeUndefined();

    vi.stubGlobal('localStorage', undefined);
    expect(readLastUsedSessionSelection(key)).toBeUndefined();
    expect(
      recordLastUsedSessionSelection(key, { reasoningEffort: 'low' }),
    ).toBeUndefined();
  });
});

describe('captureActiveSessionSelection & matchInheritedModel', () => {
  it('captures model route digest and active reasoning effort cleanly', () => {
    expect(
      captureActiveSessionSelection({
        workspaceCwd: '/repo/a',
        modelId: 'model-pro(anthropic)',
        modelRoutes: modelRouteKeys(MODELS),
        reasoning: {
          enabled: true,
          effort: 'xhigh',
          efforts: ['medium', 'high', 'xhigh'],
        },
      }),
    ).toEqual({
      workspaceCwd: '/repo/a',
      modelId: 'model-pro(anthropic)',
      modelRouteDigest: computeModelRouteDigest(MODELS[1]!),
      reasoningEffort: 'xhigh',
    });

    expect(
      captureActiveSessionSelection({
        modelId: 'model-default(openai)',
        availableModels: MODELS,
        reasoning: { enabled: false, effort: 'medium', efforts: ['medium'] },
      }),
    ).toEqual({
      modelId: 'model-default(openai)',
      modelRouteDigest: computeModelRouteDigest(MODELS[0]!),
      reasoningEffort: 'none',
    });

    expect(
      captureActiveSessionSelection({
        modelId: 'model-toggle(dashscope)',
        availableModels: MODELS,
        reasoning: TOGGLE_ONLY,
      }),
    ).toEqual({
      modelId: 'model-toggle(dashscope)',
      modelRouteDigest: computeModelRouteDigest(MODELS[2]!),
      reasoningEffort: 'default',
    });

    // Enabled reasoning with non-tier effort normalizes to 'default' rather than 'none'
    expect(
      captureActiveSessionSelection({
        reasoning: { enabled: true, effort: 'none', efforts: ['low', 'high'] },
      }),
    ).toEqual({ reasoningEffort: 'default' });

    expect(captureActiveSessionSelection({})).toBeUndefined();
  });

  it('validates inherited model by route digest, id fallback, disabled flag, and workspaceCwd', () => {
    const snapshot: ActiveSessionPolicySnapshot = {
      workspaceCwd: '/repo/a',
      modelId: 'model-pro(anthropic)',
      modelRouteDigest: computeModelRouteDigest(MODELS[1]!),
      reasoningEffort: 'high',
    };
    expect(matchInheritedModel(snapshot, MODELS, '/repo/a')?.id).toBe(
      'model-pro(anthropic)',
    );
    expect(matchInheritedModel(snapshot, MODELS, '/repo/b')).toBeUndefined();
    expect(
      matchInheritedModel(snapshot, [
        { ...MODELS[1]!, baseUrl: 'https://other.example/v1' },
      ]),
    ).toBeUndefined();
    expect(
      matchInheritedModel({ modelId: 'model-default(openai)' }, MODELS)?.id,
    ).toBe('model-default(openai)');
    expect(
      matchInheritedModel({ modelId: 'model-offline(openai)' }, MODELS),
    ).toBeUndefined();
  });
});

describe('resolveEffortPolicyForPreview', () => {
  const noneApplied: ResolvedEffortPolicy = { applied: false };
  const ok = (
    reasoningEffort: NewSessionReasoningSelection,
    clamped = false,
  ): ResolvedEffortPolicy => ({
    reasoningEffort,
    ...(clamped ? { clamped: true } : {}),
    applied: true,
  });

  type EffortCase = [
    string,
    NewSessionEffortPolicyMode,
    NewSessionReasoningPreview | undefined,
    ResolvedEffortPolicy,
    {
      lastUsedEffort?: NewSessionReasoningSelection;
      inheritedEffort?: NewSessionReasoningSelection;
    }?,
  ];

  const cases: EffortCase[] = [
    ['default mode', 'default', THREE_TIERS, noneApplied],
    ['missing preview', 'highest', undefined, noneApplied],
    ['lowest (disableable)', 'lowest', THREE_TIERS, ok('none')],
    ['lowest (mandatory tiered)', 'lowest', MANDATORY_PRO, ok('medium')],
    ['lowest (toggle-only disableable)', 'lowest', TOGGLE_ONLY, ok('none')],
    ['lowest (toggle-only mandatory)', 'lowest', TOGGLE_MANDATORY, noneApplied],
    ['balanced (prefers medium)', 'balanced', FULL_TIERS, ok('medium')],
    ['balanced (2 tiers without medium)', 'balanced', TWO_TIERS, ok('low')],
    [
      'balanced (4 tiers without medium)',
      'balanced',
      makePreview(['low', 'high', 'xhigh', 'max']),
      ok('high'),
    ],
    ['balanced (toggle-only)', 'balanced', TOGGLE_ONLY, ok('default')],
    [
      'balanced (enableValue=default)',
      'balanced',
      ENABLE_DEFAULT_ONLY,
      ok('default'),
    ],
    ['highest (tiered)', 'highest', MANDATORY_PRO, ok('xhigh')],
    ['highest (toggle-only)', 'highest', TOGGLE_ONLY, ok('default')],
    ['clamp up to floor', 'low', MANDATORY_PRO, ok('medium', true)],
    ['clamp down to ceiling', 'max', THREE_TIERS, ok('high', true)],
    ['clamp gap medium -> high', 'medium', TWO_TIERS, ok('high', true)],
    [
      'clamp gap xhigh -> max',
      'xhigh',
      makePreview(['low', 'medium', 'high', 'max']),
      ok('max', true),
    ],
    [
      'unsorted efforts clamp by rank',
      'lowest',
      makePreview(['xhigh', 'medium', 'high'], { canDisable: false }),
      ok('medium'),
    ],
    [
      'none on mandatory tiered clamps to lowest tier',
      'none',
      MANDATORY_PRO,
      ok('medium', true),
    ],
    ['none on mandatory toggle-only', 'none', TOGGLE_MANDATORY, noneApplied],
    [
      'last-used tier maps to default on toggle-only',
      'last-used',
      TOGGLE_ONLY,
      ok('default', true),
      { lastUsedEffort: 'high' },
    ],
    [
      'inherit default stays default',
      'inherit',
      TOGGLE_ONLY,
      ok('default'),
      { inheritedEffort: 'default' },
    ],
    ['last-used missing source', 'last-used', THREE_TIERS, noneApplied],
    [
      'canEnable=false blocks enabling when disabled',
      'high',
      CANNOT_ENABLE_OFF,
      noneApplied,
    ],
    [
      'canEnable=false allows none when disableable',
      'none',
      CANNOT_ENABLE_OFF,
      ok('none'),
    ],
  ];

  it.each(cases)(
    'handles %s',
    (_label, effortMode, reasoningPreview, expected, extra) => {
      expect(
        resolveEffortPolicyForPreview({
          effortMode,
          reasoningPreview,
          ...extra,
        }),
      ).toEqual(expected);
    },
  );

  it('never emits an effort rejected by reasoningPreviewSupports across the full preview x mode matrix', () => {
    const previews = [
      FULL_TIERS,
      THREE_TIERS,
      MANDATORY_PRO,
      TWO_TIERS,
      TOGGLE_ONLY,
      TOGGLE_MANDATORY,
      ENABLE_DEFAULT_ONLY,
      CANNOT_ENABLE_OFF,
      CANNOT_ENABLE_ON,
    ];
    const modes: NewSessionEffortPolicyMode[] = [
      'default',
      'last-used',
      'inherit',
      'lowest',
      'balanced',
      'highest',
      'none',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ];
    const sources: Array<NewSessionReasoningSelection | undefined> = [
      undefined,
      'none',
      'default',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ];

    for (const preview of previews) {
      for (const effortMode of modes) {
        for (const source of sources) {
          const result = resolveEffortPolicyForPreview({
            effortMode,
            reasoningPreview: preview,
            lastUsedEffort: source,
            inheritedEffort: source,
          });
          if (result.applied) {
            expect(result.reasoningEffort).toBeDefined();
            expect(
              reasoningPreviewSupports(
                { ...preview, efforts: [...preview.efforts] },
                result.reasoningEffort!,
              ),
            ).toBe(true);
          } else {
            expect(result.reasoningEffort).toBeUndefined();
          }
        }
      }
    }
  });
});

describe('resolveWelcomeNewSessionDraft', () => {
  const agentDefaultModelId = 'model-default(openai)';
  const draftOf = (
    overrides: Partial<
      Parameters<typeof resolveWelcomeNewSessionDraft>[0]
    > = {},
  ) =>
    resolveWelcomeNewSessionDraft({
      agentDefaultModelId,
      availableModels: MODELS,
      ...overrides,
    });

  it('returns agent-default / model-default with no explicit submit when unconfigured', () => {
    expect(draftOf()).toEqual({
      modelId: agentDefaultModelId,
      modelSource: 'agent-default',
      requiresExplicitModelSubmit: false,
      effortSource: 'model-default',
      effortMode: 'default',
      requiresExplicitEffortSubmit: false,
    });
  });

  it('resolves pinned workspace/user policies without forcing explicit submit for server-side effort', () => {
    expect(
      draftOf({
        policy: {
          modelMode: 'pinned',
          modelId: 'model-pro(anthropic)',
          modelScope: 'workspace',
          effortMode: 'lowest',
          effortScope: 'workspace',
        },
      }),
    ).toEqual({
      modelId: 'model-pro(anthropic)',
      modelSource: 'pinned-workspace',
      requiresExplicitModelSubmit: false,
      reasoningEffort: 'medium',
      effortSource: 'policy-workspace',
      effortMode: 'lowest',
      requiresExplicitEffortSubmit: false,
    });

    expect(
      draftOf({
        policy: {
          modelMode: 'pinned',
          modelId: 'model-pro(anthropic)',
          modelScope: 'user',
          effortMode: 'default',
        },
      }),
    ).toEqual({
      modelId: 'model-pro(anthropic)',
      modelSource: 'pinned-user',
      requiresExplicitModelSubmit: false,
      effortSource: 'model-default',
      effortMode: 'default',
      requiresExplicitEffortSubmit: false,
    });
  });

  it('marks unavailable policy and disabled pinned models as unavailable-fallback', () => {
    expect(
      draftOf({
        policy: {
          modelMode: 'unavailable',
          effortMode: 'balanced',
          effortScope: 'user',
        },
      }),
    ).toEqual({
      modelId: agentDefaultModelId,
      modelSource: 'unavailable-fallback',
      requiresExplicitModelSubmit: false,
      reasoningEffort: 'medium',
      effortSource: 'policy-user',
      effortMode: 'balanced',
      requiresExplicitEffortSubmit: false,
      policyUnavailable: true,
    });

    expect(
      draftOf({
        policy: {
          modelMode: 'pinned',
          modelId: 'model-offline(openai)',
          modelScope: 'workspace',
          effortMode: 'default',
        },
      }),
    ).toEqual({
      modelId: agentDefaultModelId,
      modelSource: 'unavailable-fallback',
      requiresExplicitModelSubmit: false,
      effortSource: 'model-default',
      effortMode: 'default',
      requiresExplicitEffortSubmit: false,
      policyUnavailable: true,
    });
  });

  it('handles last-used submit flags, effort clamping, and stale route fallback', () => {
    expect(
      draftOf({
        policy: {
          modelMode: 'last-used',
          effortMode: 'max',
          effortScope: 'user',
        },
        lastUsed: {
          modelRouteDigest: computeModelRouteDigest(MODELS[1]!),
          modelId: 'model-pro(anthropic)',
          updatedAt: 100,
        },
      }),
    ).toEqual({
      modelId: 'model-pro(anthropic)',
      modelSource: 'last-used',
      requiresExplicitModelSubmit: true,
      reasoningEffort: 'xhigh',
      effortSource: 'policy-user',
      effortMode: 'max',
      requiresExplicitEffortSubmit: true,
      effortClamped: true,
    });

    expect(
      draftOf({
        policy: { modelMode: 'last-used', effortMode: 'last-used' },
        lastUsed: {
          modelRouteDigest: computeModelRouteDigest(MODELS[0]!),
          modelId: agentDefaultModelId,
          reasoningEffort: 'high',
          updatedAt: 100,
        },
      }),
    ).toEqual({
      modelId: agentDefaultModelId,
      modelSource: 'last-used',
      requiresExplicitModelSubmit: false,
      reasoningEffort: 'high',
      effortSource: 'last-used',
      effortMode: 'last-used',
      requiresExplicitEffortSubmit: true,
    });

    expect(
      draftOf({
        policy: { modelMode: 'last-used', effortMode: 'last-used' },
        lastUsed: {
          modelRouteDigest: 'a'.repeat(64),
          modelId: 'model-pro(anthropic)',
          reasoningEffort: 'high',
          updatedAt: 100,
        },
      }),
    ).toEqual({
      modelId: agentDefaultModelId,
      modelSource: 'agent-default',
      requiresExplicitModelSubmit: false,
      reasoningEffort: 'high',
      effortSource: 'last-used',
      effortMode: 'last-used',
      requiresExplicitEffortSubmit: true,
    });
  });

  it('resolves inherit mode with workspace guard, plain-model effort drop, and pinned+last-used effort', () => {
    const inherited: ActiveSessionPolicySnapshot = {
      workspaceCwd: '/repo/a',
      modelId: 'model-plain(openai)',
      modelRouteDigest: computeModelRouteDigest(MODELS[3]!),
      reasoningEffort: 'high',
    };

    expect(
      draftOf({
        policy: { modelMode: 'inherit', effortMode: 'inherit' },
        inherited,
        workspaceCwd: '/repo/a',
      }),
    ).toEqual({
      modelId: 'model-plain(openai)',
      modelSource: 'inherit',
      requiresExplicitModelSubmit: true,
      effortSource: 'model-default',
      effortMode: 'inherit',
      requiresExplicitEffortSubmit: false,
    });

    expect(
      draftOf({
        policy: { modelMode: 'inherit', effortMode: 'inherit' },
        inherited,
        workspaceCwd: '/repo/b',
      }),
    ).toEqual({
      modelId: agentDefaultModelId,
      modelSource: 'agent-default',
      requiresExplicitModelSubmit: false,
      effortSource: 'model-default',
      effortMode: 'inherit',
      requiresExplicitEffortSubmit: false,
    });

    expect(
      draftOf({
        policy: {
          modelMode: 'pinned',
          modelId: 'model-pro(anthropic)',
          modelScope: 'workspace',
          effortMode: 'last-used',
        },
        lastUsed: { reasoningEffort: 'none', updatedAt: 50 },
      }),
    ).toEqual({
      modelId: 'model-pro(anthropic)',
      modelSource: 'pinned-workspace',
      requiresExplicitModelSubmit: false,
      reasoningEffort: 'medium',
      effortSource: 'last-used',
      effortMode: 'last-used',
      requiresExplicitEffortSubmit: true,
      effortClamped: true,
    });
  });

  it('preserves server preview pre-hydration and drops effort once hydrated model lacks reasoning', () => {
    expect(
      draftOf({
        availableModels: [],
        policy: {
          modelMode: 'pinned',
          modelId: 'model-pro(anthropic)',
          modelScope: 'workspace',
          effortMode: 'highest',
          effortScope: 'workspace',
          reasoningEffort: 'xhigh',
        },
      }),
    ).toEqual({
      modelId: 'model-pro(anthropic)',
      modelSource: 'pinned-workspace',
      requiresExplicitModelSubmit: false,
      reasoningEffort: 'xhigh',
      effortSource: 'policy-workspace',
      effortMode: 'highest',
      requiresExplicitEffortSubmit: false,
    });

    expect(
      draftOf({
        policy: {
          modelMode: 'pinned',
          modelId: 'model-plain(openai)',
          modelScope: 'user',
          effortMode: 'highest',
          effortScope: 'user',
          reasoningEffort: 'high',
        },
      }),
    ).toEqual({
      modelId: 'model-plain(openai)',
      modelSource: 'pinned-user',
      requiresExplicitModelSubmit: false,
      effortSource: 'model-default',
      effortMode: 'highest',
      requiresExplicitEffortSubmit: false,
    });
  });
});
