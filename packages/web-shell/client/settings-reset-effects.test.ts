/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  applySettingsResetEffects,
  userLevelEffective,
} from './settings-reset-effects';

function resetParams(
  overrides: Partial<Parameters<typeof applySettingsResetEffects>[0]> = {},
): Parameters<typeof applySettingsResetEffects>[0] {
  return {
    key: 'ui.theme',
    scope: 'user',
    effective: 'Qwen Light',
    isSecondaryPanel: false,
    localAppearance: false,
    providedTheme: undefined,
    providedLanguage: undefined,
    handleThemeChange: vi.fn(),
    handleLanguageChange: vi.fn(),
    setSelectedTheme: vi.fn(),
    setSelectedLanguage: vi.fn(),
    onThemeResolvedRef: { current: undefined },
    onLanguageResolvedRef: { current: undefined },
    connectionRef: { current: { sessionId: 'session-1' } },
    sessionActions: { refreshCommands: vi.fn(async () => undefined) },
    reloadWorkspaceSettings: vi.fn(async () => ({
      data: undefined,
      superseded: false,
    })),
    reportError: vi.fn(),
    sessionOwnerGuard: { capture: () => ({ isCurrent: () => true }) },
    ...overrides,
  };
}

describe('applySettingsResetEffects localAppearance', () => {
  it('leaves user and workspace theme resets to browser-owned appearance', () => {
    const params = resetParams({ localAppearance: true });

    applySettingsResetEffects(params);
    applySettingsResetEffects({ ...params, scope: 'workspace' });

    expect(params.handleThemeChange).not.toHaveBeenCalled();
    expect(params.setSelectedTheme).not.toHaveBeenCalled();
    expect(params.onThemeResolvedRef.current).toBeUndefined();
    expect(params.reloadWorkspaceSettings).not.toHaveBeenCalled();
  });

  it('still refreshes active workspace settings for a secondary user theme reset', async () => {
    const reloadWorkspaceSettings = vi.fn(async () => ({
      data: {
        settings: [{ key: 'ui.theme', values: { effective: 'Qwen Light' } }],
      },
      superseded: false,
    }));
    const params = resetParams({
      localAppearance: true,
      isSecondaryPanel: true,
      reloadWorkspaceSettings,
    });

    applySettingsResetEffects(params);
    await Promise.resolve();
    await Promise.resolve();

    expect(reloadWorkspaceSettings).toHaveBeenCalledOnce();
    expect(params.handleThemeChange).not.toHaveBeenCalled();
  });

  it('reports an outcome error from the active-workspace refresh without applying the theme', async () => {
    const error = new Error('reload failed');
    const reloadWorkspaceSettings = vi.fn(async () => ({
      data: undefined,
      superseded: false,
      error,
    }));
    const params = resetParams({
      localAppearance: true,
      isSecondaryPanel: true,
      reloadWorkspaceSettings,
    });

    applySettingsResetEffects(params);
    await Promise.resolve();
    await Promise.resolve();

    expect(params.reportError).toHaveBeenCalledWith(
      error,
      'Failed to refresh settings after theme reset',
    );
    expect(params.handleThemeChange).not.toHaveBeenCalled();
  });

  it('reports a rejected active-workspace refresh without applying the theme', async () => {
    const reloadWorkspaceSettings = vi.fn(async () => {
      throw new Error('reload failed');
    });
    const params = resetParams({
      localAppearance: true,
      isSecondaryPanel: true,
      reloadWorkspaceSettings,
    });

    applySettingsResetEffects(params);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(params.reportError).toHaveBeenCalledWith(
      expect.any(Error),
      'Failed to refresh settings after theme reset',
    );
    expect(params.handleThemeChange).not.toHaveBeenCalled();
  });

  it('keeps language resets live while appearance is browser-owned', () => {
    const params = resetParams({
      localAppearance: true,
      key: 'general.language',
      effective: 'zh',
    });

    applySettingsResetEffects(params);

    expect(params.setSelectedLanguage).toHaveBeenCalledWith('zh-CN');
    expect(params.handleLanguageChange).toHaveBeenCalledWith('zh-CN');
    expect(params.sessionActions.refreshCommands).toHaveBeenCalled();
  });

  it('notifies the host about a user theme reset when the shell owns appearance', () => {
    const params = resetParams();

    applySettingsResetEffects(params);

    expect(params.handleThemeChange).toHaveBeenCalledWith('light');
  });
});

