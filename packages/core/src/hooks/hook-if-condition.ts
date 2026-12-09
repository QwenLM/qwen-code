/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import {
  agentWorkingDirForMatching,
  getExternalWorktreePathsForMatching,
  type ResolvePreToolUseWorktree,
} from '../agents/worktree-path.js';
import type { ResolvePreToolUseParams } from '../confirmation-bus/types.js';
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
import { getLspDocumentPathsForMatching } from '../tools/lsp-path.js';
import {
  getArtifactFilePathsForMatching,
  getRecordArtifactPathsForMatching,
} from '../tools/artifact/file-paths.js';
import { ToolNames } from '../tools/tool-names.js';
import { rewriteGitHubBlobUrl } from '../tools/web-fetch-url.js';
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
  [ToolNames.DISPLAY_IMAGE, 'file_path'],
  [ToolNames.ARTIFACT, 'file_path'],
  [ToolNames.EDIT, 'file_path'],
  [ToolNames.WRITE_FILE, 'file_path'],
  [ToolNames.NOTEBOOK_EDIT, 'notebook_path'],
  [ToolNames.GREP, 'path'],
  [ToolNames.GLOB, 'path'],
  [ToolNames.LS, 'path'],
]);

const MEDIA_PATH_PARAMETERS: ReadonlySet<string> = new Set([
  'inputPath',
  'outputDir',
]);

const FILE_PATH_PARAMETERS: ReadonlySet<string> = new Set([
  ...FILE_TOOL_PATH_PARAMETERS.values(),
  ...MEDIA_PATH_PARAMETERS,
  'filePath',
  'scriptPath',
  'working_dir',
  'workspacePath',
]);

export type HookPermissionContext = Pick<
  PermissionCheckContext,
  'toolAliases' | 'mcpIdentity' | 'toolParams'
