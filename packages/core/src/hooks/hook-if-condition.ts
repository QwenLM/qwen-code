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
import type { ShellType } from '../utils/shell-utils.js';
import { isHookIfRule } from './hook-if-rule.js';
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
  getShellType(): ShellType | null;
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
  if (!isHookIfRule(condition)) return 'invalid';
  return IF_EVENTS.has(eventName) ? undefined : 'event';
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
  });
  matcher.initialize();
  const ctx = buildPermissionCheckContext(
    input.tool_name,
    toolInput,
    input.cwd,
  );
  const toolName = resolveToolName(input.tool_name);
  if (ctx.command !== undefined && SHELL_TOOL_NAMES.has(toolName)) {
    ctx.shellType = runtime.getShellType();
  }
  // Rules do not look inside command substitutions, so a hook that a
  // substitution might concern runs rather than being skipped.
  const rule = parseRule(condition);
  if (
    SHELL_TOOL_NAMES.has(rule.toolName) &&
    toolMatchesRuleToolName(rule.toolName, toolName) &&
    /\$\(|`/.test(ctx.command ?? '')
  ) {
    return true;
  }
  return (await matcher.evaluate(ctx, null)) === 'deny';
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
