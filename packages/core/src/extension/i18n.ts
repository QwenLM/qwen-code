/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ExtensionConfig } from './extensionManager.js';
import type { ExtensionSetting } from './extensionSettings.js';
import type {
  ExtensionWebUiConfig,
  ExtensionWebUiPanelConfig,
} from './extension-web-ui.js';

/**
 * A string field that can be either a plain string or a locale map.
 * Keys in the record are locale codes (e.g., 'en', 'zh', 'zh-TW', 'ja').
 */
export type LocalizableString = string | Record<string, string>;

export interface RawExtensionWebUiPanelConfig
  extends Omit<ExtensionWebUiPanelConfig, 'title' | 'description'> {
  title: LocalizableString;
  description?: LocalizableString;
}

export interface RawExtensionWebUiConfig
  extends Omit<ExtensionWebUiConfig, 'panels'> {
  panels?: readonly RawExtensionWebUiPanelConfig[];
}

/**
 * Raw shape of qwen-extension.json before locale resolution.
 * `description`, `displayName`, and setting descriptions may be locale maps.
 */
export interface RawExtensionConfig
  extends Omit<
    ExtensionConfig,
    'description' | 'displayName' | 'settings' | 'webUi'
  > {
  description?: LocalizableString;
  displayName?: LocalizableString;
  settings?: RawExtensionSetting[];
  webUi?: RawExtensionWebUiConfig;
}

export interface RawExtensionSetting
  extends Omit<ExtensionSetting, 'description'> {
  description: LocalizableString;
}

/**
 * Resolves a LocalizableString to a plain string for the given locale.
 *
 * Fallback chain:
 *   exact match (e.g., 'zh-TW') → base language (e.g., 'zh') → 'en' → first value
 */
export function resolveLocalizableString(
  value: LocalizableString | undefined,
  locale: string,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'string') return value;

  const baseLang = locale.split('-')[0];
  const prioritized = [
    value[locale],
    baseLang !== locale ? value[baseLang!] : undefined,
    value['en'],
  ];
  for (const v of prioritized) {
    if (typeof v === 'string' && v) return v;
  }
  return Object.values(value).find(
    (v): v is string => typeof v === 'string' && v.length > 0,
  );
}

/**
 * Resolves all localizable fields in a raw extension config to plain strings.
 */
export function resolveExtensionConfigLocale(
  rawConfig: RawExtensionConfig,
  locale: string,
): ExtensionConfig {
  const {
    displayName,
    description,
    settings: rawSettings,
    webUi: rawWebUi,
    ...rest
  } = rawConfig;

  const hasLocalizableFields =
    (typeof displayName === 'object' && displayName !== null) ||
    (typeof description === 'object' && description !== null);

  const resolved: ExtensionConfig = {
    ...rest,
    displayName: resolveLocalizableString(displayName, locale),
    description: resolveLocalizableString(description, locale),
    ...(hasLocalizableFields
      ? { _rawLocalizable: { displayName, description } }
      : {}),
  };

  if (rawSettings) {
    resolved.settings = rawSettings.map(
      (setting): ExtensionSetting => ({
        ...setting,
        description:
          resolveLocalizableString(setting.description, locale) ?? '',
      }),
    );
  }

  if (rawWebUi !== undefined) {
    if (
      typeof rawWebUi === 'object' &&
      rawWebUi !== null &&
      !Array.isArray(rawWebUi)
    ) {
      const { panels: rawPanels, ...webUiRest } = rawWebUi;
      resolved.webUi = {
        ...webUiRest,
        ...(Array.isArray(rawPanels)
          ? {
              panels: rawPanels.map((panel): ExtensionWebUiPanelConfig => {
                if (
                  typeof panel !== 'object' ||
                  panel === null ||
                  Array.isArray(panel)
                ) {
                  return panel as unknown as ExtensionWebUiPanelConfig;
                }
                const isValidLocalizableInput = (
                  value: unknown,
                ): value is LocalizableString =>
                  typeof value === 'string' ||
                  (typeof value === 'object' &&
                    value !== null &&
                    !Array.isArray(value));
                const resolvedTitle = isValidLocalizableInput(panel.title)
                  ? resolveLocalizableString(panel.title, locale)
                  : undefined;
                const resolvedDesc = isValidLocalizableInput(panel.description)
                  ? resolveLocalizableString(panel.description, locale)
                  : undefined;
                return {
                  ...panel,
                  title:
                    resolvedTitle ??
                    (typeof panel.title === 'string' ? panel.title : ''),
                  ...(resolvedDesc !== undefined
                    ? { description: resolvedDesc }
                    : panel.description !== undefined
                      ? {
                          description: panel.description as unknown as string,
                        }
                      : {}),
                };
              }),
            }
          : rawPanels !== undefined
            ? {
                panels:
                  rawPanels as unknown as readonly ExtensionWebUiPanelConfig[],
              }
            : {}),
      };
    } else {
      resolved.webUi = rawWebUi as unknown as ExtensionWebUiConfig;
    }
  }

  return resolved;
}

/**
 * Resolves extension displayName for the given locale at display time.
 * Falls back to the pre-resolved value, then to extension name.
 */
export function getExtensionDisplayName(
  ext: { name: string; displayName?: string; config?: ExtensionConfig },
  locale: string,
): string {
  const raw = ext.config?._rawLocalizable?.displayName;
  if (raw) return resolveLocalizableString(raw, locale) ?? ext.name;
  return ext.displayName ?? ext.name;
}

/**
 * Resolves extension description for the given locale at display time.
 */
export function getExtensionDescription(
  ext: { config?: ExtensionConfig; description?: string },
  locale: string,
): string | undefined {
  const raw = ext.config?._rawLocalizable?.description;
  if (raw) return resolveLocalizableString(raw, locale);
  const desc = ext.config?.description;
  return typeof desc === 'string' ? desc : undefined;
}
