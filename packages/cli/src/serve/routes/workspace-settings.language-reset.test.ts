/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, it, expect, vi } from 'vitest';
import request from 'supertest';
import {
  loadSettings,
  SettingScope,
} from '@qwen-code/settings/config/settings.js';
import {
  getCurrentLanguage,
  setLanguageAsync,
} from '@qwen-code/serve/support/i18n/index.js';
import { writeStderrLine } from '@qwen-code/serve/support/utils/stdioHelpers.js';
import { SessionNotFoundError } from '../acp-session-bridge.js';
import {
  makeApp,
  makeQualifiedApp,
} from './workspace-settings.test-helpers.js';

vi.mock('@qwen-code/settings/config/settings.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/settings/config/settings.js')
    >();
  const loadSettings = vi.fn();
  return { ...actual, loadSettings, readSettingsSnapshot: loadSettings };
});

vi.mock('@qwen-code/serve/support/i18n/index.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/serve/support/i18n/index.js')
    >();
  return {
    ...actual,
    setLanguageAsync: vi.fn(async () => undefined),
    getCurrentLanguage: vi.fn(() => 'zh'),
  };
});

vi.mock(
  '@qwen-code/serve/support/utils/stdioHelpers.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/serve/support/utils/stdioHelpers.js')
      >();
    return { ...actual, writeStderrLine: vi.fn() };
  },
);

beforeEach(() => {
  vi.mocked(writeStderrLine).mockClear();
  vi.mocked(loadSettings).mockReturnValue({
    merged: {},
    user: { settings: {} },
    workspace: { settings: {} },
    forScope: vi.fn().mockReturnValue({ settings: {} }),
  } as never);
  vi.mocked(setLanguageAsync).mockReset().mockResolvedValue(undefined);
  vi.mocked(getCurrentLanguage).mockReturnValue('zh');
});

