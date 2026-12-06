/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

export function parseVisionModelSetting(setting: string | undefined):
  | {
      selector: string;
      baseUrl?: string;
    }
  | undefined {
  if (!setting) return undefined;
  const nullIdx = setting.indexOf('\0');
  if (nullIdx < 0) return { selector: setting };
  const selector = setting.slice(0, nullIdx);
  if (!selector) return undefined;
  return {
    selector,
    baseUrl: setting.slice(nullIdx + 1) || undefined,
  };
}

export function formatVisionModelSettingForLog(setting: string): string {
  return setting.replace(/\0/g, '\\0');
}
