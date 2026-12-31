/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ApprovalMode } from '../config/approval-mode.js';
import type { Config } from '../config/config.js';
import type { ModToolCheck, ModToolCheckResult } from '../mods/tool-events.js';
import {
  applyAutoModeDecision,
  evaluateAutoMode,
  prepareAutoModeEvaluation,
  shouldRequireAutoModeReviewForAllow,
  shouldRunAutoModeForCall,
  type AutoModeDecision,
  type EvaluateAutoModeInput,
} from '../permissions/autoMode.js';
import { canonicalToolName, ToolNames } from '../tools/tool-names.js';
import {
  CONCURRENCY_SAFE_KINDS,
  type AnyDeclarativeTool,
  type AnyToolInvocation,
  type ToolCallConfirmationDetails,
} from '../tools/tools.js';
import {
  evaluatePermissionFlow,
  getToolApprovalMode,
  isPlanModeBlocked,
  type PermissionFlowResult,
} from './permissionFlow.js';
import { usesPlanShellPolicy } from './plan-mode-shell-policy.js';

export interface ToolCallPermission {
  flow: PermissionFlowResult;
  modDecision?: ModToolCheckResult;
}

/**
 * Checks a call against the permission rules and the `tool.check` of Mods. A
 * deny by a Mod is part of `flow`.
 */
export async function checkToolCallPermission(options: {
  config: Config;
  callId: string;
  name: string;
  tool: AnyDeclarativeTool;
  invocation: AnyToolInvocation;
  modToolCheck: ModToolCheck | undefined;
  canPrompt: () => boolean;
  signal: AbortSignal;
}): Promise<ToolCallPermission> {
  const { config, name, invocation, modToolCheck, signal } = options;
  const canonicalName = canonicalToolName(name);
  const params = invocation.params as Record<string, unknown>;
  const flow = await evaluatePermissionFlow(
    config,
    invocation,
    canonicalName,
    params,
    signal,
  );
  if (!modToolCheck || signal.aborted) return { flow };

  const isReadOnly =
    canonicalName === ToolNames.SHELL
      ? flow.defaultPermission === 'allow'
      : CONCURRENCY_SAFE_KINDS.has(options.tool.kind);
  const approver = !options.canPrompt()
    ? undefined
    : config.isInteractive() || config.getExperimentalZedIntegration()
      ? 'person'
      : 'host';
  const modDecision = await modToolCheck(
    {
      tool: canonicalName,
      input: structuredClone(params),
      tool_use_id: options.callId,
      ...(approver && { approver }),
      ...(isReadOnly && { isReadOnly: true as const }),
    },
    {
      decision:
        flow.finalPermission === 'default' ? 'ask' : flow.finalPermission,
      ...(flow.denyMessage ? { reason: flow.denyMessage } : {}),
    },
    signal,
  );
  if (signal.aborted) return { flow };
  if (!['allow', 'ask', 'deny'].includes(modDecision.decision)) {
    throw new Error('Invalid Mod tool.check decision.');
  }
  if (flow.finalPermission !== 'deny' && modDecision.decision === 'deny') {
    flow.finalPermission = 'deny';
    flow.denyMessage =
      modDecision.reason?.trim() || `Tool "${name}" is denied by a Mod.`;
  }
  return { flow, modDecision };
}

export async function evaluateToolCallInAutoMode(
  config: Config,
  invocation: AnyToolInvocation,
  { pmCtx, pmForcedAsk }: PermissionFlowResult,
  signal: AbortSignal,
  hasSessionAccess: EvaluateAutoModeInput['hasSessionAccess'],
) {
  const toolParams = invocation.params as Record<string, unknown>;
  const { actionFingerprint, denialState, fallback, ...classifierCtx } =
    prepareAutoModeEvaluation(config, pmCtx.toolName, toolParams);
  const decision = await evaluateAutoMode({
    ctx: pmCtx,
    hasSessionAccess,
    pmForcedAsk,
    forceReview: invocation.requiresAutoReviewOnAllow?.() === true,
    toolParams,
    ...classifierCtx,
    config,
    signal,
    skipClassifierReason: fallback.fallback ? fallback.reason : undefined,
  });
  return { actionFingerprint, denialState, decision };
}

type HostInputApproval =
  | { kind: 'allowed'; details?: ToolCallConfirmationDetails }
  | { kind: 'denied'; message?: string }
  | { kind: 'aborted' };

