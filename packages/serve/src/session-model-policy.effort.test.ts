/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import {
  loadSettings,
  SettingScope,
} from '@qwen-code/settings/config/settings.js';
import {
  clampEffortForModel,
  isSessionEffortPolicy,
  isSessionModelPolicy,
  isSessionPolicyKey,
  policyOptions,
  prepareSubSessionPolicy,
  readsInheritedSubSessionPolicy,
  resolveEffortForModel,
  resolveSessionModelPolicy,
  type ModelEffortCapabilities,
} from './session-model-policy.js';
import { createSubSessionLauncher } from './create-sub-session.js';
import {
  makeFakeBridge,
  turnComplete,
} from './__tests__/create-sub-session-fakes.js';
import {
  makeApp,
  makeQualifiedApp,
} from './routes/workspace-settings.test-helpers.js';

vi.mock('@qwen-code/settings/config/settings.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/settings/config/settings.js')
    >();
  const loadSettings = vi.fn();
  return { ...actual, loadSettings, readSettingsSnapshot: loadSettings };
});

const modelProviders = {
  openai: [
    { id: 'gpt-5.4', name: 'GPT-5.4', baseUrl: 'https://api.example/v1' },
    {
      id: 'gpt-5.4-pro',
      name: 'GPT-5.4 Pro',
      baseUrl: 'https://api.example/v1',
    },
    { id: 'qwen4-max', name: 'Qwen4 Max', baseUrl: 'https://api.example/v1' },
    {
      id: 'qwen3.7-plus',
      name: 'Qwen3.7 Plus',
      baseUrl: 'https://api.example/v1',
    },
    { id: 'qwen-turbo', name: 'Qwen Turbo', baseUrl: 'https://api.example/v1' },
  ],
};

function channelForModelId(modelId: string): string {
  const loaded = {
    merged: { modelProviders },
    user: { settings: {} },
    workspace: { settings: {} },
  } as never;
  const match = policyOptions(loaded, 'serve.newSessionModel', {}).find((opt) =>
    opt.label.includes(modelId),
  );
  if (!match) throw new Error(`missing option for ${modelId}`);
  return match.value;
}

const gpt54Channel = channelForModelId('GPT-5.4 ·');
const gpt54ProChannel = channelForModelId('GPT-5.4 Pro');
const qwen4MaxChannel = channelForModelId('Qwen4 Max');
const qwen37PlusChannel = channelForModelId('Qwen3.7 Plus');
const qwenTurboChannel = channelForModelId('Qwen Turbo');

function seedSettings(opts: {
  userServe?: Record<string, unknown>;
  workspaceServe?: Record<string, unknown>;
  defaultModel?: string;
  userModelProviders?: Record<string, unknown>;
}) {
  const providers = opts.userModelProviders ?? modelProviders;
  const userSettings: Record<string, unknown> = {
    security: { auth: { selectedType: 'openai' } },
    modelProviders: providers,
    ...(opts.defaultModel ? { model: { name: opts.defaultModel } } : {}),
    ...(opts.userServe ? { serve: opts.userServe } : {}),
  };
  const workspaceSettings: Record<string, unknown> = {
    ...(opts.workspaceServe ? { serve: opts.workspaceServe } : {}),
  };
  return makeApp({ userSettings, workspaceSettings });
}

