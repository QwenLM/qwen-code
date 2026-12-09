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
import type {
  PermissionCheckContext,
  PermissionRule,
} from '../permissions/types.js';
import { ToolNames } from '../tools/tool-names.js';
import { HookEventName, type HookConfig } from './types.js';

const IF_EVENTS: ReadonlySet<string> = new Set([
  HookEventName.PreToolUse,
  HookEventName.PostToolUse,
  HookEventName.PostToolUseFailure,
  HookEventName.PermissionRequest,
  HookEventName.PermissionDenied,
]);

const DERIVED_PARAMETERS: ReadonlyMap<string, string> = new Map([
  [ToolNames.WORKFLOW, 'sha256'],
  [ToolNames.AUTOFIX_PR, 'watch'],
]);

export type HookPermissionContext = Pick<
  PermissionCheckContext,
  'toolAliases' | 'mcpIdentity' | 'toolParams'
>;

/**
 * Why a hook's `if` keeps it from ever running on `eventName`, or undefined
 * when the condition is usable there.
 */
export function hookIfProblem(
  condition: unknown,
  eventName: string,
): 'invalid' | 'event' | undefined {
  if (condition === undefined || condition === '') return undefined;
  if (typeof condition !== 'string' || !isHookRule(parseRule(condition))) {
    return 'invalid';
  }
  return IF_EVENTS.has(eventName) ? undefined : 'event';
}

function isHookRule(rule: PermissionRule): boolean {
  // The permission parser accepts any bare token so custom names keep
  // working. A hook must distinguish malformed syntax from a missed match.
  if (rule.invalid || !rule.toolName || /[\s()&|;,]/.test(rule.toolName)) {
    return false;
  }
  const opening = rule.raw.indexOf('(');
  if (opening === -1) return true;
  if (rule.specifierKind !== 'command') {
    // Path and literal specifiers may contain plain parentheses.
    return !/\)\s*(?:&&|\|\|)\s*[^()\s&|;,]+\s*\(/.test(
      rule.raw.slice(opening + 1),
    );
  }
  let depth = 1;
  let quote: string | undefined;
  for (let i = opening + 1; i < rule.raw.length - 1; i++) {
    const char = rule.raw[i];
    if (char === '\\' && quote !== "'") {
      i++;
    } else if (quote) {
      if (char === quote) quote = undefined;
    } else if (char === "'" || char === '"') {
      quote = char;
    } else if (char === '(') {
      depth++;
    } else if (char === ')' && --depth === 0) {
      return false;
    }
  }
  return depth === 1 && quote === undefined;
}

/**
 * Whether a hook with this `if` runs for the event input. The permission
 * matcher handles shell commands, path rules and tool parameter rules here.
 */
export function hookIfMatches(
  condition: string,
  eventName: string,
  input: { cwd: string; tool_name?: unknown; tool_input?: unknown },
  projectRoot: string,
  permissionContext?: HookPermissionContext,
): boolean {
  const rule = parseRule(condition);
  if (!IF_EVENTS.has(eventName) || !isHookRule(rule)) return false;
  if (typeof input.tool_name !== 'string') return false;
  const toolName = resolveToolName(input.tool_name);
  const effectiveToolParams = permissionContext?.toolParams;
  const derivedParameter = DERIVED_PARAMETERS.get(toolName);
  if (
    effectiveToolParams === undefined &&
    derivedParameter !== undefined &&
    rule.toolParamMatchers?.some(({ key }) => key === derivedParameter)
  ) {
    // Before an invocation has computed its own parameters, a raw argument
    // cannot answer this predicate. Keep the remaining predicates in scope,
    // but require an exact match for hooks that can approve a request.
    if (eventName === HookEventName.PermissionRequest) return false;
    const knownSpecifiers = [
      rule.specifier,
      ...rule.toolParamMatchers
        .filter(({ key }) => key !== derivedParameter)
        .map(({ key, valuePattern }) => `${key}:${valuePattern}`),
    ].filter(Boolean);
    condition = knownSpecifiers.length
      ? `${rule.toolName}(${knownSpecifiers.join(',')})`
      : rule.toolName;
  }
  const toolInput =
    effectiveToolParams ??
    (input.tool_input !== null && typeof input.tool_input === 'object'
      ? (input.tool_input as Record<string, unknown>)
      : {});
  const matcher = new PermissionManager({
    getPermissionsAllow: () => [],
    getPermissionsAsk: () => [],
    getPermissionsDeny: () => [condition],
    getProjectRoot: () => projectRoot,
    getCwd: () => projectRoot,
  });
  matcher.initialize();
  const ctx = buildPermissionCheckContext(
    input.tool_name,
    toolInput,
    projectRoot,
    permissionContext?.toolAliases,
    permissionContext?.mcpIdentity,
  );
  if (matcher.findMatchingDenyRule(ctx) !== undefined) return true;
  // Rules do not look inside command substitutions, so a hook that a
  // substitution might concern runs rather than being skipped.
  return (
    SHELL_TOOL_NAMES.has(rule.toolName) &&
    toolMatchesRuleToolName(rule.toolName, toolName) &&
    /\$\(|`/.test(ctx.command ?? '')
  );
}

/** Whether a hook runs for the event input once its `if`, if any, is read. */
export function hookRunsForIf(
  config: HookConfig,
  eventName: string,
  input: { cwd: string; tool_name?: unknown; tool_input?: unknown },
  getProjectRoot: () => string,
  getPermissionContext?: (toolName: string) => HookPermissionContext,
): boolean {
  if (!('if' in config) || !config.if) return true;
  const problem = hookIfProblem(config.if, eventName);
  // An `if` that is not a rule is ignored, as it was before `if` existed.
  if (problem === 'invalid') return true;
  return (
    problem === undefined &&
    typeof input.tool_name === 'string' &&
    hookIfMatches(
      config.if,
      eventName,
      input,
      getProjectRoot(),
      getPermissionContext?.(input.tool_name),
    )
  );
}
