/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import type {
  PermissionOption,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification,
  ToolCallContent,
} from '@agentclientprotocol/sdk';
import {
  BRAND_PROTOCOL_NAMESPACE,
  EXIT_PLAN_MODE_TOOL_NAME,
  type Config,
} from '@qwen-code/core';
import { getGlobalQwenDirLite } from '@qwen-code/settings/config/storage-paths-lite.js';
import { isPathWithinRoot } from './daemon-session-access.js';
import {
  MAX_SUB_SESSION_PROMPT_CHARS,
  type DaemonApprovalMode,
} from './daemon-sub-sessions.js';
import {
  describeApprovalMode,
  isDaemonApprovalMode,
} from './ext/session-approval-mode.js';
import { normalizeSessionId } from './session-id.js';

export const EXIT_PLAN_MODE_DAEMON_TOOL_NAME = 'exit_plan_mode';
export const PLAN_RESTORE_PREVIOUS_OPTION_ID = 'restore_previous';
export const PLAN_SUB_SESSION_OPTION_ID = 'execute_in_sub_session';
export const PLAN_KEEP_PLANNING_OPTION_ID = 'plan';

type NonPlanDaemonMode = Exclude<DaemonApprovalMode, 'plan'>;

export interface DaemonPlanApprovalHost {
  isDaemonChild(): boolean;
  getSessionConfig(sessionId: string): Config | undefined;
  canCreateSubSession(sessionId: string): boolean;
  createPlanSubSession(
    sessionId: string,
    params: {
      prompt: string;
      completion: 'sent';
      planApprovalId: string;
    },
  ): Promise<{ sessionId: string }>;
  emitSessionUpdate(notification: SessionNotification): Promise<void>;
  interruptTurn(sessionId: string): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractToolName(
  toolCall: RequestPermissionRequest['toolCall'],
): string | undefined {
  const meta = isRecord(toolCall?._meta) ? toolCall._meta : undefined;
  if (!meta) return undefined;
  if (typeof meta['toolName'] === 'string' && meta['toolName'].length > 0) {
    return meta['toolName'];
  }
  const namespaced = meta[BRAND_PROTOCOL_NAMESPACE];
  if (
    isRecord(namespaced) &&
    typeof namespaced['toolName'] === 'string' &&
    namespaced['toolName'].length > 0
  ) {
    return namespaced['toolName'];
  }
  return undefined;
}

export function isExitPlanModeToolName(name: string | undefined): boolean {
  return (
    name === EXIT_PLAN_MODE_TOOL_NAME ||
    name === EXIT_PLAN_MODE_DAEMON_TOOL_NAME
  );
}

function parseNonPlanDaemonMode(value: unknown): NonPlanDaemonMode | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!isDaemonApprovalMode(trimmed) || trimmed === 'plan') return undefined;
  return trimmed as NonPlanDaemonMode;
}

const EXPLICIT_PLAN_EXIT_MODES: Readonly<Record<string, NonPlanDaemonMode>> = {
  default: 'default',
  acceptEdits: 'auto-edit',
  'auto-edit': 'auto-edit',
  auto: 'auto',
  yolo: 'yolo',
};

function parseExplicitExitMode(value: string): NonPlanDaemonMode | undefined {
  return Object.hasOwn(EXPLICIT_PLAN_EXIT_MODES, value)
    ? EXPLICIT_PLAN_EXIT_MODES[value]
    : undefined;
}

const PLAN_FILE_PREFIX = 'Plan file: ';
const MAX_SUPPRESSED_TOOL_UPDATES = 256;

function readAuthorizedPlanFile(
  candidatePath: string,
  config: Config | undefined,
): string | undefined {
  if (!path.isAbsolute(candidatePath)) return undefined;
  const plansDir =
    config?.storage?.getPlansDir?.() ??
    path.join(getGlobalQwenDirLite(), 'plans');
  try {
    const realPlansDir = realpathSync.native(plansDir);
    const realCandidate = realpathSync.native(candidatePath);
    if (
      realCandidate === realPlansDir ||
      !isPathWithinRoot(realCandidate, realPlansDir)
    ) {
      return undefined;
    }
    if (!statSync(realCandidate).isFile()) return undefined;
    const fileContent = readFileSync(realCandidate, 'utf8').trim();
    return fileContent || undefined;
  } catch {
    return undefined;
  }
}

