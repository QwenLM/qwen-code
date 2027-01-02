/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ALL_BUILTIN_TOOL_NAMES } from '@qwen-code/core';
import { findLegacyToolNamesInSettingsWithBuiltins } from './legacy-tool-names.js';

/** Lists every place in one settings layer that names a 0.28 tool. */
export function findLegacyToolNamesInSettings(settings: unknown): string[] {
  return findLegacyToolNamesInSettingsWithBuiltins(
    settings,
    ALL_BUILTIN_TOOL_NAMES,
  );
}

export function labelLegacyToolNames(
  label: string,
  settings: unknown,
): string[] {
  return findLegacyToolNamesInSettings(settings).map(
    (problem) => `  ${label}: ${problem}`,
  );
}

export function legacyToolNamesMessage(problems: string[]): string | undefined {
  return problems.length > 0
    ? ['Settings name 0.28 tools:', ...problems].join('\n')
    : undefined;
}
