/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const EXEC_FORM_PROJECT_DIR_PLACEHOLDER =
  /\$\{(?:QWEN|CLAUDE|GEMINI)_PROJECT_DIR\}/g;

export function isCommandHookArgs(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((arg) => typeof arg === 'string');
}