describe('DELETE /workspace/settings language resets', () => {
  it('syncs the daemon process i18n and trusted runtimes when a user-scope general.language reset falls back to auto', async () => {
    const {
      app,
      persistSetting,
      setUserLanguage,
      publishWorkspaceEvent,
      broadcastSettingsChanged,
    } = makeApp({ clientId: 'client-1' });

    const res = await request(app).delete(
      '/workspace/settings?scope=user&key=general.language',
    );

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      key: 'general.language',
      scope: 'user',
      unset: true,
      requiresRestart: true,
    });
    expect(persistSetting).toHaveBeenCalledWith(
      '/workspace',
      SettingScope.User,
      'general.language',
      undefined,
    );
    expect(setLanguageAsync).toHaveBeenCalledWith('auto');
    expect(setUserLanguage).toHaveBeenCalledWith({
      language: 'auto',
      syncOutputLanguage: false,
    });
    expect(publishWorkspaceEvent).toHaveBeenCalledWith({
      type: 'language_changed',
      data: { language: 'auto', outputLanguage: null, userLevel: true },
      originatorClientId: 'client-1',
    });
    expect(broadcastSettingsChanged).toHaveBeenCalledWith(
      'general.language',
      undefined,
      'user',
      'client-1',
    );
  });

  it('syncs each trusted runtime to its own effective language after a user-scope reset', async () => {
    const primarySetUserLanguage = vi.fn(
      async (params: { language: string; syncOutputLanguage: boolean }) => ({
        language: params.language,
        sessions: 1,
        failed: 0,
      }),
    );
    const secondarySetUserLanguage = vi.fn(
      async (params: { language: string; syncOutputLanguage: boolean }) => ({
        language: params.language,
        sessions: 2,
        failed: 0,
      }),
    );
    const primaryPublish = vi.fn();
    const secondaryPublish = vi.fn();
    const primaryRuntime = {
      workspaceCwd: '/workspace',
      trusted: true,
      bridge: {
        setUserLanguage: primarySetUserLanguage,
        publishWorkspaceEvent: primaryPublish,
      },
    };
    const secondaryRuntime = {
      workspaceCwd: '/secondary',
      trusted: true,
      bridge: {
        setUserLanguage: secondarySetUserLanguage,
        publishWorkspaceEvent: secondaryPublish,
      },
    };
    const { app } = makeApp({
      workspaceRegistry: {
        primary: primaryRuntime,
        list: () => [primaryRuntime, secondaryRuntime],
      },
    });
    vi.mocked(loadSettings).mockImplementation(((cwd: string) => ({
      merged: cwd === '/secondary' ? { general: { language: 'ja' } } : {},
      user: { settings: {} },
      workspace: { settings: {} },
      forScope: vi.fn().mockReturnValue({ settings: {} }),
    })) as never);

    const res = await request(app).delete(
      '/workspace/settings?scope=user&key=general.language',
    );

    expect(res.status).toBe(200);
    expect(primarySetUserLanguage).toHaveBeenCalledWith({
      language: 'auto',
      syncOutputLanguage: false,
    });
    expect(secondarySetUserLanguage).toHaveBeenCalledWith({
      language: 'ja',
      syncOutputLanguage: false,
    });
    expect(primaryPublish).toHaveBeenCalledWith({
      type: 'language_changed',
      data: { language: 'auto', outputLanguage: null, userLevel: true },
    });
    expect(secondaryPublish).toHaveBeenCalledWith({
      type: 'language_changed',
      data: { language: 'ja', outputLanguage: null, userLevel: true },
    });
  });

  it('uses the user/default language for the daemon after a user-scope reset even when the primary workspace has an override', async () => {
    const { app, setUserLanguage } = makeApp();
    vi.mocked(loadSettings).mockImplementation(((
      _cwd: string,
      options?: { skipWorkspaceSettings?: boolean },
    ) => ({
      merged: options?.skipWorkspaceSettings
        ? {}
        : { general: { language: 'zh' } },
      user: { settings: {} },
      workspace: { settings: {} },
      forScope: vi.fn().mockReturnValue({ settings: {} }),
    })) as never);

    const res = await request(app).delete(
      '/workspace/settings?scope=user&key=general.language',
    );

    expect(res.status).toBe(200);
    expect(setLanguageAsync).toHaveBeenCalledWith('auto');
    expect(setUserLanguage).toHaveBeenCalledWith({
      language: 'zh',
      syncOutputLanguage: false,
    });
  });

  it('does not run reset language sync when general.language is set through the generic settings route', async () => {
    const { app, setUserLanguage, publishWorkspaceEvent } = makeApp();

    const res = await request(app).post('/workspace/settings').send({
      scope: 'user',
      key: 'general.language',
      value: 'zh',
    });

    expect(res.status).toBe(200);
    expect(setLanguageAsync).not.toHaveBeenCalled();
    expect(setUserLanguage).not.toHaveBeenCalled();
    expect(publishWorkspaceEvent).not.toHaveBeenCalled();
  });

  it('ignores untrusted workspace settings when resolving a user-scope language reset', async () => {
    const { app, setUserLanguage, publishWorkspaceEvent } = makeApp({
      isWorkspaceTrusted: () => false,
    });
    vi.mocked(loadSettings).mockImplementation(((
      _cwd: string,
      options?: {
        skipWorkspaceSettings?: boolean;
        workspaceTrusted?: boolean;
      },
    ) => ({
      merged:
        options?.skipWorkspaceSettings === true
          ? {}
          : { general: { language: 'zh' } },
      user: { settings: {} },
      workspace: { settings: { general: { language: 'zh' } } },
      forScope: vi.fn().mockReturnValue({ settings: {} }),
    })) as never);
    vi.mocked(getCurrentLanguage).mockReturnValue('auto');
    vi.mocked(loadSettings).mockClear();

    const res = await request(app).delete(
      '/workspace/settings?scope=user&key=general.language',
    );

    expect(res.status).toBe(200);
    expect(setLanguageAsync).toHaveBeenCalledWith('auto');
    expect(vi.mocked(loadSettings)).toHaveBeenCalled();
    for (const [, options] of vi.mocked(loadSettings).mock.calls) {
      expect(options).toEqual(
        expect.objectContaining({
          workspaceTrusted: false,
          skipWorkspaceSettings: true,
        }),
      );
    }
    expect(setUserLanguage).not.toHaveBeenCalled();
    expect(publishWorkspaceEvent).toHaveBeenCalledWith({
      type: 'language_changed',
      data: { language: 'auto', outputLanguage: null, userLevel: true },
    });
  });

  it('skips language_changed for an unreadable sibling runtime instead of guessing the daemon language', async () => {
    const primarySetUserLanguage = vi.fn(
      async (params: { language: string; syncOutputLanguage: boolean }) => ({
        language: params.language,
        sessions: 1,
        failed: 0,
      }),
    );
    const secondarySetUserLanguage = vi.fn();
    const primaryPublish = vi.fn();
    const secondaryPublish = vi.fn();
    const primaryRuntime = {
      workspaceCwd: '/workspace',
      trusted: true,
      bridge: {
        setUserLanguage: primarySetUserLanguage,
        publishWorkspaceEvent: primaryPublish,
      },
    };
    const secondaryRuntime = {
      workspaceCwd: '/secondary',
      trusted: true,
      bridge: {
        setUserLanguage: secondarySetUserLanguage,
        publishWorkspaceEvent: secondaryPublish,
      },
    };
    const { app } = makeApp({
      workspaceRegistry: {
        primary: primaryRuntime,
        list: () => [primaryRuntime, secondaryRuntime],
      },
    });
    vi.mocked(loadSettings).mockImplementation(((cwd: string) => {
      if (cwd === '/secondary') {
        throw new Error('unreadable settings');
      }
      return {
        merged: {},
        user: { settings: {} },
        workspace: { settings: {} },
        forScope: vi.fn().mockReturnValue({ settings: {} }),
      };
    }) as never);

    const res = await request(app).delete(
      '/workspace/settings?scope=user&key=general.language',
    );

    expect(res.status).toBe(200);
    expect(primarySetUserLanguage).toHaveBeenCalledWith({
      language: 'auto',
      syncOutputLanguage: false,
    });
    expect(secondarySetUserLanguage).not.toHaveBeenCalled();
    expect(primaryPublish).toHaveBeenCalledWith({
      type: 'language_changed',
      data: { language: 'auto', outputLanguage: null, userLevel: true },
    });
    expect(secondaryPublish).not.toHaveBeenCalled();
    expect(writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining(
        'language reload failed for workspace /secondary',
      ),
    );
  });

  it('skips language sync and reports stderr when the settings read-back throws after a user-scope reset', async () => {
    const { app, setUserLanguage, publishWorkspaceEvent } = makeApp();
    vi.mocked(loadSettings).mockImplementation(() => {
      throw new Error('unreadable settings');
    });

    const res = await request(app).delete(
      '/workspace/settings?scope=user&key=general.language',
    );

    expect(res.status).toBe(200);
    expect(setLanguageAsync).not.toHaveBeenCalled();
    expect(setUserLanguage).not.toHaveBeenCalled();
    expect(publishWorkspaceEvent).not.toHaveBeenCalled();
    expect(writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('language settings reload failed for /workspace'),
    );
  });

  it('keeps the workspace-scope reset 200 and publishes language_changed when primary setUserLanguage rejects', async () => {
    const { app, setUserLanguage, publishWorkspaceEvent } = makeApp();
    setUserLanguage.mockRejectedValueOnce(new Error('channel closed'));

    const res = await request(app).delete(
      '/workspace/settings?scope=workspace&key=general.language',
    );

    expect(res.status).toBe(200);
    expect(writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('workspace language sync failed'),
    );
    expect(publishWorkspaceEvent).toHaveBeenCalledWith({
      type: 'language_changed',
      data: { language: 'auto', outputLanguage: null },
    });
  });

  it('keeps the workspace-scope reset 200 and publishes language_changed when the primary channel is gone', async () => {
    const { app, setUserLanguage, publishWorkspaceEvent } = makeApp();
    setUserLanguage.mockRejectedValueOnce(
      new SessionNotFoundError('user-language'),
    );

    const res = await request(app).delete(
      '/workspace/settings?scope=workspace&key=general.language',
    );

    expect(res.status).toBe(200);
    expect(writeStderrLine).not.toHaveBeenCalledWith(
      expect.stringContaining('workspace language sync failed'),
    );
    expect(publishWorkspaceEvent).toHaveBeenCalledWith({
      type: 'language_changed',
      data: { language: 'auto', outputLanguage: null },
    });
  });

  it('keeps the workspace-scope reset 200 and logs stderr when publishing language_changed throws', async () => {
    const { app, publishWorkspaceEvent } = makeApp();
    publishWorkspaceEvent.mockImplementationOnce(() => {
      throw new Error('channel closed');
    });

    const res = await request(app).delete(
      '/workspace/settings?scope=workspace&key=general.language',
    );

    expect(res.status).toBe(200);
    expect(writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('event publish failed for workspace /workspace'),
    );
  });

  it('falls back to the inherited user language when a workspace-scope general.language reset leaves one', async () => {
    const { app, setUserLanguage, publishWorkspaceEvent } = makeApp();
    vi.mocked(loadSettings).mockReturnValue({
      merged: { general: { language: 'en' } },
      user: { settings: { general: { language: 'en' } } },
      workspace: { settings: {} },
      forScope: vi.fn().mockReturnValue({ settings: {} }),
    } as never);

    const res = await request(app).delete(
      '/workspace/settings?scope=workspace&key=general.language',
    );

    expect(res.status).toBe(200);
    expect(setLanguageAsync).not.toHaveBeenCalled();
    expect(setUserLanguage).toHaveBeenCalledWith({
      language: 'en',
      syncOutputLanguage: false,
      scope: 'workspace',
      workspaceOverrideRemoved: true,
    });
    expect(publishWorkspaceEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'language_changed',
        data: { language: 'en', outputLanguage: null },
      }),
    );
  });

  it('keeps a persisted workspace-scope language reset 200 if primary runtime becomes unavailable', async () => {
    const primaryGetter = vi.fn(() => {
      throw new Error('primary runtime unavailable');
    });
    const { app, setUserLanguage } = makeApp({
      workspaceRegistry: {
        get primary() {
          return primaryGetter();
        },
        list: () => [],
      },
    });
    const res = await request(app).delete(
      '/workspace/settings?scope=workspace&key=general.language',
    );
    expect(primaryGetter).toHaveBeenCalledOnce();
    expect(setUserLanguage).not.toHaveBeenCalled();
    expect(res.status).toBe(200);
  });
});

