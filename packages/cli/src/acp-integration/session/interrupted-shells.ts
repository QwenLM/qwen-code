/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { lstat, opendir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { META_KEYS } from '@qwen-code/acp-protocol/child/meta-keys.js';
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import type { Config } from '@qwen-code/qwen-code-core';
import { readEvictedShellTaskFromDisk } from '@qwen-code/qwen-code-core/services/backgroundShellRegistry.js';
import { canonicalToolName } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';

const logger = createDebugLogger('ACP_SHELL_RESTORE');
const SHELL_TOOL_NAME = 'run_shell_command';
const AGENT_TOOL_NAME = 'agent';
const WORKFLOW_TOOL_NAME = 'workflow';
const TOOL_CALL_TOOL_NAME = 'tool_call';
const SHELL_STATUS_PATTERN = /^shell-(bg_[0-9a-f]{8})\.status$/;
const SHELL_REPORTED_PATTERN = /^shell-(bg_[0-9a-f]{8})\.reported$/;
const SHELL_ID_PATTERN = /^bg_[0-9a-f]{8}$/;

function normalizedToolName(name: unknown): string | undefined {
  if (typeof name !== 'string' || !name) return undefined;
  return canonicalToolName(name).toLowerCase();
}

function toolCallArgs(
  functionCall:
    | {
        name?: unknown;
        args?: unknown;
        arguments?: unknown;
      }
    | undefined,
): Record<string, unknown> | undefined {
  if (!functionCall) return undefined;
  const raw = functionCall.args ?? functionCall.arguments;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  if (normalizedToolName(functionCall.name) === TOOL_CALL_TOOL_NAME) {
    const inner = (raw as { arguments?: unknown }).arguments;
    return inner && typeof inner === 'object' && !Array.isArray(inner)
      ? (inner as Record<string, unknown>)
      : undefined;
  }
  return raw as Record<string, unknown>;
}

function callsToolNamed(
  functionCall:
    | {
        name?: unknown;
        args?: unknown;
        arguments?: unknown;
      }
    | undefined,
  toolName: string,
): boolean {
  if (!functionCall) return false;
  if (normalizedToolName(functionCall.name) === toolName) return true;
  if (normalizedToolName(functionCall.name) !== TOOL_CALL_TOOL_NAME) {
    return false;
  }
  const raw = functionCall.args ?? functionCall.arguments;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  return normalizedToolName((raw as { name?: unknown }).name) === toolName;
}

function preservesTurnPromptId(record: {
  subtype?: unknown;
  deliveredTurn?: unknown;
  teammateTurn?: unknown;
}): boolean {
  if (
    record.subtype === 'mid_turn_user_message' ||
    record.subtype === 'agent_mention' ||
    record.subtype === 'agent_message' ||
    record.subtype === 'realtime_message'
  ) {
    return true;
  }
  return (
    record.subtype === 'notification' &&
    record.deliveredTurn !== true &&
    record.teammateTurn !== true
  );
}

function launchedShellIdFromDisplay(display: unknown): string | undefined {
  let text: string | undefined;
  if (typeof display === 'string') {
    text = display;
  } else if (display && typeof display === 'object') {
    if ((display as { type?: unknown }).type === 'shell_result') {
      return undefined;
    }
    if (
      'text' in display &&
      typeof (display as { text?: unknown }).text === 'string'
    ) {
      text = (display as { text: string }).text;
    }
  }
  if (!text) return undefined;
  const trimmed = text.trim();
  return (
    /^Background shell (bg_[0-9a-f]{8}) started(?: \([^)]*\))?\.$/.exec(
      trimmed,
    )?.[1] ?? /^Promoted to background: (bg_[0-9a-f]{8})$/.exec(trimmed)?.[1]
  );
}

function launchedShellId(output: string): string | undefined {
  const direct =
    /^Background shell started\.\r?\nid: (bg_[0-9a-f]{8})(?:\r?\n|$)/.exec(
      output,
    );
  if (direct) return direct[1];
  const promoted =
    /^Foreground command "[\s\S]*" (?:was moved to the background as (bg_[0-9a-f]{8}), without being interrupted, so that a message from the user could reach you\.|promoted to background as (bg_[0-9a-f]{8})\.)\r?\nStatus: /.exec(
      output,
    );
  return promoted?.[1] ?? promoted?.[2];
}

export interface InterruptedShellNotice {
  taskId: string;
  displayText: string;
  backgroundTask: {
    taskId: string;
    kind: 'shell';
    status: 'cancelled';
    toolUseId?: string;
    displayOnly: true;
  };
  update: SessionUpdate;
}