function makeSubLauncher(opts: {
  callerModel?: string;
  callerEffort?: string;
  userServe?: Record<string, unknown>;
  workspaceServe?: Record<string, unknown>;
  defaultModel?: string;
  trusted?: boolean;
}) {
  seedSettings({
    userServe: opts.userServe,
    workspaceServe: opts.workspaceServe,
    defaultModel: opts.defaultModel ?? 'gpt-5.4',
  });
  const fake = makeFakeBridge({
    events: (id) => [turnComplete(id)],
    canAcceptBackgroundNotifications: true,
  });
  const configOptions: Array<{ id: string; currentValue: string }> = [
    { id: 'model', currentValue: opts.callerModel ?? 'claude-opus(anthropic)' },
  ];
  if (opts.callerEffort !== undefined) {
    configOptions.push({
      id: 'reasoning_effort',
      currentValue: opts.callerEffort,
    });
  }
  vi.mocked(fake.bridge.getSessionContextStatus).mockResolvedValue({
    state: { configOptions },
    canAcceptBackgroundNotifications: true,
  } as never);
  const launcher = createSubSessionLauncher({
    getBridge: () => fake.bridge,
    boundWorkspace: '/target',
    isTrusted: () => opts.trusted ?? true,
    modelPolicyEnv: { TARGET: 'yes' },
  });
  return { fake, launcher };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('session policy key helpers', () => {
  it('classifies model and effort policy keys accurately', () => {
    expect(isSessionModelPolicy('serve.newSessionModel')).toBe(true);
    expect(isSessionModelPolicy('serve.subSessionModel')).toBe(true);
    expect(isSessionModelPolicy('serve.newSessionEffort')).toBe(false);
    expect(isSessionEffortPolicy('serve.newSessionEffort')).toBe(true);
    expect(isSessionEffortPolicy('serve.subSessionEffort')).toBe(true);
    expect(isSessionEffortPolicy('serve.newSessionModel')).toBe(false);
    for (const key of [
      'serve.newSessionModel',
      'serve.subSessionModel',
      'serve.newSessionEffort',
      'serve.subSessionEffort',
    ]) {
      expect(isSessionPolicyKey(key)).toBe(true);
    }
    expect(isSessionPolicyKey('model.reasoningEffort')).toBe(false);
  });
});

describe('resolveEffortForModel & clampEffortForModel', () => {
  const unsupported: ModelEffortCapabilities = {
    supported: false,
    toggleOnly: false,
    canDisable: false,
    efforts: [],
  };
  const gpt54: ModelEffortCapabilities = {
    supported: true,
    toggleOnly: false,
    canDisable: true,
    efforts: ['low', 'medium', 'high', 'xhigh'],
  };
  const mandatory: ModelEffortCapabilities = {
    supported: true,
    toggleOnly: false,
    canDisable: false,
    efforts: ['medium', 'high', 'xhigh'],
  };
  const noMedium: ModelEffortCapabilities = {
    supported: true,
    toggleOnly: false,
    canDisable: true,
    efforts: ['low', 'high', 'xhigh'],
  };
  const twoTiers: ModelEffortCapabilities = {
    supported: true,
    toggleOnly: false,
    canDisable: true,
    efforts: ['low', 'high'],
  };
  const unsorted: ModelEffortCapabilities = {
    ...gpt54,
    canDisable: false,
    efforts: ['max', 'low', 'medium'],
  };
  const toggleOnly: ModelEffortCapabilities = {
    supported: true,
    toggleOnly: true,
    canDisable: true,
    efforts: [],
  };
  const mandatoryToggleOnly: ModelEffortCapabilities = {
    supported: true,
    toggleOnly: true,
    canDisable: false,
    efforts: [],
  };

  it('returns undefined for any policy or inherited effort when reasoning is unsupported', () => {
    for (const policy of [
      'default',
      'model-default',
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
    ]) {
      expect(resolveEffortForModel(policy, unsupported)).toBeUndefined();
    }
    for (const effort of ['default', 'none', 'low', 'max'] as const) {
      expect(clampEffortForModel(effort, unsupported)).toBeUndefined();
    }
  });

  it.each<
    [
      Parameters<typeof resolveEffortForModel>[0],
      ModelEffortCapabilities,
      string | undefined,
    ]
  >([
    ['default', gpt54, undefined],
    ['model-default', gpt54, undefined],
    ['last-used', gpt54, undefined],
    ['inherit', gpt54, undefined],
    ['lowest', gpt54, 'none'],
    ['balanced', gpt54, 'medium'],
    ['highest', gpt54, 'xhigh'],
    ['none', gpt54, 'none'],
    ['max', gpt54, 'xhigh'],
    ['balanced', noMedium, 'high'],
    ['balanced', twoTiers, 'low'],
    ['medium', noMedium, 'high'],
    ['lowest', mandatory, 'medium'],
    ['none', mandatory, 'medium'],
    ['low', mandatory, 'medium'],
    ['highest', mandatory, 'xhigh'],
    ['lowest', toggleOnly, 'none'],
    ['none', toggleOnly, 'none'],
    ['balanced', toggleOnly, 'default'],
    ['highest', toggleOnly, 'default'],
    ['high', toggleOnly, 'default'],
    ['lowest', unsorted, 'low'],
    ['balanced', unsorted, 'medium'],
    ['highest', unsorted, 'max'],
    ['lowest', mandatoryToggleOnly, undefined],
    ['none', mandatoryToggleOnly, undefined],
    ['balanced', mandatoryToggleOnly, 'default'],
    ['highest', mandatoryToggleOnly, 'default'],
  ])('resolveEffortForModel(%s) -> %s (%#)', (policy, caps, expected) => {
    expect(resolveEffortForModel(policy, caps)).toBe(expected);
  });

  it('clamps inherited and toggleOnly efforts without emitting invalid tiers', () => {
    expect(clampEffortForModel('none', mandatory)).toBe('medium');
    expect(clampEffortForModel('default', toggleOnly)).toBe('default');
  });
});

describe('new-session model and effort policy resolution', () => {
  it('merges workspace over user scope and ignores workspace when untrusted', async () => {
    seedSettings({
      defaultModel: 'gpt-5.4',
      userServe: {
        newSessionModel: gpt54Channel,
        newSessionEffort: 'highest',
      },
      workspaceServe: {
        newSessionEffort: 'lowest',
      },
    });
    expect(await resolveSessionModelPolicy('/target', {})).toEqual({
      modelServiceId: 'gpt-5.4(openai)',
      reasoningEffort: 'none',
    });

    // Untrusted workspace must ignore workspace override and fall back to user.
    expect(
      await resolveSessionModelPolicy('/target', {}, undefined, {
        workspaceTrusted: false,
      }),
    ).toEqual({
      modelServiceId: 'gpt-5.4(openai)',
      reasoningEffort: 'xhigh',
    });

    // Explicit workspace 'default' overrides a user pinned model.
    seedSettings({
      defaultModel: 'gpt-5.4',
      userServe: { newSessionModel: gpt54Channel },
      workspaceServe: { newSessionModel: 'default' },
    });
    expect(await resolveSessionModelPolicy('/target', {})).toBeUndefined();

    seedSettings({
      defaultModel: 'gpt-5.4',
      userServe: {
        newSessionModel: `  ${gpt54Channel}  `,
        newSessionEffort: 'high',
      },
      workspaceServe: {
        newSessionModel: '   ',
        newSessionEffort: 'bogus',
      },
    });
    expect(await resolveSessionModelPolicy('/target', {})).toEqual({
      modelServiceId: 'gpt-5.4(openai)',
      reasoningEffort: 'high',
    });
  });

  it('accepts last-used and inherit without failing and composes effort on default chat model', async () => {
    seedSettings({
      defaultModel: 'gpt-5.4',
      userServe: { newSessionModel: 'last-used' },
    });
    expect(await resolveSessionModelPolicy('/target', {})).toBeUndefined();

    seedSettings({
      defaultModel: 'gpt-5.4',
      userServe: { newSessionModel: 'inherit', newSessionEffort: 'max' },
    });
    expect(await resolveSessionModelPolicy('/target', {})).toEqual({
      modelServiceId: 'gpt-5.4(openai)',
      reasoningEffort: 'xhigh',
    });
  });

  it.each([
    {
      defaultModel: 'qwen-turbo',
      workspaceServe: { newSessionEffort: 'high' },
    },
    {
      userModelProviders: {
        openai: [{ id: 'vision-only', visionOnly: true }],
      },
      workspaceServe: { newSessionEffort: 'high' },
    },
    {
      userModelProviders: {},
      workspaceServe: { newSessionEffort: 'high' },
    },
  ])(
    'omits startupConfig when effort-only policy targets a non-reasoning or missing default model (%#)',
    async (opts) => {
      seedSettings(opts);
      expect(await resolveSessionModelPolicy('/target', {})).toBeUndefined();
    },
  );

  it.each([
    [
      gpt54ProChannel,
      'lowest',
      { modelServiceId: 'gpt-5.4-pro(openai)', reasoningEffort: 'medium' },
    ],
    [
      qwen4MaxChannel,
      'balanced',
      { modelServiceId: 'qwen4-max(openai)', reasoningEffort: 'high' },
    ],
    [
      qwen37PlusChannel,
      'high',
      { modelServiceId: 'qwen3.7-plus(openai)', reasoningEffort: 'default' },
    ],
    [qwenTurboChannel, 'high', { modelServiceId: 'qwen-turbo(openai)' }],
  ])(
    'applies effort clamping and stripping on pinned primary models across capability profiles (%#)',
    async (channel, effort, expected) => {
      seedSettings({
        workspaceServe: {
          newSessionModel: channel,
          newSessionEffort: effort,
        },
      });
      expect(await resolveSessionModelPolicy('/target', {})).toEqual(expected);
    },
  );
});

describe('sub-session effort policy and cross-model P0 clamping', () => {
  const launchInfo = {
    callerSessionId: 'parent',
    prompt: 'work',
    completion: 'first-turn' as const,
  };

  async function launchStartupConfig(
    opts: Parameters<typeof makeSubLauncher>[0],
    mode: 'launch' | 'person' = 'launch',
  ) {
    const { fake, launcher } = makeSubLauncher(opts);
    try {
      if (mode === 'person') {
        await launcher.launchForPerson({
          callerSessionId: 'parent',
          prompt: 'person task',
        });
      } else {
        await launcher.launch(launchInfo);
      }
      return fake.spawns[0]?.startupConfig;
    } finally {
      launcher.stop();
    }
  }

  it('uses the target default model for a remote effort-only launch', async () => {
    const { fake, launcher } = makeSubLauncher({ defaultModel: 'gpt-5.4' });
    vi.mocked(fake.bridge.getSessionContextStatus).mockResolvedValue({
      state: { modes: { currentModeId: ApprovalMode.DEFAULT } },
    } as never);
    try {
      await launcher.launchForRemoteCaller(
        { ...launchInfo, reasoningEffort: 'high' },
        {
          approvalMode: ApprovalMode.DEFAULT,
          assertCurrent: vi.fn(),
          deliverCompletion: vi.fn(),
        },
      );
      expect(fake.spawns[0]?.startupConfig).toEqual({
        modelServiceId: 'gpt-5.4(openai)',
        reasoningEffort: 'high',
      });
    } finally {
      launcher.stop();
    }
  });

  it('keeps the caller model for a local effort-only launch', async () => {
    const { fake, launcher } = makeSubLauncher({
      callerModel: 'claude-opus(anthropic)',
      defaultModel: 'gpt-5.4',
    });
    try {
      await launcher.launch({ ...launchInfo, reasoningEffort: 'low' });
      expect(fake.spawns[0]?.startupConfig).toEqual({
        modelServiceId: 'claude-opus(anthropic)',
        reasoningEffort: 'low',
      });
    } finally {
      launcher.stop();
    }
  });

  it('returns only the pinned model when the launcher will supply effort', async () => {
    seedSettings({
      workspaceServe: {
        subSessionModel: gpt54Channel,
        subSessionEffort: 'lowest',
      },
    });
    const policy = await prepareSubSessionPolicy(
      '/target',
      {},
      async () => undefined,
    );
    expect(
      await policy?.finalize({
        modelOnly: true,
        callerStartupConfig: { modelServiceId: 'claude-opus(anthropic)' },
      }),
    ).toEqual({ modelServiceId: 'gpt-5.4(openai)' });
  });

  it('applies explicit effort to the pinned model without policy clamping', async () => {
    const { fake, launcher } = makeSubLauncher({
      workspaceServe: {
        subSessionModel: gpt54Channel,
        subSessionEffort: 'lowest',
      },
    });
    try {
      await launcher.launch({ ...launchInfo, reasoningEffort: 'max' });
      expect(fake.spawns[0]?.startupConfig).toEqual({
        modelServiceId: 'gpt-5.4(openai)',
        reasoningEffort: 'max',
      });
    } finally {
      launcher.stop();
    }
  });

  it('clamps parent effort to target model capabilities instead of sending unsupported tiers (P0)', async () => {
    expect({
      startupConfig: await launchStartupConfig({
        callerEffort: 'max',
        workspaceServe: { subSessionModel: gpt54Channel },
      }),
    }).toMatchObject({
      startupConfig: {
        modelServiceId: 'gpt-5.4(openai)',
        reasoningEffort: 'xhigh',
      },
    });
  });

  it('omits parent effort when pinned sub-session model does not support reasoning (P0)', async () => {
    expect(
      await launchStartupConfig({
        callerEffort: 'high',
        workspaceServe: { subSessionModel: qwenTurboChannel },
      }),
    ).toEqual({
      modelServiceId: 'qwen-turbo(openai)',
    });
  });

  it('maps parent none to minimum tier on mandatory-thinking child and tier to default on toggleOnly child', async () => {
    expect(
      await launchStartupConfig({
        callerEffort: 'none',
        workspaceServe: { subSessionModel: gpt54ProChannel },
      }),
    ).toEqual({
      modelServiceId: 'gpt-5.4-pro(openai)',
      reasoningEffort: 'medium',
    });
    expect(
      await launchStartupConfig({
        callerEffort: 'high',
        workspaceServe: { subSessionModel: qwen37PlusChannel },
      }),
    ).toEqual({
      modelServiceId: 'qwen3.7-plus(openai)',
      reasoningEffort: 'default',
    });
  });

  it('drops caller effort when serve.subSessionEffort is model-default', async () => {
    expect(
      await launchStartupConfig({
        callerModel: 'gpt-5.4(openai)',
        callerEffort: 'high',
        workspaceServe: { subSessionEffort: 'model-default' },
      }),
    ).toEqual({
      modelServiceId: 'gpt-5.4(openai)',
    });
  });

  it('applies fixed/semantic subSessionEffort uniformly to create_sub_session and Web Shell person sends', async () => {
    const { fake, launcher } = makeSubLauncher({
      defaultModel: 'gpt-5.4',
      callerModel: 'gpt-5.4(openai)',
      callerEffort: 'high',
      userServe: { subSessionEffort: 'lowest' },
    });
    try {
      await launcher.launch(launchInfo);
      expect(fake.spawns[0]?.startupConfig).toEqual({
        modelServiceId: 'gpt-5.4(openai)',
        reasoningEffort: 'none',
      });

      await launcher.launchForPerson({
        callerSessionId: 'parent',
        prompt: 'person task',
      });
      expect(fake.spawns[1]?.startupConfig).toEqual({
        modelServiceId: 'gpt-5.4(openai)',
        reasoningEffort: 'none',
      });
    } finally {
      launcher.stop();
    }
  });

  it('supports subSessionEffort=inherit on person sends with clamping to the default chat model', async () => {
    expect(
      await launchStartupConfig(
        {
          defaultModel: 'gpt-5.4',
          callerEffort: 'max',
          workspaceServe: { subSessionEffort: 'inherit' },
        },
        'person',
      ),
    ).toEqual({
      modelServiceId: 'gpt-5.4(openai)',
      reasoningEffort: 'xhigh',
    });
  });

  it('detects user-scope inherit in readsInheritedSubSessionPolicy and respects workspace override', () => {
    seedSettings({ userServe: { subSessionModel: 'inherit' } });
    expect(readsInheritedSubSessionPolicy('/target')).toBe(true);

    seedSettings({
      userServe: { subSessionModel: 'inherit' },
      workspaceServe: { subSessionModel: 'default' },
    });
    expect(readsInheritedSubSessionPolicy('/target')).toBe(false);
    expect(readsInheritedSubSessionPolicy('/target', false)).toBe(true);
  });

  it('applies user-scope sub-session policy in an untrusted workspace', async () => {
    expect(
      await launchStartupConfig({
        trusted: false,
        callerEffort: 'low',
        userServe: {
          subSessionModel: gpt54Channel,
          subSessionEffort: 'highest',
        },
      }),
    ).toEqual({
      modelServiceId: 'gpt-5.4(openai)',
      reasoningEffort: 'xhigh',
    });
  });
});

describe('workspace-settings routes for two-scope session model & effort policies', () => {
  it('exposes all 4 policy keys with workspace-over-user precedence and unavailable masking on either scope', async () => {
    const { app, persistSetting } = seedSettings({
      userServe: {
        newSessionModel: 'stale-user-channel',
        newSessionEffort: 'highest',
        subSessionEffort: 'balanced',
      },
      workspaceServe: {
        newSessionModel: gpt54Channel,
        newSessionEffort: ' lowest ',
      },
    });
    const res = await request(app).get('/workspace/settings').expect(200);
    const byKey = new Map<string, Record<string, unknown>>(
      res.body.settings.map((entry: Record<string, unknown>) => [
        String(entry['key']),
        entry,
      ]),
    );

    const newModel = byKey.get('serve.newSessionModel')!;
    expect(newModel).toMatchObject({
      writableScopes: ['workspace', 'user'],
      values: {
        effective: gpt54Channel,
        userEffective: 'unavailable',
        user: 'unavailable',
        workspace: gpt54Channel,
      },
    });
    expect(
      (newModel['options'] as Array<{ value: string }>).map((o) => o.value),
    ).toContain('unavailable');

    expect(byKey.get('serve.newSessionEffort')).toMatchObject({
      type: 'enum',
      writableScopes: ['workspace', 'user'],
      values: {
        effective: 'lowest',
        userEffective: 'highest',
        user: 'highest',
        workspace: 'lowest',
      },
    });
    expect(byKey.get('serve.subSessionEffort')).toMatchObject({
      type: 'enum',
      writableScopes: ['workspace', 'user'],
      values: {
        effective: 'balanced',
        userEffective: 'balanced',
        user: 'balanced',
      },
    });

    await request(app)
      .post('/workspace/settings')
      .send({ key: 'serve.newSessionModel', scope: 'user', value: 'last-used' })
      .expect(200);
    await request(app)
      .post('/workspace/settings')
      .send({
        key: 'serve.newSessionModel',
        scope: 'workspace',
        value: 'inherit',
      })
      .expect(200);
    await request(app)
      .post('/workspace/settings')
      .send({ key: 'serve.newSessionEffort', scope: 'user', value: 'balanced' })
      .expect(200);
    expect(persistSetting).toHaveBeenLastCalledWith(
      '/workspace',
      SettingScope.User,
      'serve.newSessionEffort',
      'balanced',
    );

    await request(app)
      .post('/workspace/settings')
      .send({
        key: 'serve.newSessionEffort',
        scope: 'workspace',
        value: 'model-default',
      })
      .expect(400);
    await request(app)
      .post('/workspace/settings')
      .send({
        key: 'serve.subSessionEffort',
        scope: 'workspace',
        value: 'last-used',
      })
      .expect(400);
  });

  it('enforces workspace-only writes on the qualified route and hides all 4 policy keys on SSH workspaces', async () => {
    seedSettings({});
    const qualified = makeQualifiedApp({ effectiveEnv: { TARGET: 'yes' } });
    await request(qualified.app)
      .post('/workspaces/secondary/settings')
      .send({ key: 'serve.subSessionEffort', scope: 'workspace', value: 'low' })
      .expect(200);
    expect(qualified.persistSetting).toHaveBeenCalledWith(
      '/selected-workspace',
      SettingScope.Workspace,
      'serve.subSessionEffort',
      'low',
      expect.any(Function),
    );
    await request(qualified.app)
      .post('/workspaces/secondary/settings')
      .send({ key: 'serve.subSessionEffort', scope: 'user', value: 'low' })
      .expect(400);

    const ssh = makeQualifiedApp({ sibling: 'ssh' });
    const sshGet = await request(ssh.app)
      .get('/workspaces/secondary/settings')
      .expect(200);
    const sshKeys = sshGet.body.settings.map((row: { key: string }) => row.key);
    for (const key of [
      'serve.newSessionModel',
      'serve.subSessionModel',
      'serve.newSessionEffort',
      'serve.subSessionEffort',
    ]) {
      expect(sshKeys).not.toContain(key);
    }
    await request(ssh.app)
      .post('/workspaces/secondary/settings')
      .send({ key: 'serve.newSessionEffort', scope: 'workspace', value: 'low' })
      .expect(400);
    expect(loadSettings).toHaveBeenCalled();
  });
});
