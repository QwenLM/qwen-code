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
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/approval-mode.js';
import { ToolNames } from '../tools/tool-names.js';
import { isToolEnabled } from '../tools/tool-utils.js';
import {
  buildPermissionCheckContext,
  evaluatePermissionRules,
} from './permission-helpers.js';
import { PermissionManager } from '../permissions/permission-manager.js';
import {
  parseRule,
  SHELL_TOOL_NAMES,
  toolMatchesRuleToolName,
} from '../permissions/rule-parser.js';
import type {
  PermissionCheckContext,
  PermissionDecision,
} from '../permissions/types.js';
import type { ToolCallConfirmationDetails } from '../tools/tools.js';

export type PermissionFlowPermission = PermissionDecision;

export function createSessionPermissionManager(
  config: Config,
): PermissionManager {
  // File operations inside a command never reach evaluatePermissionFlow as
  // separate calls. Only file tools belong here, since a Shell deny rule
  // would also block read-only commands.
  const writeTools = config.permissionsAllowOnly.filter((name) =>
    toolMatchesRuleToolName(ToolNames.EDIT, name),
  );
  if (!writeTools.length) return new PermissionManager(config);

  const writes = new PermissionManager({
    getPermissionsAllow: () => [],
    getPermissionsAsk: () => [],
    getPermissionsDeny: () => writeTools,
    getProjectRoot: () => config.getProjectRoot(),
    getCwd: () => config.getCwd(),
  });
  writes.initialize();
  const deniedWrite = (ctx: PermissionCheckContext) =>
    ctx.command !== undefined && SHELL_TOOL_NAMES.has(ctx.toolName)
      ? writes.findMatchingDenyRule(ctx)
      : undefined;

  class UnattendedPermissionManager extends PermissionManager {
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
    return (
      config.getPlanExecutionMode?.() ??
      config.getPrePlanMode?.() ??
      ApprovalMode.DEFAULT
    );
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
}

const namesShell = (rule: string) =>
  !!rule.trim() && isToolEnabled(ToolNames.SHELL, [rule]);

const explicitSandboxShell = Symbol('explicitSandboxShell');

// The sandbox's built-in list always includes Shell. Remember an explicit
// selection only when no Shell permission rule already scopes review.
export function recordSandboxShellSelection(
  config: Config,
  coreTools: readonly string[],
): void {
  if (
    coreTools.some(namesShell) &&
    !config
      .getPermissionsAllow()
      .some((rule) => parseRule(rule).toolName === ToolNames.SHELL)
  ) {
    Object.defineProperty(config, explicitSandboxShell, { value: true });
  }
}

// Keep an ordinary ask for the scheduler only where headless Shell was
// already available. Neither tool registration nor a stripped rule approves it.
async function canReviewUnattendedShell(
  config: Config,
  pm: PermissionManager,
  ctx: PermissionCheckContext,
): Promise<boolean> {
  const mode = config.getApprovalMode();
  if (mode !== config.getSessionApprovalMode()) return false;

  const coreShell = config.getShellExecutionSandbox()
    ? explicitSandboxShell in config
    : !!config.getCoreTools()?.some(namesShell);
  const hasShellRule = config.getPermissionsAllow().some(namesShell);
  if (mode === ApprovalMode.DEFAULT) {
    // The scheduler checks the one-time PreToolUse approval against the
    // exact input and declines the call if there is no matching approval.
    return (
      (coreShell || hasShellRule) &&
      !config.getDisableAllHooks() &&
      !!config.getMessageBus()
    );
  }
  if (mode !== ApprovalMode.AUTO) return false;
  if (!hasShellRule) return coreShell;

  const stripped = pm
    .getStrippedDangerousRules()
    ?.persistent.filter(
      (rule) => rule.toolName === ToolNames.SHELL && namesShell(rule.raw),
    );
  if (!stripped?.length) return false;

  // Different parts of a compound command can match active and suspended
  // rules. Combine them for review only, never on the live manager.
  const active = pm
    .listRules()
    .filter(
      ({ type, rule }) => type === 'allow' && rule.toolName === ToolNames.SHELL,
    )
    .map(({ rule }) => rule);
  const matcher = new PermissionManager(config);
  matcher.updatePersistentRules({ allow: [...active, ...stripped] });
  return matcher.hasMatchingAllowRule(ctx);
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

  // ── L4: PermissionManager override ──────────────────────────────────
  const pm = config.getPermissionManager?.();
  const pmCtx = buildPermissionCheckContext(
    toolName,
    // Some tools scope their rules by values derived during the L3 check.
    invocation.getPermissionMatchParams?.() ?? toolParams,
    config.getTargetDir?.() ?? '',
    invocation.permissionAliases,
    invocation.mcpIdentity,
  );
  const { finalPermission, pmForcedAsk, pmExplicitAllow } =
    await evaluatePermissionRules(pm, defaultPermission, pmCtx);
  const requiresUserInteraction =
    invocation.requiresUserInteraction?.() === true;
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

  if (
    (effectivePermission === 'ask' || effectivePermission === 'default') &&
    config.permissionsAllowOnly?.includes(toolName)
  ) {
    if (
      toolName === ToolNames.SHELL &&
      !pmForcedAsk &&
      !requiresUserInteraction &&
      pm &&
      (await canReviewUnattendedShell(config, pm, pmCtx))
    ) {
      return result;
    }
    result.finalPermission = 'deny';
    result.denyMessage = `Tool "${toolName}" was not run: it needs the user's confirmation, which this non-interactive run cannot ask for, so calling it again will be declined the same way. Tell the user what you could not do.`;
  }

  // Add deny message if denied
  if (finalPermission === 'deny') {
    if (defaultPermission === 'deny') {
      result.denyMessage = `Tool "${toolName}" is denied: the tool's default permission is 'deny'.`;
    } else {
      const matchingRule = pm?.findMatchingDenyRule(pmCtx);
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
 * `confirmationDetails.type`.
 */
export function isAutoEditApproved(
  approvalMode: ApprovalMode,
  confirmationDetails?: ToolCallConfirmationDetails,
): boolean {
  return (
    approvalMode === ApprovalMode.AUTO_EDIT &&
    (confirmationDetails?.type === 'edit' ||
      confirmationDetails?.type === 'info')
  );
}