function extractPlanText(
  toolCall: RequestPermissionRequest['toolCall'],
  config: Config | undefined,
): { text: string; replacedFallback: boolean } | undefined {
  const rawInput = isRecord(toolCall.rawInput) ? toolCall.rawInput : undefined;
  if (typeof rawInput?.['plan'] === 'string' && rawInput['plan'].trim()) {
    return { text: rawInput['plan'], replacedFallback: false };
  }
  const last = toolCall.content?.at(-1);
  if (
    last?.type === 'content' &&
    last.content.type === 'text' &&
    typeof last.content.text === 'string' &&
    last.content.text.trim()
  ) {
    const rawText = last.content.text;
    // Harness ACP confirmation details omit `planContent` when built from
    // `confirmationDetailsBuilder`, emitting `Plan file: <path>` instead. Read
    // the plan file only when it resolves inside the session's plans directory;
    // when unreadable or empty, keep the path hint for display only rather than
    // treating it as executable plan content.
    if (rawText.startsWith(PLAN_FILE_PREFIX)) {
      const candidatePath = rawText.slice(PLAN_FILE_PREFIX.length).trim();
      const fileContent = readAuthorizedPlanFile(candidatePath, config);
      return fileContent
        ? { text: fileContent, replacedFallback: true }
        : undefined;
    }
    return { text: rawText, replacedFallback: false };
  }
  return undefined;
}

function toHarnessExitPlanOptionId(mode: NonPlanDaemonMode): string {
  switch (mode) {
    case 'auto-edit':
      return 'acceptEdits';
    case 'yolo':
      return 'yolo';
    // Harness ExitPlanMode ACP options do not list `auto`; QwenAcpServer
    // consumes the pending target mode in setSessionMode to apply `auto`.
    case 'auto':
    case 'default':
    default:
      return 'default';
  }
}

function toolKey(sessionId: string, toolCallId: string): string {
  return `${normalizeSessionId(sessionId)}\0${toolCallId}`;
}

/**
 * Bridges Harness `ExitPlanMode` approvals to the daemon/Web Shell contract:
 * - Normalizes `toolName` to `exit_plan_mode`, populates `rawInput.plan`
 *   matching `content.at(-1)`, and exposes `restore_previous`,
 *   `execute_in_sub_session`, and `plan` options.
 * - Reads `expectedPlanExecutionMode` and user-selected `planExecutionMode`
 *   overrides from permission responses and applies them via `setSessionMode`.
 * - Handles `execute_in_sub_session` by calling `create-sub-session`, emitting
 *   the `plan_summary` `tool_call_update`, keeping the parent in Plan mode,
 *   and ending the parent turn cleanly without another model round.
 */
export class DaemonPlanApprovalController {
  private readonly pendingExitModes = new Map<string, NonPlanDaemonMode>();
  private readonly suppressedToolUpdates = new Set<string>();
  private readonly subSessionCompletedTurns = new Set<string>();
  private readonly turnEpochBySession = new Map<string, number>();
  private nextEpoch = 1;

  constructor(private readonly host: DaemonPlanApprovalHost) {}

  private currentTurnEpoch(key: string): number {
    let epoch = this.turnEpochBySession.get(key);
    if (epoch === undefined) {
      epoch = this.nextEpoch++;
      this.turnEpochBySession.set(key, epoch);
    }
    return epoch;
  }

  private isTurnCurrent(key: string, epoch: number): boolean {
    return this.turnEpochBySession.get(key) === epoch;
  }

  consumePendingExitMode(sessionId: string): NonPlanDaemonMode | undefined {
    const key = normalizeSessionId(sessionId);
    const mode = this.pendingExitModes.get(key);
    if (mode !== undefined) {
      this.pendingExitModes.delete(key);
    }
    return mode;
  }

  consumeSubSessionCompletedTurn(sessionId: string): boolean {
    const key = normalizeSessionId(sessionId);
    return this.subSessionCompletedTurns.delete(key);
  }

  shouldSuppressUpdate(notification: SessionNotification): boolean {
    const update = notification.update;
    if (update.sessionUpdate !== 'tool_call_update' || !update.toolCallId) {
      return false;
    }
    return this.suppressedToolUpdates.has(
      toolKey(notification.sessionId, update.toolCallId),
    );
  }

  clearTurnState(sessionId: string): void {
    const key = normalizeSessionId(sessionId);
    this.turnEpochBySession.set(key, this.nextEpoch++);
    this.pendingExitModes.delete(key);
    this.subSessionCompletedTurns.delete(key);
  }

