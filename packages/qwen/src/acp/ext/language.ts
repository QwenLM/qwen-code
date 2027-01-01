/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RequestError } from '@agentclientprotocol/sdk';
import type {
  SessionLanguageParams,
  SessionLanguageResult,
  UserLanguageParams,
  UserLanguageResult,
} from '@qwen-code/acp-protocol/child/families/mode-model.js';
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
  resolveEnvVarsInObject,
  setCommentJsonProperty,
} from '@qwen-code/resource';
import {
  getGlobalQwenDirLite,
  SETTINGS_DIRECTORY_NAME,
} from '@qwen-code/settings/config/storage-paths-lite.js';
import { parse as parseEnvFile } from 'dotenv';
import { isLegacyFolderTrusted } from '../../legacy-folder-trust.js';
import { isRecord, type SettingsRoot } from '../../legacy-settings-keys.js';
import { stripJsonc } from '../../legacy-settings-migration.js';
import { asWireRecord } from '../child-protocol.js';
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
  flagSettings?: Readonly<Record<string, unknown>>;
  env?: Readonly<NodeJS.ProcessEnv>;
}

interface LanguageEntry {
  readonly code: string;
  readonly id: string;
  readonly fullName: string;
  readonly nativeName?: string;
}

// Mirrors OUTPUT_LANGUAGE_TABLE without importing legacy @qwen-code/qwen-code-core.
const SUPPORTED_LANGUAGES: readonly LanguageEntry[] = [
  { code: 'en', id: 'en-US', fullName: 'English', nativeName: 'English' },
  {
    code: 'zh-TW',
    id: 'zh-TW',
    fullName: 'Traditional Chinese',
    nativeName: '繁體中文',
  },
  { code: 'zh', id: 'zh-CN', fullName: 'Chinese', nativeName: '中文' },
  { code: 'ru', id: 'ru-RU', fullName: 'Russian', nativeName: 'Русский' },
  { code: 'de', id: 'de-DE', fullName: 'German', nativeName: 'Deutsch' },
  { code: 'ja', id: 'ja-JP', fullName: 'Japanese', nativeName: '日本語' },
  { code: 'ko', id: 'ko-KR', fullName: 'Korean', nativeName: '한국어' },
  { code: 'pt', id: 'pt-BR', fullName: 'Portuguese', nativeName: 'Português' },
  { code: 'fr', id: 'fr-FR', fullName: 'French', nativeName: 'Français' },
  { code: 'es', id: 'es-ES', fullName: 'Spanish', nativeName: 'Español' },
  { code: 'ca', id: 'ca-ES', fullName: 'Catalan', nativeName: 'Català' },
  { code: 'ar', id: 'ar-SA', fullName: 'Arabic', nativeName: 'العربية' },
];

const ALLOWED_LANGUAGES: readonly string[] = [
  ...SUPPORTED_LANGUAGES.map((lang) => lang.code),
  'auto',
];

function matchesLocaleToken(candidate: string, token: string): boolean {
  return (
    candidate === token ||
    candidate.startsWith(`${token}-`) ||
    candidate.startsWith(`${token}.`) ||
    candidate.startsWith(`${token}@`)
  );
}

function resolveSupportedLanguage(input: string): string | undefined {
  const normalized = input.trim().replace(/_/g, '-').toLowerCase();
  if (!normalized) return undefined;

  let bestMatch: { code: string; tokenLength: number } | undefined;
  for (const language of SUPPORTED_LANGUAGES) {
    if (
      normalized === language.fullName.toLowerCase() ||
      (language.nativeName && normalized === language.nativeName.toLowerCase())
    ) {
      return language.code;
    }
    const code = language.code.toLowerCase();
    const id = language.id.toLowerCase();
    const tokenLength = matchesLocaleToken(normalized, id)
      ? id.length
      : matchesLocaleToken(normalized, code)
        ? code.length
        : undefined;
    if (
      tokenLength !== undefined &&
      (!bestMatch || tokenLength > bestMatch.tokenLength)
    ) {
      bestMatch = { code: language.code, tokenLength };
    }
  }
  return bestMatch?.code;
}

function getLanguageNameFromLocale(locale: string): string {
  const resolved = resolveSupportedLanguage(locale);
  const lang = resolved
    ? SUPPORTED_LANGUAGES.find((entry) => entry.code === resolved)
    : undefined;
  return lang?.fullName || 'English';
}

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

function deleteAndPrune(
  root: SettingsRoot,
  keyPath: readonly string[],
): boolean {
  if (getCommentJsonProperty(root, keyPath) === undefined) return false;
  const deleted = deleteCommentJsonProperty(root, keyPath);
  for (let end = keyPath.length - 1; end > 0; end -= 1) {
    const parent = keyPath.slice(0, end);
    const value = getCommentJsonProperty(root, parent);
    if (isRecord(value) && Object.keys(value).length === 0) {
      deleteCommentJsonProperty(root, parent);
    }
  }
  return deleted;
}

