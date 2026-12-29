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

export interface SettingsResetOwnerSnapshot {
  isCurrent(): boolean;
}

interface ReloadedSetting {
  key: string;
  default?: unknown;
  values: {
    effective: unknown;
    user?: unknown;
    workspace?: unknown;
    userEffective?: unknown;
  };
}

/**
 * The operator-scope (System/SystemDefaults/User) value a user-scope reset
 * should hand the host as its opinion. Prefers the daemon-served
 * `userEffective`; on older daemons falls back to the user value, then to the
 * merged effective when no workspace override exists (which already equals
 * the operator merge), and only then to the schema default.
 */
export function userLevelEffective(setting: {
  default?: unknown;
  values: {
    effective: unknown;
    user?: unknown;
    workspace?: unknown;
    userEffective?: unknown;
  };
}): unknown {
  const { values } = setting;
  if (values.userEffective !== undefined) return values.userEffective;
  if (values.user !== undefined) return values.user;
  if (values.workspace === undefined) return values.effective;
  return setting.default;
}

interface SettingsResetEffectsParams {
  key: string;
  scope: 'user' | 'workspace';
  effective: unknown;
  /**
   * User-level effective/default for the host opinion on user-scope resets.
   * The merged `effective` can still be the active workspace's override.
   */
  userEffective?: unknown;
  /** Owner snapshot captured when the reset started, before async work. */
  resetOwner?: SettingsResetOwnerSnapshot;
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
  reloadWorkspaceSettings: () => Promise<{
    data: { settings: ReloadedSetting[] } | undefined;
    superseded: boolean;
    error?: Error;
  }>;
  reportError: (error: unknown, context: string) => void;
  sessionOwnerGuard: {
    capture: () => SettingsResetOwnerSnapshot;
  };
}

type ResetHandlerParams = Omit<
  SettingsResetEffectsParams,
  | 'key'
  | 'scope'
  | 'effective'
  | 'userEffective'
  | 'resetOwner'
  | 'isSecondaryPanel'
>;

/**
 * Applies live interface effects after a Settings reset removes `general.language`
 * or `ui.theme` from `scope`. A reset in another workspace's panel must not
 * disturb the active workspace; user-scope resets still update the active
 * workspace and host opinion.
 */
export function createSettingsResetHandler(params: ResetHandlerParams) {
  return (
    key: string,
    scope: 'user' | 'workspace',
    effective: unknown,
    isSecondaryPanel: boolean,
    userEffective?: unknown,
    resetOwner?: SettingsResetOwnerSnapshot,
  ): void => {
    applySettingsResetEffects({
      ...params,
      key,
      scope,
      effective,
      isSecondaryPanel,
      userEffective,
      resetOwner,
    });
  };
}

export function applySettingsResetEffects({
  key,
  scope,
  effective,
  userEffective,
  resetOwner,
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
  const owner = { current: resetOwner ?? sessionOwnerGuard.capture() };
  const isCurrent = () => owner.current.isCurrent();
  const refreshCommands = () => {
    if (!connectionRef.current.sessionId) return;
    void sessionActions.refreshCommands().catch((error: unknown) => {
      if (!isCurrent()) return;
      reportError(error, 'Failed to refresh commands after settings reset');
    });
  };
  const hostOpinionValue = (merged: unknown, user: unknown) =>
    user !== undefined ? user : merged;

  if (key === THEME_SETTING_KEY) {
    if (localAppearance) {
      if (scope === 'user' && isSecondaryPanel) {
        void reloadWorkspaceSettings()
          .then((outcome) => {
            if (!isCurrent()) return;
            if (outcome.error) {
              reportError(
                outcome.error,
                'Failed to refresh settings after theme reset',
              );
            }
          })
          .catch((error: unknown) => {
            if (!isCurrent()) return;
            reportError(error, 'Failed to refresh settings after theme reset');
          });
      }
      return;
    }
    const applyUserTheme = (mergedValue: unknown, userValue: unknown) => {
      if (!isCurrent()) return;
      const mergedTheme = themeSettingToWebShellTheme(mergedValue);
      const opinionTheme = themeSettingToWebShellTheme(
        hostOpinionValue(mergedValue, userValue),
      );
      if (opinionTheme) handleThemeChange(opinionTheme);
      if (mergedTheme && mergedTheme !== opinionTheme && !providedTheme) {
        setSelectedTheme(mergedTheme);
        onThemeResolvedRef.current?.(mergedTheme);
      }
    };
    if (scope === 'user') {
      if (!isSecondaryPanel) {
        applyUserTheme(effective, userEffective);
        return;
      }
      void reloadWorkspaceSettings()
        .then((outcome) => {
          if (!isCurrent()) return;
          if (outcome.error) {
            reportError(
              outcome.error,
              'Failed to refresh settings after theme reset',
            );
            return;
          }
          const setting = outcome.data?.settings.find(
            (candidate) => candidate.key === THEME_SETTING_KEY,
          );
          if (!setting) return;
          applyUserTheme(setting.values.effective, userLevelEffective(setting));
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
  const applyActiveLanguage = (mergedValue: unknown, userValue: unknown) => {
    if (!isCurrent()) return;
    const mergedLanguage = languageSettingToWebShellLanguage(mergedValue);
    const opinionLanguage = languageSettingToWebShellLanguage(
      hostOpinionValue(mergedValue, userValue),
    );
    if (!mergedLanguage && !opinionLanguage) return;
    if (scope === 'user') {
      // A user-scope reset updates the host's persisted opinion, matching a
      // user-scope language choice from Settings; it uses the user-level
      // value rather than a workspace override from the merged effective.
      if (opinionLanguage) handleLanguageChange(opinionLanguage);
      if (!hostControlsLanguage && mergedLanguage) {
        setSelectedLanguage(mergedLanguage);
        onLanguageResolvedRef.current?.(mergedLanguage);
      }
    } else if (!hostControlsLanguage && mergedLanguage) {
      // Workspace-scope choices stay settings-owned.
      setSelectedLanguage(mergedLanguage);
      onLanguageResolvedRef.current?.(mergedLanguage);
    }
    refreshCommands();
  };
  if (scope === 'user' && isSecondaryPanel) {
    void reloadWorkspaceSettings()
      .then((outcome) => {
        if (!isCurrent()) return;
        if (outcome.error) {
          reportError(
            outcome.error,
            'Failed to refresh settings after language reset',
          );
          return;
        }
        const setting = outcome.data?.settings.find(
          (candidate) => candidate.key === LANGUAGE_SETTING_KEY,
        );
        if (!setting) return;
        applyActiveLanguage(
          setting.values.effective,
          userLevelEffective(setting),
        );
      })
      .catch((error: unknown) => {
        if (!isCurrent()) return;
        reportError(error, 'Failed to refresh settings after language reset');
      });
    return;
  }
  applyActiveLanguage(effective, userEffective);
}