> &
  Pick<PermissionManagerConfig, 'getToolRegistry'> & {
    projectRoot?: string;
    targetDir?: string;
    worktreeRoot?: string;
    getWorkspaceDirectories?: () => readonly string[];
    getWorkspaceSearchDirectories?: () => readonly string[] | undefined;
    resolvePreToolUseParams?: ResolvePreToolUseParams;
    resolvePreToolUseWorktree?: ResolvePreToolUseWorktree;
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
  // Matching input paths cannot establish what the file tool will access.
  if (
    match === 'approval' &&
    (rule.specifierKind === 'path' ||
      rule.toolParamMatchers?.some(({ key }) => FILE_PATH_PARAMETERS.has(key)))
  ) {
    return false;
  }
  const projectRoot = permissionContext?.projectRoot ?? defaultProjectRoot;
  const targetDir = permissionContext?.targetDir ?? input.cwd;
  const toolName = resolveToolName(input.tool_name);
  const effectiveToolParams = permissionContext?.toolParams;
  let toolInput =
    effectiveToolParams ??
    (input.tool_input !== null && typeof input.tool_input === 'object'
      ? (input.tool_input as Record<string, unknown>)
      : {});
  const resolvePreToolUseParams =
    eventName === HookEventName.PreToolUse
      ? permissionContext?.resolvePreToolUseParams
      : undefined;
  const projectedParams = resolvePreToolUseParams?.(toolInput);
  if (projectedParams) toolInput = { ...toolInput, ...projectedParams };

  const checksAgentWorktree =
    eventName === HookEventName.PreToolUse &&
    toolName === ToolNames.AGENT &&
    rule.toolParamMatchers?.some(({ key }) => key === 'working_dir');
  const workingDir = checksAgentWorktree
    ? agentWorkingDirForMatching(toolInput)
    : undefined;
  const worktreePaths =
    workingDir !== undefined
      ? getExternalWorktreePathsForMatching(
          workingDir,
          targetDir,
          permissionContext?.resolvePreToolUseWorktree,
        )
      : undefined;

  const derivedParameter = DERIVED_PARAMETERS.get(toolName);
  const knownMatchers = rule.toolParamMatchers?.filter(({ key }) => {
    if (effectiveToolParams === undefined && key === derivedParameter) {
      return false;
    }
    if (resolvePreToolUseParams && MEDIA_PATH_PARAMETERS.has(key)) {
      const resolvedPath = projectedParams?.[key];
      return typeof resolvedPath === 'string' && resolvedPath.trim() !== '';
    }
    if (checksAgentWorktree && key === 'working_dir') {
      return worktreePaths !== undefined;
    }
    return true;
  });
  if (
    knownMatchers &&
    knownMatchers.length !== rule.toolParamMatchers?.length
  ) {
    // An unknown parameter can still be relevant to a check, while a
    // PermissionRequest hook needs a confirmed match to approve.
    if (eventName === HookEventName.PermissionRequest) return false;
    const knownSpecifiers = [
      rule.specifier,
      ...knownMatchers.map(({ key, valuePattern }) => `${key}:${valuePattern}`),
    ].filter(Boolean);
    condition = knownSpecifiers.length
      ? `${rule.toolName}(${knownSpecifiers.join(',')})`
      : rule.toolName;
  }
  const url = toolInput['url'];
  if (
    eventName === HookEventName.PreToolUse &&
    toolName === ToolNames.WEB_FETCH &&
    typeof url === 'string'
  ) {
    toolInput = { ...toolInput, url: rewriteGitHubBlobUrl(url) };
  }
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
    localPathMatchingOnly: eventName === HookEventName.PreToolUse,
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
  if (match === 'approval') return matcher.matchesRuleForApproval(rule, ctx);
  matcher.initialize();
  const matchesPathParameter = (key: string, paths: readonly string[]) =>
    paths.some(
      (value) =>
        matcher.findMatchingDenyRule({
          ...ctx,
          toolParams: { ...toolInput, [key]: value },
        }) !== undefined,
    );
  if (
    eventName === HookEventName.PreToolUse &&
    toolName === ToolNames.LSP &&
    rule.toolParamMatchers?.some(({ key }) => key === 'filePath')
  ) {
    return matchesPathParameter(
      'filePath',
      getLspDocumentPathsForMatching(toolInput, projectRoot),
    );
  }
  if (worktreePaths) {
    return matchesPathParameter('working_dir', worktreePaths);
  }
  if (eventName === HookEventName.PreToolUse) {
    if (
      (toolName === ToolNames.ARTIFACT ||
        toolName === ToolNames.DISPLAY_IMAGE) &&
      typeof filePath === 'string' &&
      rule.toolParamMatchers?.some(({ key }) => key === 'file_path')
    ) {
      const actualPath =
        toolName === ToolNames.DISPLAY_IMAGE && path.isAbsolute(filePath)
          ? path.resolve(filePath)
          : filePath;
      return matchesPathParameter('file_path', [
        filePath,
        ...getArtifactFilePathsForMatching(actualPath, targetDir),
      ]);
    }
    const workspacePath = toolInput['workspacePath'];
    if (
      toolName === ToolNames.RECORD_ARTIFACT &&
      typeof workspacePath === 'string' &&
      rule.toolParamMatchers?.some(({ key }) => key === 'workspacePath')
    ) {
      return matchesPathParameter(
        'workspacePath',
        getRecordArtifactPathsForMatching(
          workspacePath,
          targetDir,
          permissionContext?.worktreeRoot,
        ),
      );
    }
  }
  if (searchesWorkspace && rule.specifierKind === 'path') {
    const directories =
      permissionContext?.getWorkspaceSearchDirectories?.() ??
      permissionContext?.getWorkspaceDirectories?.() ??
      [];
    return directories.some(
      (filePath) =>
        matcher.findMatchingDenyRule({ ...ctx, filePath }) !== undefined,
    );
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
    if (
      decision.behavior === 'allow' &&
      (hasReplacement ||
        typeof hookConfig.if !== 'string' ||
        !matches(hookConfig.if))
    ) {
      delete hookSpecificOutput['decision'];
    } else {
      // A conditional decision applies only to the checked request.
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