describe('DELETE /workspaces/:workspace/settings language resets', () => {
  it('syncs the selected runtime only when a qualified workspace general.language reset removes the override', async () => {
    const { app, setUserLanguage, publishWorkspaceEvent } = makeQualifiedApp();
    vi.mocked(loadSettings).mockReturnValue({
      merged: { general: { language: 'zh' } },
      user: { settings: { general: { language: 'zh' } } },
      workspace: { settings: {} },
      forScope: vi.fn().mockReturnValue({ settings: {} }),
    } as never);

    const res = await request(app).delete(
      '/workspaces/secondary/settings?scope=workspace&key=general.language',
    );

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      key: 'general.language',
      scope: 'workspace',
      unset: true,
      requiresRestart: true,
    });
    expect(setLanguageAsync).not.toHaveBeenCalled();
    expect(setUserLanguage).toHaveBeenCalledWith({
      language: 'zh',
      syncOutputLanguage: false,
      scope: 'workspace',
      workspaceOverrideRemoved: true,
    });
    expect(publishWorkspaceEvent).toHaveBeenCalledWith({
      type: 'settings_changed',
      data: { key: 'general.language', value: undefined, scope: 'workspace' },
    });
    expect(publishWorkspaceEvent).toHaveBeenCalledWith({
      type: 'language_changed',
      data: { language: 'zh', outputLanguage: null },
    });
  });

  it('skips qualified language sync and reports stderr when the settings read-back throws', async () => {
    const { app, setUserLanguage, publishWorkspaceEvent } = makeQualifiedApp();
    vi.mocked(loadSettings).mockImplementation(() => {
      throw new Error('unreadable settings');
    });

    const res = await request(app).delete(
      '/workspaces/secondary/settings?scope=workspace&key=general.language',
    );

    expect(res.status).toBe(200);
    expect(setUserLanguage).not.toHaveBeenCalled();
    expect(publishWorkspaceEvent).toHaveBeenCalledWith({
      type: 'settings_changed',
      data: { key: 'general.language', value: undefined, scope: 'workspace' },
    });
    expect(publishWorkspaceEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'language_changed' }),
    );
    expect(writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining(
        'language settings reload failed for /selected-workspace',
      ),
    );
  });
});

