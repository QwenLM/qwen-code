/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Shared permission flow (L3→L4) for tool execution.
 *
 * Used by both `CoreToolScheduler` (CLI mode) and `Session` (ACP mode)
 * to ensure consistent permission evaluation.
 *
 * L3: Tool's intrinsic default permission
 * L4: PermissionManager rule override
 *
 * L5 overrides (ApprovalMode: YOLO, AUTO_EDIT, PLAN) are handled by
 * the callers because some (plan mode, AUTO_EDIT) need
 * `confirmationDetails.type` which is only available after calling
 * `invocation.getConfirmationDetails()`.
 */

import { isDeepStrictEqual } from 'node:util';
import type { AnyToolInvocation } from '../tools/tools.js';
import { resolveLspReadPaths } from '../tools/lsp-path.js';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/approval-mode.js';
import { ToolNames } from '../tools/tool-names.js';
import {
  getFileReadDefaultPermission,
  getSearchDefaultPermission,
  globPatternLeavesSearchRoots,
  isNetworkReadOutsideWorkspace,
  isPathWithinPosixWorkspace,
} from '../tools/file-read-permission.js';
import {
  getGlobPatternConcreteTargets,
  globPatternHasDynamicParentTraversal,
} from '../tools/glob-native.js';
import {
  canUsePlanFullAccess,
  getPlanExecutionPolicy,
} from './plan-execution-policy.js';
import {
  buildPermissionCheckContext,
  evaluatePermissionRules,
} from './permission-helpers.js';
import { PermissionManager } from '../permissions/permission-manager.js';
import {
  parseRule,
  resolveToolName,
  SHELL_TOOL_NAMES,
  toolMatchesRuleToolName,
} from '../permissions/rule-parser.js';
import type {
  PermissionCheckContext,
  PermissionDecision,
} from '../permissions/types.js';
import type { ToolCallConfirmationDetails } from '../tools/tools.js';

export type PermissionFlowPermission = PermissionDecision;

interface UnattendedWriteRules {
  /** Whether nothing but the unattended write limit refuses this command. */
  refusesOnlyForWrite(ctx: PermissionCheckContext): Promise<boolean>;
}

export function createSessionPermissionManager(
  config: Config,
): PermissionManager {
  if (!config.permissionsAllowOnly.length) return new PermissionManager(config);

  // File operations inside a command never reach evaluatePermissionFlow as
  // separate calls. Keep the old deny rules for those operations alone, using
  // the same command matching as user rules (including Monitor and heredocs).
  const writes = new PermissionManager({
    getPermissionsAllow: () => [],
    getPermissionsAsk: () => [],
    getPermissionsDeny: () => [...config.permissionsAllowOnly],
    getProjectRoot: () => config.getProjectRoot(),
    getCwd: () => config.getCwd(),
  });
  writes.initialize();
  const deniedWrite = (ctx: PermissionCheckContext) =>
    ctx.command !== undefined && SHELL_TOOL_NAMES.has(ctx.toolName)
      ? writes.findMatchingDenyRule(ctx)
      : undefined;

  class UnattendedPermissionManager
    extends PermissionManager
    implements UnattendedWriteRules
  {
    async refusesOnlyForWrite(ctx: PermissionCheckContext): Promise<boolean> {
      return !!deniedWrite(ctx) && (await super.evaluate(ctx)) !== 'deny';
    }

    override hasRelevantRules(ctx: PermissionCheckContext): boolean {
      return super.hasRelevantRules(ctx) || !!deniedWrite(ctx);
    }

    override async evaluate(
      ctx: PermissionCheckContext,
    ): Promise<PermissionDecision> {
      return deniedWrite(ctx) ? 'deny' : super.evaluate(ctx);
    }

    override findMatchingDenyRule(
      ctx: PermissionCheckContext,
    ): string | undefined {
      return super.findMatchingDenyRule(ctx) ?? deniedWrite(ctx);
    }
  }

  return new UnattendedPermissionManager(config);
}