export function recordInterruptedShellNotice(
  config: Config,
  notice: InterruptedShellNotice,
): void {
  try {
    config.getChatRecordingService()?.recordBackgroundTaskCompleted({
      displayText: notice.displayText,
      backgroundTask: notice.backgroundTask,
    });
  } catch (error) {
    logger.debug('Could not record shell interruption', error);
  }
}

export async function markInterruptedShellReported(
  config: Config,
  taskId: string,
): Promise<boolean> {
  if (!SHELL_ID_PATTERN.test(taskId)) return false;
  try {
    const root = join(config.storage.getProjectTempDir(), 'background-shells');
    const dir = join(root, config.getSessionId());
    if (dirname(dir) !== root) return false;
    await writeFile(join(dir, `shell-${taskId}.reported`), '1\n', {
      flag: 'wx',
      mode: 0o600,
    });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      logger.debug('Could not mark shell interruption reported', error);
      return false;
    }
    return true;
  }
}

export async function collectInterruptedShells(
  config: Config,
): Promise<InterruptedShellNotice[]> {
  const notices: InterruptedShellNotice[] = [];
  if (config.getSessionExecutionEngine?.() === 'managed') return notices;
  try {
    const recorder = config.getChatRecordingService();
    if (!recorder) return notices;
    const root = join(config.storage.getProjectTempDir(), 'background-shells');
    const dir = join(root, config.getSessionId());
    if (
      dirname(dir) !== root ||
      !(await lstat(root)).isDirectory() ||
      !(await lstat(dir)).isDirectory()
    )
      return notices;
    const reported = new Set<string>();
    const statusNames: string[] = [];
    for await (const file of await opendir(dir)) {
      if (!file.isFile()) continue;
      const reportedId = SHELL_REPORTED_PATTERN.exec(file.name)?.[1];
      if (reportedId) {
        reported.add(reportedId);
      } else if (SHELL_STATUS_PATTERN.test(file.name)) {
        statusNames.push(file.name);
      }
    }
    statusNames.sort();
    let recorded: Set<string> | undefined;
    let launchReceipts: Map<string, Set<string>> | undefined;
    let resultCallIds: Set<string> | undefined;
    let calledShellIds: Set<string> | undefined;
    let toolCallIsShell: Map<string, boolean> | undefined;
    const delegations = new Map<
      string,
      Array<{ uuid: string; promptId: string | undefined }>
    >();
    for (const name of statusNames) {
      const id = SHELL_STATUS_PATTERN.exec(name)![1]!;
      if (reported.has(id)) continue;
      const entry = readEvictedShellTaskFromDisk(dir, id);
      if (!entry?.interruptedBy) continue;
      if (!recorded) {
        // A paged replay may omit the completion. Consult the active chain
        // only if this session actually has an interrupted shell.
        recorded = new Set();
        launchReceipts = new Map();
        resultCallIds = new Set();
        calledShellIds = new Set();
        toolCallIsShell = new Map();
        const addReceipt = (taskId: string, callIds: string[]) => {
          const calls = launchReceipts!.get(taskId) ?? new Set<string>();
          for (const callId of callIds) calls.add(callId);
          launchReceipts!.set(taskId, calls);
        };
        let activePromptId: string | undefined;
        for (const record of await recorder.readActiveTranscriptChain()) {
          if (record.type === 'user') {
            if (typeof record.promptId === 'string') {
              activePromptId = record.promptId;
            } else if (!preservesTurnPromptId(record)) {
              activePromptId = undefined;
            }
          }
          const deliveryPayload = record.systemPayload as
            | { deliveredTurn?: unknown }
            | undefined;
          if (
            record.type === 'system' &&
            record.subtype === 'background_notification_delivery' &&
            deliveryPayload?.deliveredTurn === true
          ) {
            activePromptId = undefined;
          }
          if (
            record.subtype === 'background_task_completed' ||
            record.subtype === 'notification'
          ) {
            const payload = record.systemPayload;
            if (
              payload &&
              'backgroundTask' in payload &&
              payload.backgroundTask?.kind === 'shell'
            ) {
              recorded.add(payload.backgroundTask.taskId);
            }
            continue;
          }
          if (record.type === 'tool_result') {
            const resultCallId = record.toolCallResult?.callId;
            if (typeof resultCallId === 'string') {
              resultCallIds.add(resultCallId);
            }
            const displayId = launchedShellIdFromDisplay(
              record.toolCallResult?.resultDisplay,
            );
            for (const part of record.message?.parts ?? []) {
              const response = part.functionResponse;
              if (!response) continue;
              const partCallIds = [
                ...(typeof response.id === 'string' ? [response.id] : []),
                ...(typeof resultCallId === 'string' ? [resultCallId] : []),
              ];
              for (const callId of partCallIds) resultCallIds.add(callId);
              const responseName = normalizedToolName(response.name);
              const bridgedNonShell =
                responseName === TOOL_CALL_TOOL_NAME &&
                partCallIds.some(
                  (callId) => toolCallIsShell?.get(callId) === false,
                );
              if (
                responseName !== SHELL_TOOL_NAME &&
                (responseName !== TOOL_CALL_TOOL_NAME || bridgedNonShell)
              )
                continue;
              const output = (
                response.response as { output?: unknown } | undefined
              )?.output;
              const launchId =
                (typeof output === 'string'
                  ? launchedShellId(output)
                  : undefined) ?? displayId;
              if (launchId) addReceipt(launchId, partCallIds);
            }
          } else if (record.type === 'assistant') {
            const promptId =
              record.promptId ??
              record.backgroundTurn?.turnId ??
              activePromptId;
            for (const part of record.message?.parts ?? []) {
              const functionCall = part.functionCall;
              const callId = functionCall?.id;
              if (typeof callId !== 'string') continue;
              if (callsToolNamed(functionCall, SHELL_TOOL_NAME)) {
                if (toolCallArgs(functionCall)?.['is_background'] === true) {
                  calledShellIds.add(callId);
                }
              } else if (
                callsToolNamed(functionCall, AGENT_TOOL_NAME) ||
                callsToolNamed(functionCall, WORKFLOW_TOOL_NAME)
              ) {
                const calls = delegations.get(callId) ?? [];
                calls.push({ uuid: record.uuid, promptId });
                delegations.set(callId, calls);
              }
              if (
                normalizedToolName(functionCall?.name) === TOOL_CALL_TOOL_NAME
              ) {
                toolCallIsShell?.set(
                  callId,
                  callsToolNamed(functionCall, SHELL_TOOL_NAME),
                );
              }
            }
          }
        }
      }
      if (recorded.has(id)) continue;
      // A rewind removes the launch from the active chain while the sidecar
      // remains on disk; do not resurrect an unrelated interrupted task.
      const receiptCalls = launchReceipts?.get(id);
      const truncatedIds = new Set(entry.truncatedIds);
      const hasTruncatedOwnerId =
        truncatedIds.has('ownerAgentId') ||
        truncatedIds.has('ownerPromptId') ||
        truncatedIds.has('ownerCallId') ||
        truncatedIds.has('ownerRecordUuid');
      const hasTruncatedToolUseId = truncatedIds.has('toolUseId');
      let anchored = false;
      if (entry.ownerAgentId) {
        if (!hasTruncatedOwnerId) {
          // Inner shell call ids belong to the subagent. Only its root
          // delegation can identify the launch in the main transcript.
          const calls = entry.ownerCallId
            ? delegations.get(entry.ownerCallId)
            : undefined;
          const owner = entry.ownerRecordUuid
            ? calls?.find((call) => call.uuid === entry.ownerRecordUuid)
            : calls?.at(-1);
          // Cron records omit the turn id and a legacy launch context may have
          // no prompt id. The exact assistant record UUID anchors those cases;
          // legacy sidecars without a UUID stay turn-bound.
          anchored =
            owner !== undefined &&
            (owner.promptId !== undefined && entry.ownerPromptId !== undefined
              ? owner.promptId === entry.ownerPromptId
              : entry.ownerRecordUuid !== undefined);
        }
      } else if (receiptCalls) {
        anchored =
          !hasTruncatedToolUseId &&
          (!entry.toolUseId ||
            receiptCalls.size === 0 ||
            receiptCalls.has(entry.toolUseId));
      } else if (
        entry.toolUseId &&
        !hasTruncatedToolUseId &&
        !resultCallIds?.has(entry.toolUseId)
      ) {
        anchored = calledShellIds?.has(entry.toolUseId) ?? false;
      }
      if (!anchored) continue;
      const reason =
        entry.interruptedBy === 'daemon_shutdown'
          ? 'daemon shutdown'
          : 'session close';
      const displayText = `Background shell ${id} was interrupted by ${reason}.`;
      const backgroundTask = {
        taskId: id,
        kind: 'shell' as const,
        status: 'cancelled' as const,
        ...(entry.toolUseId !== undefined && !hasTruncatedToolUseId
          ? { toolUseId: entry.toolUseId }
          : {}),
        displayOnly: true as const,
      };
      notices.push({
        taskId: id,
        displayText,
        backgroundTask,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: displayText },
          _meta: {
            source: 'background_task_completed',
            [META_KEYS.discreteMessage]: true,
            backgroundTask,
          },
        },
      });
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      logger.debug('Could not restore shell interruptions', error);
  }
  return notices;
}
