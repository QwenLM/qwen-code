/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isRecord } from './legacy-settings-migration.js';
import { describeLegacyToolName } from './legacy-tool-names.js';

// Settings that name tools by rule (`Name` or `Name(specifier)`).
const RULE_LISTS = [
  ['permissions', 'allow'],
  ['permissions', 'ask'],
  ['permissions', 'deny'],
  ['tools', 'core'],
  ['tools', 'exclude'],
] as const;

// Hook events whose matcher is tested against a tool name.
const TOOL_HOOK_EVENTS = [
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'PermissionRequest',
] as const;

/**
 * Lists every place in one settings layer that names a 0.28 tool. A hook
 * matcher is a regular expression; each `|` alternative is checked with its
 * `^` / `$` anchors removed.
 */
export function findLegacyToolNamesInSettings(settings: unknown): string[] {
  const problems: string[] = [];
  if (!isRecord(settings)) return problems;

  for (const [section, key] of RULE_LISTS) {
    const parent = settings[section];
    const rules = isRecord(parent) ? parent[key] : undefined;
    if (!Array.isArray(rules)) continue;
    rules.forEach((rule, index) => {
      if (typeof rule !== 'string') return;
      const problem = describeLegacyToolName(rule);
      if (problem) problems.push(`${section}.${key}[${index}]: ${problem}`);
    });
  }

  const hooks = settings['hooks'];
  if (!isRecord(hooks)) return problems;
  for (const event of TOOL_HOOK_EVENTS) {
    const entries = hooks[event];
    if (!Array.isArray(entries)) continue;
    entries.forEach((entry, index) => {
      if (!isRecord(entry) || typeof entry['matcher'] !== 'string') return;
      for (const alternative of entry['matcher'].split('|')) {
        const name = alternative.trim().replace(/^\^/, '').replace(/\$$/, '');
        const problem = describeLegacyToolName(name);
        if (problem) {
          problems.push(`hooks.${event}[${index}].matcher: ${problem}`);
        }
      }
    });
  }
  return problems;
}