export function canUsePortableApproval(
  config: Config,
  toolName: string,
  flow: PermissionFlowResult,
  approvedInput: Record<string, unknown> | undefined,
  params: Record<string, unknown>,
): boolean {
  if (
    !approvedInput ||
    flow.pmForcedAsk ||
    flow.needsRuleOrHook ||
    flow.requiresUserInteraction ||
    flow.finalPermission === 'deny' ||
    config.getDisableAllHooks()
  )
    return false;
  const mode = config.getApprovalMode();
  return (
    (mode === ApprovalMode.DEFAULT || mode === ApprovalMode.AUTO_EDIT) &&
    toolName !== ToolNames.ASK_USER_QUESTION &&
    toolName !== ToolNames.ENTER_PLAN_MODE &&
    toolName !== ToolNames.EXIT_PLAN_MODE &&
    isDeepStrictEqual(approvedInput, params)
  );
}

/** Plan constrains actions while Shell keeps the selected execution policy. */
export function getToolApprovalMode(
  config: Config,
  toolName: string,
): ApprovalMode {
  const mode = config.getApprovalMode();
  if (
    mode === ApprovalMode.PLAN &&
    (toolName === ToolNames.SHELL || toolName === ToolNames.MONITOR)
  ) {
    return getPlanExecutionPolicy(config);
  }
  return mode;
}

export interface PermissionFlowResult {
  /** The tool's intrinsic L3 permission before PermissionManager rules. */
  defaultPermission: PermissionFlowPermission;
  /** The final permission after L3→L4 (allow | deny | ask | default) */
  finalPermission: PermissionFlowPermission;
  /** Whether PM forced 'ask' (hides "Always Allow" buttons) */
  pmForcedAsk: boolean;
  /** Whether an explicit PM allow rule matched this invocation */
  pmExplicitAllow?: boolean;
  /** Deny message (only set when finalPermission === 'deny') */
  denyMessage?: string;
  /** Permission check context (needed for injectPermissionRulesIfMissing) */
  pmCtx: ReturnType<typeof buildPermissionCheckContext>;
  /** Whether automatic approval paths must be bypassed for this invocation. */
  requiresUserInteraction: boolean;
  /**
   * Whether only an allow rule or a PermissionRequest hook may approve this
   * call. No approval mode may: a subagent can run in a more permissive one
   * than the one-shot run that started it.
   */
  needsRuleOrHook?: boolean;
}

/**
 * Execute the L3→L4 permission flow.
 *
 * @param config - The CLI config
 * @param invocation - The tool invocation
 * @param toolName - Name of the tool being called
 * @param toolParams - Parameters passed to the tool
 * @returns The permission decision and related metadata.
 *   `finalPermission` can be 'allow', 'deny', 'ask', or 'default'.
 *   The 'default' state is produced when the tool's default permission
 *   returns something other than the standard values (e.g. an edge case
 *   in the tool's getDefaultPermission implementation).
 */