describe('applySettingsResetEffects user-level host opinion', () => {
  it('keeps the merged workspace theme locally while notifying the host with the user-level value', () => {
    const onThemeResolved = vi.fn();
    const params = resetParams({
      key: 'ui.theme',
      effective: 'Qwen Light',
      userEffective: 'Qwen Dark',
      onThemeResolvedRef: { current: onThemeResolved },
    });

    applySettingsResetEffects(params);

    expect(params.handleThemeChange).toHaveBeenCalledWith('dark');
    expect(params.setSelectedTheme).toHaveBeenCalledWith('light');
    expect(onThemeResolved).toHaveBeenCalledWith('light');
  });

  it('keeps the merged workspace language locally while notifying the host with the user-level value', () => {
    const onLanguageResolved = vi.fn();
    const params = resetParams({
      key: 'general.language',
      effective: 'zh',
      userEffective: 'en',
      onLanguageResolvedRef: { current: onLanguageResolved },
    });

    applySettingsResetEffects(params);

    expect(params.setSelectedLanguage).toHaveBeenCalledWith('zh-CN');
    expect(onLanguageResolved).toHaveBeenCalledWith('zh-CN');
    expect(params.handleLanguageChange).toHaveBeenCalledWith('en');
  });

  it('uses the user-level value from the active-workspace reload for a secondary user reset', async () => {
    const reloadWorkspaceSettings = vi.fn(async () => ({
      data: {
        settings: [
          {
            key: 'general.language',
            default: 'en',
            values: { effective: 'zh', workspace: 'zh' },
          },
        ],
      },
      superseded: false,
    }));
    const onLanguageResolved = vi.fn();
    const params = resetParams({
      key: 'general.language',
      isSecondaryPanel: true,
      effective: 'en',
      reloadWorkspaceSettings,
      onLanguageResolvedRef: { current: onLanguageResolved },
    });

    applySettingsResetEffects(params);
    await Promise.resolve();
    await Promise.resolve();

    expect(params.setSelectedLanguage).toHaveBeenCalledWith('zh-CN');
    expect(onLanguageResolved).toHaveBeenCalledWith('zh-CN');
    expect(params.handleLanguageChange).toHaveBeenCalledWith('en');
  });
});

