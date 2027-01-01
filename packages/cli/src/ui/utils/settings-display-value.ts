/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Settings } from '../../config/settings.js';
import type { SettingsValue } from '../../config/settingsSchema.js';
import {
  getDefaultValue,
  getEffectiveValue,
  getSettingDefinition,
  settingExistsInScope,
} from '../../config/settingsUtils.js';
import { t } from '../../i18n/index.js';
import { isAutoLanguage } from '../../i18n/languageUtils.js';

function settingPathExists(key: string, settings: Settings): boolean {
  let current: unknown = settings;
  for (const segment of key.split('.')) {
    if (
      typeof current !== 'object' ||
      current === null ||
      !Object.hasOwn(current, segment)
    ) {
      return false;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return true;
}

/**
 * Get the display value for a setting, showing current scope value with default change indicator
 */
export function getDisplayValue(
  key: string,
  settings: Settings,
  _mergedSettings: Settings,
  modifiedSettings: Set<string>,
  pendingSettings?: Settings,
): string {
  // Prioritize pending changes if user has modified this setting
  const definition = getSettingDefinition(key);

  let value: SettingsValue;
  if (pendingSettings && settingPathExists(key, pendingSettings)) {
    // Show the value from the pending (unsaved) edits when it exists
    value = getEffectiveValue(key, pendingSettings, {});
  } else if (settingExistsInScope(key, settings)) {
    // Show the value defined at the current scope if present
    value = getEffectiveValue(key, settings, {});
  } else {
    // Fall back to the schema default when the key is unset in this scope
    value = getDefaultValue(key);
  }

  let valueString = value === undefined ? t('(not set)') : String(value);

  // Special handling for outputLanguage 'auto' value
  if (key === 'general.outputLanguage' && isAutoLanguage(value as string)) {
    valueString = t('Auto (follow user input)');
  } else if (
    value !== undefined &&
    definition?.type === 'enum' &&
    definition.options
  ) {
    const option = definition.options?.find((option) => option.value === value);
    if (option?.label) {
      valueString = t(option.label) || option.label;
    } else {
      valueString = `${value}`;
    }
  }

  // Check if value is different from default OR if it's in modified settings OR if there are pending changes
  const defaultValue = getDefaultValue(key);
  const isChangedFromDefault = value !== defaultValue;
  const isInModifiedSettings = modifiedSettings.has(key);

  // Mark as modified if setting exists in current scope OR is in modified settings
  if (settingExistsInScope(key, settings) || isInModifiedSettings) {
    return `${valueString}*`; // * indicates setting is set in current scope
  }
  if (isChangedFromDefault || isInModifiedSettings) {
    return `${valueString}*`; // * indicates changed from default value
  }

  return valueString;
}
