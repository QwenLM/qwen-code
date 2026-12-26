/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync } from 'node:fs';
import { RequestError } from '@agentclientprotocol/sdk';
import {
  getI18nService,
  normalizeLocale,
  type I18nService,
  type UiLanguagePreference,
  type UiLocale,
} from '@qwen-code/core';
import {
  deleteCommentJsonProperty,
  getCommentJsonProperty,
  mutateSettingsFile,
} from '@qwen-code/resource';
import {
  loadSettings,
  SettingScope,
} from '@qwen-code/settings/config/settings.js';
import {
  getLanguageNameFromLocale,
  resolveSupportedLanguage,
  SUPPORTED_LANGUAGES,
} from '@qwen-code/settings/i18n/languages.js';
import { isLegacyFolderTrusted } from '../../legacy-folder-trust.js';
import { normalizeSessionId } from '../session-id.js';

export interface LanguageOutcome {
  readonly sessionId: string;
  readonly ok: boolean;
  readonly error?: string;
}

export interface LanguageHost {
  isLive(sessionId: string): boolean;
  getPrimaryDirectory(): string;
  setSessionLanguage(
    sessionId: string,
    language: string | null,
  ): Promise<unknown>;
  setLanguageForAllSessions(
    language: string | null,
  ): readonly LanguageOutcome[];
  getI18nService?(): I18nService | undefined;
  isTrusted?(workspaceDir: string): boolean;
  persistUserSettings?(updates: {
    language: string;
    outputLanguage?: string;
  }): void;
  readWorkspaceOutputLanguage?(workspaceDir: string): string | undefined;
  readEffectiveOutputLanguage?(workspaceDir: string): string | undefined;
  env?: Readonly<NodeJS.ProcessEnv>;
}

const ALLOWED_LANGUAGES: readonly string[] = [
  ...SUPPORTED_LANGUAGES.map((lang) => lang.code),
  'auto',
];

function detectSystemLanguage(
  env: Readonly<NodeJS.ProcessEnv> = process.env,
): string {
  const envLang =
    env['QWEN_CODE_LANG'] ||
    env['LC_ALL'] ||
    env['LC_MESSAGES'] ||
    env['LANG'] ||
    env['LANGUAGE'];
  if (envLang) {
    const resolved = resolveSupportedLanguage(envLang);
    if (resolved) return resolved;
  }
  try {
    const locale = Intl.DateTimeFormat().resolvedOptions().locale;
    const resolved = resolveSupportedLanguage(locale);
    if (resolved) return resolved;
  } catch {
    // Fallback to English when Intl locale detection is unavailable.
  }
  return 'en';
}

export function resolveWireLanguage(
  language: string,
  env: Readonly<NodeJS.ProcessEnv> = process.env,
): string {
  if (language === 'auto') return detectSystemLanguage(env);
  return resolveSupportedLanguage(language) ?? language;
}

export function toHarnessUiPreference(language: string): UiLanguagePreference {
  switch (language.trim().toLowerCase()) {
    case 'auto':
      return 'auto';
    case 'zh':
    case 'zh-cn':
    case 'zh_cn':
    case 'zh-hans':
      return 'zh-CN';
    default:
      return 'en';
  }
}

export function toHarnessUiLocale(
  language: string,
  env: Readonly<NodeJS.ProcessEnv> = process.env,
): UiLocale {
  const preference = toHarnessUiPreference(language);
  if (preference === 'zh-CN' || preference === 'en') return preference;
  const raw = [
    env['QWEN_CODE_LANG'],
    env['LC_ALL'],
    env['LC_MESSAGES'],
    env['LANG'],
    env['LANGUAGE'],
  ].find((value) => value?.trim());
  if (raw) return normalizeLocale(raw);
  try {
    const intlLocale = Intl.DateTimeFormat().resolvedOptions().locale;
    return intlLocale ? normalizeLocale(intlLocale) : 'en';
  } catch {
    return 'en';
  }
}

export function resolveOutputLanguageSetting(language: string): string {
  return language.toLowerCase() === 'auto'
    ? 'auto'
    : getLanguageNameFromLocale(language);
}

