/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ServeWorkspaceProviderStatus } from '@qwen-code/acp-bridge/status';
import type { AvailableModel } from '@qwen-code/qwen-code-core/models/types.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { channelEndpointDigest } from './support/utils/acpModelUtils.js';
import type { Settings } from '@qwen-code/settings/config/settings.js';
import {
  buildNewSessionPolicyPreview,
  type BuildNewSessionPolicyPreviewInput,
} from './new-session-policy-preview.js';
import { createWorkspaceProvidersStatusProvider } from './workspace-providers-status.js';

function hashFor(
  auth: string,
  id: string,
  baseUrl?: string,
  envKey?: string,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        auth,
        id,
        baseUrl ? channelEndpointDigest(baseUrl) : undefined,
        envKey,
      ]),
    )
    .digest('hex');
}

function makeLoaded(options: {
  user?: Settings;
  workspace?: Settings;
  merged?: Settings;
  isTrusted?: boolean;
}): BuildNewSessionPolicyPreviewInput['loaded'] {
  const user = options.user ?? {};
  const workspace = options.workspace ?? {};
  const isTrusted = options.isTrusted ?? true;
  const merged =
    options.merged ??
    ({
      ...user,
      ...(isTrusted ? workspace : {}),
      security: {
        ...user.security,
        ...(isTrusted ? workspace.security : {}),
      },
    } as Settings);
  return {
    isTrusted,
    user: {
      path: '/home/.qwen/settings.json',
      settings: user,
      originalSettings: user,
    },
    workspace: {
      path: '/work/.qwen/settings.json',
      settings: workspace,
      originalSettings: workspace,
    },
    merged,
  };
}

function makeReasoningOption(options: {
  values: string[];
  currentValue?: string;
  toggleOnly?: boolean;
  thinkingMandatory?: boolean;
  canEnable?: boolean;
  enableValue?: 'default';
}): Record<string, unknown> {
  return {
    id: 'reasoning_effort',
    name: 'Reasoning effort',
    category: 'thought_level',
    type: 'select',
    currentValue: options.currentValue ?? options.values[0] ?? 'default',
    options: options.values.map((value) => ({ value, name: value })),
    _meta: {
      'qwenCode/reasoning': {
        ...(options.toggleOnly ? { toggleOnly: true } : {}),
        ...(options.thinkingMandatory ? { thinkingMandatory: true } : {}),
        ...(options.canEnable === false ? { canEnable: false } : {}),
        ...(options.enableValue ? { enableValue: options.enableValue } : {}),
      },
    },
  };
}

function makeProvider(
  authType: string,
  models: Array<{
    modelId: string;
    baseModelId?: string;
    configOptions?: unknown[];
    isCurrent?: boolean;
  }>,
): ServeWorkspaceProviderStatus {
  return {
    kind: 'model_provider',
    status: 'ok',
    authType,
    current: models.some((m) => m.isCurrent),
    models: models.map((m) => ({
      modelId: m.modelId,
      baseModelId: m.baseModelId ?? m.modelId.split('(')[0] ?? m.modelId,
      name: m.modelId,
      isCurrent: m.isCurrent ?? false,
      isRuntime: false,
      ...(m.configOptions ? { configOptions: m.configOptions } : {}),
    })),
  };
}

