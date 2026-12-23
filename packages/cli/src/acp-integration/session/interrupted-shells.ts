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
    for await (const file of await opendir(dir)) {
      const id = /^shell-(bg_[0-9a-f]{8})\.status$/.exec(file.name)?.[1];
      if (!id || !file.isFile()) continue;
      const entry = readEvictedShellTaskFromDisk(dir, id);
      if (!entry?.interruptedBy) continue;
      if (!recorded) {
        // A paged replay may omit the completion. Consult the active chain
        // only if this session actually has an interrupted shell.
        recorded = new Set();
        for (const record of await recorder.readActiveTranscriptChain()) {
          if (
            record.subtype !== 'background_task_completed' &&
            record.subtype !== 'notification'
          )
            continue;
          const payload = record.systemPayload;
          if (
            payload &&
            'backgroundTask' in payload &&
            payload.backgroundTask?.kind === 'shell'
          ) {
            recorded.add(payload.backgroundTask.taskId);
          }
        }
      }
      if (recorded.has(id)) continue;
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