export async function evaluatePermissionFlow(
  config: Config,
  invocation: AnyToolInvocation,
  toolName: string,
  toolParams: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<PermissionFlowResult> {
  // ── L3: Tool's default permission ───────────────────────────────────
  const defaultPermission = await invocation.getDefaultPermission(signal);

  const readTool = toolMatchesRuleToolName(ToolNames.READ_FILE, toolName);
  const canonicalTool = resolveToolName(toolName);
  const searchTool =
    canonicalTool === ToolNames.GREP ||
    canonicalTool === ToolNames.GLOB ||
    canonicalTool === ToolNames.LS;
  // Skill checks its own contents before granting a text-only load.
  // Using YOLO at confirmation time would also skip an explicit ask rule.
  const allowPlanRead =
    defaultPermission === 'ask' &&
    !invocation.mcpIdentity &&
    (readTool ||
      toolName === ToolNames.WEB_SEARCH ||
      toolName === ToolNames.WEB_FETCH) &&
    canUsePlanFullAccess(config, toolName);

  // ── L4: PermissionManager override ──────────────────────────────────
  const pm = config.getPermissionManager?.();
  const matchParams = invocation.getPermissionMatchParams?.() ?? toolParams;
  const remoteWorkspaceRoot = invocation.getRemoteWorkspaceRoot?.();
  const targetDir = remoteWorkspaceRoot ?? config.getTargetDir?.() ?? '';
  const pmCtx = buildPermissionCheckContext(
    toolName,
    // Some tools scope their rules by values derived during the L3 check.
    matchParams,
    targetDir,
    invocation.permissionAliases,
    invocation.mcpIdentity,
    { remoteWorkspaceRoot },
  );
  let readPaths: string[] = [];
  let globPattern: string | undefined;
  if (!invocation.mcpIdentity) {
    if (readTool) {
      if (remoteWorkspaceRoot !== undefined) {
        const raw = matchParams[searchTool ? 'path' : 'file_path'];
        if (typeof raw === 'string' && raw) readPaths = [raw];
        else if (searchTool) readPaths = [remoteWorkspaceRoot];
      } else if (pmCtx.filePath) {
        readPaths = [pmCtx.filePath];
      }
    } else if (toolName === ToolNames.LSP) {
      readPaths = resolveLspReadPaths(
        matchParams,
        remoteWorkspaceRoot ?? config.getProjectRoot?.() ?? targetDir,
      );
    }
    if (
      canonicalTool === ToolNames.GLOB &&
      typeof matchParams['pattern'] === 'string'
    ) {
      globPattern = matchParams['pattern'];
    }
  }
  const explicitGlobPath =
    typeof matchParams['path'] === 'string' && matchParams['path'].trim() !== ''
      ? (readPaths[0] ?? matchParams['path'])
      : undefined;
  const globSearchRoots =
    explicitGlobPath !== undefined || remoteWorkspaceRoot !== undefined
      ? [readPaths[0] ?? targetDir]
      : [
          ...new Set(
            [
              targetDir,
              ...(config.getWorkspaceContext?.()?.getDirectories?.() ?? []),
            ].filter(Boolean),
          ),
        ];
  const globTargets =
    globPattern !== undefined
      ? [
          ...new Set(
            globSearchRoots.flatMap((root) =>
              getGlobPatternConcreteTargets(
                globPattern,
                root,
                remoteWorkspaceRoot !== undefined,
              ),
            ),
          ),
        ]
      : [];
  const blockCandidates =
    globPattern !== undefined
      ? explicitGlobPath !== undefined
        ? [...readPaths, ...globTargets]
        : globTargets.length > 0
          ? globTargets
          : readPaths
      : readPaths;
  // Check the canonical target even when the host supplies file IO or a tool
  // would allow the lexical path. No rule or approval mode can lift this block.
  if (
    config.blockReadsOutsideWorkingDirectories &&
    ((globPattern !== undefined &&
      (remoteWorkspaceRoot !== undefined
        ? globPatternLeavesSearchRoots(
            config,
            globPattern,
            explicitGlobPath,
            remoteWorkspaceRoot,
          )
        : globPatternHasDynamicParentTraversal(globPattern))) ||
      blockCandidates.some((readPath) =>
        remoteWorkspaceRoot !== undefined
          ? !isPathWithinPosixWorkspace(readPath, remoteWorkspaceRoot)
          : (searchTool
              ? getSearchDefaultPermission(config, readPath)
              : getFileReadDefaultPermission(config, readPath)) !== 'allow',
      ))
  ) {
    return {
      defaultPermission,
      finalPermission: 'deny',
      denyMessage:
        'Read blocked by permissions.blockReadsOutsideWorkingDirectories. Add the directory to the workspace to allow access.',
      pmForcedAsk: false,
      pmCtx,
      requiresUserInteraction: false,
    };
  }
  const baseDefault = allowPlanRead ? 'allow' : defaultPermission;
  let ruled: string = baseDefault;
  let pmForcedAsk = false;
  let pmExplicitAllow: boolean | undefined;
  let deniedCtx = pmCtx;
  if (pm && globPattern !== undefined && globTargets.length > 0) {
    const evalTargets =
      explicitGlobPath !== undefined
        ? [...new Set([explicitGlobPath, ...globTargets])]
        : globTargets;
    let sawAsk = false;
    let sawDefault = false;
    let sawExplicitAllow = false;
    for (const target of evalTargets) {
      const targetCtx =
        target === pmCtx.filePath ? pmCtx : { ...pmCtx, filePath: target };
      const targetEval = await evaluatePermissionRules(
        pm,
        baseDefault,
        targetCtx,
      );
      if (targetEval.finalPermission === 'deny') {
        ruled = 'deny';
        deniedCtx = targetCtx;
        pmForcedAsk = false;
        pmExplicitAllow = undefined;
        break;
      }
      if (targetEval.finalPermission === 'ask') {
        sawAsk = true;
        pmForcedAsk ||= targetEval.pmForcedAsk;
      } else if (targetEval.finalPermission === 'default') {
        sawDefault = true;
      } else if (targetEval.pmExplicitAllow) {
        sawExplicitAllow = true;
      }
    }
    if (ruled !== 'deny') {
      ruled = sawAsk ? 'ask' : sawDefault ? 'default' : 'allow';
      pmExplicitAllow =
        ruled === 'allow' && sawExplicitAllow ? true : undefined;
    }
  } else {
    ({
      finalPermission: ruled,
      pmForcedAsk,
      pmExplicitAllow,
    } = await evaluatePermissionRules(pm, baseDefault, pmCtx));
  }
  // The manager answers `deny` for a write inside a command, for callers that
  // cannot ask a hook. Here a hook still can approve it.
  const isUnattendedCommandWrite =
    ruled === 'deny' &&
    defaultPermission !== 'deny' &&
    (await (
      pm as Partial<UnattendedWriteRules> | undefined
    )?.refusesOnlyForWrite?.(pmCtx)) === true &&
    hookMayApproveWrite(config);
  const finalPermission = isUnattendedCommandWrite ? 'ask' : ruled;
  const requiresUserInteraction =
    invocation.requiresUserInteraction?.() === true ||
    (config.getApprovalMode?.() !== ApprovalMode.YOLO &&
      blockCandidates.some((readPath) =>
        isNetworkReadOutsideWorkspace(config, readPath, remoteWorkspaceRoot),
      ));
  const effectivePermission =
    requiresUserInteraction && finalPermission !== 'deny'
      ? 'ask'
      : finalPermission;

  // Build result
  const result: PermissionFlowResult = {
    defaultPermission,
    finalPermission: effectivePermission as PermissionFlowPermission,
    pmForcedAsk,
    pmExplicitAllow,
    pmCtx,
    requiresUserInteraction,
  };

  // A one-shot run has nobody to confirm a write, so an allow rule or a hook
  // has to approve it. Checked here, where every agent's calls pass. Memory
  // agents still get `allow` for their own folders.
  if (isUnattendedCommandWrite) {
    result.needsRuleOrHook = true;
  } else if (
    (effectivePermission === 'ask' || effectivePermission === 'default') &&
    config.permissionsAllowOnly?.includes(toolName)
  ) {
    if (hookMayApproveWrite(config)) {
      result.needsRuleOrHook = true;
    } else {
      result.finalPermission = 'deny';
      result.denyMessage = `Tool "${toolName}" was not run: it needs the user's confirmation, which this non-interactive run cannot ask for, so calling it again will be declined the same way. Tell the user what you could not do.`;
    }
  }

  // Add deny message if denied
  if (finalPermission === 'deny') {
    if (defaultPermission === 'deny') {
      result.denyMessage = `Tool "${toolName}" is denied: the tool's default permission is 'deny'.`;
    } else {
      const matchingRule = pm?.findMatchingDenyRule(deniedCtx);
      const ruleInfo = matchingRule
        ? ` Matching deny rule: "${matchingRule}".`
        : '';
      // A specifier-scoped deny (e.g. `Bash(npm view *)`) blocks only this
      // invocation, not the whole tool. Say so explicitly so the model does
      // not abandon the tool entirely (issue #11405). Tool-wide catch-alls
      // (`Bash(*)`, `Read(//**)`, `WebFetch(*)`) block the tool entirely and
      // must NOT get this reassurance.
      const stillPermitted =
        matchingRule && !isToolWideDenyRule(matchingRule)
          ? ' Other uses of this tool are still permitted.'
          : '';
      result.denyMessage = `This "${toolName}" invocation was denied by permission rules.${ruleInfo}${stillPermitted}`;
    }
  }

  return result;
}

/**
 * Whether a hook may approve a write in a one-shot run. Not in Plan mode, and
 * not in AUTO, where the classifier has not judged the write. A subagent can
 * have its own mode, which does not lift the limits of the run.
 */
function hookMayApproveWrite(config: Config): boolean {
  return [config.getApprovalMode(), config.getSessionApprovalMode()].every(
    (mode) => mode !== ApprovalMode.PLAN && mode !== ApprovalMode.AUTO,
  );
}

/**
 * Whether a raw deny-rule string blocks the tool as a whole (tool-wide)
 * rather than a single scoped invocation.
 *
 * Tool-wide forms are the bare tool name (`Bash`), an empty specifier
 * (`Bash()`), the command/domain catch-all (`Bash(*)`, `WebFetch(*)`), and
 * the filesystem-root path catch-all (`Read(//**)`). A rule like
 * `Bash(npm view *)` is scoped and returns false.
 */
function isToolWideDenyRule(raw: string): boolean {
  const rule = parseRule(raw);
  if (!rule.specifier) {
    // No specifier blocks the whole tool; a param-matcher-only rule
    // (e.g. `Agent(model:opus)`) is still scoped by its matchers.
    return !rule.toolParamMatchers?.length;
  }
  if (rule.specifierKind === 'path') {
    // `//**` resolves to the filesystem root (`/**`) and matches every path.
    return rule.specifier === '//**';
  }
  // `*` is the documented catch-all for command and domain specifiers.
  return rule.specifier === '*';
}

/**
 * Check if the tool needs user confirmation based on the permission flow
 * result and the current ApprovalMode.
 *
 * This handles the YOLO mode override (L5) which doesn't require
 * confirmationDetails.
 *
 * Note: Plan mode and AUTO_EDIT mode are L5 overrides that need
 * confirmationDetails.type - callers must handle those separately.
 */
export function needsConfirmation(
  finalPermission: PermissionFlowPermission,
  approvalMode: ApprovalMode,
  toolName: string,
  requiresUserInteraction = false,
): boolean {
  if (finalPermission === 'deny') {
    return false;
  }
  if (requiresUserInteraction) {
    return true;
  }
  const isAskUserQuestionTool = toolName === ToolNames.ASK_USER_QUESTION;

  // YOLO mode auto-approves everything except ask_user_question
  if (approvalMode === ApprovalMode.YOLO && !isAskUserQuestionTool) {
    return false;
  }

  return finalPermission === 'ask' || finalPermission === 'default';
}

export function getEffectivePermissionForConfirmation(
  finalPermission: PermissionFlowPermission,
  forceConfirmationForAllow: boolean,
): PermissionFlowPermission {
  if (forceConfirmationForAllow && finalPermission === 'allow') {
    return 'ask';
  }
  return finalPermission;
}

/**
 * Check if plan mode blocks the tool execution.
 *
 * This must be called AFTER getting confirmationDetails because it needs
 * `confirmationDetails.type`.
 */
export function isPlanModeBlocked(
  isPlanMode: boolean,
  isExitPlanModeTool: boolean,
  isAskUserQuestionTool: boolean,
  confirmationDetails?: ToolCallConfirmationDetails,
  isEnterPlanModeTool?: boolean,
): boolean {
  return (
    isPlanMode &&
    !isExitPlanModeTool &&
    !isAskUserQuestionTool &&
    !isEnterPlanModeTool &&
    confirmationDetails?.type !== 'info'
  );
}

/**
 * Check if AUTO_EDIT mode auto-approves the tool.
 *
 * This must be called AFTER getting confirmationDetails because it needs
 * `confirmationDetails.type`. It approves edits and, without `editsOnly` (for
 * one-shot runs), calls that only inform, such as a web fetch, unless they set
 * `autoEditAsks`.
 */
export function isAutoEditApproved(
  approvalMode: ApprovalMode,
  confirmationDetails?: ToolCallConfirmationDetails,
  editsOnly = false,
): boolean {
  return (
    approvalMode === ApprovalMode.AUTO_EDIT &&
    (confirmationDetails?.type === 'edit' ||
      (confirmationDetails?.type === 'info' &&
        !editsOnly &&
        !confirmationDetails.autoEditAsks))
  );
}
