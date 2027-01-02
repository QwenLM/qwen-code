/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  restoreWorktreeContext,
  WorktreeRestoreRefusedError,
} from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import { MessageType, type HistoryItemWithoutId } from '../types.js';

interface ResumeWorktreeConfig {
  getSessionId(): string;
  getShellExecutionSandbox?(): unknown;
  getWorktreeRoot?(): string | undefined;
}

interface WorktreePathService {
  getWorktreeSessionPath(sessionId: string): string;
}

interface WorktreeRestoreSink {
  addItem(item: HistoryItemWithoutId, timestamp: number): void;
}

export async function restoreResumedWorktreeContext(
  config: ResumeWorktreeConfig,
  sessionService: WorktreePathService,
  sessionId: string,
  sink: WorktreeRestoreSink,
): Promise<string | null> {
  if (
    config.getSessionId() !== sessionId ||
    config.getShellExecutionSandbox?.()
  ) {
    return null;
  }
  try {
    const restored = await restoreWorktreeContext(
      sessionService.getWorktreeSessionPath(sessionId),
      (err) => {
        if (config.getSessionId() !== sessionId) {
          return;
        }
        if (err instanceof WorktreeRestoreRefusedError) {
          sink.addItem(
            { type: MessageType.WARNING, text: err.message },
            Date.now(),
          );
          return;
        }
        // eslint-disable-next-line no-console
        console.debug('worktree session restore warning:', err);
      },
      sessionId,
      config.getWorktreeRoot?.(),
    );
    if (config.getSessionId() !== sessionId || !restored.contextMessage) {
      return null;
    }
    sink.addItem(
      { type: MessageType.INFO, text: restored.contextMessage },
      Date.now(),
    );
    return restored.contextMessage;
  } catch (error) {
    // Best-effort: failures here only affect UI hint visibility,
    // not the resumed conversation itself.
    // eslint-disable-next-line no-console
    console.debug('worktree session restore failed:', error);
    return null;
  }
}
