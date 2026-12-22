/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import {
  loadSettings,
  SettingScope,
} from '@qwen-code/settings/config/settings.js';
import { channelEndpointDigest } from '@qwen-code/serve/support/utils/acpModelUtils.js';
import {
  makeApp,
  makeQualifiedApp,
} from './routes/workspace-settings.test-helpers.js';
import {
  makeFakeBridge,
  turnComplete,
} from './__tests__/create-sub-session-fakes.js';
import { createSubSessionLauncher } from './create-sub-session.js';
import {
  confirmedModelChannel,
  createsThreadSession,
  policyOptions,
  resolveConfirmedModelChannel,
  resolveSessionModelPolicy,
  validPolicyWrite,
} from './session-model-policy.js';

vi.mock('@qwen-code/settings/config/settings.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/settings/config/settings.js')
    >();
  const loadSettings = vi.fn();
  return { ...actual, loadSettings, readSettingsSnapshot: loadSettings };
});

const baseUrl = 'https://gateway.example/v1';
const userSettings = {
  modelProviders: {
    openai: [
      { id: 'chat', name: 'Chat', baseUrl, envKey: 'LOCAL_KEY' },
      {
        id: 'other',
        name: 'Other',
        baseUrl: 'https://user:secret@other.example/v1?token=value',
      },
    ],
  },
};
const models = {
  currentModelId: 'chat(openai)',
  pendingModelId: 'other(openai)',
  availableModels: [
    {
      modelId: 'chat(openai)',
      _meta: {
        authType: 'openai',
        baseModelId: 'chat',
        baseUrl,
        envKey: 'LOCAL_KEY',
        isRuntime: false,
      },
    },
  ],
};
const pin = confirmedModelChannel(models)!;
const primary = 'serve.newSessionModel';
const child = 'serve.subSessionModel';
const info = {
  callerSessionId: 'parent',
  prompt: 'task',
  completion: 'first-turn' as const,
};
function setup(subSessionModel?: string) {
  makeApp({
    userSettings,
    workspaceSettings: { serve: { newSessionModel: pin, subSessionModel } },
  });
  const fake = makeFakeBridge({
    events: (id) => [turnComplete(id)],
    canAcceptBackgroundNotifications: true,
  });
  vi.mocked(fake.bridge.getSessionContextStatus).mockResolvedValue({
    state: {
      models,
      configOptions: [
        { id: 'model', currentValue: 'parent(openai)' },
        { id: 'reasoning_effort', currentValue: 'high' },
      ],
    },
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

describe('workspace session model policy', () => {
  it('treats forced-thread creation requests as fresh threads', () => {
    expect(createsThreadSession('thread', {})).toBe(true);
    expect(createsThreadSession(undefined, { branch: { name: 'b' } })).toBe(
      true,
    );
    expect(createsThreadSession('single', { worktree: {} })).toBe(true);
    expect(createsThreadSession(undefined, { planMode: true })).toBe(true);
    expect(createsThreadSession('single', { planMode: false })).toBe(false);
    expect(createsThreadSession(undefined, { automaticMemory: 'off' })).toBe(
      true,
    );
    expect(createsThreadSession('single', { automaticMemory: 'on' })).toBe(
      false,
    );
    expect(createsThreadSession(undefined, {}, 'session-id')).toBe(true);
    expect(createsThreadSession(undefined, {})).toBe(false);
    expect(
      createsThreadSession('single', { branch: null, worktree: null }),
    ).toBe(false);
  });
  it('serves opaque chat choices and enforces the selected workspace on write', async () => {
    makeApp({ userSettings });
    const { app, persistSetting } = makeQualifiedApp({
      effectiveEnv: { TARGET: 'yes' },
    });
    const path = '/workspaces/secondary/settings';
    const res = await request(app).get(path).expect(200);
    const rows = res.body.settings.filter((row: { key: string }) =>
      [primary, child].includes(row.key),
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      type: 'enum',
      writableScopes: ['workspace', 'user'],
      options: expect.arrayContaining([
        expect.objectContaining({ value: 'last-used' }),
        expect.objectContaining({ value: 'inherit' }),
        expect.objectContaining({ value: pin }),
      ]),
    });
    expect(JSON.stringify(rows)).not.toMatch(
      /secret|token=value|gateway.example|LOCAL_KEY/,
    );
    expect(
      rows[0].options.some((option: { label: string }) =>
        option.label.includes('qwen-oauth'),
      ),
    ).toBe(false);
    for (const [key, value] of [
      [primary, 'model-default'],
      [child, 'last-used'],
      [child, 'chat'],
      [child, 'stale'],
    ])
      await request(app)
        .post(path)
        .send({ key, value, scope: 'workspace' })
        .expect(400);
    expect(persistSetting).not.toHaveBeenCalled();
    await request(app)
      .post(path)
      .send({ key: child, value: pin, scope: 'user' })
      .expect(400);
    expect(persistSetting).not.toHaveBeenCalled();
    await request(app)
      .post(path)
      .send({ key: child, value: pin, scope: 'workspace' })
      .expect(200);
    expect(loadSettings).toHaveBeenCalledWith(
      '/selected-workspace',
      expect.objectContaining({
        environment: { TARGET: 'yes' },
        tolerateUnsupportedVersion: true,
      }),
    );
    expect(persistSetting).toHaveBeenCalledWith(
      '/selected-workspace',
      SettingScope.Workspace,
      child,
      pin,
      expect.any(Function),
    );
  });
  it('allows global policy writes on the primary route and masks stale workspace values', async () => {
    const { app, persistSetting } = makeApp({
      userSettings,
      workspaceSettings: { serve: { subSessionModel: 'secret' } },
    });
    const path = '/workspace/settings';
    await request(app)
      .post(path)
      .send({ key: child, value: 'inherit', scope: 'user' })
      .expect(200);
    expect(persistSetting).toHaveBeenCalledWith(
      '/workspace',
      SettingScope.User,
      child,
      'inherit',
    );
    const res = await request(app).get(path).expect(200);
    expect(
      res.body.settings.find((row: { key: string }) => row.key === child)
        .values,
    ).toEqual({
      effective: 'unavailable',
      userEffective: 'default',
      workspace: 'unavailable',
    });
  });
  it.each([pin, 'inherit'])(
    'selects a non-persisting startup channel: %s',
    async (policy) => {
      const { launcher, fake } = setup(policy);
      await launcher.launch(info);
      expect(fake.spawns[0]).toMatchObject({
        startupConfig: {
          modelServiceId: 'chat(openai)',
          reasoningEffort: 'high',
        },
      });
      expect(fake.spawns[0]).not.toHaveProperty('modelServiceId');
      expect(fake.prompts).toHaveLength(1);
      expect(loadSettings).toHaveBeenCalledWith('/target', {
        environment: { TARGET: 'yes' },
        workspaceTrusted: true,
        tolerateUnsupportedVersion: true,
      });
      launcher.stop();
    },
  );
  it('applies the child policy to person sends that create a sub-session', async () => {
    const { launcher, fake } = setup(pin);
    const launched = await launcher.launchForPerson({
      callerSessionId: 'parent',
      prompt: 'task',
    });
    expect(fake.spawns[0]).toMatchObject({
      startupConfig: { modelServiceId: 'chat(openai)' },
      sourceType: 'workspace_send',
    });
    expect(fake.spawns[0]).not.toHaveProperty('modelServiceId');
    expect(launched.sessionId).toBeTruthy();
    launcher.stop();
  });
  it('keeps caller selection when policy settings cannot be read', async () => {
    const { launcher, fake } = setup();
    vi.mocked(loadSettings).mockImplementationOnce(() => {
      throw new Error('unsupported settings version');
    });
    expect(await resolveSessionModelPolicy('/target', {})).toBeUndefined();
    vi.mocked(loadSettings).mockImplementationOnce(() => {
      throw new SyntaxError('malformed settings');
    });
    await launcher.launch(info);
    expect(fake.spawns).toHaveLength(1);
    expect(fake.spawns[0]).toMatchObject({
      startupConfig: {
        modelServiceId: 'parent(openai)',
        reasoningEffort: 'high',
      },
    });
    launcher.stop();
  });
  it('keeps the child default independent from the new thread default', async () => {
    const { launcher, fake } = setup();
    expect(await resolveSessionModelPolicy('/target', {})).toEqual({
      modelServiceId: 'chat(openai)',
    });
    await launcher.launch(info);
    expect(fake.spawns).toHaveLength(1);
    expect(fake.spawns[0]).toMatchObject({
      startupConfig: {
        modelServiceId: 'parent(openai)',
        reasoningEffort: 'high',
      },
    });
    launcher.stop();
  });
  it('keeps legacy explicit requests when no child policy is set', async () => {
    const { launcher, fake } = setup();
    await launcher.launch({ ...info, model: 'legacy' });
    expect(fake.spawns[0]).toMatchObject({ modelServiceId: 'legacy' });
    expect(fake.spawns[0]).not.toHaveProperty('startupConfig');
    launcher.stop();
  });
  it('hides pins on SSH workspaces and blocks workspace writes on untrusted workspaces while keeping user scope', async () => {
    makeApp({ userSettings });
    const { app, persistSetting } = makeQualifiedApp({ sibling: 'ssh' });
    const path = '/workspaces/secondary/settings';
    const res = await request(app).get(path).expect(200);
    expect(
      res.body.settings.map((row: { key: string }) => row.key),
    ).not.toContain(child);
    await request(app)
      .post(path)
      .send({ key: child, scope: 'workspace', value: pin })
      .expect(400);
    expect(persistSetting).not.toHaveBeenCalled();
    const untrusted = makeApp({
      userSettings,
      workspaceSettings: { serve: { newSessionModel: 'secret' } },
      isWorkspaceTrusted: () => false,
    });
    const untrustedGet = await request(untrusted.app)
      .get('/workspace/settings')
      .expect(200);
    const untrustedPrimary = untrustedGet.body.settings.find(
      (row: { key: string }) => row.key === primary,
    );
    expect(untrustedPrimary).toMatchObject({
      writableScopes: ['workspace', 'user'],
      values: { effective: 'default', userEffective: 'default' },
    });
    expect(untrustedPrimary.values).not.toHaveProperty('workspace');
    await request(untrusted.app)
      .post('/workspace/settings')
      .send({ key: child, scope: 'workspace', value: pin })
      .expect(403);
    expect(untrusted.persistSetting).not.toHaveBeenCalled();
    await request(untrusted.app)
      .post('/workspace/settings')
      .send({ key: child, scope: 'user', value: pin })
      .expect(200);
    expect(untrusted.persistSetting).toHaveBeenCalledWith(
      '/workspace',
      SettingScope.User,
      child,
      pin,
    );
  });
  it('hides and rejects primary effort policies when the policy env is unavailable', async () => {
    const { app, persistSetting } = makeApp({
      userSettings,
      policyEnvAvailable: () => false,
    });
    const res = await request(app).get('/workspace/settings').expect(200);
    const keys = res.body.settings.map((row: { key: string }) => row.key);
    expect(keys).not.toContain('serve.newSessionEffort');
    expect(keys).not.toContain('serve.subSessionEffort');
    await request(app)
      .post('/workspace/settings')
      .send({
        key: 'serve.newSessionEffort',
        scope: 'workspace',
        value: 'high',
      })
      .expect(400);
    expect(persistSetting).not.toHaveBeenCalled();
  });
  it('keeps explicit child models on the legacy create path when a policy is set', async () => {
    const { launcher, fake } = setup('stale');
    await launcher.launch({ ...info, model: 'other(openai)' });
    expect(fake.spawns[0]).toMatchObject({
      modelServiceId: 'other(openai)',
    });
    expect(fake.spawns[0]).not.toHaveProperty('startupConfig');
    await launcher.launch({
      ...info,
      model: '$runtime|openai|snapshot-1',
    });
    expect(fake.spawns[1]).toMatchObject({
      modelServiceId: '$runtime|openai|snapshot-1',
    });
    expect(fake.spawns[1]).not.toHaveProperty('startupConfig');
    await expect(launcher.launch(info)).rejects.toMatchObject({
      code: 'model_policy_rejected',
      message: expect.stringMatching(/unavailable/),
    });
    launcher.stop();
  });
  it('honors explicit selection under inherit when the parent cannot be confirmed', async () => {
    const { launcher, fake } = setup('inherit');
    const confirmed = vi.fn();
    Object.assign(fake.bridge, { getConfirmedSessionContextStatus: confirmed });
    vi.mocked(fake.bridge.getSessionContextStatus).mockResolvedValue({
      state: {},
    } as never);
    await launcher.launch({ ...info, model: 'other(openai)' });
    expect(fake.spawns[0]).toMatchObject({
      modelServiceId: 'other(openai)',
    });
    expect(fake.spawns[0]).not.toHaveProperty('startupConfig');
    expect(confirmed).not.toHaveBeenCalled();
    launcher.stop();
  });
  it('validates policy writes with a version-tolerant snapshot', () => {
    makeApp({ userSettings, workspaceSettings: { serve: {} } });
    expect(
      validPolicyWrite(
        '/workspace',
        { TARGET: 'yes' },
        child,
        'workspace',
        pin,
      ),
    ).toBe(true);
    expect(loadSettings).toHaveBeenLastCalledWith(
      '/workspace',
      expect.objectContaining({ tolerateUnsupportedVersion: true }),
    );
  });
  it('binds channel identity to effective endpoint overrides', async () => {
    const noBaseUrl = {
      merged: {
        security: { auth: { selectedType: 'openai' } },
        modelProviders: {
          openai: [{ id: 'chat', name: 'Chat', envKey: 'LOCAL_KEY' }],
        },
      },
      workspace: { settings: {} },
    } as never;
    const channelFor = (env: Record<string, string>, loaded = noBaseUrl) =>
      policyOptions(loaded, primary, env).find((option) =>
        option.label.startsWith('Chat · openai'),
      )?.value;
    const a = channelFor({ OPENAI_BASE_URL: 'https://a.example/v1' });
    const b = channelFor({ OPENAI_BASE_URL: 'https://b.example/v1' });
    expect(a).toBeTypeOf('string');
    expect(a).not.toBe(b);
    const queryA = channelFor({
      OPENAI_BASE_URL: 'https://a.example/v1?tenant=a#frag',
    });
    const queryB = channelFor({
      OPENAI_BASE_URL: 'https://a.example/v1?tenant=b',
    });
    expect(queryA).not.toBe(a);
    expect(queryB).not.toBe(a);
    expect(queryA).not.toBe(queryB);
    const confirmedChannelFor = (baseUrl: string | undefined) =>
      confirmedModelChannel({
        ...models,
        availableModels: [
          {
            modelId: models.currentModelId,
            _meta: {
              ...models.availableModels[0]!._meta,
              ...(baseUrl === undefined ? {} : { baseUrl }),
            },
          },
        ],
      });
    expect(confirmedChannelFor('https://user:secret@gateway.example/v1')).toBe(
      pin,
    );
    expect(
      confirmedChannelFor('https://gateway.example/v1?token=query'),
    ).not.toBe(pin);
    expect(confirmedChannelFor('https://a.example/v1?tenant=a#frag')).toBe(
      queryA,
    );
    expect(
      confirmedModelChannel({
        ...models,
        availableModels: [
          {
            modelId: models.currentModelId,
            _meta: {
              ...models.availableModels[0]!._meta,
              baseUrl: 'https://a.example/v1',
              channelBaseUrlDigest: channelEndpointDigest(
                'https://a.example/v1?tenant=a#frag',
              ),
            },
          },
        ],
      }),
    ).toBe(queryA);
    const malformedA = confirmedChannelFor('ftp://user:secret@a.example/v1');
    const malformedB = confirmedChannelFor('ftp://user:secret@b.example/v1');
    const missingBaseUrl = confirmedChannelFor(undefined);
    expect(typeof malformedA).toBe('string');
    expect(malformedA).not.toBe(malformedB);
    expect(malformedA).not.toBe(missingBaseUrl);
    expect(
      channelFor({ OPENAI_BASE_URL: 'ftp://user:secret@a.example/v1' }),
    ).toBe(malformedA);
    expect(
      channelFor({ OPENAI_BASE_URL: 'ftp://user:secret@b.example/v1' }),
    ).not.toBe(malformedA);
    const explicit = {
      merged: {
        security: { auth: { selectedType: 'openai' } },
        modelProviders: {
          openai: [
            {
              id: 'chat',
              name: 'Chat',
              baseUrl: 'https://fixed.example/v1',
              envKey: 'LOCAL_KEY',
            },
          ],
        },
      },
      workspace: { settings: {} },
    } as never;
    expect(
      channelFor({ OPENAI_BASE_URL: 'https://a.example/v1' }, explicit),
    ).toBe(channelFor({ OPENAI_BASE_URL: 'https://b.example/v1' }, explicit));
    vi.mocked(loadSettings).mockReturnValue(noBaseUrl);
    const defaultMetaModels = {
      currentModelId: 'chat(openai)',
      availableModels: [
        {
          modelId: 'chat(openai)',
          _meta: {
            authType: 'openai',
            baseModelId: 'chat',
            baseUrl: 'https://api.openai.com/v1',
            envKey: 'LOCAL_KEY',
            isRuntime: false,
          },
        },
      ],
    };
    expect(resolveConfirmedModelChannel(defaultMetaModels)).toBe(
      confirmedModelChannel(defaultMetaModels),
    );
    const qwenOauth = {
      merged: {
        security: { auth: { selectedType: 'qwen-oauth' } },
        modelProviders: {},
      },
      workspace: { settings: {} },
    } as never;
    expect(
      policyOptions(qwenOauth, primary, {}).some((option) =>
        option.label.includes('qwen-oauth'),
      ),
    ).toBe(true);
    const qwenWithBaseUrl = {
      merged: {
        security: {
          auth: {
            selectedType: 'qwen-oauth',
            baseUrl: 'https://gateway.example/v1',
          },
        },
        modelProviders: {},
      },
      workspace: { settings: {} },
    } as never;
    const qwenOption = policyOptions(qwenOauth, primary, {}).find((option) =>
      option.label.includes('qwen-oauth'),
    );
    expect(
      policyOptions(qwenWithBaseUrl, primary, {}).find((option) =>
        option.label.includes('qwen-oauth'),
      )?.value,
    ).toBe(qwenOption?.value);
    expect(
      policyOptions(noBaseUrl, primary, {}).some((option) =>
        option.label.includes('qwen-oauth'),
      ),
    ).toBe(false);
    const duplicateRoutes = {
      merged: {
        security: { auth: { selectedType: 'openai' } },
        modelProviders: {
          openai: [
            { id: 'chat', name: 'A', envKey: 'LOCAL_KEY' },
            {
              id: 'chat',
              name: 'B',
              baseUrl: 'https://api.openai.com/v1',
              envKey: 'LOCAL_KEY',
            },
          ],
        },
      },
      workspace: { settings: {} },
    } as never;
    const duplicateOptions = policyOptions(duplicateRoutes, primary, {});
    const duplicate = duplicateOptions.find((option) =>
      option.label.includes('openai'),
    );
    expect(duplicate).toBeDefined();
    expect(
      duplicateOptions.filter((option) => option.value === duplicate!.value),
    ).toHaveLength(1);
    const enforcedRoutes = {
      merged: {
        security: {
          auth: { selectedType: 'openai', enforcedType: 'openai' },
        },
        modelProviders: {
          openai: [
            {
              id: 'chat',
              name: 'Chat',
              baseUrl: 'https://gateway.example/v1',
              envKey: 'LOCAL_KEY',
            },
          ],
          gemini: [{ id: 'gem', name: 'Gem', envKey: 'GEM_KEY' }],
        },
      },
      workspace: { settings: {} },
    } as never;
    expect(
      policyOptions(enforcedRoutes, primary, {}).some((option) =>
        option.label.includes('gemini'),
      ),
    ).toBe(false);
    vi.mocked(loadSettings).mockReturnValue({
      merged: {
        security: { auth: { selectedType: 'openai' } },
        modelProviders: {
          openai: [
            { id: 'chat', name: 'A', envKey: 'LOCAL_KEY' },
            {
              id: 'chat',
              name: 'B',
              baseUrl: 'https://api.openai.com/v1',
              envKey: 'LOCAL_KEY',
            },
          ],
        },
      },
      workspace: {
        settings: { serve: { newSessionModel: duplicate!.value } },
      },
    } as never);
    expect(await resolveSessionModelPolicy('/target', {})).toEqual({
      modelServiceId: expect.any(String),
    });
  });
  it('leaves explicit child selectors on the legacy path under a stale policy', async () => {
    const { launcher, fake } = setup('stale');
    await launcher.launch({ ...info, model: ' other(openai) ' });
    expect(fake.spawns[0]).toMatchObject({
      modelServiceId: ' other(openai) ',
    });
    expect(fake.spawns[0]).not.toHaveProperty('startupConfig');
    launcher.stop();
  });
  it('uses the confirmed status reader and refuses a changing parent model', async () => {
    const { launcher, fake } = setup('inherit');
    const confirmed = vi
      .fn()
      .mockRejectedValue(
        new Error(
          'The session model changed during delegation. Retry the launch.',
        ),
      );
    Object.assign(fake.bridge, { getConfirmedSessionContextStatus: confirmed });
    await expect(launcher.launch(info)).rejects.toThrow(
      /changed during delegation/,
    );
    expect(confirmed).toHaveBeenCalledWith('parent');
    expect(fake.spawns).toHaveLength(0);
    launcher.stop();
  });
  it('refuses a missing parent or a same-name channel on another endpoint before spawn', async () => {
    const { launcher, fake } = setup('inherit');
    vi.mocked(fake.bridge.getSessionContextStatus).mockResolvedValue({
      state: {},
    } as never);
    await expect(launcher.launch(info)).rejects.toThrow(/confirm the parent/);
    const remoteCaller = {
      approvalMode: ApprovalMode.DEFAULT,
      assertCurrent: vi.fn(),
      deliverCompletion: vi.fn(),
    };
    await expect(
      launcher.launchForRemoteCaller(info, remoteCaller),
    ).rejects.toThrow(/confirm the parent/);
    await expect(
      launcher.launchForRemoteCaller(info, {
        ...remoteCaller,
        resolveParentModelChannel: async () =>
          confirmedModelChannel({
            ...models,
            availableModels: [
              {
                modelId: models.currentModelId,
                _meta: {
                  ...models.availableModels[0]!._meta,
                  baseUrl: 'https://another.example',
                },
              },
            ],
          }),
      }),
    ).rejects.toThrow(/unavailable/);
    expect(fake.spawns).toHaveLength(0);
    vi.mocked(fake.bridge.getSessionContextStatus).mockResolvedValue({
      state: {
        models,
        modes: { currentModeId: ApprovalMode.DEFAULT },
      },
    } as never);
    await launcher.launchForRemoteCaller(info, {
      ...remoteCaller,
      resolveParentModelChannel: async () => pin,
    });
    expect(fake.spawns[0]).toMatchObject({
      startupConfig: { modelServiceId: 'chat(openai)' },
    });
    launcher.stop();
  });
  it('resolves a remote inherited channel lazily, not for fixed policies', async () => {
    const remoteCaller = {
      approvalMode: ApprovalMode.DEFAULT,
      assertCurrent: vi.fn(),
      deliverCompletion: vi.fn(),
    };
    const inherit = setup('inherit');
    vi.mocked(inherit.fake.bridge.getSessionContextStatus).mockResolvedValue({
      state: { models, modes: { currentModeId: ApprovalMode.DEFAULT } },
    } as never);
    const lazyResolver = vi.fn().mockResolvedValue(pin);
    await inherit.launcher.launchForRemoteCaller(info, {
      ...remoteCaller,
      byPerson: true,
      resolveParentModelChannel: lazyResolver,
    });
    expect(lazyResolver).toHaveBeenCalledOnce();
    expect(inherit.fake.spawns[0]).toMatchObject({
      startupConfig: { modelServiceId: 'chat(openai)' },
    });
    inherit.launcher.stop();
    const fixed = setup(pin);
    vi.mocked(fixed.fake.bridge.getSessionContextStatus).mockResolvedValue({
      state: { models, modes: { currentModeId: ApprovalMode.DEFAULT } },
    } as never);
    const unusedResolver = vi.fn().mockResolvedValue(pin);
    await fixed.launcher.launchForRemoteCaller(info, {
      ...remoteCaller,
      resolveParentModelChannel: unusedResolver,
    });
    expect(unusedResolver).not.toHaveBeenCalled();
    expect(fixed.fake.spawns[0]).toMatchObject({
      startupConfig: { modelServiceId: 'chat(openai)' },
    });
    fixed.launcher.stop();
  });
});