export function toReplyLanguage(
  outputLanguage: string | undefined | null,
): string | null {
  if (!outputLanguage) return null;
  const trimmed = outputLanguage.trim();
  if (!trimmed || trimmed.toLowerCase() === 'auto') return null;
  return trimmed;
}

function assertAllowedLanguage(value: unknown): string {
  if (typeof value !== 'string' || !ALLOWED_LANGUAGES.includes(value)) {
    throw RequestError.invalidParams(
      undefined,
      `Invalid language; must be one of: ${ALLOWED_LANGUAGES.join(', ')}`,
    );
  }
  return value;
}

function clearShadowingHarnessKeys(
  filePath: string,
  paths: ReadonlyArray<readonly string[]>,
): void {
  if (!filePath || !existsSync(filePath)) return;
  try {
    mutateSettingsFile(filePath, (latest) => {
      let changed = false;
      for (const keyPath of paths) {
        if (getCommentJsonProperty(latest, keyPath) === undefined) continue;
        changed = deleteCommentJsonProperty(latest, keyPath) || changed;
        for (let end = keyPath.length - 1; end > 0; end -= 1) {
          const parent = keyPath.slice(0, end);
          const value = getCommentJsonProperty(latest, parent);
          if (
            typeof value === 'object' &&
            value !== null &&
            !Array.isArray(value) &&
            Object.keys(value).length === 0
          ) {
            deleteCommentJsonProperty(latest, parent);
          }
        }
      }
      return changed;
    });
  } catch {
    // Best-effort cleanup so a stale harness key does not shadow 0.28 keys.
  }
}

function defaultPersistUserSettings(
  workspaceDir: string,
  updates: { language: string; outputLanguage?: string },
): void {
  const settings = loadSettings(workspaceDir, {
    skipLoadEnvironment: true,
    skipWorkspaceSettings: true,
  });
  settings.setValue(SettingScope.User, 'general.language', updates.language);
  const shadowPaths: Array<readonly string[]> = [['ui', 'language']];
  if (updates.outputLanguage !== undefined) {
    settings.setValue(
      SettingScope.User,
      'general.outputLanguage',
      updates.outputLanguage,
    );
    shadowPaths.push(['language']);
  }
  clearShadowingHarnessKeys(settings.user.path, shadowPaths);
}

function defaultReadWorkspaceOutputLanguage(
  workspaceDir: string,
  trusted: boolean,
): string | undefined {
  if (!trusted) return undefined;
  const settings = loadSettings(workspaceDir, {
    skipLoadEnvironment: true,
    workspaceTrusted: true,
    preserveInvalidWorkspaceSettings: true,
  });
  const configured = settings.workspace.settings.general?.outputLanguage;
  return typeof configured === 'string' ? configured : undefined;
}

function defaultReadEffectiveOutputLanguage(
  workspaceDir: string,
  trusted: boolean,
): string | undefined {
  const settings = loadSettings(workspaceDir, {
    skipLoadEnvironment: true,
    skipWorkspaceSettings: !trusted,
    workspaceTrusted: trusted,
    preserveInvalidWorkspaceSettings: true,
  });
  const configured = settings.merged.general?.outputLanguage;
  return typeof configured === 'string' ? configured : undefined;
}

