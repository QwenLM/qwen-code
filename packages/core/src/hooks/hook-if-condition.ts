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

type HookIfInput = { cwd: string; tool_name?: unknown; tool_input?: unknown };

interface HookIfRuntime {
  getProjectRoot(): string;
}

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
  if (!rule.toolName || rule.invalid || /[\s()]/.test(rule.toolName)) {
    return false;
  }
  let depth = 0;
  for (const char of rule.specifier ?? '') {
    if (char === '(') depth++;
    if (char === ')' && --depth < 0) return false;
  }
  return true;
}

/**
 * Whether a hook with this `if` runs for the event input: the condition is
 * read as a deny rule against the input's tool name and arguments, so compound
 * shell commands and heredocs are split the way permission rules split them.
 */
export async function hookIfMatches(
  condition: string,
  eventName: string,
  input: HookIfInput,
  runtime: HookIfRuntime,
): Promise<boolean> {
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
    getProjectRoot: () => runtime.getProjectRoot(),
    getCwd: () => input.cwd,
    // Only a deny matters here; this skips the read-only analysis that
    // classifies an unmatched shell command as allow or ask.
    getShellExecutionSandbox: () => true,
  });
  matcher.initialize();
  const ctx = buildPermissionCheckContext(
    input.tool_name,
    toolInput,
    input.cwd,
  );
  // Rules do not look inside command substitutions, so a hook that a
  // substitution might concern runs rather than being skipped.
  const rule = parseRule(condition);
  if (
    SHELL_TOOL_NAMES.has(rule.toolName) &&
    toolMatchesRuleToolName(rule.toolName, resolveToolName(input.tool_name)) &&
    /\$\(|`/.test(ctx.command ?? '')
  ) {
    return true;
  }
  return (await matcher.evaluate(ctx)) === 'deny';
}

/** Whether a hook runs for the event input once its `if`, if any, is read. */
export function hookRunsForIf(
  config: HookConfig,
  eventName: string,
  input: HookIfInput,
  runtime: HookIfRuntime,
): boolean | Promise<boolean> {
  if (!('if' in config) || !config.if) return true;
  const problem = hookIfProblem(config.if, eventName);
  // An `if` that is not a rule is ignored, as it was before `if` existed.
  if (problem === 'invalid') return true;
  return (
    problem === undefined && hookIfMatches(config.if, eventName, input, runtime)
  );
}
