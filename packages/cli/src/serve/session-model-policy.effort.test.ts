/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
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
    isTrusted: () => true,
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

  it('maps semantic and fixed policies on tiered disableable models and clamps unsupported tiers', () => {
    expect(resolveEffortForModel('default', gpt54)).toBeUndefined();
    expect(resolveEffortForModel('model-default', gpt54)).toBeUndefined();
    expect(resolveEffortForModel('last-used', gpt54)).toBeUndefined();
    expect(resolveEffortForModel('inherit', gpt54)).toBeUndefined();
    expect(resolveEffortForModel('lowest', gpt54)).toBe('none');
    expect(resolveEffortForModel('balanced', gpt54)).toBe('medium');
    expect(resolveEffortForModel('highest', gpt54)).toBe('xhigh');
    expect(resolveEffortForModel('none', gpt54)).toBe('none');
    expect(resolveEffortForModel('max', gpt54)).toBe('xhigh');
    expect(resolveEffortForModel('balanced', noMedium)).toBe('high');
    expect(resolveEffortForModel('balanced', twoTiers)).toBe('low');
    expect(resolveEffortForModel('medium', noMedium)).toBe('high');
  });

  it('maps lowest/none to lowest supported tier on mandatory-thinking models', () => {
    expect(resolveEffortForModel('lowest', mandatory)).toBe('medium');
    expect(resolveEffortForModel('none', mandatory)).toBe('medium');
    expect(resolveEffortForModel('low', mandatory)).toBe('medium');
    expect(resolveEffortForModel('highest', mandatory)).toBe('xhigh');
    expect(clampEffortForModel('none', mandatory)).toBe('medium');
  });

  it('maps toggleOnly models to none or default without emitting invalid tiers', () => {
    expect(resolveEffortForModel('lowest', toggleOnly)).toBe('none');
    expect(resolveEffortForModel('none', toggleOnly)).toBe('none');
    expect(resolveEffortForModel('balanced', toggleOnly)).toBe('default');
    expect(resolveEffortForModel('highest', toggleOnly)).toBe('default');
    expect(resolveEffortForModel('high', toggleOnly)).toBe('default');
    expect(clampEffortForModel('default', toggleOnly)).toBe('default');

    expect(
      resolveEffortForModel('lowest', mandatoryToggleOnly),
    ).toBeUndefined();
    expect(resolveEffortForModel('none', mandatoryToggleOnly)).toBeUndefined();
    expect(resolveEffortForModel('balanced', mandatoryToggleOnly)).toBe(
      'default',
    );
    expect(resolveEffortForModel('highest', mandatoryToggleOnly)).toBe(
      'default',
    );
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

  it('omits startupConfig when effort-only policy targets a non-reasoning or missing default model', async () => {
    seedSettings({
      defaultModel: 'qwen-turbo',
      workspaceServe: { newSessionEffort: 'high' },
    });
    expect(await resolveSessionModelPolicy('/target', {})).toBeUndefined();

    seedSettings({
      userModelProviders: {
        openai: [{ id: 'vision-only', visionOnly: true }],
      },
      workspaceServe: { newSessionEffort: 'high' },
    });
    expect(await resolveSessionModelPolicy('/target', {})).toBeUndefined();

    seedSettings({
      userModelProviders: {},
      workspaceServe: { newSessionEffort: 'high' },
    });
    expect(await resolveSessionModelPolicy('/target', {})).toBeUndefined();
  });

  it('applies effort clamping and stripping on pinned primary models across capability profiles', async () => {
    seedSettings({
      workspaceServe: {
        newSessionModel: gpt54ProChannel,
        newSessionEffort: 'lowest',
      },
    });
    expect(await resolveSessionModelPolicy('/target', {})).toEqual({
      modelServiceId: 'gpt-5.4-pro(openai)',
      reasoningEffort: 'medium',
    });

    seedSettings({
      workspaceServe: {
        newSessionModel: qwen4MaxChannel,
        newSessionEffort: 'balanced',
      },
    });
    expect(await resolveSessionModelPolicy('/target', {})).toEqual({
      modelServiceId: 'qwen4-max(openai)',
      reasoningEffort: 'high',
    });

    seedSettings({
      workspaceServe: {
        newSessionModel: qwen37PlusChannel,
        newSessionEffort: 'high',
      },
    });
    expect(await resolveSessionModelPolicy('/target', {})).toEqual({
      modelServiceId: 'qwen3.7-plus(openai)',
      reasoningEffort: 'default',
    });

    seedSettings({
      workspaceServe: {
        newSessionModel: qwenTurboChannel,
        newSessionEffort: 'high',
      },
    });
    expect(await resolveSessionModelPolicy('/target', {})).toEqual({
      modelServiceId: 'qwen-turbo(openai)',
    });
  });
});

