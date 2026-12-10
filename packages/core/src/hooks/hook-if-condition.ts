/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { buildPermissionCheckContext } from '../core/permission-helpers.js';
import { PermissionManager } from '../permissions/permission-manager.js';
import {
  parseRule,
  resolveToolName,
  SHELL_TOOL_NAMES,
  toolMatchesRuleToolName,
} from '../permissions/rule-parser.js';
import { HookEventName, type HookConfig } from './types.js';

const IF_EVENTS: ReadonlySet<string> = new Set([
  HookEventName.PreToolUse,
  HookEventName.PostToolUse,
  HookEventName.PostToolUseFailure,
  HookEventName.PermissionRequest,
  HookEventName.PermissionDenied,
]);

/**
 * Why a hook's `if` keeps it from ever running on `eventName`, or undefined
 * when the condition is usable there.
 */
export function hookIfProblem(
  condition: unknown,
  eventName: string,
): 'invalid' | 'event' | undefined {
  if (condition === undefined || condition === '') return undefined;
  if (
    typeof condition !== 'string' ||
    !condition.trim() ||
    !isRule(condition)
  ) {
    return 'invalid';
  }
  return IF_EVENTS.has(eventName) ? undefined : 'event';
}

// The permission parser reads `Bash)` as a custom tool name and
// `Bash(git *))` as a command ending in `)`. As a deny rule that only fails
// to match; as a hook condition it would silently stop the hook, so treat
// those typos as malformed.
function isRule(condition: string): boolean {
  const rule = parseRule(condition);
  if (rule.invalid || /[\s()]/.test(rule.toolName)) return false;
  let depth = 0;
  for (const char of rule.specifier ?? '') {
    if (char === '(') depth++;
    if (char === ')' && --depth < 0) return false;
  }
  return true;
}

/**
 * Whether a hook with this `if` runs for the event input. The condition
 * matches exactly the tool calls a deny rule with the same text would deny,
 * so compound shell commands, heredocs and wrapper commands are read the same
 * way the permission system reads them.
 */
export function hookIfMatches(
  condition: string,
  eventName: string,
  input: { cwd: string; tool_name?: unknown; tool_input?: unknown },
  projectRoot: string,
): boolean {
  if (hookIfProblem(condition, eventName) !== undefined) return false;
  if (typeof input.tool_name !== 'string') return false;
  const toolInput =
    input.tool_input !== null && typeof input.tool_input === 'object'
      ? (input.tool_input as Record<string, unknown>)
      : {};
  const matcher = new PermissionManager({
    getPermissionsAllow: () => [],
    getPermissionsAsk: () => [],
    getPermissionsDeny: () => [condition],
    getProjectRoot: () => projectRoot,
    getCwd: () => input.cwd,
  });
  matcher.initialize();
  const ctx = buildPermissionCheckContext(
    input.tool_name,
    toolInput,
    input.cwd,
  );
  if (matcher.findMatchingDenyRule(ctx) !== undefined) return true;
  // Rules do not look inside command substitutions, so a hook that a
  // substitution might concern runs rather than being skipped.
  const rule = parseRule(condition);
  return (
    SHELL_TOOL_NAMES.has(rule.toolName) &&
    toolMatchesRuleToolName(rule.toolName, resolveToolName(input.tool_name)) &&
    /\$\(|`/.test(ctx.command ?? '')
  );
}

/** Whether a hook runs for the event input once its `if`, if any, is read. */
export function hookRunsForIf(
  config: HookConfig,
  eventName: string,
  input: { cwd: string; tool_name?: unknown; tool_input?: unknown },
  getProjectRoot: () => string,
): boolean {
  if (!('if' in config) || !config.if) return true;
  const problem = hookIfProblem(config.if, eventName);
  // An `if` that is not a rule is ignored, as it was before `if` existed.
  if (problem === 'invalid') return true;
  return (
    problem === undefined &&
    hookIfMatches(config.if, eventName, input, getProjectRoot())
  );
}
