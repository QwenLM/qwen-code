/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { lstat, opendir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Config } from '@qwen-code/qwen-code-core';
import { readEvictedShellTaskFromDisk } from '@qwen-code/qwen-code-core/services/backgroundShellRegistry.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import type { Session } from './Session.js';

const logger = createDebugLogger('ACP_SHELL_RESTORE');

function launchedShellId(output: string): string | undefined {
  return (
    /^Background shell started\.\r?\nid: (bg_[0-9a-f]{8})(?:\r?\n|$)/.exec(
      output,
    )?.[1] ??
    /^Foreground command "[\s\S]*" was moved to the background as (bg_[0-9a-f]{8}), without being interrupted, so that a message from the user could reach you\.\r?\nStatus: /.exec(
      output,
    )?.[1] ??
    /^Foreground command "[\s\S]*" promoted to background as (bg_[0-9a-f]{8})\.\r?\nStatus: /.exec(
      output,
    )?.[1]
  );
}

export async function reportInterruptedShells(
  config: Config,
  session: Session,
): Promise<void> {
  if (config.getSessionExecutionEngine?.() === 'managed') return;
  try {
    const recorder = config.getChatRecordingService();
    if (!recorder) return;
    const root = join(config.storage.getProjectTempDir(), 'background-shells');
    const dir = join(root, config.getSessionId());
    if (
      dirname(dir) !== root ||
      !(await lstat(root)).isDirectory() ||
      !(await lstat(dir)).isDirectory()
    )
      return;
    let recorded: Set<string> | undefined;
    let launchIds: Set<string> | undefined;
    let receiptByCallId: Map<string, string> | undefined;
    let resultCallIds: Set<string> | undefined;
    let calledIds: Set<string> | undefined;
    for await (const file of await opendir(dir)) {
      const id = /^shell-(bg_[0-9a-f]{8})\.status$/.exec(file.name)?.[1];
      if (!id || !file.isFile()) continue;
      const entry = readEvictedShellTaskFromDisk(dir, id);
      if (!entry?.interruptedBy) continue;
      if (!recorded) {
        // A paged replay may omit the completion. Consult the active chain
        // only if this session actually has an interrupted shell.
        recorded = new Set();
        launchIds = new Set();
        receiptByCallId = new Map();
        resultCallIds = new Set();
        calledIds = new Set();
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
            for (const part of record.message?.parts ?? []) {
              const response = part.functionResponse;
              if (!response) continue;
              const partCallIds = [
                ...(typeof response.id === 'string' ? [response.id] : []),
                ...(typeof resultCallId === 'string' ? [resultCallId] : []),
              ];
              for (const callId of partCallIds) resultCallIds.add(callId);
              const output = (
                response.response as { output?: unknown } | undefined
              )?.output;
              const launchId =
                typeof output === 'string'
                  ? launchedShellId(output)
                  : undefined;
              if (!launchId) continue;
              launchIds.add(launchId);
              for (const callId of partCallIds) {
                const prior = receiptByCallId.get(callId);
                receiptByCallId.set(
                  callId,
                  prior === undefined || prior === launchId
                    ? launchId
                    : 'ambiguous',
                );
              }
            }
          } else if (record.type === 'assistant') {
            for (const part of record.message?.parts ?? []) {
              const callId = part.functionCall?.id;
              if (typeof callId === 'string') calledIds.add(callId);
            }
          }
        }
      }
      if (recorded.has(id)) continue;
      // A rewind removes the launch from the active chain while the sidecar
      // remains on disk; do not resurrect an unrelated interrupted task.
      let anchored = launchIds?.has(id) ?? false;
      if (!anchored && entry.toolUseId) {
        const receipt = receiptByCallId?.get(entry.toolUseId);
        if (receipt !== undefined) {
          anchored = receipt === id;
        } else if (!resultCallIds?.has(entry.toolUseId)) {
          anchored = calledIds?.has(entry.toolUseId) ?? false;
        }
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
      await session.sendUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: displayText },
        _meta: {
          source: 'background_task_completed',
          qwenDiscreteMessage: true,
          backgroundTask,
        },
      });
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      logger.debug('Could not restore shell interruptions', error);
  }
}