describe('applySettingsResetEffects guards', () => {
  it('suppresses every effect when the captured owner is stale', () => {
    const capture = vi.fn(() => ({ isCurrent: () => true }));
    const params = resetParams({
      key: 'general.language',
      effective: 'zh',
      resetOwner: { isCurrent: () => false },
      sessionOwnerGuard: { capture },
    });

    applySettingsResetEffects(params);

    expect(capture).not.toHaveBeenCalled();
    expect(params.setSelectedLanguage).not.toHaveBeenCalled();
    expect(params.onLanguageResolvedRef.current).toBeUndefined();
    expect(params.handleLanguageChange).not.toHaveBeenCalled();
    expect(params.sessionActions.refreshCommands).not.toHaveBeenCalled();
    expect(params.reportError).not.toHaveBeenCalled();
  });

  it('skips refreshCommands when there is no active session', () => {
    const params = resetParams({
      key: 'general.language',
      effective: 'zh',
      connectionRef: { current: {} },
    });

    applySettingsResetEffects(params);

    expect(params.setSelectedLanguage).toHaveBeenCalledWith('zh-CN');
    expect(params.handleLanguageChange).toHaveBeenCalledWith('zh-CN');
    expect(params.sessionActions.refreshCommands).not.toHaveBeenCalled();
  });

  it('reports a refreshCommands rejection for the current owner', async () => {
    const error = new Error('commands failed');
    const params = resetParams({
      key: 'general.language',
      effective: 'zh',
      sessionActions: {
        refreshCommands: vi.fn(async () => Promise.reject(error)),
      },
    });

    applySettingsResetEffects(params);
    await new Promise((resolve) => setImmediate(resolve));

    expect(params.reportError).toHaveBeenCalledWith(
      error,
      'Failed to refresh commands after settings reset',
    );
  });

  it('suppresses a refreshCommands rejection report when the owner turns stale mid-flight', async () => {
    let current = true;
    const params = resetParams({
      key: 'general.language',
      effective: 'zh',
      resetOwner: { isCurrent: () => current },
      sessionActions: {
        refreshCommands: vi.fn(async () => {
          current = false;
          throw new Error('failed');
        }),
      },
    });

    applySettingsResetEffects(params);
    await new Promise((resolve) => setImmediate(resolve));

    expect(params.sessionActions.refreshCommands).toHaveBeenCalled();
    expect(params.reportError).not.toHaveBeenCalled();
  });

  it('reports outcome.error on secondary user theme reset without host-owned appearance', async () => {
    const error = new Error('reload failed');
    const params = resetParams({
      key: 'ui.theme',
      scope: 'user',
      isSecondaryPanel: true,
      localAppearance: false,
      reloadWorkspaceSettings: vi.fn(async () => ({
        data: undefined,
        superseded: false,
        error,
      })),
    });

    applySettingsResetEffects(params);
    await new Promise((resolve) => setImmediate(resolve));

    expect(params.reportError).toHaveBeenCalledWith(
      error,
      'Failed to refresh settings after theme reset',
    );
    expect(params.handleThemeChange).not.toHaveBeenCalled();
    expect(params.setSelectedTheme).not.toHaveBeenCalled();
  });

  it('reports a rejected secondary user theme reload without applying the theme', async () => {
    const params = resetParams({
      key: 'ui.theme',
      scope: 'user',
      isSecondaryPanel: true,
      localAppearance: false,
      reloadWorkspaceSettings: vi.fn(async () => {
        throw new Error('reload failed');
      }),
    });

    applySettingsResetEffects(params);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    expect(params.reportError).toHaveBeenCalledWith(
      expect.any(Error),
      'Failed to refresh settings after theme reset',
    );
    expect(params.handleThemeChange).not.toHaveBeenCalled();
    expect(params.setSelectedTheme).not.toHaveBeenCalled();
  });

  it('reports a rejected secondary user language reload without applying the language', async () => {
    const params = resetParams({
      key: 'general.language',
      scope: 'user',
      effective: 'zh',
      isSecondaryPanel: true,
      reloadWorkspaceSettings: vi.fn(async () => {
        throw new Error('reload failed');
      }),
    });

    applySettingsResetEffects(params);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    expect(params.reportError).toHaveBeenCalledWith(
      expect.any(Error),
      'Failed to refresh settings after language reset',
    );
    expect(params.handleLanguageChange).not.toHaveBeenCalled();
    expect(params.setSelectedLanguage).not.toHaveBeenCalled();
    expect(params.sessionActions.refreshCommands).not.toHaveBeenCalled();
  });

  it('reports outcome.error on secondary user language reset without applying the language', async () => {
    const error = new Error('reload failed');
    const params = resetParams({
      key: 'general.language',
      scope: 'user',
      effective: 'zh',
      isSecondaryPanel: true,
      reloadWorkspaceSettings: vi.fn(async () => ({
        data: undefined,
        superseded: false,
        error,
      })),
    });

    applySettingsResetEffects(params);
    await new Promise((resolve) => setImmediate(resolve));

    expect(params.reportError).toHaveBeenCalledWith(
      error,
      'Failed to refresh settings after language reset',
    );
    expect(params.handleLanguageChange).not.toHaveBeenCalled();
    expect(params.setSelectedLanguage).not.toHaveBeenCalled();
    expect(params.sessionActions.refreshCommands).not.toHaveBeenCalled();
  });

  it('leaves host-owned theme and language untouched on workspace-scope resets', () => {
    const themeParams = resetParams({
      key: 'ui.theme',
      scope: 'workspace',
      effective: 'Qwen Light',
      providedTheme: 'dark',
    });
    applySettingsResetEffects(themeParams);
    expect(themeParams.handleThemeChange).not.toHaveBeenCalled();
    expect(themeParams.setSelectedTheme).not.toHaveBeenCalled();
    expect(themeParams.onThemeResolvedRef.current).toBeUndefined();

    const languageParams = resetParams({
      key: 'general.language',
      scope: 'workspace',
      effective: 'zh',
      providedLanguage: 'en',
    });
    applySettingsResetEffects(languageParams);
    expect(languageParams.setSelectedLanguage).not.toHaveBeenCalled();
    expect(languageParams.onLanguageResolvedRef.current).toBeUndefined();
    expect(languageParams.handleLanguageChange).not.toHaveBeenCalled();
  });

  it('ignores resets for unrelated keys', () => {
    const params = resetParams({
      key: 'general.cleanupPeriodDays',
      effective: 7,
    });

    applySettingsResetEffects(params);

    expect(params.handleThemeChange).not.toHaveBeenCalled();
    expect(params.handleLanguageChange).not.toHaveBeenCalled();
    expect(params.setSelectedTheme).not.toHaveBeenCalled();
    expect(params.setSelectedLanguage).not.toHaveBeenCalled();
    expect(params.reloadWorkspaceSettings).not.toHaveBeenCalled();
    expect(params.sessionActions.refreshCommands).not.toHaveBeenCalled();
    expect(params.reportError).not.toHaveBeenCalled();
  });
});