describe('sub-session effort policy and cross-model P0 clamping', () => {
  const launchInfo = {
    callerSessionId: 'parent',
    prompt: 'work',
    completion: 'first-turn' as const,
  };

  it('clamps parent effort to target model capabilities instead of sending unsupported tiers (P0)', async () => {
    const { fake, launcher } = makeSubLauncher({
      callerEffort: 'max',
      workspaceServe: { subSessionModel: gpt54Channel },
    });
    try {
      await launcher.launch(launchInfo);
      expect(fake.spawns[0]).toMatchObject({
        startupConfig: {
          modelServiceId: 'gpt-5.4(openai)',
          reasoningEffort: 'xhigh',
        },
      });
    } finally {
      launcher.stop();
    }
  });

  it('omits parent effort when pinned sub-session model does not support reasoning (P0)', async () => {
    const { fake, launcher } = makeSubLauncher({
      callerEffort: 'high',
      workspaceServe: { subSessionModel: qwenTurboChannel },
    });
    try {
      await launcher.launch(launchInfo);
      expect(fake.spawns[0]?.startupConfig).toEqual({
        modelServiceId: 'qwen-turbo(openai)',
      });
    } finally {
      launcher.stop();
    }
  });

  it('maps parent none to minimum tier on mandatory-thinking child and tier to default on toggleOnly child', async () => {
    const mandatoryRun = makeSubLauncher({
      callerEffort: 'none',
      workspaceServe: { subSessionModel: gpt54ProChannel },
    });
    try {
      await mandatoryRun.launcher.launch(launchInfo);
      expect(mandatoryRun.fake.spawns[0]?.startupConfig).toEqual({
        modelServiceId: 'gpt-5.4-pro(openai)',
        reasoningEffort: 'medium',
      });
    } finally {
      mandatoryRun.launcher.stop();
    }

    const toggleRun = makeSubLauncher({
      callerEffort: 'high',
      workspaceServe: { subSessionModel: qwen37PlusChannel },
    });
    try {
      await toggleRun.launcher.launch(launchInfo);
      expect(toggleRun.fake.spawns[0]?.startupConfig).toEqual({
        modelServiceId: 'qwen3.7-plus(openai)',
        reasoningEffort: 'default',
      });
    } finally {
      toggleRun.launcher.stop();
    }
  });

  it('drops caller effort when serve.subSessionEffort is model-default', async () => {
    const { fake, launcher } = makeSubLauncher({
      callerModel: 'gpt-5.4(openai)',
      callerEffort: 'high',
      workspaceServe: { subSessionEffort: 'model-default' },
    });
    try {
      await launcher.launch(launchInfo);
      expect(fake.spawns[0]?.startupConfig).toEqual({
        modelServiceId: 'gpt-5.4(openai)',
      });
    } finally {
      launcher.stop();
    }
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
    const { fake, launcher } = makeSubLauncher({
      defaultModel: 'gpt-5.4',
      callerEffort: 'max',
      workspaceServe: { subSessionEffort: 'inherit' },
    });
    try {
      await launcher.launchForPerson({
        callerSessionId: 'parent',
        prompt: 'person inherit',
      });
      expect(fake.spawns[0]?.startupConfig).toEqual({
        modelServiceId: 'gpt-5.4(openai)',
        reasoningEffort: 'xhigh',
      });
    } finally {
      launcher.stop();
    }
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
        newSessionEffort: 'lowest',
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