  clearSession(sessionId: string): void {
    const key = normalizeSessionId(sessionId);
    this.turnEpochBySession.delete(key);
    this.pendingExitModes.delete(key);
    this.subSessionCompletedTurns.delete(key);
    const prefix = `${key}\0`;
    for (const entry of this.suppressedToolUpdates) {
      if (entry.startsWith(prefix)) {
        this.suppressedToolUpdates.delete(entry);
      }
    }
  }

  async interceptPermission(
    params: RequestPermissionRequest,
    send: (
      request: RequestPermissionRequest,
    ) => Promise<RequestPermissionResponse>,
  ): Promise<RequestPermissionResponse | undefined> {
    if (!this.host.isDaemonChild()) return undefined;
    const toolName = extractToolName(params.toolCall);
    if (!isExitPlanModeToolName(toolName)) return undefined;

    const sessionId = params.sessionId;
    const sessionKey = normalizeSessionId(sessionId);
    const turnEpoch = this.currentTurnEpoch(sessionKey);
    const toolCallId = params.toolCall.toolCallId;
    const config = this.host.getSessionConfig(sessionId);
    const extractedPlan = extractPlanText(params.toolCall, config);
    const planText = extractedPlan?.text;
    const currentPlanMode = config
      ? (parseNonPlanDaemonMode(
          describeApprovalMode(config).planExecutionMode,
        ) ?? 'default')
      : 'default';

    const canOfferSubSession =
      this.host.canCreateSubSession(sessionId) &&
      typeof planText === 'string' &&
      planText.trim().length > 0 &&
      planText.length <= MAX_SUB_SESSION_PROMPT_CHARS;

    const options: PermissionOption[] = [
      {
        optionId: PLAN_RESTORE_PREVIOUS_OPTION_ID,
        name: `Execute plan (${currentPlanMode})`,
        kind: 'allow_once',
      },
      ...(canOfferSubSession
        ? [
            {
              optionId: PLAN_SUB_SESSION_OPTION_ID,
              name: 'Execute plan in a new sub-session',
              kind: 'allow_once' as const,
            },
          ]
        : []),
      {
        optionId: PLAN_KEEP_PLANNING_OPTION_ID,
        name: 'No, keep planning',
        kind: 'reject_once',
      },
    ];

    const existingContent = [...(params.toolCall.content ?? [])];
    const last = existingContent.at(-1);
    let content: ToolCallContent[];
    if (planText === undefined) {
      content = existingContent;
    } else if (extractedPlan?.replacedFallback && existingContent.length > 0) {
      content = [
        ...existingContent.slice(0, -1),
        { type: 'content', content: { type: 'text', text: planText } },
      ];
    } else if (
      last?.type === 'content' &&
      last.content.type === 'text' &&
      last.content.text === planText
    ) {
      content = existingContent;
    } else {
      content = [
        ...existingContent,
        { type: 'content', content: { type: 'text', text: planText } },
      ];
    }

    const existingRawInput = isRecord(params.toolCall.rawInput)
      ? params.toolCall.rawInput
      : {};
    const existingMeta = isRecord(params.toolCall._meta)
      ? params.toolCall._meta
      : {};

    const prepared: RequestPermissionRequest = {
      ...params,
      options,
      toolCall: {
        ...params.toolCall,
        kind: 'switch_mode',
        content,
        rawInput:
          planText !== undefined
            ? { ...existingRawInput, plan: planText }
            : existingRawInput,
        _meta: {
          ...existingMeta,
          toolName: EXIT_PLAN_MODE_DAEMON_TOOL_NAME,
        },
      },
    };

    const rawResponse = (await send(prepared)) as RequestPermissionResponse &
      Record<string, unknown>;

    if (!this.isTurnCurrent(sessionKey, turnEpoch)) {
      return { outcome: { outcome: 'cancelled' } };
    }

    if (rawResponse.outcome.outcome !== 'selected') {
      return { outcome: { outcome: 'cancelled' } };
    }

    const chosen = rawResponse.outcome.optionId;
    if (chosen === PLAN_KEEP_PLANNING_OPTION_ID || chosen === 'cancel') {
      return { outcome: { outcome: 'cancelled' } };
    }

    if (chosen === PLAN_SUB_SESSION_OPTION_ID) {
      return this.handleExecuteInSubSession(
        sessionId,
        sessionKey,
        turnEpoch,
        toolCallId,
        planText,
        rawResponse,
      );
    }

    const liveConfig = this.host.getSessionConfig(sessionId);
    if (liveConfig && !liveConfig.isPlanMode()) {
      return { outcome: { outcome: 'cancelled' } };
    }
    const livePlanMode = liveConfig
      ? parseNonPlanDaemonMode(
          describeApprovalMode(liveConfig).planExecutionMode,
        )
      : currentPlanMode;

    const isRestoreChoice =
      chosen === PLAN_RESTORE_PREVIOUS_OPTION_ID || chosen === 'allow';
    const expected = rawResponse['expectedPlanExecutionMode'];
    if (
      livePlanMode !== undefined &&
      (isRestoreChoice
        ? typeof expected !== 'string' || expected !== livePlanMode
        : expected !== undefined &&
          (typeof expected !== 'string' || expected !== livePlanMode))
    ) {
      return { outcome: { outcome: 'cancelled' } };
    }

    const requestedModeRaw = rawResponse['planExecutionMode'];
    let targetMode: NonPlanDaemonMode | undefined;
    if (requestedModeRaw !== undefined) {
      targetMode = parseNonPlanDaemonMode(requestedModeRaw);
      if (!targetMode) {
        return { outcome: { outcome: 'cancelled' } };
      }
    } else if (isRestoreChoice) {
      targetMode = livePlanMode ?? 'default';
    } else {
      targetMode = parseExplicitExitMode(chosen);
      if (!targetMode) {
        return { outcome: { outcome: 'cancelled' } };
      }
    }

    this.pendingExitModes.set(normalizeSessionId(sessionId), targetMode);
    return {
      outcome: {
        outcome: 'selected',
        optionId: toHarnessExitPlanOptionId(targetMode),
      },
    };
  }