describe('POST /workspaces/:workspace/settings language set path', () => {
  it('does not sync language when a qualified workspace SET writes general.language', async () => {
    const { app, setUserLanguage, publishWorkspaceEvent } = makeQualifiedApp();

    const res = await request(app)
      .post('/workspaces/secondary/settings')
      .send({ scope: 'workspace', key: 'general.language', value: 'zh' });

    expect(res.status).toBe(200);
    expect(setUserLanguage).not.toHaveBeenCalled();
    expect(publishWorkspaceEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'language_changed' }),
    );
  });
});

describe('GET /workspace/settings operator-scope userEffective', () => {
  const systemScope = (system: Record<string, unknown>) => ({
    merged: { general: { language: 'zh' } },
    user: { settings: {} },
    workspace: { settings: {} },
    forScope: (scope: string) => ({
      settings: scope === 'System' ? system : {},
    }),
  });

  it('serves the System-scope value as userEffective when no override exists', async () => {
    const { app } = makeApp();
    vi.mocked(loadSettings).mockReturnValue(
      systemScope({ general: { language: 'zh' } }) as never,
    );

    const res = await request(app).get('/workspace/settings');

    expect(res.status).toBe(200);
    const lang = res.body.settings.find(
      (s: { key: string }) => s.key === 'general.language',
    );
    expect(lang.values.effective).toBe('zh');
    expect(lang.values.userEffective).toBe('zh');
    expect(lang.values.user).toBeUndefined();
    expect(lang.values.workspace).toBeUndefined();
  });

  it('serves the System-scope userEffective at the real precedence even with a workspace override', async () => {
    const { app } = makeApp();
    vi.mocked(loadSettings).mockReturnValue({
      merged: { general: { language: 'zh' } },
      user: { settings: {} },
      workspace: { settings: { general: { language: 'en' } } },
      forScope: (scope: string) => ({
        settings: scope === 'System' ? { general: { language: 'zh' } } : {},
      }),
    } as never);

    const res = await request(app).get('/workspace/settings');

    expect(res.status).toBe(200);
    const lang = res.body.settings.find(
      (s: { key: string }) => s.key === 'general.language',
    );
    expect(lang.values.effective).toBe('zh');
    expect(lang.values.workspace).toBe('en');
    expect(lang.values.userEffective).toBe('zh');
  });

  it('serves the User-scope userEffective when a workspace override shadows it', async () => {
    const { app } = makeApp();
    vi.mocked(loadSettings).mockReturnValue({
      merged: { general: { language: 'en' } },
      user: { settings: { general: { language: 'ko' } } },
      workspace: { settings: { general: { language: 'en' } } },
      forScope: (scope: string) => ({
        settings: scope === 'User' ? { general: { language: 'ko' } } : {},
      }),
    } as never);

    const res = await request(app).get('/workspace/settings');

    expect(res.status).toBe(200);
    const lang = res.body.settings.find(
      (s: { key: string }) => s.key === 'general.language',
    );
    expect(lang.values.effective).toBe('en');
    expect(lang.values.user).toBe('ko');
    expect(lang.values.workspace).toBe('en');
    expect(lang.values.userEffective).toBe('ko');
  });
});
