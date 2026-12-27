/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { I18nService } from '@qwen-code/core';
import type { SettingsService } from '@qwen-code/resource';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QwenSettingsService } from '../../settings-preparation.js';
import { createLanguageHandlers, type LanguageHost } from './language.js';

const SESSION_ID = '11111111-1111-4111-8111-11111111111a';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeI18n() {
  const configureUi = vi.fn();
  const service = {
    dynamicContentEnabled: true,
    configureUi,
  } as unknown as I18nService;
  return { service, configureUi };
}

function makeHost(overrides: Partial<LanguageHost> = {}) {
  const live = new Set<string>([SESSION_ID]);
  const i18n = makeFakeI18n();
  const setSessionLanguage = vi.fn(async () => ({ language: null }));
  const setLanguageForAllSessions = vi.fn(() => [
    { sessionId: SESSION_ID, ok: true },
  ]);
  const persistUserSettings = vi.fn();
  const host: LanguageHost = {
    isLive: (id) => live.has(id),
    getPrimaryDirectory: () => '/work',
    setSessionLanguage,
    setLanguageForAllSessions,
    getI18nService: () => i18n.service,
    isTrusted: () => true,
    persistUserSettings,
    env: { LANG: 'en_US.UTF-8' },
    ...overrides,
  };
  return {
    host,
    live,
    i18n,
    setSessionLanguage,
    setLanguageForAllSessions,
    persistUserSettings,
    handlers: createLanguageHandlers(host),
  };
}

