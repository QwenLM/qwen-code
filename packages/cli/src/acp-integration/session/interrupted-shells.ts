/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { lstat, opendir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { META_KEYS } from '@qwen-code/acp-protocol/child/meta-keys.js';
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import type { Config } from '@qwen-code/qwen-code-core';
import {
  getAgentMetaPath,
  readAgentMeta,
} from '@qwen-code/qwen-code-core/agents/agent-transcript.js';
import { readEvictedShellTaskFromDisk } from '@qwen-code/qwen-code-core/services/backgroundShellRegistry.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import type { Session } from './Session.js';

const logger = createDebugLogger('ACP_SHELL_RESTORE');
const SHELL_TOOL_NAME = 'run_shell_command';
const AGENT_TOOL_NAME = 'agent';
const TOOL_CALL_TOOL_NAME = 'tool_call';

function isAgentFunctionCall(functionCall: {
  name?: unknown;
  args?: unknown;
  arguments?: unknown;
}): boolean {
  if (functionCall.name === AGENT_TOOL_NAME) return true;
  if (functionCall.name !== TOOL_CALL_TOOL_NAME) return false;
  const raw = functionCall.args ?? functionCall.arguments;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  return (raw as { name?: unknown }).name === AGENT_TOOL_NAME;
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

function resolveAgentParentCallId(
  config: Config,
  ownerAgentId: string,
  cache: Map<string, string | undefined>,
): string | undefined {
  if (cache.has(ownerAgentId)) return cache.get(ownerAgentId);
  const projectDir = config.storage.getProjectDir();
  const sessionId = config.getSessionId();
  let current: string | undefined = ownerAgentId;
  let parentCallId: string | undefined;
  const visited = new Set<string>();
  while (current && !visited.has(current)) {
    visited.add(current);
    const meta = readAgentMeta(
      getAgentMetaPath(projectDir, sessionId, current),
    );
    if (
      !meta ||
      meta.agentId !== current ||
      meta.parentSessionId !== sessionId
    ) {
      break;
    }
    if (meta.parentAgentId === null) {
      if (typeof meta.toolUseId === 'string' && meta.toolUseId) {
        parentCallId = meta.toolUseId;
      }
      break;
    }
    if (typeof meta.parentAgentId !== 'string' || !meta.parentAgentId) break;
    current = meta.parentAgentId;
  }
  cache.set(ownerAgentId, parentCallId);
  return parentCallId;
}

export interface InterruptedShellNotice {
  displayText: string;
  update: SessionUpdate;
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
    let recorded: Set<string> | undefined;
    let launchReceipts: Map<string, Set<string>> | undefined;
    let resultCallIds: Set<string> | undefined;
    let calledShellIds: Set<string> | undefined;
    let calledAgentIds: Set<string> | undefined;
    let parentCallIds: Map<string, string | undefined> | undefined;
    for await (const file of await opendir(dir)) {
      const id = /^shell-(bg_[0-9a-f]{8})\.status$/.exec(file.name)?.[1];
      if (!id || !file.isFile()) continue;
      const entry = readEvictedShellTaskFromDisk(dir, id);
      if (!entry?.interruptedBy) continue;
      if (!recorded) {
        // A paged replay may omit the completion. Consult the active chain
        // only if this session actually has an interrupted shell.
        recorded = new Set();
        launchReceipts = new Map();
        resultCallIds = new Set();
        calledShellIds = new Set();
        calledAgentIds = new Set();
        parentCallIds = new Map();
        const addReceipt = (taskId: string, callIds: string[]) => {
          const calls = launchReceipts!.get(taskId) ?? new Set<string>();
          for (const callId of callIds) calls.add(callId);
          launchReceipts!.set(taskId, calls);
        };
        for (const record of await recorder.readActiveTranscriptChain()) {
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
              if (response.name !== SHELL_TOOL_NAME) continue;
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
            for (const part of record.message?.parts ?? []) {
              const callId = part.functionCall?.id;
              if (typeof callId !== 'string') continue;
              if (part.functionCall?.name === SHELL_TOOL_NAME) {
                calledShellIds.add(callId);
              } else if (
                part.functionCall &&
                isAgentFunctionCall(part.functionCall)
              ) {
                calledAgentIds.add(callId);
              }
            }
          }
        }
      }
      if (recorded.has(id)) continue;
      // A rewind removes the launch from the active chain while the sidecar
      // remains on disk; do not resurrect an unrelated interrupted task.
      const receiptCalls = launchReceipts?.get(id);
      let anchored = false;
      if (receiptCalls) {
        anchored =
          !entry.toolUseId ||
          receiptCalls.size === 0 ||
          receiptCalls.has(entry.toolUseId);
      }
      if (
        !anchored &&
        receiptCalls === undefined &&
        entry.toolUseId &&
        !resultCallIds?.has(entry.toolUseId)
      ) {
        anchored = calledShellIds?.has(entry.toolUseId) ?? false;
      }
      if (!anchored && entry.ownerAgentId) {
        const parentCallId = resolveAgentParentCallId(
          config,
          entry.ownerAgentId,
          parentCallIds!,
        );
        anchored =
          parentCallId !== undefined &&
          (calledAgentIds?.has(parentCallId) ?? false);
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
        status: 'cancelled',
        toolUseId: entry.toolUseId,
        displayOnly: true as const,
      };
      recorder.recordBackgroundTaskCompleted({ displayText, backgroundTask });
      notices.push({
        displayText,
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

export async function reportInterruptedShells(
  config: Config,
  session: Session,
): Promise<void> {
  for (const notice of await collectInterruptedShells(config)) {
    try {
      await session.sendUpdate(notice.update);
    } catch (error) {
      logger.debug('Could not deliver shell interruption', error);
    }
  }
}
