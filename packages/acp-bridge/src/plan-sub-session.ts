/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  RequestError,
  type RequestPermissionRequest,
} from '@agentclientprotocol/sdk';
import {
  APPROVAL_MODES,
  type ApprovalMode,
} from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { isSessionReasoningEffort } from '@qwen-code/qwen-code-core/core/reasoning-effort.js';
import type { BridgeClientSessionEntry } from './bridgeClient.js';
import {
  MAX_SUB_SESSION_PROMPT_CHARS,
  type CreateSubSessionInfo,
} from './bridgeOptions.js';
import type {
  PermissionResolution,
  PermissionVote,
} from './permission/permission.js';
import { isReservedStandaloneSessionSourceType } from './session/session-source.js';

export const PLAN_SUB_SESSION_OPTION_ID = 'execute_in_sub_session';
const MAX_PLAN_MODEL_ID_CHARS = 256;

export interface PlanSubSession {
  requestId: string;
  text: string;
  model?: string;
  reasoningEffort?: CreateSubSessionInfo['reasoningEffort'];
  isVoteCurrent: (vote: PermissionVote) => boolean;
  approvedPlan: NonNullable<CreateSubSessionInfo['approvedPlan']>;
}

function parsePlanExecutionModeOverride(
  value: unknown,
): ApprovalMode | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  const mode = APPROVAL_MODES.find((id) => id === trimmed);
  return mode && mode !== 'plan' ? mode : undefined;
}

function parseSubSessionModelOverride(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_PLAN_MODEL_ID_CHARS ||
    /\p{Cc}/u.test(trimmed)
  ) {
    return undefined;
  }
  return trimmed;
}

function parseSubSessionReasoningEffortOverride(
  value: unknown,
): CreateSubSessionInfo['reasoningEffort'] | undefined {
  return isSessionReasoningEffort(value) ? value : undefined;
}

function hasValidSubSessionOverrides(
  metadata: Readonly<Record<string, unknown>> | undefined,
): boolean {
  if (!metadata) return true;
  if (
    metadata['planExecutionMode'] !== undefined &&
    !parsePlanExecutionModeOverride(metadata['planExecutionMode'])
  ) {
    return false;
  }
  if (
    metadata['subSessionModel'] !== undefined &&
    !parseSubSessionModelOverride(metadata['subSessionModel'])
  ) {
    return false;
  }
  if (
    metadata['subSessionReasoningEffort'] !== undefined &&
    !parseSubSessionReasoningEffortOverride(
      metadata['subSessionReasoningEffort'],
    )
  ) {
    return false;
  }
  return true;
}

export function preparePlanSubSession(
  tool: RequestPermissionRequest['toolCall'],
  entry: BridgeClientSessionEntry,
  promptId: string,
  requestId: string,
  resolve: (id: string) => BridgeClientSessionEntry | undefined,
): PlanSubSession | undefined {
  const mode = APPROVAL_MODES.find((id) => id === entry.planExecutionMode);
  const text = (tool.rawInput as { plan?: unknown } | undefined)?.plan;
  const shown = tool.content?.at(-1);
  if (
    tool._meta?.['toolName'] !== 'exit_plan_mode' ||
    typeof text !== 'string' ||
    !text.trim() ||
    text.length > MAX_SUB_SESSION_PROMPT_CHARS ||
    shown?.type !== 'content' ||
    shown.content.type !== 'text' ||
    shown.content.text !== text ||
    !mode ||
    mode === 'plan' ||
    isReservedStandaloneSessionSourceType(entry.sourceType)
  ) {
    return;
  }

  const {
    sessionId,
    effectiveCwd: cwd,
    cwdChangeEpoch,
    approvalModePublishGeneration,
  } = entry;
  const current = () =>
    resolve(sessionId) === entry &&
    entry.promptActive === true &&
    entry.activePromptId === promptId &&
    entry.cancelBroadcastPromptId !== promptId &&
    !entry.closing &&
    entry.workspaceChangeFence === undefined &&
    entry.cwdChangeEpoch === cwdChangeEpoch &&
    entry.effectiveCwd === cwd &&
    !entry.approvalModeRoundtripInFlight &&
    entry.approvalModePublishGeneration === approvalModePublishGeneration &&
    entry.currentApprovalMode === 'plan' &&
    entry.planExecutionMode === mode;
  if (!current()) return;
  return {
    requestId,
    text,
    isVoteCurrent: (vote) =>
      vote.optionId !== PLAN_SUB_SESSION_OPTION_ID ||
      (vote.metadata?.['expectedPlanExecutionMode'] === mode &&
        hasValidSubSessionOverrides(vote.metadata) &&
        current()),
    approvedPlan: {
      mode,
      cwd,
      assertCurrent() {
        if (!current()) throw new Error('Plan approval is no longer current.');
      },
    },
  };
}

