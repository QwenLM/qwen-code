/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  BackgroundShellRegistry,
  ShellNotificationMeta,
  ShellTask,
} from '@qwen-code/qwen-code-core/services/backgroundShellRegistry.js';
import { ONE_SHOT_WAIT_LIMIT_MINUTES } from '@qwen-code/qwen-code-core/tools/shell-background-guidance.js';
import { truncateNotificationLabel } from '@qwen-code/qwen-code-core/utils/terminalSafe.js';

export interface ShellNotice {
  displayText: string;
  modelText: string;
  meta: ShellNotificationMeta;
  /** The model asked for this end and needs no notice. */
  stoppedByModel: boolean;
}

/** The background commands of a one-shot run, which waits for them. */
export class OneShotShells {
  private readonly waitedMs = new Map<string, number>();
  /** Why the run stopped a command, by its id. */
  private readonly overdue = new Map<string, string>();

  constructor(private readonly registry: BackgroundShellRegistry) {}

  listen(
    onStart: (shell: ShellTask) => void,
    onEnd: (notice: ShellNotice) => void,
  ): void {
    this.registry.waitsForExit = true;
    this.registry.setRegisterCallback(onStart);
    // A SessionStart message can have started commands before the prompt.
    for (const shell of this.registry.getAll()) {
      if (!shell.notified) onStart(shell);
    }
    this.registry.setNotificationCallback((displayText, modelText, meta) => {
      const reason = this.overdue.get(meta.shellId);
      onEnd({
        displayText,
        modelText: reason ? `${modelText}\n${reason}` : modelText,
        meta,
        stoppedByModel: meta.status === 'cancelled' && !reason,
      });
    });
  }

  hasRunning(): boolean {
    return this.registry.hasRunningEntries();
  }

  /** Counts time in which the run only waited, and stops what is overdue. */
  addWait(ms: number): void {
    for (const shell of this.registry.getAll()) {
      const { shellId, abortController } = shell;
      if (shell.status !== 'running' || abortController.signal.aborted) {
        continue;
      }
      const waitedMs = (this.waitedMs.get(shellId) ?? 0) + ms;
      this.waitedMs.set(shellId, waitedMs);
      if (waitedMs < ONE_SHOT_WAIT_LIMIT_MINUTES * 60_000) continue;
      this.registry.requestCancel(shellId);
      // One that has already exited is not cancelled.
      if (!abortController.signal.aborted) continue;
      const reason = `Stopped background command "${truncateNotificationLabel(shell.description)}" after waiting ${ONE_SHOT_WAIT_LIMIT_MINUTES} minutes for it.`;
      this.overdue.set(shellId, reason);
      process.stderr.write(`${reason}\n`);
    }
  }

  /** Unlike `abortAll`, this reports each command that it stops. */
  stopAll(): void {
    this.registry.settlePendingExits();
    for (const { shellId } of this.registry.getAll()) {
      this.registry.cancel(shellId, Date.now());
    }
  }

  close(): void {
    this.registry.setRegisterCallback(undefined);
    this.registry.setNotificationCallback(undefined);
  }
}
