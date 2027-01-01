/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { SUBSCRIPTION_SIGN_IN_REQUIRED_MESSAGE } from '@qwen-code/qwen-code-core/qwen/subscription-errors.js';
import { QwenSubscriptionSession } from '@qwen-code/qwen-code-core/qwen/subscription-session.js';
import {
  loadSettings,
  readSettingsSnapshot,
  SettingScope,
} from '@qwen-code/settings/config/settings.js';
import { MAX_VOICE_LANGUAGE_LENGTH } from '../validation-limits.js';
import {
  makeApp,
  makeQualifiedApp,
} from './workspace-settings.test-helpers.js';

vi.mock('@qwen-code/settings/config/settings.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/settings/config/settings.js')
    >();
  return { ...actual, loadSettings: vi.fn(), readSettingsSnapshot: vi.fn() };
});

const primary = '/workspace/settings';
const secondary = '/workspaces/secondary/settings';
const enabled = 'general.voice.enabled';
const language = 'general.voice.language';
const mode = 'general.voice.mode';
const model = {
  voiceModel: 'qwen3-asr-flash',
  modelProviders: {
    openai: [{ id: 'qwen3-asr-flash', baseUrl: 'https://example.com/v1' }],
  },
};

describe('dictation settings', () => {
  it('exposes only three leaves with unchanged defaults and separate layer values', async () => {
    vi.mocked(readSettingsSnapshot).mockReturnValue({
      merged: { general: { voice: { enabled: false } } },
      user: { settings: { general: { voice: { enabled: true } } } },
      workspace: { settings: { general: { voice: { enabled: false } } } },
      forScope: (scope: SettingScope) => ({
        settings:
          scope === SettingScope.User
            ? { general: { voice: { enabled: true } } }
            : {},
      }),
    } as never);
    const { app } = makeApp();
    const { body } = await request(app).get(primary).expect(200);
    expect(body.settings).not.toContainEqual(
      expect.objectContaining({
        key: expect.stringMatching(/^general\.voice/),
      }),
    );
    expect(body.dictationSettings).toMatchObject([
      {
        key: enabled,
        category: 'Model',
        default: false,
        values: {
          user: true,
          workspace: false,
          effective: false,
          userEffective: true,
        },
        writableScopes: ['workspace', 'user'],
      },
      {
        key: mode,
        category: 'Model',
        default: 'hold',
        options: [{ value: 'hold' }, { value: 'tap' }],
      },
      { key: language, category: 'Model', default: '' },
    ]);
    const scoped = await request(makeQualifiedApp().app)
      .get(secondary)
      .expect(200);
    expect(scoped.body.settings).not.toContainEqual(
      expect.objectContaining({
        key: expect.stringMatching(/^general\.voice/),
      }),
    );
    expect(scoped.body.dictationSettings).toContainEqual(
      expect.objectContaining({ key: enabled, writableScopes: ['workspace'] }),
    );
    const qualifiedPrimary = await request(makeQualifiedApp().app)
      .get('/workspaces/primary/settings')
      .expect(200);
    expect(qualifiedPrimary.body.dictationSettings).toContainEqual(
      expect.objectContaining({
        key: enabled,
        writableScopes: ['workspace', 'user'],
      }),
    );
    const untrusted = await request(
      makeApp({ isWorkspaceTrusted: () => false }).app,
    )
      .get(primary)
      .expect(200);
    expect(untrusted.body.dictationSettings).toBeUndefined();
  });

  it('offers only user writes when the workspace shares the user settings file', async () => {
    const home = {
      workspaceSettingsActive: false,
      merged: {},
      user: { settings: {} },
      workspace: { settings: {} },
      forScope: () => ({ settings: {} }),
    } as never;
    vi.mocked(readSettingsSnapshot).mockReturnValue(home);
    vi.mocked(loadSettings).mockReturnValue(home);
    const afterPersist = vi.fn();
    const { app, broadcastSettingsChanged } = makeApp({ afterPersist });
    const qualified = makeQualifiedApp();
    qualified.persistSettings.mockImplementation(async (_, writes) =>
      writes(home),
    );
    for (const [server, path] of [
      [app, primary],
      [qualified.app, secondary],
    ] as const) {
      const target = { scope: 'workspace', key: mode };
      await request(server)
        .post(path)
        .send({ ...target, value: 'tap' })
        .expect(403);
      await request(server).delete(path).send(target).expect(403);
    }
    expect(afterPersist).not.toHaveBeenCalled();
    expect(broadcastSettingsChanged).not.toHaveBeenCalled();
    expect(qualified.publishWorkspaceEvent).not.toHaveBeenCalled();
    const { body } = await request(app).get(primary).expect(200);
    expect(body.dictationSettings).toEqual(
      [enabled, mode, language].map((key) =>
        expect.objectContaining({ key, writableScopes: ['user'] }),
      ),
    );
    const scoped = await request(qualified.app).get(secondary).expect(200);
    expect(scoped.body.dictationSettings).toBeUndefined();
    const qualifiedPrimary = await request(qualified.app)
      .get('/workspaces/primary/settings')
      .expect(200);
    expect(qualifiedPrimary.body.dictationSettings).toEqual(
      [enabled, mode, language].map((key) =>
        expect.objectContaining({ key, writableScopes: ['user'] }),
      ),
    );
    await request(app)
      .post(primary)
      .send({ scope: 'user', key: mode, value: 'tap' })
      .expect(200);
    expect(afterPersist).toHaveBeenCalledExactlyOnceWith(
      '/workspace',
      SettingScope.User,
      mode,
      'tap',
    );
  });

  it.each([primary, secondary])(
    'returns the sign-in error after logout on %s',
    async (path) => {
      const signedIn = vi
        .spyOn(QwenSubscriptionSession.prototype, 'isSignedIn')
        .mockReturnValue(false);
      try {
        const merged = { voiceModel: 'qwen-subscription:server-asr' };
        const h = makeApp({ workspaceSettings: merged });
        const qualified = makeQualifiedApp();
        qualified.persistSettings.mockImplementation(async (_, writes) =>
          writes({ merged }),
        );
        const response = await request(path === primary ? h.app : qualified.app)
          .post(path)
          .send({ scope: 'workspace', key: enabled, value: true })
          .expect(401);
        expect(response.body).toEqual({
          code: 'session_changed',
          error: SUBSCRIPTION_SIGN_IN_REQUIRED_MESSAGE,
        });
        expect(h.broadcastSettingsChanged).not.toHaveBeenCalled();
        expect(qualified.publishWorkspaceEvent).not.toHaveBeenCalled();
      } finally {
        signedIn.mockRestore();
      }
    },
  );

  it('does not authorize user activation with a workspace-only model', async () => {
    const afterPersist = vi.fn();
    const { app, broadcastSettingsChanged } = makeApp({
      workspaceSettings: model,
      afterPersist,
    });
    vi.mocked(readSettingsSnapshot).mockReturnValue({ merged: {} } as never);
    await request(app)
      .post(primary)
      .send({ scope: 'user', key: enabled, value: true })
      .expect(400);
    expect(readSettingsSnapshot).toHaveBeenCalledWith(
      '/workspace',
      expect.objectContaining({ workspaceTrusted: false }),
    );
    expect(broadcastSettingsChanged).not.toHaveBeenCalled();
    expect(afterPersist).not.toHaveBeenCalled();
    await request(app)
      .post(primary)
      .send({ scope: 'workspace', key: enabled, value: true })
      .expect(200);
    expect(afterPersist).toHaveBeenCalledExactlyOnceWith(
      '/workspace',
      SettingScope.Workspace,
      enabled,
      true,
    );
    expect(broadcastSettingsChanged).toHaveBeenCalledWith(
      enabled,
      true,
      'workspace',
      undefined,
    );
    vi.mocked(readSettingsSnapshot).mockReturnValue({ merged: model } as never);
    await request(app)
      .post(primary)
      .send({ scope: 'user', key: enabled, value: true })
      .expect(200);
    expect(afterPersist).toHaveBeenLastCalledWith(
      '/workspace',
      SettingScope.User,
      enabled,
      true,
    );
    expect(broadcastSettingsChanged).toHaveBeenLastCalledWith(
      enabled,
      true,
      'user',
      undefined,
    );
  });

  it('allows disable and reset without a model, distinguishing automatic from inherited language', async () => {
    const afterPersist = vi.fn();
    const { app } = makeApp({ userSettings: {}, afterPersist });
    const target = { scope: 'workspace', key: enabled };
    await request(app)
      .post(primary)
      .send({ ...target, value: true })
      .expect(400);
    await request(app)
      .post(primary)
      .send({ ...target, value: false })
      .expect(200);
    await request(app).delete(primary).send(target).expect(200);
    await request(app)
      .post(primary)
      .send({ scope: 'user', key: language, value: ' zh ' })
      .expect(200);
    await request(app)
      .post(primary)
      .send({ scope: 'workspace', key: language, value: '' })
      .expect(200);
    await request(app)
      .delete(primary)
      .send({ scope: 'workspace', key: language })
      .expect(200);
    expect(afterPersist.mock.calls).toEqual([
      ['/workspace', SettingScope.Workspace, enabled, false],
      ['/workspace', SettingScope.Workspace, enabled, undefined],
      ['/workspace', SettingScope.User, language, 'zh'],
      ['/workspace', SettingScope.Workspace, language, ''],
      ['/workspace', SettingScope.Workspace, language, undefined],
    ]);
  });

  it.each([
    [mode, 'auto'],
    [enabled, 'true'],
    [language, 'x'.repeat(MAX_VOICE_LANGUAGE_LENGTH + 1)],
    [language, 'x'.repeat(MAX_VOICE_LANGUAGE_LENGTH) + ' '],
    [language, 'x\ny'],
    [language, 'x\u2028y'],
    ['general.voice.keytermsFile', 'terms'],
    ['general.voice', {}],
  ])('rejects invalid %s', async (key, value) => {
    const { app, persistSetting, persistSettings } = makeApp();
    await request(app)
      .post(primary)
      .send({ scope: 'workspace', key, value })
      .expect(400);
    expect(persistSetting).not.toHaveBeenCalled();
    expect(persistSettings).not.toHaveBeenCalled();
  });

  it('does not acknowledge or broadcast a failed write', async () => {
    const { app, persistSettings, broadcastSettingsChanged } = makeApp();
    persistSettings.mockRejectedValueOnce(new Error('read-only'));
    await request(app)
      .post(primary)
      .send({ scope: 'workspace', key: mode, value: 'tap' })
      .expect(500);
    expect(broadcastSettingsChanged).not.toHaveBeenCalled();
  });

  it('keeps qualified writes on the selected runtime and rejects user scope', async () => {
    const env = { LANG: 'en_US.UTF-8' };
    const { app, persistSettings } = makeQualifiedApp({ effectiveEnv: env });
    const body = { scope: 'workspace', key: mode, value: 'tap' };
    await request(app)
      .post(secondary)
      .send({ ...body, scope: 'user' })
      .expect(400);
    await request(app).post(secondary).send(body).expect(200);
    expect(persistSettings).toHaveBeenCalledExactlyOnceWith(
      '/selected-workspace',
      expect.any(Function),
      expect.any(Function),
      env,
    );
    expect(persistSettings.mock.calls[0][1]({})).toEqual([
      { scope: SettingScope.Workspace, key: mode, value: 'tap' },
    ]);
  });

  it('denies untrusted, SSH and unknown workspaces, including reset', async () => {
    const { app, persistSettings } = makeApp({
      isWorkspaceTrusted: () => false,
    });
    await request(app)
      .post(primary)
      .send({ scope: 'user', key: mode, value: 'tap' })
      .expect(403);
    expect(persistSettings).not.toHaveBeenCalled();
    for (const options of [
      { trusted: false },
      { sibling: 'ssh' as const },
      { sibling: 'none' as const },
    ]) {
      const h = makeQualifiedApp(options);
      const response = await request(h.app)
        .delete(secondary)
        .send({ scope: 'workspace', key: enabled });
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(h.persistSettings).not.toHaveBeenCalled();
    }
  });
});
