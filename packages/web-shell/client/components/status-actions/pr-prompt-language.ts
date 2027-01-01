/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { OUTPUT_LANGUAGE_TABLE } from '@qwen-code/qwen-code-core/utils/output-language-table.js';
import type { WebShellLanguage } from '../../i18n-language';

export interface PromptLanguageSettingEntry {
  readonly key: string;
  readonly values?: {
    readonly effective?: unknown;
  };
}

export interface PromptLanguageSettingsRecord {
  readonly settings?: readonly PromptLanguageSettingEntry[];
}

export type PromptLanguageSettingsInput =
  | PromptLanguageSettingsRecord
  | null
  | undefined;

export interface ResolvePrPromptLanguageOptions {
  readonly uiLanguage: WebShellLanguage;
  readonly settings?: PromptLanguageSettingsInput;
}

const OUTPUT_LANGUAGE_KEY = 'general.outputLanguage';

const PROMPT_LANGUAGE_BY_CODE: Record<string, WebShellLanguage> = {
  en: 'en',
  'zh-TW': 'zh-TW',
  zh: 'zh-CN',
  ru: 'ru',
  ar: 'ar',
  ja: 'ja',
};

function asExplicitLanguage(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'auto') return undefined;
  return trimmed;
}

function extractConfiguredOutputLanguage(
  settings: PromptLanguageSettingsInput,
): string | undefined {
  const entries = settings?.settings;
  if (!Array.isArray(entries)) return undefined;
  const entry = entries.find(
    (item) =>
      item !== null &&
      typeof item === 'object' &&
      item.key === OUTPUT_LANGUAGE_KEY,
  );
  return asExplicitLanguage(entry?.values?.effective);
}

function normalizeToken(value: string): string {
  return value.toLowerCase().replace(/_/g, '-').replace(/\s+/g, ' ').trim();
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
  const normalized = normalizeToken(explicit);
  const locale = (normalized.split(/[.@]/)[0] ?? '').trim();

  if (
    [
      'simplified chinese',
      'chinese (simplified)',
      '简体中文',
      '簡體中文',
      '中文 (chinese)',
    ].includes(normalized) ||
    /^zh-(?:hans|cn|sg|my)(?:-|$)/.test(locale) ||
    locale === 'zh'
  ) {
    return 'zh-CN';
  }
  if (
    ['traditional chinese', 'chinese (traditional)', '繁体中文'].includes(
      normalized,
    ) ||
    /^zh-(?:hant|tw|hk|mo)(?:-|$)/.test(locale)
  ) {
    return 'zh-TW';
  }

  let best: { length: number; language: WebShellLanguage } | undefined;
  for (const entry of OUTPUT_LANGUAGE_TABLE) {
    const language = PROMPT_LANGUAGE_BY_CODE[entry.code];
    if (!language) continue;
    const localeTokens = [entry.id, entry.code].map(normalizeToken);
    for (const token of localeTokens) {
      if (
        (locale === token || locale.startsWith(`${token}-`)) &&
        (!best || token.length > best.length)
      ) {
        best = { length: token.length, language };
      }
    }
    const nameTokens = [entry.fullName, entry.nativeName].filter(
      (name): name is string => Boolean(name),
    );
    if (nameTokens.some((name) => normalized === normalizeToken(name))) {
      return language;
    }
  }
  return best?.language;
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
