/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  SettingScope,
  type LoadedSettings,
} from '@qwen-code/settings/config/settings.js';
import { MAX_VOICE_LANGUAGE_LENGTH } from '../../validation-limits.js';

export type VoiceMode = 'hold' | 'tap';

export type VoiceLanguageValidation =
  | { ok: true; language: string }
  | { ok: false; reason: 'type' | 'control' | 'length' };

export function validateVoiceLanguageValue(
  value: unknown,
): VoiceLanguageValidation {
  if (typeof value !== 'string') return { ok: false, reason: 'type' };
  if (/[\p{Cc}\u2028\u2029]/u.test(value)) {
    return { ok: false, reason: 'control' };
  }
  if (value.length > MAX_VOICE_LANGUAGE_LENGTH) {
    return { ok: false, reason: 'length' };
  }
  return { ok: true, language: value.trim() };
}

export function readVoiceModel(settings: {
  merged?: { voiceModel?: unknown };
}): string | undefined {
  const value = settings.merged?.voiceModel;
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function isVoiceEnabled(settings: {
  merged?: { general?: { voice?: { enabled?: unknown } } };
}): boolean {
  return settings.merged?.general?.voice?.enabled === true;
}

export function readVoiceMode(settings: {
  merged?: { general?: { voice?: { mode?: unknown } } };
}): VoiceMode {
  return settings.merged?.general?.voice?.mode === 'tap' ? 'tap' : 'hold';
}

export function readVoiceLanguage(settings: LoadedSettings): string {
  const language = (
    settings.merged.general as { voice?: { language?: unknown } } | undefined
  )?.voice?.language;
  if (typeof language !== 'string') {
    return '';
  }
  return language.trim();
}

export function getVoiceSettingsScope(
  settings: {
    isTrusted?: boolean;
    workspace?: { settings?: { general?: { voice?: { enabled?: unknown } } } };
  },
  workspaceTrusted = settings.isTrusted === true,
): SettingScope {
  return workspaceTrusted &&
    typeof settings.workspace?.settings?.general?.voice?.enabled === 'boolean'
    ? SettingScope.Workspace
    : SettingScope.User;
}

export function isVoiceMode(value: unknown): value is VoiceMode {
  return value === 'hold' || value === 'tap';
}
