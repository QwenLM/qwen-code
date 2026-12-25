/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  RequestError,
  type RequestPermissionRequest,
} from '@agentclientprotocol/sdk';
import { APPROVAL_MODES } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import type { BridgeClientSessionEntry } from './bridgeClient.js';
import {
  MAX_SUB_SESSION_PROMPT_CHARS,
  type CreateSubSessionInfo,
} from './bridgeOptions.js';
import { isReservedStandaloneSessionSourceType } from './session/session-source.js';

export interface PlanSubSession {
  requestId: string;
  text: string;
  approvedPlan: NonNullable<CreateSubSessionInfo['approvedPlan']>;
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
    entry.promptActive &&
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
  // Only the confirmed plan can be sent, never launch options from the agent.
  return {
    callerSessionId: entry.sessionId,
    approvedPlan: plan.approvedPlan,
    name: plan.text
      .trimStart()
      .replace(/^#{1,6}\s+/, '')
      .split('\n', 1)[0],
    prompt: `Implement the following approved plan:\n\n${plan.text}`,
    completion: 'sent',
  };
}