describe('buildNewSessionPolicyPreview', () => {
  const models: AvailableModel[] = [
    {
      id: 'alpha',
      label: 'Alpha',
      authType: AuthType.USE_OPENAI,
      baseUrl: 'https://api.example.com/v1',
      envKey: 'OPENAI_API_KEY',
    },
    {
      id: 'beta',
      label: 'Beta',
      authType: AuthType.USE_OPENAI,
      baseUrl: 'https://api.example.com/v1',
      envKey: 'OPENAI_API_KEY',
    },
  ];

  const providers: ServeWorkspaceProviderStatus[] = [
    makeProvider('openai', [
      {
        modelId: 'alpha(openai)',
        baseModelId: 'alpha',
        isCurrent: true,
        configOptions: [
          makeReasoningOption({ values: ['none', 'low', 'medium', 'high'] }),
        ],
      },
      {
        modelId: 'beta(openai)',
        baseModelId: 'beta',
        configOptions: [
          makeReasoningOption({
            values: ['none', 'medium', 'high', 'xhigh'],
          }),
        ],
      },
    ]),
  ];

  const previewFor = (
    loaded: BuildNewSessionPolicyPreviewInput['loaded'],
    overrides: Partial<BuildNewSessionPolicyPreviewInput> = {},
  ) =>
    buildNewSessionPolicyPreview({
      loaded,
      environment: {},
      models,
      providers,
      currentAcpModelId: 'alpha(openai)',
      ...overrides,
    });

  it('returns undefined when both model and effort policies are unset or default', () => {
    expect(previewFor(makeLoaded({}))).toBeUndefined();

    expect(
      previewFor(
        makeLoaded({
          user: {
            serve: {
              newSessionModel: 'default',
              newSessionEffort: 'default',
            } as Settings['serve'],
          },
        }),
      ),
    ).toBeUndefined();
  });

  it('lets trusted workspace default override a non-default user policy', () => {
    const betaHash = hashFor(
      AuthType.USE_OPENAI,
      'beta',
      'https://api.example.com/v1',
      'OPENAI_API_KEY',
    );
    expect(
      previewFor(
        makeLoaded({
          isTrusted: true,
          user: {
            serve: {
              newSessionModel: betaHash,
              newSessionEffort: 'high',
            } as Settings['serve'],
          },
          workspace: {
            serve: {
              newSessionModel: 'default',
              newSessionEffort: 'default',
            } as Settings['serve'],
          },
        }),
      ),
    ).toBeUndefined();
  });

  it('ignores workspace policy when workspace is untrusted and falls back to user policy', () => {
    const alphaHash = hashFor(
      AuthType.USE_OPENAI,
      'alpha',
      'https://api.example.com/v1',
      'OPENAI_API_KEY',
    );
    const betaHash = hashFor(
      AuthType.USE_OPENAI,
      'beta',
      'https://api.example.com/v1',
      'OPENAI_API_KEY',
    );

    expect(
      previewFor(
        makeLoaded({
          isTrusted: false,
          workspace: {
            serve: {
              newSessionModel: betaHash,
              newSessionEffort: 'highest',
            } as Settings['serve'],
          },
        }),
      ),
    ).toBeUndefined();

    expect(
      previewFor(
        makeLoaded({
          isTrusted: false,
          user: {
            serve: {
              newSessionModel: alphaHash,
              newSessionEffort: 'low',
            } as Settings['serve'],
          },
          workspace: {
            serve: {
              newSessionModel: betaHash,
              newSessionEffort: 'highest',
            } as Settings['serve'],
          },
        }),
      ),
    ).toEqual({
      modelMode: 'pinned',
      modelId: 'alpha(openai)',
      modelScope: 'user',
      effortMode: 'low',
      reasoningEffort: 'low',
      effortScope: 'user',
    });
  });

  it('resolves pinned model and mixed workspace/user scopes', () => {
    const betaHash = hashFor(
      AuthType.USE_OPENAI,
      'beta',
      'https://api.example.com/v1',
      'OPENAI_API_KEY',
    );

    const preview = previewFor(
      makeLoaded({
        isTrusted: true,
        user: {
          serve: {
            newSessionEffort: 'balanced',
          } as Settings['serve'],
        },
        workspace: {
          serve: {
            newSessionModel: betaHash,
          } as Settings['serve'],
        },
      }),
    );

    expect(preview).toEqual({
      modelMode: 'pinned',
      modelId: 'beta(openai)',
      modelScope: 'workspace',
      effortMode: 'balanced',
      reasoningEffort: 'medium',
      effortScope: 'user',
    });
  });

  it('omits modelId and reasoningEffort for last-used, inherit, and unavailable model modes', () => {
    for (const [configured, expectedMode] of [
      ['last-used', 'last-used'],
      ['inherit', 'inherit'],
      ['deadbeef'.repeat(8), 'unavailable'],
    ] as const) {
      expect(
        previewFor(
          makeLoaded({
            workspace: {
              serve: {
                newSessionModel: configured,
                newSessionEffort: 'highest',
              } as Settings['serve'],
            },
          }),
        ),
      ).toEqual({
        modelMode: expectedMode,
        modelScope: 'workspace',
        effortMode: 'highest',
        effortScope: 'workspace',
      });
    }
  });

  it('excludes runtime, visionOnly, inactive OAuth, and undiscovered subscription entries', () => {
    const restrictedModels: AvailableModel[] = [
      {
        id: 'rt-model',
        label: 'Runtime',
        authType: AuthType.USE_OPENAI,
        isRuntimeModel: true,
      },
      {
        id: 'vis-model',
        label: 'Vision',
        authType: AuthType.USE_OPENAI,
        visionOnly: true,
      },
      {
        id: 'coder-model',
        label: 'OAuth',
        authType: AuthType.QWEN_OAUTH,
      },
      {
        id: 'qwen-sub',
        label: 'Sub',
        authType: AuthType.QWEN_SUBSCRIPTION,
      },
    ];

    for (const model of restrictedModels) {
      const hash = hashFor(model.authType, model.id);
      const preview = previewFor(
        makeLoaded({
          user: {
            security: { auth: { selectedType: AuthType.USE_OPENAI } },
            serve: { newSessionModel: hash },
          },
        }),
        { models: restrictedModels, providers: [] },
      );
      expect(preview).toEqual({
        modelMode: 'unavailable',
        modelScope: 'user',
        effortMode: 'default',
      });
    }

    // Active OAuth and discovered subscription match normally.
    expect(
      previewFor(
        makeLoaded({
          user: {
            security: { auth: { selectedType: AuthType.QWEN_OAUTH } },
            serve: {
              newSessionModel: hashFor(AuthType.QWEN_OAUTH, 'coder-model'),
            },
          },
        }),
        { models: restrictedModels, providers: [] },
      ),
    ).toEqual({
      modelMode: 'pinned',
      modelId: 'coder-model(qwen-oauth)',
      modelScope: 'user',
      effortMode: 'default',
    });

    expect(
      previewFor(
        makeLoaded({
          user: {
            serve: {
              newSessionModel: hashFor(AuthType.QWEN_SUBSCRIPTION, 'qwen-sub'),
            },
          },
        }),
        {
          models: restrictedModels,
          providers: [],
          discoveredSubscriptionModelIds: ['qwen-sub'],
          subscriptionSignedIn: true,
        },
      ),
    ).toEqual({
      modelMode: 'pinned',
      modelId: 'qwen-sub(qwen-subscription)',
      modelScope: 'user',
      effortMode: 'default',
    });
  });

  it('resolves relative, explicit clamped, toggleOnly, mandatory, and blocked reasoning efforts', () => {
    const run = (
      effortMode: string,
      option: Record<string, unknown> | undefined,
    ) =>
      previewFor(
        makeLoaded({
          user: {
            serve: { newSessionEffort: effortMode } as Settings['serve'],
          },
        }),
        {
          providers: [
            makeProvider('openai', [
              {
                modelId: 'alpha(openai)',
                isCurrent: true,
                configOptions: option ? [option] : [],
              },
            ]),
          ],
        },
      );

    const threeTier = makeReasoningOption({
      values: ['none', 'low', 'medium', 'high'],
    });
    expect(run('lowest', threeTier)?.reasoningEffort).toBe('none');
    expect(run('balanced', threeTier)?.reasoningEffort).toBe('medium');
    expect(run('highest', threeTier)?.reasoningEffort).toBe('high');
    expect(run('none', threeTier)?.reasoningEffort).toBe('none');
    expect(run('xhigh', threeTier)?.reasoningEffort).toBe('high');
    expect(run('max', threeTier)?.reasoningEffort).toBe('high');
    expect(run('last-used', threeTier)?.reasoningEffort).toBeUndefined();
    expect(run('inherit', threeTier)?.reasoningEffort).toBeUndefined();

    const fiveTier = makeReasoningOption({
      values: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
    });
    expect(run('balanced', fiveTier)?.reasoningEffort).toBe('medium');

    const fourTier = makeReasoningOption({
      values: ['none', 'low', 'medium', 'high', 'xhigh'],
    });
    expect(run('balanced', fourTier)?.reasoningEffort).toBe('medium');

    const mandatory = makeReasoningOption({
      values: ['medium', 'high', 'xhigh'],
      thinkingMandatory: true,
    });
    expect(run('none', mandatory)?.reasoningEffort).toBe('medium');
    expect(run('lowest', mandatory)?.reasoningEffort).toBe('medium');
    expect(run('low', mandatory)?.reasoningEffort).toBe('medium');

    const toggleOnly = makeReasoningOption({
      values: ['none', 'default'],
      toggleOnly: true,
    });
    expect(run('none', toggleOnly)?.reasoningEffort).toBe('none');
    expect(run('lowest', toggleOnly)?.reasoningEffort).toBe('none');
    expect(run('balanced', toggleOnly)?.reasoningEffort).toBe('default');
    expect(run('highest', toggleOnly)?.reasoningEffort).toBe('default');
    expect(run('high', toggleOnly)?.reasoningEffort).toBe('default');

    const disabledOnly = makeReasoningOption({
      values: ['none', 'default'],
      canEnable: false,
    });
    expect(run('none', disabledOnly)?.reasoningEffort).toBe('none');
    expect(run('high', disabledOnly)?.reasoningEffort).toBeUndefined();

    const defaultEnableOnly = makeReasoningOption({
      values: ['none', 'default'],
      enableValue: 'default',
    });
    expect(run('high', defaultEnableOnly)?.reasoningEffort).toBe('default');

    // Uncataloged generic models fall back to the same full ladder as launch.
    expect(run('high', undefined)?.reasoningEffort).toBe('high');

    // Unknown effort mode is ignored.
    expect(run('not-a-mode', threeTier)).toBeUndefined();

    // Grouped options inside reasoning_effort select configOption are supported.
    const groupedOption = {
      id: 'reasoning_effort',
      name: 'Reasoning effort',
      category: 'thought_level',
      type: 'select',
      currentValue: 'medium',
      options: [
        {
          group: 'levels',
          name: 'Levels',
          options: [
            { value: 'low', name: 'Low' },
            { value: 'medium', name: 'Medium' },
            { value: 'high', name: 'High' },
          ],
        },
      ],
    };
    expect(run('highest', groupedOption)?.reasoningEffort).toBe('high');
  });

  it('matches colliding routes, env baseUrl overrides, auth baseUrl overrides, and enforcedType filtering', () => {
    const collidingModels: AvailableModel[] = [
      {
        id: 'shared',
        label: 'Shared A',
        authType: AuthType.USE_OPENAI,
        registryBaseUrl: 'https://a.example.com/v1',
        envKey: 'KEY_A',
      },
      {
        id: 'shared',
        label: 'Shared B',
        authType: AuthType.USE_OPENAI,
        registryBaseUrl: 'https://b.example.com/v1',
        envKey: 'KEY_B',
      },
    ];
    const hashB = hashFor(
      AuthType.USE_OPENAI,
      'shared',
      'https://b.example.com/v1',
      'KEY_B',
    );
    const collidingPreview = previewFor(
      makeLoaded({
        workspace: { serve: { newSessionModel: hashB } },
      }),
      { models: collidingModels, providers: [] },
    );
    expect(collidingPreview?.modelMode).toBe('pinned');
    expect(collidingPreview?.modelId?.startsWith('qwen-route:v1:')).toBe(true);

    // Env OPENAI_BASE_URL overrides model.baseUrl when registryBaseUrl is absent.
    const envModels: AvailableModel[] = [
      {
        id: 'env-model',
        label: 'Env Model',
        authType: AuthType.USE_OPENAI,
        baseUrl: 'https://default.example.com/v1',
        envKey: 'OPENAI_API_KEY',
      },
    ];
    const envHash = hashFor(
      AuthType.USE_OPENAI,
      'env-model',
      'https://override.example.com/v1',
      'OPENAI_API_KEY',
    );
    expect(
      previewFor(
        makeLoaded({
          user: { serve: { newSessionModel: envHash } },
        }),
        {
          environment: { OPENAI_BASE_URL: 'https://override.example.com/v1' },
          models: envModels,
          providers: [],
        },
      ),
    ).toEqual({
      modelMode: 'pinned',
      modelId: 'env-model(openai)',
      modelScope: 'user',
      effortMode: 'default',
    });

    // security.auth.baseUrl applies to compatible auth types when env baseUrl is absent.
    const authBaseUrlHash = hashFor(
      AuthType.USE_OPENAI,
      'env-model',
      'https://auth-base.example.com/v1',
      'OPENAI_API_KEY',
    );
    expect(
      previewFor(
        makeLoaded({
          user: {
            security: {
              auth: {
                selectedType: AuthType.USE_OPENAI,
                baseUrl: 'https://auth-base.example.com/v1',
              },
            },
            serve: { newSessionModel: authBaseUrlHash },
          },
        }),
        { models: envModels, providers: [] },
      ),
    ).toEqual({
      modelMode: 'pinned',
      modelId: 'env-model(openai)',
      modelScope: 'user',
      effortMode: 'default',
    });

    // enforcedType excludes models under other auth types.
    expect(
      previewFor(
        makeLoaded({
          user: {
            security: { auth: { enforcedType: AuthType.USE_ANTHROPIC } },
            serve: { newSessionModel: envHash },
          },
        }),
        {
          environment: { OPENAI_BASE_URL: 'https://override.example.com/v1' },
          models: envModels,
          providers: [],
        },
      ),
    ).toEqual({
      modelMode: 'unavailable',
      modelScope: 'user',
      effortMode: 'default',
    });
  });
});

