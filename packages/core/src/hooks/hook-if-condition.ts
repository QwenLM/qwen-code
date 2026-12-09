/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { buildPermissionCheckContext } from '../core/permission-helpers.js';
import { PermissionManager } from '../permissions/permission-manager.js';
import type { PermissionManagerConfig } from '../permissions/permission-manager.js';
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
import { resolvePath, unescapePath } from '../utils/paths.js';
import {
  hasShellSubstitution,
  normalizeMonitorCommand,
} from '../utils/shell-utils.js';
import {
  HookEventName,
  PermissionRequestHookOutput,
  type HookConfig,
  type HookExecutionResult,
} from './types.js';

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

const FILE_TOOL_PATH_PARAMETERS: ReadonlyMap<string, string> = new Map([
  [ToolNames.READ_FILE, 'file_path'],
  [ToolNames.ZOOM_IMAGE, 'file_path'],
  [ToolNames.EDIT, 'file_path'],
  [ToolNames.WRITE_FILE, 'file_path'],
  [ToolNames.NOTEBOOK_EDIT, 'notebook_path'],
  [ToolNames.GREP, 'path'],
  [ToolNames.GLOB, 'path'],
  [ToolNames.LS, 'path'],
]);

export type HookPermissionContext = Pick<
  PermissionCheckContext,
  'toolAliases' | 'mcpIdentity' | 'toolParams'
> &
  Pick<PermissionManagerConfig, 'getToolRegistry'> & {
    projectRoot?: string;
    getWorkspaceDirectories?: () => readonly string[];
    getWorkspaceSearchDirectories?: () => readonly string[] | undefined;
    getResolvedReadApprovalPath?: () => string | undefined;
    readFileUsesResolvedPath?: () => boolean;
  };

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
  if (rule.toolName.startsWith('mcp__') && rule.specifier) return false;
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
  defaultProjectRoot: string,
  permissionContext?: HookPermissionContext,
  match: 'dispatch' | 'approval' = 'dispatch',
): boolean {
  const rule = parseRule(condition);
  if (!IF_EVENTS.has(eventName) || !isHookRule(rule)) return false;
  if (typeof input.tool_name !== 'string') return false;
  const projectRoot = permissionContext?.projectRoot ?? defaultProjectRoot;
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
  let toolInput =
    effectiveToolParams ??
    (input.tool_input !== null && typeof input.tool_input === 'object'
      ? (input.tool_input as Record<string, unknown>)
      : {});
  const pathParameter = FILE_TOOL_PATH_PARAMETERS.get(toolName);
  const toolPath = pathParameter ? toolInput[pathParameter] : undefined;
  const filePath =
    typeof toolPath === 'string' &&
    eventName === HookEventName.PreToolUse &&
    !effectiveToolParams
      ? unescapePath(toolPath.trim())
      : toolPath;
  if (pathParameter && filePath !== toolPath) {
    toolInput = { ...toolInput, [pathParameter]: filePath };
  }
  const searchesWorkspace =
    (toolName === ToolNames.GREP || toolName === ToolNames.GLOB) &&
    (filePath === undefined || filePath === '');
  const readFileUsesResolvedPath =
    toolName === ToolNames.READ_FILE &&
    permissionContext?.readFileUsesResolvedPath?.();
  const matcher = new PermissionManager({
    getToolRegistry: permissionContext?.getToolRegistry,
    getPermissionsAllow: () => [],
    getPermissionsAsk: () => [],
    getPermissionsDeny: () => [condition],
    getProjectRoot: () => projectRoot,
    getCwd: () => projectRoot,
  });
  const ctx = buildPermissionCheckContext(
    input.tool_name,
    toolInput,
    projectRoot,
    permissionContext?.toolAliases,
    permissionContext?.mcpIdentity,
  );
  if (pathParameter) {
    ctx.cwd = undefined;
    if (typeof filePath !== 'string' || searchesWorkspace) {
      ctx.filePath = undefined;
    } else if (pathParameter === 'path') {
      ctx.filePath = resolvePath(projectRoot, filePath);
    } else if (readFileUsesResolvedPath) {
      ctx.filePath = path.resolve(filePath);
    } else {
      ctx.filePath = filePath;
    }
  }
  if (match === 'dispatch') matcher.initialize();
  if (searchesWorkspace && rule.specifierKind === 'path' && rule.specifier) {
    const searchDirectories =
      permissionContext?.getWorkspaceSearchDirectories?.();
    if (match === 'approval') {
      return (
        !!searchDirectories?.length &&
        searchDirectories.every((filePath) =>
          matcher.matchesRuleForApproval(rule, { ...ctx, filePath }),
        )
      );
    }
    const directories =
      searchDirectories ?? permissionContext?.getWorkspaceDirectories?.() ?? [];
    return directories.some(
      (filePath) =>
        matcher.findMatchingDenyRule({ ...ctx, filePath }) !== undefined,
    );
  }
  if (match === 'approval') {
    if (
      toolName === ToolNames.READ_FILE &&
      rule.specifierKind === 'path' &&
      rule.specifier
    ) {
      const resolvedPath = permissionContext?.getResolvedReadApprovalPath?.();
      return (
        resolvedPath !== undefined &&
        matcher.matchesRuleForApproval(rule, ctx, resolvedPath)
      );
    }
    return matcher.matchesRuleForApproval(rule, ctx);
  }
  if (matcher.findMatchingDenyRule(ctx) !== undefined) return true;
  // Rules do not look inside command substitutions, so a hook that a
  // substitution might concern runs rather than being skipped.
  const { command } = ctx;
  return (
    command !== undefined &&
    SHELL_TOOL_NAMES.has(rule.toolName) &&
    toolMatchesRuleToolName(rule.toolName, toolName) &&
    (/\$\(|`/.test(command) ||
      hasShellSubstitution(command) ||
      (toolName === ToolNames.MONITOR &&
        hasShellSubstitution(normalizeMonitorCommand(command).safetyCommand)))
  );
}

export function restrictPermissionRequestApprovals(
  results: HookExecutionResult[],
  matches: (condition: string) => boolean,
): HookExecutionResult[] {
  const decisions = results.map(
    ({ output }) =>
      output && new PermissionRequestHookOutput(output).getPermissionDecision(),
  );
  // The conditions were checked against the original request. Aggregation can
  // take a replacement from one hook and the approval from another.
  const hasReplacement = decisions.some(
    (decision) => decision?.updatedInput !== undefined,
  );
  return results.map((result, index) => {
    const { hookConfig, output } = result;
    const decision = decisions[index];
    if (
      !('if' in hookConfig) ||
      hookConfig.if === undefined ||
      hookConfig.if === '' ||
      !decision ||
      decision.behavior === 'deny' ||
      !output?.hookSpecificOutput
    ) {
      return result;
    }
    const hookSpecificOutput = { ...output.hookSpecificOutput };
    if (decision.behavior === 'allow') {
      if (
        !hasReplacement &&
        typeof hookConfig.if === 'string' &&
        matches(hookConfig.if)
      ) {
        return result;
      }
      delete hookSpecificOutput['decision'];
    } else {
      // Unrecognized decisions can carry metadata that another hook's allow
      // would otherwise cause the caller to apply.
      const decisionWithoutUpdates = { ...decision };
      delete decisionWithoutUpdates.updatedInput;
      delete decisionWithoutUpdates.updatedPermissions;
      hookSpecificOutput['decision'] = decisionWithoutUpdates;
    }
    return { ...result, output: { ...output, hookSpecificOutput } };
  });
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