export function consumePlanSubSession(
  approvals: WeakMap<BridgeClientSessionEntry, PlanSubSession>,
  entry: BridgeClientSessionEntry | undefined,
  params: Record<string, unknown>,
): CreateSubSessionInfo {
  const plan = entry && approvals.get(entry);
  if (
    !entry ||
    !plan ||
    params['planApprovalId'] !== plan.requestId ||
    params['prompt'] !== plan.text ||
    params['completion'] !== 'sent'
  ) {
    throw RequestError.invalidParams(undefined, 'Invalid plan approval.');
  }
  approvals.delete(entry);
  plan.approvedPlan.assertCurrent();
  // Only the confirmed plan and voter-approved overrides can be sent, never
  // launch options from the agent.
  return {
    callerSessionId: entry.sessionId,
    approvedPlan: plan.approvedPlan,
    ...(plan.model ? { model: plan.model } : {}),
    ...(plan.reasoningEffort !== undefined
      ? { reasoningEffort: plan.reasoningEffort }
      : {}),
    name: plan.text
      .trimStart()
      .replace(/^#{1,6}\s+/, '')
      .split('\n', 1)[0],
    prompt: `Implement the following approved plan:\n\n${plan.text}`,
    completion: 'sent',
  };
}

export class PlanSubSessionApprovals {
  readonly #approved = new WeakMap<BridgeClientSessionEntry, PlanSubSession>();

  constructor(
    private readonly resolve: (
      sessionId?: string,
    ) => BridgeClientSessionEntry | undefined,
  ) {}

  offer<T extends { optionId?: string }>(
    options: T[],
    enabled: boolean,
    tool: RequestPermissionRequest['toolCall'],
    entry: BridgeClientSessionEntry,
    promptId: string | undefined,
    requestId: string,
  ): { options: T[]; plan?: PlanSubSession } {
    if (
      !options.some((option) => option.optionId === PLAN_SUB_SESSION_OPTION_ID)
    ) {
      return { options };
    }
    const plan =
      enabled && promptId
        ? preparePlanSubSession(tool, entry, promptId, requestId, this.resolve)
        : undefined;
    return {
      plan,
      options: plan
        ? options
        : options.filter(
            (option) => option.optionId !== PLAN_SUB_SESSION_OPTION_ID,
          ),
    };
  }

  finish(
    entry: BridgeClientSessionEntry,
    plan: PlanSubSession | undefined,
    resolution: PermissionResolution,
  ): { planApprovalId: string } | undefined {
    if (
      !plan ||
      resolution.kind !== 'option' ||
      resolution.optionId !== PLAN_SUB_SESSION_OPTION_ID
    ) {
      return;
    }
    const voterMode = parsePlanExecutionModeOverride(
      resolution.metadata?.['planExecutionMode'],
    );
    const voterModel = parseSubSessionModelOverride(
      resolution.metadata?.['subSessionModel'],
    );
    const voterEffort = parseSubSessionReasoningEffortOverride(
      resolution.metadata?.['subSessionReasoningEffort'],
    );
    const approved: PlanSubSession = {
      ...plan,
      ...(voterModel ? { model: voterModel } : {}),
      ...(voterEffort !== undefined ? { reasoningEffort: voterEffort } : {}),
      approvedPlan: {
        ...plan.approvedPlan,
        mode: voterMode ?? plan.approvedPlan.mode,
      },
    };
    this.#approved.set(entry, approved);
    return { planApprovalId: approved.requestId };
  }

  consume(
    params: Record<string, unknown>,
    callerSessionId: string,
  ): CreateSubSessionInfo | undefined {
    if (params['planApprovalId'] === undefined) return;
    return consumePlanSubSession(
      this.#approved,
      this.resolve(callerSessionId),
      params,
    );
  }
}