export async function checkHostInputApproval(options: {
  config: Config;
  toolName: string;
  invocation: AnyToolInvocation;
  signal: AbortSignal;
  hasExplicitAsk: boolean;
  checkPermission: () => Promise<ToolCallPermission>;
  evaluateAuto: (flow: PermissionFlowResult) => Promise<{
    decision: AutoModeDecision;
    actionFingerprint: string;
  }>;
}): Promise<HostInputApproval> {
  const { config, invocation, signal, hasExplicitAsk } = options;
  const name = canonicalToolName(options.toolName);
  const modeRevision = config.getApprovalModeRevision();
  const modeChanged = {
    kind: 'denied',
    message: 'Approval mode changed before confirmation. Please retry.',
  } as const;
  const { flow, modDecision } = await options.checkPermission();
  if (signal.aborted) return { kind: 'aborted' };
  if (flow.finalPermission === 'deny') {
    return { kind: 'denied', message: flow.denyMessage };
  }
  if (
    (name === ToolNames.SHELL || name === ToolNames.MONITOR) &&
    usesPlanShellPolicy(config)
  ) {
    return {
      kind: 'denied',
      message: 'Plan mode requires approval of the original shell input.',
    };
  }

  const reviewInAutoMode =
    !flow.requiresUserInteraction &&
    !flow.needsRuleOrHook &&
    shouldRunAutoModeForCall(getToolApprovalMode(config, name, flow), name);
  const needsDetails =
    flow.finalPermission !== 'allow' ||
    modDecision?.decision === 'ask' ||
    hasExplicitAsk ||
    (reviewInAutoMode &&
      (await shouldRequireAutoModeReviewForAllow(
        invocation,
        flow.pmCtx,
        name,
        config,
        flow.pmExplicitAllow,
      )));
  if (signal.aborted) return { kind: 'aborted' };
  if (reviewInAutoMode && needsDetails) {
    const { decision, actionFingerprint } = await options.evaluateAuto(flow);
    if (signal.aborted) return { kind: 'aborted' };
    if (config.getApprovalModeRevision() !== modeRevision) return modeChanged;
    const review = applyAutoModeDecision(
      decision,
      config,
      config.getAutoModeDenialState(),
      actionFingerprint,
    );
    if (review.kind === 'blocked') {
      return { kind: 'denied', message: review.errorMessage };
    }
    if (review.kind === 'fallback' && review.requiresHumanDecision) {
      return {
        kind: 'denied',
        message:
          review.message ??
          'The replacement needs confirmation from a person in AUTO mode.',
      };
    }
  }

  const details = needsDetails
    ? await invocation.getConfirmationDetails(signal)
    : undefined;
  if (config.getApprovalModeRevision() !== modeRevision) return modeChanged;
  if (
    details &&
    isPlanModeBlocked(
      config.getApprovalMode() === ApprovalMode.PLAN,
      name === ToolNames.EXIT_PLAN_MODE,
      name === ToolNames.ASK_USER_QUESTION,
      details,
      name === ToolNames.ENTER_PLAN_MODE,
      flow,
    )
  ) {
    return {
      kind: 'denied',
      message: 'Plan mode blocked the replacement because it is not read-only.',
    };
  }
  return { kind: 'allowed', details };
}

/**
 * Show a PreToolUse 'ask' reason, as literal text, in the confirmation. An
 * edit cannot be modified there or in the IDE diff: the hook reviewed the
 * content it was asked about.
 */
export function withPreToolUseAskReason(
  details: ToolCallConfirmationDetails,
  reason: string,
): ToolCallConfirmationDetails {
  switch (details.type) {
    case 'edit':
      return {
        ...details,
        hideModify: true,
        skipIdeDiff: true,
        warnings: [reason, ...(details.warnings ?? [])],
      };
    case 'exec':
      return { ...details, warnings: [reason, ...(details.warnings ?? [])] };
    case 'info':
      return {
        ...details,
        prompt: `${reason}\n\n${details.prompt}`,
        renderPromptAsPlainText: true,
      };
    case 'mcp':
      // MCP details have no body that can carry the reason, so the ask falls
      // back to a literal-text info confirmation, as the pre-merge bounce did.
      // The `info` shape has no server field and its `title` is not rendered in
      // the TUI, so the destination is named in the body: the hook's reason
      // alone need not identify which server receives the write.
      return {
        type: 'info',
        title: `Hook requested confirmation to run ${details.toolName}`,
        prompt: `${reason}\n\nMCP Server: ${details.serverName}\nTool: ${details.toolName}`,
        renderPromptAsPlainText: true,
        hideAlwaysAllow: true,
        onConfirm: details.onConfirm,
      };
    default:
      return details;
  }
}