describe('createWorkspaceProvidersStatusProvider newSessionPolicy integration', () => {
  const dirs: string[] = [];
  const originalQwenHome = process.env['QWEN_HOME'];
  const originalQwenRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
  const originalSystemSettings = process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'];
  const originalSystemDefaults = process.env['QWEN_CODE_SYSTEM_DEFAULTS_PATH'];

  function restoreEnv(key: string, value: string | undefined) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }

  afterEach(() => {
    restoreEnv('QWEN_HOME', originalQwenHome);
    restoreEnv('QWEN_RUNTIME_DIR', originalQwenRuntimeDir);
    restoreEnv('QWEN_CODE_SYSTEM_SETTINGS_PATH', originalSystemSettings);
    restoreEnv('QWEN_CODE_SYSTEM_DEFAULTS_PATH', originalSystemDefaults);
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function setupTempDirs(): { qwenHome: string; workspaceDir: string } {
    const root = mkdtempSync(join(tmpdir(), 'qwen-policy-preview-'));
    dirs.push(root);
    const qwenHome = join(root, 'qwen-home');
    const workspaceDir = join(root, 'workspace');
    mkdirSync(qwenHome, { recursive: true });
    mkdirSync(join(workspaceDir, '.qwen'), { recursive: true });
    process.env['QWEN_HOME'] = qwenHome;
    process.env['QWEN_RUNTIME_DIR'] = join(root, 'runtime');
    process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'] = join(
      root,
      'system-settings.json',
    );
    process.env['QWEN_CODE_SYSTEM_DEFAULTS_PATH'] = join(
      root,
      'system-defaults.json',
    );
    return { qwenHome, workspaceDir };
  }

  it('does not override a fixed tier with the highest new-session policy', async () => {
    const { qwenHome, workspaceDir } = setupTempDirs();
    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({
        security: { auth: { selectedType: 'openai' } },
        model: { name: 'qwen3-27b' },
        serve: { newSessionEffort: 'highest' },
        modelProviders: {
          openai: [
            {
              id: 'qwen3-27b',
              baseUrl: 'https://example.com/v1',
              envKey: 'OPENAI_API_KEY',
              generationConfig: {
                extra_body: { reasoning: { effort: 'low' } },
              },
              capabilities: {
                reasoning: {
                  thinking: true,
                  efforts: ['low', 'high'],
                  defaultEffort: 'high',
                  disableField: 'enable_thinking',
                },
              },
            },
          ],
        },
      }),
    );
    const provider = createWorkspaceProvidersStatusProvider({
      env: { OPENAI_API_KEY: 'test' },
      workspaceTrusted: true,
    });
    const status = await provider(workspaceDir, false);
    expect(status.newSessionPolicy).toMatchObject({
      effortMode: 'highest',
      reasoningEffort: 'default',
    });
  });

  it('omits newSessionPolicy when default and populates pinned preview without altering current', async () => {
    const { qwenHome, workspaceDir } = setupTempDirs();
    const baseUrl = 'https://api.example.com/v1';
    const userSettings = {
      security: {
        auth: {
          selectedType: 'openai',
        },
      },
      model: { name: 'gpt-5.4' },
      modelProviders: {
        openai: [
          {
            id: 'gpt-5.4',
            name: 'GPT 5.4',
            baseUrl,
            envKey: 'OPENAI_API_KEY',
          },
          {
            id: 'gpt-5.4-mini',
            name: 'GPT 5.4 Mini',
            baseUrl,
            envKey: 'OPENAI_API_KEY',
          },
        ],
      },
    };
    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify(userSettings, null, 2),
    );

    const provider = createWorkspaceProvidersStatusProvider({
      env: { OPENAI_API_KEY: 'sk-test' },
      workspaceTrusted: true,
    });

    const baseline = await provider(workspaceDir, false);
    expect(baseline.initialized).toBe(true);
    expect(baseline.current?.modelId).toBe('gpt-5.4(openai)');
    expect('newSessionPolicy' in baseline).toBe(false);

    const miniHash = hashFor(
      AuthType.USE_OPENAI,
      'gpt-5.4-mini',
      baseUrl,
      'OPENAI_API_KEY',
    );
    writeFileSync(
      join(workspaceDir, '.qwen', 'settings.json'),
      JSON.stringify(
        {
          serve: {
            newSessionModel: miniHash,
            newSessionEffort: 'highest',
          },
        },
        null,
        2,
      ),
    );

    const withPolicy = await provider(workspaceDir, false);
    expect(withPolicy.current?.modelId).toBe('gpt-5.4(openai)');
    const openaiModels =
      withPolicy.providers.find((p) => p.authType === 'openai')?.models ?? [];
    expect(
      openaiModels.find((m) => m.modelId === 'gpt-5.4(openai)')?.isCurrent,
    ).toBe(true);
    expect(
      openaiModels.find((m) => m.modelId === 'gpt-5.4-mini(openai)')?.isCurrent,
    ).toBe(false);
    expect(withPolicy.newSessionPolicy).toMatchObject({
      modelMode: 'pinned',
      modelId: 'gpt-5.4-mini(openai)',
      modelScope: 'workspace',
      effortMode: 'highest',
      effortScope: 'workspace',
    });
    expect(withPolicy.newSessionPolicy?.reasoningEffort).toBe('xhigh');

    // Untrusted workspace ignores workspace-level serve policy.
    const untrustedProvider = createWorkspaceProvidersStatusProvider({
      env: { OPENAI_API_KEY: 'sk-test' },
      workspaceTrusted: false,
    });
    const untrusted = await untrustedProvider(workspaceDir, false);
    expect(untrusted.newSessionPolicy).toBeUndefined();
  });
});
