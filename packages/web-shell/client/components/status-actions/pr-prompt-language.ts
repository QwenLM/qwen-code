/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isRtlLanguage, type WebShellLanguage } from '../../i18n-language';

export interface PromptLanguageSettingEntry {
  readonly key: string;
  readonly values?: {
    readonly effective?: unknown;
  };
}

export interface PromptLanguageSettingsRecord {
  readonly settings?: readonly PromptLanguageSettingEntry[];
  readonly general?: {
    readonly outputLanguage?: unknown;
  };
  readonly language?: unknown;
}

export type PromptLanguageSettingsInput =
  | PromptLanguageSettingsRecord
  | readonly PromptLanguageSettingEntry[]
  | null
  | undefined;

export interface ResolvePrPromptLanguageOptions {
  readonly uiLanguage: WebShellLanguage;
  readonly settings?: PromptLanguageSettingsInput;
}

const OUTPUT_LANGUAGE_KEY = 'general.outputLanguage';
const LEGACY_LANGUAGE_KEY = 'language';

function asExplicitLanguage(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'auto') return undefined;
  return trimmed;
}

function findSettingEffective(
  entries: readonly PromptLanguageSettingEntry[] | undefined,
  key: string,
): unknown {
  return entries?.find((entry) => entry.key === key)?.values?.effective;
}

function isSettingEntryList(
  value: PromptLanguageSettingsRecord | readonly PromptLanguageSettingEntry[],
): value is readonly PromptLanguageSettingEntry[] {
  return Array.isArray(value);
}

function extractConfiguredOutputLanguage(
  settings: PromptLanguageSettingsInput,
): string | undefined {
  if (!settings) return undefined;
  const entries = isSettingEntryList(settings) ? settings : settings.settings;
  const record = isSettingEntryList(settings) ? undefined : settings;

  return (
    asExplicitLanguage(findSettingEffective(entries, OUTPUT_LANGUAGE_KEY)) ??
    asExplicitLanguage(record?.general?.outputLanguage) ??
    asExplicitLanguage(findSettingEffective(entries, LEGACY_LANGUAGE_KEY)) ??
    asExplicitLanguage(record?.language)
  );
}

/**
 * Maps a configured model output language designation (locale tag, English
 * name, or native name) to a supported Web Shell prompt catalog language.
 * Returns `undefined` for `'auto'`, blank values, or unsupported languages.
 */
export function normalizePromptLanguageValue(
  value: unknown,
): WebShellLanguage | undefined {
  const explicit = asExplicitLanguage(value);
  if (!explicit) return undefined;
  const normalized = explicit
    .toLowerCase()
    .replace(/_/g, '-')
    .replace(/\s+/g, ' ');

  if (normalized === 'zh-hant' || normalized.startsWith('zh-hant-')) {
    return 'zh-TW';
  }
  if (normalized === 'zh-hans' || normalized.startsWith('zh-hans-')) {
    return 'zh-CN';
  }
  if (
    normalized === 'zh-tw' ||
    normalized.startsWith('zh-tw-') ||
    normalized === 'zh-hk' ||
    normalized.startsWith('zh-hk-') ||
    normalized === 'zh-mo' ||
    normalized.startsWith('zh-mo-') ||
    normalized === 'traditional chinese' ||
    normalized === '繁體中文' ||
    normalized === '繁体中文'
  ) {
    return 'zh-TW';
  }
  if (
    normalized === 'zh' ||
    normalized === 'zh-cn' ||
    normalized.startsWith('zh-cn-') ||
    normalized === 'zh-sg' ||
    normalized.startsWith('zh-sg-') ||
    normalized === 'chinese' ||
    normalized === 'simplified chinese' ||
    normalized === '中文' ||
    normalized === '简体中文' ||
    normalized === '簡體中文'
  ) {
    return 'zh-CN';
  }
  if (
    normalized === 'en' ||
    normalized.startsWith('en-') ||
    normalized === 'english'
  ) {
    return 'en';
  }
  if (
    normalized === 'ru' ||
    normalized.startsWith('ru-') ||
    normalized === 'russian' ||
    normalized === 'русский'
  ) {
    return 'ru';
  }
  if (
    isRtlLanguage(normalized) ||
    normalized === 'arabic' ||
    normalized === 'العربية' ||
    normalized === 'عربي'
  ) {
    return 'ar';
  }
  if (
    normalized === 'ja' ||
    normalized.startsWith('ja-') ||
    normalized === 'japanese' ||
    normalized === '日本語'
  ) {
    return 'ja';
  }
  return undefined;
}

/**
 * Resolves the prompt language for model-bound PR/status instructions without
 * changing UI chrome copy (which always follows `uiLanguage`).
 */
export function resolvePrPromptLanguage({
  uiLanguage,
  settings,
}: ResolvePrPromptLanguageOptions): WebShellLanguage {
  const configured = extractConfiguredOutputLanguage(settings);
  if (!configured) return uiLanguage;
  return normalizePromptLanguageValue(configured) ?? uiLanguage;
}