describe('userLevelEffective', () => {
  it('prefers the daemon-served operator effective over user/default', () => {
    expect(
      userLevelEffective({
        default: 'auto',
        values: { effective: 'zh', userEffective: 'zh', user: 'en' },
      }),
    ).toBe('zh');
  });

  it('falls back to the merged effective when no workspace override exists (older daemon)', () => {
    expect(
      userLevelEffective({
        default: 'auto',
        values: { effective: 'zh' },
      }),
    ).toBe('zh');
  });

  it('uses the schema default only when a workspace override shadows the operator value (older daemon)', () => {
    expect(
      userLevelEffective({
        default: 'auto',
        values: { effective: 'en', workspace: 'en' },
      }),
    ).toBe('auto');
  });

  it('keeps the user value as host opinion for an older daemon with user and workspace values', () => {
    expect(
      userLevelEffective({
        default: 'auto',
        values: { effective: 'en', user: 'ru', workspace: 'en' },
      }),
    ).toBe('ru');
  });
});

describe('applySettingsResetEffects operator-scope host opinion', () => {
  it('honors a System-scope language value on user reset', () => {
    const params = resetParams({
      key: 'general.language',
      scope: 'user',
      effective: 'zh',
      userEffective: 'zh',
    });

    applySettingsResetEffects(params);

    expect(params.handleLanguageChange).toHaveBeenCalledWith('zh-CN');
    expect(params.setSelectedLanguage).toHaveBeenCalledWith('zh-CN');
  });

  it('honors a System-scope theme value on user reset', () => {
    const params = resetParams({
      key: 'ui.theme',
      scope: 'user',
      effective: 'Qwen Light',
      userEffective: 'Qwen Light',
    });

    applySettingsResetEffects(params);

    expect(params.handleThemeChange).toHaveBeenCalledWith('light');
  });

  it('honors System scope on a secondary user language reset reload', async () => {
    const params = resetParams({
      key: 'general.language',
      scope: 'user',
      isSecondaryPanel: true,
      reloadWorkspaceSettings: vi.fn(async () => ({
        data: {
          settings: [
            {
              key: 'general.language',
              default: 'auto',
              values: { effective: 'zh', workspace: 'en', userEffective: 'zh' },
            },
          ],
        },
        superseded: false,
      })),
    });

    applySettingsResetEffects(params);
    await new Promise((resolve) => setImmediate(resolve));

    expect(params.handleLanguageChange).toHaveBeenCalledWith('zh-CN');
    expect(params.setSelectedLanguage).toHaveBeenCalledWith('zh-CN');
  });

  it('keeps the user value as host opinion on a secondary reload for an older daemon', async () => {
    const params = resetParams({
      key: 'general.language',
      scope: 'user',
      isSecondaryPanel: true,
      reloadWorkspaceSettings: vi.fn(async () => ({
        data: {
          settings: [
            {
              key: 'general.language',
              default: 'auto',
              values: { effective: 'en', user: 'ru', workspace: 'en' },
            },
          ],
        },
        superseded: false,
      })),
    });

    applySettingsResetEffects(params);
    await new Promise((resolve) => setImmediate(resolve));

    expect(params.handleLanguageChange).toHaveBeenCalledWith('ru');
    expect(params.setSelectedLanguage).toHaveBeenCalledWith('en');
  });

  it('honors System scope on a secondary user theme reset reload', async () => {
    const params = resetParams({
      key: 'ui.theme',
      scope: 'user',
      isSecondaryPanel: true,
      reloadWorkspaceSettings: vi.fn(async () => ({
        data: {
          settings: [
            {
              key: 'ui.theme',
              default: 'Qwen Dark',
              values: {
                effective: 'Qwen Dark',
                userEffective: 'Qwen Light',
              },
            },
          ],
        },
        superseded: false,
      })),
    });

    applySettingsResetEffects(params);
    await new Promise((resolve) => setImmediate(resolve));

    expect(params.handleThemeChange).toHaveBeenCalledWith('light');
    expect(params.setSelectedTheme).toHaveBeenCalledWith('dark');
  });
});
