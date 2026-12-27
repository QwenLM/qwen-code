/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ALL_BUILTIN_TOOL_NAMES } from '@qwen-code/core';
import { isRecord } from './legacy-settings-keys.js';
import {
  LEGACY_TOOL_ENTRIES,
  LEGACY_TOOL_HOOK_EVENTS,
  LEGACY_TOOL_RULE_LISTS,
  describeLegacyToolName,
} from './legacy-tool-names.js';

// The kernel tests a matcher as an unanchored regular expression against tool
// names, or by exact name when it is not one. A 0.28 name is reported when the
// matcher matches all of it but not the tool that replaced it, or, for a
// removed tool, no current tool at all. So `search` (an MCP tool) passes, as it
// matches only part of `grep_search`, and `^(run_shell_command|Bash)$` passes,
// as it still fires on Bash.
function describeLegacyMatcher(matcher: string): string[] {
  let regex: RegExp;
  let whole: RegExp;
  try {
    regex = new RegExp(matcher);
    whole = new RegExp(`^(?:${matcher})$`);
  } catch {
    const problem = describeLegacyToolName(matcher);
    return problem ? [problem] : [];
  }
  const matchesCurrent = ALL_BUILTIN_TOOL_NAMES.some((tool) =>
    regex.test(tool),
  );
  return LEGACY_TOOL_ENTRIES.filter(
    ([name, replacement]) =>
      whole.test(name) &&
      (replacement ? !regex.test(replacement) : !matchesCurrent),
  ).map(([name]) => {
    const problem = describeLegacyToolName(name)!;
    // `Task`, `Shell` and `Goal` also match current tools, which a new
    // matcher may mean.
    const sharing = ALL_BUILTIN_TOOL_NAMES.filter((tool) =>
      tool.includes(name),
    );
    return sharing.length > 0
      ? `${problem} To match ${sharing.map((tool) => `\`${tool}\``).join(', ')}, name ${sharing.length > 1 ? 'them' : 'it'} instead.`
      : problem;
  });
}

/** Lists every place in one settings layer that names a 0.28 tool. */
export function findLegacyToolNamesInSettings(settings: unknown): string[] {
  const problems: string[] = [];
  if (!isRecord(settings)) return problems;

  for (const [section, key] of LEGACY_TOOL_RULE_LISTS) {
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
  for (const event of LEGACY_TOOL_HOOK_EVENTS) {
    const entries = hooks[event];
    if (!Array.isArray(entries)) continue;
    entries.forEach((entry, index) => {
      if (!isRecord(entry) || typeof entry['matcher'] !== 'string') return;
      for (const problem of describeLegacyMatcher(entry['matcher'])) {
        problems.push(`hooks.${event}[${index}].matcher: ${problem}`);
      }
    });
  }
  return problems;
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
