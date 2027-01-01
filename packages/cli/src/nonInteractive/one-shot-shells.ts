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
import { FORCE_STOP_SHELL } from '@qwen-code/qwen-code-core/services/shellExecutionService.js';
import { ONE_SHOT_WAIT_LIMIT_MINUTES } from '@qwen-code/qwen-code-core/tools/shell-background-guidance.js';
import { truncateNotificationLabel } from '@qwen-code/qwen-code-core/utils/terminalSafe.js';

export interface ShellNotice {
  displayText: string;
  modelText: string;
  meta: ShellNotificationMeta;
  /** The model asked for this end and needs no notice. */
  stoppedByModel: boolean;
}

type ShellStart = Pick<ShellTask, 'shellId' | 'toolUseId' | 'description'>;
type ShellEvent = { start: ShellStart } | { end: ShellNotice };

/** The background commands of a one-shot run, which waits for them. */
export class OneShotShells {
  private readonly waitedMs = new Map<string, number>();
  /** Why the run stopped a command, by its id. */
  private readonly overdue = new Map<string, string>();
  private readonly pendingEvents: ShellEvent[] = [];
  private listener?: (event: ShellEvent) => void;

  constructor(private readonly registry: BackgroundShellRegistry) {
    const onStart = ({ shellId, toolUseId, description }: ShellTask) =>
      this.publish({ start: { shellId, toolUseId, description } });
    this.registry.setRegisterCallback(onStart);
    for (const shell of this.registry.getAll()) {
      if (!shell.notified) onStart(shell);
    }
    this.registry.setNotificationCallback((displayText, modelText, meta) => {
      const reason = this.overdue.get(meta.shellId);
      if (reason) process.stderr.write(`${reason}\n`);
      this.publish({
        end: {
          displayText,
          modelText: reason ? `${modelText}\n${reason}` : modelText,
          meta,
          stoppedByModel: meta.status === 'cancelled' && !reason,
        },
      });
    });
  }

  listen(
    onStart: (shell: ShellStart) => void,
    onEnd: (notice: ShellNotice) => void,
  ): void {
    this.registry.waitsForExit = true;
    this.listener = (event) => {
      if ('start' in event) onStart(event.start);
      else onEnd(event.end);
    };
    for (const event of this.pendingEvents.splice(0)) this.listener(event);
  }

  private publish(event: ShellEvent): void {
    if (this.listener) this.listener(event);
    else this.pendingEvents.push(event);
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
      const reason = `Stopped background command "${truncateNotificationLabel(shell.description)}" after waiting ${ONE_SHOT_WAIT_LIMIT_MINUTES} minutes for it.`;
      this.overdue.set(shellId, reason);
      this.registry.requestCancel(shellId, undefined, FORCE_STOP_SHELL);
      if (!abortController.signal.aborted) this.overdue.delete(shellId);
    }
  }

  /** Unlike `abortAll`, this reports each command that it stops. */
  stopAll(): void {
    this.registry.settlePendingExits();
    for (const { shellId } of this.registry.getAll()) {
      // Stop the full process group while its wrapper is still running.
      this.registry.requestCancel(shellId, undefined, FORCE_STOP_SHELL);
      this.registry.cancel(shellId, Date.now());
    }
  }

  close(): void {
    this.registry.waitsForExit = false;
    this.registry.setRegisterCallback(undefined);
    this.registry.setNotificationCallback(undefined);
    this.listener = undefined;
  }
}
