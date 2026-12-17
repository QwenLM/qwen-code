/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  languageSettingToWebShellLanguage,
  type WebShellLanguage,
} from './i18n';
import {
  LANGUAGE_SETTING_KEY,
  THEME_SETTING_KEY,
  themeSettingToWebShellTheme,
  type WebShellTheme,
} from './themeContext';

interface SettingsResetEffectsParams {
  key: string;
  scope: 'user' | 'workspace';
  effective: unknown;
  isSecondaryPanel: boolean;
  localAppearance: boolean;
  providedTheme: WebShellTheme | undefined;
  providedLanguage: string | undefined;
  handleThemeChange: (theme: WebShellTheme) => void;
  handleLanguageChange: (language: WebShellLanguage) => void;
  setSelectedTheme: (theme: WebShellTheme) => void;
  setSelectedLanguage: (language: WebShellLanguage) => void;
  onThemeResolvedRef: {
    current: ((theme: WebShellTheme) => void) | undefined;
  };
  onLanguageResolvedRef: {
    current: ((language: WebShellLanguage) => void) | undefined;
  };
  connectionRef: { current: { sessionId?: string } };
  sessionActions: { refreshCommands: () => Promise<void> };
  reloadWorkspaceSettings: () => Promise<
    | { settings: Array<{ key: string; values: { effective: unknown } }> }
    | undefined
  >;
  reportError: (error: unknown, context: string) => void;
  sessionOwnerGuard: { capture: () => { isCurrent: () => boolean } };
}

/**
 * Applies live interface effects after a Settings reset removes `general.language`
 * or `ui.theme` from `scope`. A reset in another workspace's panel must not
 * disturb the active workspace; user-scope resets still update the active
 * workspace and host opinion.
 */
export function createSettingsResetHandler(
  params: Omit<
    SettingsResetEffectsParams,
    'key' | 'scope' | 'effective' | 'isSecondaryPanel'
  >,
) {
  return (
    key: string,
    scope: 'user' | 'workspace',
    effective: unknown,
    isSecondaryPanel: boolean,
  ): void => {
    applySettingsResetEffects({
      ...params,
      key,
      scope,
      effective,
      isSecondaryPanel,
    });
  };
}

export function applySettingsResetEffects({
  key,
  scope,
  effective,
  isSecondaryPanel,
  localAppearance,
  providedTheme,
  providedLanguage,
  handleThemeChange,
  handleLanguageChange,
  setSelectedTheme,
  setSelectedLanguage,
  onThemeResolvedRef,
  onLanguageResolvedRef,
  connectionRef,
  sessionActions,
  reloadWorkspaceSettings,
  reportError,
  sessionOwnerGuard,
}: SettingsResetEffectsParams): void {
  if (key !== THEME_SETTING_KEY && key !== LANGUAGE_SETTING_KEY) return;
  const owner = { current: sessionOwnerGuard.capture() };
  const isCurrent = () => owner.current.isCurrent();
  const refreshCommands = () => {
    if (!connectionRef.current.sessionId) return;
    void sessionActions.refreshCommands().catch((error: unknown) => {
      if (!isCurrent()) return;
      reportError(error, 'Failed to refresh commands after settings reset');
    });
  };

  if (key === THEME_SETTING_KEY) {
    if (localAppearance) {
      if (scope === 'user' && isSecondaryPanel) {
        void reloadWorkspaceSettings().catch((error: unknown) => {
          if (!isCurrent()) return;
          reportError(error, 'Failed to refresh settings after theme reset');
        });
      }
      return;
    }
    const applyUserTheme = (value: unknown) => {
      if (!isCurrent()) return;
      const nextTheme = themeSettingToWebShellTheme(value);
      if (nextTheme) handleThemeChange(nextTheme);
    };
    if (scope === 'user') {
      if (!isSecondaryPanel) {
        applyUserTheme(effective);
        return;
      }
      void reloadWorkspaceSettings()
        .then((status) => {
          const activeTheme = status?.settings.find(
            (s) => s.key === THEME_SETTING_KEY,
          )?.values.effective;
          if (activeTheme !== undefined) applyUserTheme(activeTheme);
        })
        .catch((error: unknown) => {
          if (!isCurrent()) return;
          reportError(error, 'Failed to refresh settings after theme reset');
        });
      return;
    }
    if (isSecondaryPanel) return;
    if (providedTheme) return;
    const nextTheme = themeSettingToWebShellTheme(effective);
    if (!nextTheme) return;
    setSelectedTheme(nextTheme);
    onThemeResolvedRef.current?.(nextTheme);
    return;
  }

  if (scope === 'workspace' && isSecondaryPanel) return;
  const hostControlsLanguage = providedLanguage !== undefined;
  const applyActiveLanguage = (value: unknown) => {
    if (!isCurrent()) return;
    const appliedLanguage = languageSettingToWebShellLanguage(value);
    if (!appliedLanguage) return;
    if (scope === 'user') {
      if (!hostControlsLanguage) {
        setSelectedLanguage(appliedLanguage);
        onLanguageResolvedRef.current?.(appliedLanguage);
      }
      // A user-scope reset updates the host's persisted opinion, matching a
      // user-scope language choice from Settings.
      handleLanguageChange(appliedLanguage);
    } else if (!hostControlsLanguage) {
      // Workspace-scope choices stay settings-owned.
      setSelectedLanguage(appliedLanguage);
      onLanguageResolvedRef.current?.(appliedLanguage);
    }
    refreshCommands();
  };
  if (scope === 'user' && isSecondaryPanel) {
    void reloadWorkspaceSettings()
      .then((status) => {
        const activeLanguage = status?.settings.find(
          (s) => s.key === LANGUAGE_SETTING_KEY,
        )?.values.effective;
        if (activeLanguage !== undefined) {
          applyActiveLanguage(activeLanguage);
        }
      })
      .catch((error: unknown) => {
        if (!isCurrent()) return;
        reportError(error, 'Failed to refresh settings after language reset');
      });
    return;
  }
  applyActiveLanguage(effective);
}