  private async handleExecuteInSubSession(
    sessionId: string,
    sessionKey: string,
    turnEpoch: number,
    toolCallId: string | undefined,
    planText: string | undefined,
    rawResponse: RequestPermissionResponse & Record<string, unknown>,
  ): Promise<RequestPermissionResponse> {
    const meta = isRecord(rawResponse._meta) ? rawResponse._meta : undefined;
    const planApprovalId = meta?.['planApprovalId'];
    if (
      typeof planApprovalId !== 'string' ||
      planApprovalId.length === 0 ||
      !planText ||
      planText.trim().length === 0 ||
      planText.length > MAX_SUB_SESSION_PROMPT_CHARS ||
      !this.host.canCreateSubSession(sessionId)
    ) {
      return { outcome: { outcome: 'cancelled' } };
    }

    let childSessionId: string | undefined;
    let message: string;
    let status: 'completed' | 'failed' = 'completed';
    try {
      const created = await this.host.createPlanSubSession(sessionId, {
        prompt: planText,
        completion: 'sent',
        planApprovalId,
      });
      childSessionId = created.sessionId;
      message = `Implementation started in [sub-session ${childSessionId.slice(0, 8)}](qwen-session://${childSessionId}). This session remains in plan mode.`;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      message = `Could not confirm the sub-session launch: ${reason} Remaining in plan mode. Check for a running sub-session before requesting approval again.`;
      status = 'failed';
    }

    // If the originating turn was cancelled or settled while createPlanSubSession
    // was in flight, do not emit stale updates, mark completion, or interrupt a
    // newer turn.
    if (!this.isTurnCurrent(sessionKey, turnEpoch)) {
      return { outcome: { outcome: 'cancelled' } };
    }

    if (toolCallId) {
      await this.host
        .emitSessionUpdate({
          sessionId,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId,
            status,
            kind: 'switch_mode',
            rawOutput: {
              type: 'plan_summary',
              message,
              plan: planText,
              planApprovalId,
              ...(childSessionId ? { childSessionId } : {}),
            },
            content: [
              {
                type: 'content',
                content: { type: 'text', text: message },
              },
            ],
            _meta: { toolName: EXIT_PLAN_MODE_DAEMON_TOOL_NAME },
          },
        })
        .catch(() => {});
      const key = toolKey(sessionId, toolCallId);
      if (
        !this.suppressedToolUpdates.has(key) &&
        this.suppressedToolUpdates.size >= MAX_SUPPRESSED_TOOL_UPDATES
      ) {
        const oldest = this.suppressedToolUpdates.values().next().value;
        if (oldest !== undefined) this.suppressedToolUpdates.delete(oldest);
      }
      this.suppressedToolUpdates.add(key);
    }

    if (!this.isTurnCurrent(sessionKey, turnEpoch)) {
      return { outcome: { outcome: 'cancelled' } };
    }

    this.subSessionCompletedTurns.add(sessionKey);
    // Fire-and-forget: awaiting interrupt inside canUseTool could deadlock on
    // the in-flight tool permission call.
    void this.host.interruptTurn(sessionId).catch(() => {});
    return { outcome: { outcome: 'cancelled' } };
  }
}