export function createLanguageHandlers(host: LanguageHost): {
  sessionLanguage: (
    params: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;
  userLanguage: (
    params: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;
} {
  const env = host.env ?? process.env;
  let currentUiLanguage: string | undefined;

  const syncUiLocale = (language: string): string => {
    const resolved = resolveWireLanguage(language, env);
    currentUiLanguage = resolved;
    const i18n = host.getI18nService ? host.getI18nService() : getI18nService();
    if (i18n) {
      i18n.configureUi({
        preference: toHarnessUiPreference(language),
        locale: toHarnessUiLocale(language, env),
        dynamicContentEnabled: i18n.dynamicContentEnabled,
      });
    }
    return resolved;
  };

  return {
    async sessionLanguage(params) {
      const rawSessionId = params['sessionId'];
      if (typeof rawSessionId !== 'string' || rawSessionId.length === 0) {
        throw RequestError.invalidParams(
          undefined,
          'Invalid or missing sessionId',
        );
      }
      const language = assertAllowedLanguage(params['language']);
      const syncOutputLanguage = params['syncOutputLanguage'] === true;

      const sessionId = normalizeSessionId(rawSessionId);
      if (!host.isLive(sessionId)) {
        throw RequestError.invalidParams(
          undefined,
          `Session not found: ${sessionId}`,
        );
      }

      const resolvedLanguage = syncUiLocale(language);
      const outputSettingValue = syncOutputLanguage
        ? resolveOutputLanguageSetting(language)
        : undefined;

      try {
        if (host.persistUserSettings) {
          host.persistUserSettings({
            language,
            ...(outputSettingValue !== undefined
              ? { outputLanguage: outputSettingValue }
              : {}),
          });
        } else {
          defaultPersistUserSettings(host.getPrimaryDirectory(), {
            language,
            ...(outputSettingValue !== undefined
              ? { outputLanguage: outputSettingValue }
              : {}),
          });
        }
      } catch {
        // Best-effort persistence: match 0.28 behavior when user settings
        // cannot be written.
      }

      let outputLanguage: string | null = null;
      let refreshed = false;
      if (syncOutputLanguage && outputSettingValue !== undefined) {
        outputLanguage = outputSettingValue;
        const replyLanguage = toReplyLanguage(outputSettingValue);
        try {
          await host.setSessionLanguage(sessionId, replyLanguage);
          refreshed = true;
        } catch {
          refreshed = false;
        }
        // Apply to any other live sessions in the same runtime so they do not
        // wait for a file-watcher cycle.
        try {
          const others = host.setLanguageForAllSessions(replyLanguage);
          if (others.some((outcome) => !outcome.ok)) {
            refreshed = false;
          }
        } catch {
          refreshed = false;
        }
      }

      return {
        language: resolvedLanguage,
        outputLanguage,
        refreshed,
      };
    },

    async userLanguage(params) {
      const language = assertAllowedLanguage(params['language']);
      const syncOutputLanguage = params['syncOutputLanguage'] === true;
      const outputOnly =
        params['scope'] === 'workspace' && params['outputOnly'] === true;

      const resolvedLanguage = outputOnly
        ? (currentUiLanguage ?? resolveWireLanguage(language, env))
        : syncUiLocale(language);

      let sessions = 0;
      let failed = 0;
      if (syncOutputLanguage) {
        const primaryDirectory = host.getPrimaryDirectory();
        const trusted = host.isTrusted
          ? host.isTrusted(primaryDirectory)
          : isLegacyFolderTrusted(primaryDirectory);
        let replyLanguage: string | null;
        if (outputOnly) {
          let configured: string | undefined;
          try {
            configured = host.readEffectiveOutputLanguage
              ? host.readEffectiveOutputLanguage(primaryDirectory)
              : defaultReadEffectiveOutputLanguage(primaryDirectory, trusted);
          } catch (error) {
            throw new RequestError(
              -32603,
              `Failed to reload workspace output language: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
          replyLanguage = toReplyLanguage(configured);
        } else {
          let workspaceOverride: string | undefined;
          try {
            workspaceOverride = host.readWorkspaceOutputLanguage
              ? host.readWorkspaceOutputLanguage(primaryDirectory)
              : defaultReadWorkspaceOutputLanguage(primaryDirectory, trusted);
          } catch {
            workspaceOverride = undefined;
          }
          replyLanguage = toReplyLanguage(
            workspaceOverride ?? resolveOutputLanguageSetting(language),
          );
        }
        const outcomes = host.setLanguageForAllSessions(replyLanguage);
        sessions = outcomes.length;
        failed = outcomes.filter((outcome) => !outcome.ok).length;
      }

      return {
        language: resolvedLanguage,
        sessions,
        failed,
      };
    },
  };
}