function defaultPersistUserSettings(updates: {
  language: string;
  outputLanguage?: string;
}): void {
  const userSettingsPath = path.join(getGlobalQwenDirLite(), 'settings.json');
  mutateSettingsFile(
    userSettingsPath,
    (latest) => {
      let changed = false;
      changed =
        setCommentJsonProperty(
          latest,
          ['general', 'language'],
          updates.language,
        ) || changed;
      changed = deleteAndPrune(latest, ['ui', 'language']) || changed;
      if (updates.outputLanguage !== undefined) {
        changed =
          setCommentJsonProperty(
            latest,
            ['general', 'outputLanguage'],
            updates.outputLanguage,
          ) || changed;
        changed = deleteAndPrune(latest, ['language']) || changed;
      }
      return changed;
    },
    { newFileMode: 0o600 },
  );
}

function canonicalDirSync(dir: string): string {
  const resolved = path.resolve(dir);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function isWorkspaceSettingsActive(
  workspaceDir: string,
  env: Readonly<NodeJS.ProcessEnv>,
): boolean {
  const homeDir = os.homedir();
  if (homeDir && canonicalDirSync(workspaceDir) === canonicalDirSync(homeDir)) {
    return false;
  }
  const workspaceConfigDir = path.join(workspaceDir, SETTINGS_DIRECTORY_NAME);
  return (
    canonicalDirSync(workspaceConfigDir) !==
    canonicalDirSync(getGlobalQwenDirLite(env))
  );
}

function readEnvFile(configDir: string): Record<string, string> {
  const envPath = path.join(configDir, '.env');
  if (!existsSync(envPath)) return {};
  try {
    return parseEnvFile(readFileSync(envPath, 'utf8'));
  } catch {
    return {};
  }
}

function buildCustomEnv(
  dotEnv: Readonly<Record<string, string>>,
  runtimeEnv?: Readonly<NodeJS.ProcessEnv>,
): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const [key, value] of Object.entries(dotEnv)) {
    if (process.env[key] === undefined) {
      merged[key] = value;
    }
  }
  if (runtimeEnv) {
    for (const [key, value] of Object.entries(runtimeEnv)) {
      if (value !== undefined) merged[key] = value;
    }
  }
  return merged;
}

function extractOutputLanguage(
  record: Readonly<Record<string, unknown>>,
): string | undefined {
  if (typeof record['language'] === 'string') return record['language'];
  const general = record['general'];
  if (isRecord(general) && typeof general['outputLanguage'] === 'string') {
    return general['outputLanguage'];
  }
  return undefined;
}

export function readSettingsObject(filePath: string): SettingsRoot {
  if (!existsSync(filePath)) return {};
  const text = stripJsonc(readFileSync(filePath, 'utf8'));
  if (!text.trim()) return {};
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed)) {
    throw new Error(`Settings file ${filePath} is not a JSON object`);
  }
  return parsed;
}

function readOutputLanguageFromFile(
  filePath: string,
  customEnv: Record<string, string>,
): string | undefined {
  const raw = extractOutputLanguage(readSettingsObject(filePath));
  return raw !== undefined
    ? resolveEnvVarsInObject(raw, { customEnv })
    : undefined;
}

function defaultReadWorkspaceOutputLanguage(
  workspaceDir: string,
  trusted: boolean,
  hostEnv: Readonly<NodeJS.ProcessEnv> | undefined,
  flagSettings: Readonly<Record<string, unknown>> | undefined,
): string | undefined {
  const effectiveEnv: NodeJS.ProcessEnv = hostEnv
    ? { ...process.env, ...hostEnv }
    : process.env;
  // Match SettingsService.resolve(): user and flag layers expand against the
  // base environment without loading ~/.qwen/.env.
  const baseCustomEnv = buildCustomEnv({}, hostEnv);

  // Match QwenSettingsService: the flag layer (--settings) is not run through
  // 0.28 key adaptation, so sessions only observe the kernel `language` key.
  if (flagSettings && typeof flagSettings['language'] === 'string') {
    return resolveEnvVarsInObject(flagSettings['language'], {
      customEnv: baseCustomEnv,
    });
  }

  if (!trusted || !isWorkspaceSettingsActive(workspaceDir, effectiveEnv)) {
    return undefined;
  }
  const workspaceConfigDir = path.join(workspaceDir, SETTINGS_DIRECTORY_NAME);
  const projectDotEnv = readEnvFile(workspaceConfigDir);
  const projectCustomEnv = buildCustomEnv(projectDotEnv, hostEnv);

  const projectValue = readOutputLanguageFromFile(
    path.join(workspaceConfigDir, 'settings.json'),
    projectCustomEnv,
  );
  const localValue = readOutputLanguageFromFile(
    path.join(workspaceConfigDir, 'settings.local.json'),
    projectCustomEnv,
  );
  return localValue ?? projectValue;
}

