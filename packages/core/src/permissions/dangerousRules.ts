/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * Detection of allow rules whose breadth would defeat the AUTO mode
 * classifier. Such rules are stripped from the working PermissionManager
 * while the user is in AUTO and restored when they leave (see
 * PermissionManager.stripDangerousRulesForAutoMode / restoreDangerousRules).
 *
 * `settings.json` is never modified — strip / restore is a runtime-only
 * concern.
 */

import { ToolNames } from '../tools/tool-names.js';
import {
  isInterpreterToken,
  matcherColonIndex,
} from '../utils/interpreter-token.js';
import type { PermissionRule } from './types.js';

function leadingCommandToken(content: string): string {
  if (/^[a-z]:[\\/]/i.test(content)) {
    const exeIndex = content.indexOf('.exe');
    if (exeIndex >= 0) {
      return content.slice(0, exeIndex + '.exe'.length);
    }
  }
  return content.split(/\s/)[0] ?? '';
}

/**
 * Tools whose allow rules carry shell-like risk. `monitor` is a long-running
 * shell-command runner and should be treated the same as `shell` for the
 * AUTO mode strip — a broad `Monitor(*)` or `Monitor(python *)` allow rule
 * would bypass the classifier just like its `Bash(...)` counterpart.
 */
const SHELL_LIKE_TOOLS: readonly string[] = Object.freeze([
  ToolNames.SHELL,
  ToolNames.MONITOR,
]);

/**
 * Returns true when an allow rule on the Bash / Monitor tools is broad enough
 * to defeat the classifier:
 *   - Tool-level (no specifier, `*`, `""`)
 *   - An interpreter token paired with a wildcard, in any of:
 *     - `python` / `python:*` / `python*` / `python *` (bare or wildcard)
 *     - `python -c *`, `node -e *` (flag-style)
 *     - `bun run *`, `npm run *` (multi-token subcommand)
 *     - `/usr/bin/python3 *` (absolute-path form)
 *
 * Literal concrete commands like `Bash(python script.py)` or `Bash(npm test)`
 * are NOT flagged — the user has spelled out the exact command they trust,
 * which is precisely what the strip is meant to *not* override.
 */
export function isDangerousBashRule(rule: PermissionRule): boolean {
  if (!SHELL_LIKE_TOOLS.includes(rule.toolName)) return false;

  if (!rule.specifier || rule.specifier === '*') return true;

  const content = rule.specifier.trim().toLowerCase();
  if (content === '' || content === '*') return true;

  // Treat whitespace as the first-token delimiter; matcher-colon form is
  // handled separately below because Windows drive letters also contain `:`.
  // An interpreter is dangerous when it appears as the first token of either
  // form
  // (`python -c *` or `python:*`). For colon-form, the part after `:` is
  // the specifier — we'll separately check whether it's concrete below.
  const firstToken = leadingCommandToken(content);
  if (!isInterpreterToken(firstToken)) return false;
  const colonIndex = matcherColonIndex(content);
  const hasMatcherColon = colonIndex >= 0;

  // Bare interpreter name (`python`, `/usr/bin/python3`) — caller decides
  // what to do, classifier never sees it. Dangerous.
  if (firstToken === content && !hasMatcherColon) return true;

  // Wildcard anywhere paired with an interpreter defeats the classifier:
  // `python *`, `python -c *`, `bun run *`, `/usr/bin/python3 *`,
  // `python:*`, `node*`, etc.
  if (content.includes('*')) return true;

  // Colon form: only the wildcard variants are dangerous.
  //   `python:` (empty suffix) and `python:*` (caught above by `*` branch)
  // are interpreter-with-no-specifier — every command runs.
  // `python:run-tests` / `python3:./script.py` are concrete user-allow
  // rules — same shape as `Bash(npm run test)`, which the docstring above
  // commits to NOT flagging. Strip them and we'd silently disable
  // intentional user allow lists in AUTO.
  if (hasMatcherColon) {
    const afterColon = content.slice(colonIndex + 1).trim();
    return afterColon === '';
  }

  // Multi-token form without colon and without wildcard
  // (`python script.py`, `bun run test`) is concrete — don't flag.
  return false;
}

/**
 * Any allow rule on the Agent (sub-agent spawn) tool defeats the classifier:
 * once a sub-agent is launched, its own prompt evades classifier review
 * because the orchestrator only sees the outer Agent call.
 */
export function isDangerousAgentRule(rule: PermissionRule): boolean {
  return rule.toolName === ToolNames.AGENT;
}

/**
 * Any allow rule on the Skill tool defeats the classifier: skill execution
 * loads user-defined code, which can perform arbitrary actions outside the
 * classifier's view.
 */
export function isDangerousSkillRule(rule: PermissionRule): boolean {
  return rule.toolName === ToolNames.SKILL;
}

/**
 * Aggregate predicate combining all dangerous-rule categories.
 */
export function isDangerousAllowRule(rule: PermissionRule): boolean {
  return (
    isDangerousBashRule(rule) ||
    isDangerousAgentRule(rule) ||
    isDangerousSkillRule(rule)
  );
}

/**
 * Filter a list of allow rules to those that would defeat the classifier.
 * Caller is expected to physically remove these from the active rule set
 * (via PermissionManager.stripDangerousRulesForAutoMode) and stash them
 * for restore on AUTO exit.
 */
export function findDangerousAllowRules(
  allowRules: readonly PermissionRule[],
): PermissionRule[] {
  return allowRules.filter(isDangerousAllowRule);
}
