/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { applySettingsResetEffects } from './settings-reset-effects';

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
    reloadWorkspaceSettings: vi.fn(async () => undefined),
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
      settings: [{ key: 'ui.theme', values: { effective: 'Qwen Light' } }],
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

  it('reports a failed active-workspace refresh without applying the theme', async () => {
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