afterEach(async () => {
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('qwen/control/session/language', () => {
  it.each([
    {},
    { sessionId: '', language: 'zh' },
    { sessionId: SESSION_ID, language: '' },
    { sessionId: SESSION_ID, language: 'klingon' },
    { sessionId: SESSION_ID, language: 42 },
  ])('rejects invalid params %j', async (params) => {
    const { handlers } = makeHost();
    await expect(handlers.sessionLanguage(params)).rejects.toMatchObject({
      code: -32602,
    });
  });

  it('rejects unknown sessions', async () => {
    const { handlers, live } = makeHost();
    live.clear();
    await expect(
      handlers.sessionLanguage({ sessionId: SESSION_ID, language: 'zh' }),
    ).rejects.toMatchObject({
      code: -32602,
      message: expect.stringContaining('Session not found'),
    });
  });

  it('switches UI locale and persists general.language without touching output language when syncOutputLanguage is false', async () => {
    const { handlers, i18n, persistUserSettings, setSessionLanguage } =
      makeHost();

    const result = await handlers.sessionLanguage({
      sessionId: SESSION_ID.toUpperCase(),
      language: 'zh',
      syncOutputLanguage: false,
    });

    expect(result).toEqual({
      language: 'zh',
      outputLanguage: null,
      refreshed: false,
    });
    expect(i18n.configureUi).toHaveBeenCalledWith({
      preference: 'zh-CN',
      locale: 'zh-CN',
      dynamicContentEnabled: true,
    });
    expect(persistUserSettings).toHaveBeenCalledWith({ language: 'zh' });
    expect(setSessionLanguage).not.toHaveBeenCalled();
  });

  it('maps non-zh/en UI languages to en fallback in harness while returning the 0.28 code', async () => {
    const { handlers, i18n, setSessionLanguage, persistUserSettings } =
      makeHost();

    const result = await handlers.sessionLanguage({
      sessionId: SESSION_ID,
      language: 'ja',
      syncOutputLanguage: true,
    });

    expect(result).toEqual({
      language: 'ja',
      outputLanguage: 'Japanese',
      refreshed: true,
    });
    expect(i18n.configureUi).toHaveBeenCalledWith({
      preference: 'en',
      locale: 'en',
      dynamicContentEnabled: true,
    });
    expect(persistUserSettings).toHaveBeenCalledWith({
      language: 'ja',
      outputLanguage: 'Japanese',
    });
    expect(setSessionLanguage).toHaveBeenCalledWith(SESSION_ID, 'Japanese');
  });

  it('clears AI reply language when language is auto and syncOutputLanguage is true', async () => {
    const { handlers, i18n, setSessionLanguage, persistUserSettings } =
      makeHost({ env: { LANG: 'zh_CN.UTF-8' } });

    const result = await handlers.sessionLanguage({
      sessionId: SESSION_ID,
      language: 'auto',
      syncOutputLanguage: true,
    });

    expect(result).toEqual({
      language: 'zh',
      outputLanguage: 'auto',
      refreshed: true,
    });
    expect(i18n.configureUi).toHaveBeenCalledWith({
      preference: 'auto',
      locale: 'zh-CN',
      dynamicContentEnabled: true,
    });
    expect(persistUserSettings).toHaveBeenCalledWith({
      language: 'auto',
      outputLanguage: 'auto',
    });
    expect(setSessionLanguage).toHaveBeenCalledWith(SESSION_ID, null);
  });

  it('reports refreshed=false when session language update fails', async () => {
    const { handlers } = makeHost({
      setSessionLanguage: vi.fn(async () => {
        throw new Error('boom');
      }),
    });

    const result = await handlers.sessionLanguage({
      sessionId: SESSION_ID,
      language: 'zh',
      syncOutputLanguage: true,
    });

    expect(result).toEqual({
      language: 'zh',
      outputLanguage: 'Chinese',
      refreshed: false,
    });
  });

  it('does not fan out reply language to sibling sessions when a workspace outputLanguage override is active', async () => {
    const setSessionLanguage = vi.fn(async () => ({ language: null }));
    const setLanguageForAllSessions = vi.fn(() => [
      { sessionId: SESSION_ID, ok: true },
      { sessionId: 'other-session', ok: true },
    ]);
    const { handlers } = makeHost({
      setSessionLanguage,
      setLanguageForAllSessions,
      readWorkspaceOutputLanguage: () => 'Japanese',
    });

    const result = await handlers.sessionLanguage({
      sessionId: SESSION_ID,
      language: 'auto',
      syncOutputLanguage: true,
    });

    expect(result).toEqual({
      language: 'en',
      outputLanguage: 'auto',
      refreshed: true,
    });
    expect(setSessionLanguage).toHaveBeenCalledWith(SESSION_ID, null);
    expect(setLanguageForAllSessions).not.toHaveBeenCalled();
  });

  it('keeps refreshed=true when the requested session succeeded even if a sibling session failed during fan-out', async () => {
    const setLanguageForAllSessions = vi.fn(() => [
      { sessionId: SESSION_ID, ok: true },
      { sessionId: 'other-session', ok: false, error: 'retiring' },
    ]);
    const { handlers } = makeHost({ setLanguageForAllSessions });

    const result = await handlers.sessionLanguage({
      sessionId: SESSION_ID,
      language: 'zh',
      syncOutputLanguage: true,
    });

    expect(result).toEqual({
      language: 'zh',
      outputLanguage: 'Chinese',
      refreshed: true,
    });
  });

  it('persists 0.28 keys to user settings.json and clears shadowing harness keys', async () => {
    const root = await makeTempDir('qwen-lang-home-');
    const qwenHome = path.join(root, '.qwen');
    const workspace = path.join(root, 'project');
    await mkdir(qwenHome, { recursive: true });
    await mkdir(workspace, { recursive: true });
    const settingsPath = path.join(qwenHome, 'settings.json');
    await writeFile(
      settingsPath,
      JSON.stringify({
        language: 'French',
        ui: { language: 'en' },
      }),
    );
    vi.stubEnv('QWEN_HOME', qwenHome);

    const { handlers } = makeHost({
      getPrimaryDirectory: () => workspace,
      persistUserSettings: undefined,
    });

    const result = await handlers.sessionLanguage({
      sessionId: SESSION_ID,
      language: 'zh',
      syncOutputLanguage: true,
    });

    expect(result).toEqual({
      language: 'zh',
      outputLanguage: 'Chinese',
      refreshed: true,
    });
    const saved = JSON.parse(await readFile(settingsPath, 'utf8')) as Record<
      string,
      unknown
    >;
    expect(saved['general']).toEqual({
      language: 'zh',
      outputLanguage: 'Chinese',
    });
    expect(saved['language']).toBeUndefined();
    expect(saved['ui']).toBeUndefined();
  });

  it('creates a new user settings.json with 0600 permissions on first language switch', async () => {
    const root = await makeTempDir('qwen-lang-mode-');
    const qwenHome = path.join(root, '.qwen');
    const workspace = path.join(root, 'project');
    await mkdir(qwenHome, { recursive: true });
    await mkdir(workspace, { recursive: true });
    vi.stubEnv('QWEN_HOME', qwenHome);

    const { handlers } = makeHost({
      getPrimaryDirectory: () => workspace,
      persistUserSettings: undefined,
    });

    await handlers.sessionLanguage({
      sessionId: SESSION_ID,
      language: 'zh',
      syncOutputLanguage: true,
    });

    const settingsPath = path.join(qwenHome, 'settings.json');
    if (process.platform !== 'win32') {
      expect(statSync(settingsPath).mode & 0o077).toBe(0);
    }
  });

  it('does not fan out to sibling sessions when workspace settings cannot be read', async () => {
    const root = await makeTempDir('qwen-lang-corrupt-session-');
    const qwenHome = path.join(root, '.qwen');
    const workspace = path.join(root, 'project');
    await mkdir(qwenHome, { recursive: true });
    await mkdir(path.join(workspace, '.qwen'), { recursive: true });
    await writeFile(
      path.join(workspace, '.qwen', 'settings.json'),
      '{ corrupt json',
    );
    vi.stubEnv('QWEN_HOME', qwenHome);

    const setLanguageForAllSessions = vi.fn(() => [
      { sessionId: SESSION_ID, ok: true },
    ]);
    const { handlers } = makeHost({
      getPrimaryDirectory: () => workspace,
      setLanguageForAllSessions,
    });

    const result = await handlers.sessionLanguage({
      sessionId: SESSION_ID,
      language: 'zh',
      syncOutputLanguage: true,
    });

    expect(result).toEqual({
      language: 'zh',
      outputLanguage: 'Chinese',
      refreshed: true,
    });
    expect(setLanguageForAllSessions).not.toHaveBeenCalled();
  });
});

describe('qwen/control/user/language', () => {
  it('rejects invalid language', async () => {
    const { handlers } = makeHost();
    await expect(
      handlers.userLanguage({ language: 'invalid' }),
    ).rejects.toMatchObject({ code: -32602 });
  });

  it('switches UI locale without calling setLanguageForAllSessions when syncOutputLanguage is false', async () => {
    const { handlers, i18n, persistUserSettings, setLanguageForAllSessions } =
      makeHost();

    const result = await handlers.userLanguage({
      language: 'zh',
      syncOutputLanguage: false,
    });

    expect(result).toEqual({ language: 'zh', sessions: 0, failed: 0 });
    expect(i18n.configureUi).toHaveBeenCalledWith({
      preference: 'zh-CN',
      locale: 'zh-CN',
      dynamicContentEnabled: true,
    });
    expect(persistUserSettings).not.toHaveBeenCalled();
    expect(setLanguageForAllSessions).not.toHaveBeenCalled();
  });

  it('fans out reply language to all live sessions and reports counts', async () => {
    const setLanguageForAllSessions = vi.fn(() => [
      { sessionId: 's1', ok: true },
      { sessionId: 's2', ok: false, error: 'terminated' },
    ]);
    const { handlers } = makeHost({ setLanguageForAllSessions });

    const result = await handlers.userLanguage({
      language: 'zh',
      syncOutputLanguage: true,
    });

    expect(setLanguageForAllSessions).toHaveBeenCalledWith('Chinese');
    expect(result).toEqual({ language: 'zh', sessions: 2, failed: 1 });
  });

  it('handles cold workspaces with zero live sessions cleanly', async () => {
    const setLanguageForAllSessions = vi.fn(() => []);
    const { handlers } = makeHost({ setLanguageForAllSessions });

    const result = await handlers.userLanguage({
      language: 'auto',
      syncOutputLanguage: true,
    });

    expect(setLanguageForAllSessions).toHaveBeenCalledWith(null);
    expect(result).toEqual({ language: 'en', sessions: 0, failed: 0 });
  });

  it('handles workspace outputOnly sync without switching UI locale and reads effective outputLanguage from disk', async () => {
    const root = await makeTempDir('qwen-lang-output-only-');
    const qwenHome = path.join(root, '.qwen');
    const workspace = path.join(root, 'project');
    await mkdir(qwenHome, { recursive: true });
    await mkdir(path.join(workspace, '.qwen'), { recursive: true });
    await writeFile(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({ general: { outputLanguage: 'Japanese' } }),
    );
    vi.stubEnv('QWEN_HOME', qwenHome);

    const setLanguageForAllSessions = vi.fn(() => [
      { sessionId: SESSION_ID, ok: true },
    ]);
    const { handlers, i18n } = makeHost({
      getPrimaryDirectory: () => workspace,
      setLanguageForAllSessions,
    });

    // Establish current UI language as zh first.
    await handlers.userLanguage({ language: 'zh', syncOutputLanguage: false });
    i18n.configureUi.mockClear();

    const result = await handlers.userLanguage({
      language: 'en',
      syncOutputLanguage: true,
      scope: 'workspace',
      outputOnly: true,
    });

    expect(i18n.configureUi).not.toHaveBeenCalled();
    expect(setLanguageForAllSessions).toHaveBeenCalledWith('Japanese');
    expect(result).toEqual({ language: 'zh', sessions: 1, failed: 0 });
  });

  it('preserves workspace general.outputLanguage override on user-level language sync', async () => {
    const root = await makeTempDir('qwen-lang-ws-override-');
    const qwenHome = path.join(root, '.qwen');
    const workspace = path.join(root, 'project');
    await mkdir(qwenHome, { recursive: true });
    await mkdir(path.join(workspace, '.qwen'), { recursive: true });
    await writeFile(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({ general: { outputLanguage: 'Japanese' } }),
    );
    vi.stubEnv('QWEN_HOME', qwenHome);

    const setLanguageForAllSessions = vi.fn(() => [
      { sessionId: SESSION_ID, ok: true },
    ]);
    const { handlers } = makeHost({
      getPrimaryDirectory: () => workspace,
      setLanguageForAllSessions,
    });

    const result = await handlers.userLanguage({
      language: 'zh',
      syncOutputLanguage: true,
    });

    expect(setLanguageForAllSessions).toHaveBeenCalledWith('Japanese');
    expect(result).toEqual({ language: 'zh', sessions: 1, failed: 0 });
  });

  it('throws internal error instead of clearing session languages when outputOnly settings reload fails', async () => {
    const setLanguageForAllSessions = vi.fn(() => []);
    const { handlers } = makeHost({
      readEffectiveOutputLanguage: () => {
        throw new Error('corrupt json');
      },
      setLanguageForAllSessions,
    });

    await expect(
      handlers.userLanguage({
        language: 'en',
        syncOutputLanguage: true,
        scope: 'workspace',
        outputOnly: true,
      }),
    ).rejects.toMatchObject({ code: -32603 });
    expect(setLanguageForAllSessions).not.toHaveBeenCalled();
  });

  it('reads outputLanguage from .qwen/settings.local.json and expands environment placeholders in trusted workspaces', async () => {
    const root = await makeTempDir('qwen-lang-local-env-');
    const qwenHome = path.join(root, '.qwen');
    const workspace = path.join(root, 'project');
    await mkdir(qwenHome, { recursive: true });
    await mkdir(path.join(workspace, '.qwen'), { recursive: true });
    await writeFile(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({ general: { outputLanguage: 'French' } }),
    );
    await writeFile(
      path.join(workspace, '.qwen', 'settings.local.json'),
      JSON.stringify({ general: { outputLanguage: 'Japanese' } }),
    );
    vi.stubEnv('QWEN_HOME', qwenHome);

    const setLanguageForAllSessions = vi.fn(() => [
      { sessionId: SESSION_ID, ok: true },
    ]);
    const { handlers } = makeHost({
      getPrimaryDirectory: () => workspace,
      setLanguageForAllSessions,
    });

    await handlers.userLanguage({
      language: 'en',
      syncOutputLanguage: true,
      scope: 'workspace',
      outputOnly: true,
    });
    expect(setLanguageForAllSessions).toHaveBeenLastCalledWith('Japanese');

    // Placeholder expansion with ${MY_LANG} and ${FALLBACK_LANG:-German}
    vi.stubEnv('MY_LANG', 'Chinese');
    await writeFile(
      path.join(workspace, '.qwen', 'settings.local.json'),
      JSON.stringify({ general: { outputLanguage: '${MY_LANG}' } }),
    );
    await handlers.userLanguage({
      language: 'en',
      syncOutputLanguage: true,
      scope: 'workspace',
      outputOnly: true,
    });
    expect(setLanguageForAllSessions).toHaveBeenLastCalledWith('Chinese');

    // Untrusted workspace must ignore both project and local layers.
    const untrusted = makeHost({
      getPrimaryDirectory: () => workspace,
      isTrusted: () => false,
      setLanguageForAllSessions,
    });
    await untrusted.handlers.userLanguage({
      language: 'en',
      syncOutputLanguage: true,
      scope: 'workspace',
      outputOnly: true,
    });
    expect(setLanguageForAllSessions).toHaveBeenLastCalledWith(null);
  });

  it('matches QwenSettingsService layer resolution for system settings and --settings flag payloads', async () => {
    const root = await makeTempDir('qwen-lang-parity-');
    const qwenHome = path.join(root, '.qwen');
    const workspace = path.join(root, 'project');
    const systemSettingsPath = path.join(root, 'system-settings.json');
    await mkdir(qwenHome, { recursive: true });
    await mkdir(path.join(workspace, '.qwen'), { recursive: true });
    await writeFile(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({ general: { outputLanguage: 'French' } }),
    );
    await writeFile(
      systemSettingsPath,
      JSON.stringify({ general: { outputLanguage: '${SYS_LANG:-Korean}' } }),
    );
    vi.stubEnv('QWEN_HOME', qwenHome);
    vi.stubEnv('QWEN_CODE_SYSTEM_SETTINGS_PATH', systemSettingsPath);

    const resolveSessionLanguage = (
      flagSettings?: Record<string, unknown>,
    ): string | null => {
      const service = new QwenSettingsService();
      service.configureDefaults(
        {
          schema: {},
          validation: {
            safeParse: (data: unknown) => ({ success: true, data }),
          },
        } as unknown as Parameters<SettingsService['configureDefaults']>[0],
        { resolveTrust: () => true, recomputeTrust: false },
      );
      service.initialize({
        userConfigDir: qwenHome,
        projectConfigDirName: '.qwen',
      });
      const resolved = service.resolve({
        projectPath: workspace,
        ...(flagSettings ? { flagSettings } : {}),
      });
      return typeof resolved.merged.language === 'string'
        ? resolved.merged.language
        : null;
    };

    const setLanguageForAllSessions = vi.fn(() => [
      { sessionId: SESSION_ID, ok: true },
    ]);

    // System settings file is ignored by both QwenSettingsService and the handler.
    const noFlagHost = makeHost({
      getPrimaryDirectory: () => workspace,
      setLanguageForAllSessions,
    });
    await noFlagHost.handlers.userLanguage({
      language: 'en',
      syncOutputLanguage: true,
      scope: 'workspace',
      outputOnly: true,
    });
    expect(setLanguageForAllSessions).toHaveBeenLastCalledWith(
      resolveSessionLanguage(),
    );
    expect(setLanguageForAllSessions).toHaveBeenLastCalledWith('French');

    // Legacy 0.28 key inside --settings flagSettings is ignored by both.
    const legacyFlag = { general: { outputLanguage: 'Spanish' } };
    const legacyFlagHost = makeHost({
      getPrimaryDirectory: () => workspace,
      setLanguageForAllSessions,
      flagSettings: legacyFlag,
    });
    await legacyFlagHost.handlers.userLanguage({
      language: 'en',
      syncOutputLanguage: true,
      scope: 'workspace',
      outputOnly: true,
    });
    expect(setLanguageForAllSessions).toHaveBeenLastCalledWith(
      resolveSessionLanguage(legacyFlag),
    );
    expect(setLanguageForAllSessions).toHaveBeenLastCalledWith('French');

    // Kernel key inside --settings flagSettings is honored by both.
    const kernelFlag = { language: 'Spanish' };
    const kernelFlagHost = makeHost({
      getPrimaryDirectory: () => workspace,
      setLanguageForAllSessions,
      flagSettings: kernelFlag,
    });
    await kernelFlagHost.handlers.userLanguage({
      language: 'en',
      syncOutputLanguage: true,
      scope: 'workspace',
      outputOnly: true,
    });
    expect(setLanguageForAllSessions).toHaveBeenLastCalledWith(
      resolveSessionLanguage(kernelFlag),
    );
    expect(setLanguageForAllSessions).toHaveBeenLastCalledWith('Spanish');
  });

  it('treats a 0-byte settings.local.json as empty rather than failing outputOnly reload', async () => {
    const root = await makeTempDir('qwen-lang-blank-local-');
    const qwenHome = path.join(root, '.qwen');
    const workspace = path.join(root, 'project');
    await mkdir(qwenHome, { recursive: true });
    await mkdir(path.join(workspace, '.qwen'), { recursive: true });
    await writeFile(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({ general: { outputLanguage: 'Japanese' } }),
    );
    await writeFile(path.join(workspace, '.qwen', 'settings.local.json'), '');
    vi.stubEnv('QWEN_HOME', qwenHome);

    const setLanguageForAllSessions = vi.fn(() => [
      { sessionId: SESSION_ID, ok: true },
    ]);
    const { handlers } = makeHost({
      getPrimaryDirectory: () => workspace,
      setLanguageForAllSessions,
    });

    const result = await handlers.userLanguage({
      language: 'en',
      syncOutputLanguage: true,
      scope: 'workspace',
      outputOnly: true,
    });
    expect(result).toEqual({ language: 'en', sessions: 1, failed: 0 });
    expect(setLanguageForAllSessions).toHaveBeenCalledWith('Japanese');
  });

  it('skips userLanguage fan-out when workspace settings cannot be read', async () => {
    const root = await makeTempDir('qwen-lang-corrupt-user-');
    const qwenHome = path.join(root, '.qwen');
    const workspace = path.join(root, 'project');
    await mkdir(qwenHome, { recursive: true });
    await mkdir(path.join(workspace, '.qwen'), { recursive: true });
    await writeFile(
      path.join(workspace, '.qwen', 'settings.json'),
      '{ corrupt json',
    );
    vi.stubEnv('QWEN_HOME', qwenHome);

    const setLanguageForAllSessions = vi.fn(() => [
      { sessionId: SESSION_ID, ok: true },
    ]);
    const { handlers } = makeHost({
      getPrimaryDirectory: () => workspace,
      setLanguageForAllSessions,
    });

    const result = await handlers.userLanguage({
      language: 'zh',
      syncOutputLanguage: true,
    });
    expect(result).toEqual({ language: 'zh', sessions: 0, failed: 0 });
    expect(setLanguageForAllSessions).not.toHaveBeenCalled();
  });

  it('resolves user-scope outputLanguage placeholders against the base env without ~/.qwen/.env, matching QwenSettingsService', async () => {
    const root = await makeTempDir('qwen-lang-user-dotenv-');
    const qwenHome = path.join(root, '.qwen');
    const workspace = path.join(root, 'project');
    await mkdir(qwenHome, { recursive: true });
    await mkdir(workspace, { recursive: true });
    await writeFile(path.join(qwenHome, '.env'), 'USR_LANG=Korean\n');
    await writeFile(
      path.join(qwenHome, 'settings.json'),
      JSON.stringify({ general: { outputLanguage: '${USR_LANG:-Chinese}' } }),
    );
    vi.stubEnv('QWEN_HOME', qwenHome);

    const service = new QwenSettingsService();
    service.configureDefaults(
      {
        schema: {},
        validation: {
          safeParse: (data: unknown) => ({ success: true, data }),
        },
      } as unknown as Parameters<SettingsService['configureDefaults']>[0],
      { resolveTrust: () => true, recomputeTrust: false },
    );
    service.initialize({
      userConfigDir: qwenHome,
      projectConfigDirName: '.qwen',
    });
    const sessionResolved = service.resolve({ projectPath: workspace }).merged
      .language;

    const setLanguageForAllSessions = vi.fn(() => [
      { sessionId: SESSION_ID, ok: true },
    ]);
    const { handlers } = makeHost({
      getPrimaryDirectory: () => workspace,
      setLanguageForAllSessions,
    });
    await handlers.userLanguage({
      language: 'en',
      syncOutputLanguage: true,
      scope: 'workspace',
      outputOnly: true,
    });

    expect(sessionResolved).toBe('Chinese');
    expect(setLanguageForAllSessions).toHaveBeenCalledWith(sessionResolved);
  });
});