function defaultReadEffectiveOutputLanguage(
  workspaceDir: string,
  trusted: boolean,
  hostEnv: Readonly<NodeJS.ProcessEnv> | undefined,
  flagSettings: Readonly<Record<string, unknown>> | undefined,
): string | undefined {
  const overrideValue = defaultReadWorkspaceOutputLanguage(
    workspaceDir,
    trusted,
    hostEnv,
    flagSettings,
  );
  if (overrideValue !== undefined) return overrideValue;

  const effectiveEnv: NodeJS.ProcessEnv = hostEnv
    ? { ...process.env, ...hostEnv }
    : process.env;
  const userConfigDir = getGlobalQwenDirLite(effectiveEnv);
  const baseCustomEnv = buildCustomEnv({}, hostEnv);
  return readOutputLanguageFromFile(
    path.join(userConfigDir, 'settings.json'),
    baseCustomEnv,
  );
}

export function createLanguageHandlers(host: LanguageHost): {
  sessionLanguage: (
    params: SessionLanguageParams,
  ) => Promise<SessionLanguageResult>;
  userLanguage: (params: UserLanguageParams) => Promise<UserLanguageResult>;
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
      const raw = asWireRecord(params);
      const rawSessionId = raw['sessionId'];
      if (typeof rawSessionId !== 'string' || rawSessionId.length === 0) {
        throw RequestError.invalidParams(
          undefined,
          'Invalid or missing sessionId',
        );
      }
      const language = assertAllowedLanguage(raw['language']);
      const syncOutputLanguage = raw['syncOutputLanguage'] === true;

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
        const updates = {
          language,
          ...(outputSettingValue !== undefined
            ? { outputLanguage: outputSettingValue }
            : {}),
        };
        if (host.persistUserSettings) {
          host.persistUserSettings(updates);
        } else {
          defaultPersistUserSettings(updates);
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
        // Only fan out to sibling live sessions when no workspace/higher-scope
        // outputLanguage override governs them; otherwise siblings would lose
        // their override.
        const primaryDirectory = host.getPrimaryDirectory();
        const trusted = host.isTrusted
          ? host.isTrusted(primaryDirectory)
          : isLegacyFolderTrusted(primaryDirectory);
        let workspaceOverride: string | undefined;
        let overrideUnreadable = false;
        try {
          workspaceOverride = host.readWorkspaceOutputLanguage
            ? host.readWorkspaceOutputLanguage(primaryDirectory)
            : defaultReadWorkspaceOutputLanguage(
                primaryDirectory,
                trusted,
                host.env,
                host.flagSettings,
              );
        } catch {
          overrideUnreadable = true;
        }
        if (workspaceOverride === undefined && !overrideUnreadable) {
          try {
            const others = host.setLanguageForAllSessions(replyLanguage);
            const own = others.find(
              (outcome) => normalizeSessionId(outcome.sessionId) === sessionId,
            );
            if (own && !own.ok) {
              refreshed = false;
            }
          } catch {
            // Keep the requested session's own outcome authoritative.
          }
        }
      }

      return {
        language: resolvedLanguage,
        outputLanguage,
        refreshed,
      };
    },

    async userLanguage(params) {
      const raw = asWireRecord(params);
      const language = assertAllowedLanguage(raw['language']);
      const syncOutputLanguage = raw['syncOutputLanguage'] === true;
      const outputOnly =
        raw['scope'] === 'workspace' && raw['outputOnly'] === true;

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
              : defaultReadEffectiveOutputLanguage(
                  primaryDirectory,
                  trusted,
                  host.env,
                  host.flagSettings,
                );
          } catch (error) {
            throw new RequestError(
              -32603,
              `Failed to reload workspace output language: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
          replyLanguage = toReplyLanguage(configured);
        } else {
          let workspaceOverride: string | undefined;
          let overrideUnreadable = false;
          try {
            workspaceOverride = host.readWorkspaceOutputLanguage
              ? host.readWorkspaceOutputLanguage(primaryDirectory)
              : defaultReadWorkspaceOutputLanguage(
                  primaryDirectory,
                  trusted,
                  host.env,
                  host.flagSettings,
                );
          } catch {
            overrideUnreadable = true;
          }
          if (overrideUnreadable) {
            return {
              language: resolvedLanguage,
              sessions: 0,
              failed: 0,
            };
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
