/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  BackgroundShellRegistry,
  ShellTask,
} from '@qwen-code/qwen-code-core/services/backgroundShellRegistry.js';
import type {
  MonitorRegistry,
  MonitorTask,
} from '@qwen-code/qwen-code-core/services/monitorRegistry.js';
import { FORCE_STOP_SHELL } from '@qwen-code/qwen-code-core/services/shellExecutionService.js';
import { ONE_SHOT_WAIT_LIMIT_MINUTES } from '@qwen-code/qwen-code-core/tools/shell-background-guidance.js';
import { truncateNotificationLabel } from '@qwen-code/qwen-code-core/utils/terminalSafe.js';

interface TaskStart {
  taskId: string;
  toolUseId?: string;
  description: string;
}

export interface TaskNotice {
  taskId: string;
  toolUseId?: string;
  todoWorkChainId?: string;
  /** `running` for an event of a monitor, which goes on. */
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  displayText: string;
  modelText: string;
  /** The model asked for this end and needs no notice. */
  stoppedByModel: boolean;
}

type TaskEvent = { start: TaskStart } | { notice: TaskNotice };

/** The background commands and monitors that a one-shot run waits for. */
export class OneShotTasks {
  private readonly waitedMs = new Map<string, number>();
  /** Why the run stopped a task, by its id. */
  private readonly overdue = new Map<string, string>();
  private readonly pendingEvents: TaskEvent[] = [];
  private listener?: (event: TaskEvent) => void;

  constructor(
    private readonly shells: BackgroundShellRegistry,
    private readonly monitors: MonitorRegistry,
  ) {
    const onShellStart = ({ shellId, toolUseId, description }: ShellTask) =>
      this.publish({ start: { taskId: shellId, toolUseId, description } });
    shells.setRegisterCallback(onShellStart);
    for (const shell of shells.getAll()) {
      if (!shell.notified) onShellStart(shell);
    }
    shells.setNotificationCallback((displayText, modelText, meta) => {
      const isOverdue = this.overdue.has(meta.shellId);
      this.publishNotice({
        ...meta,
        taskId: meta.shellId,
        displayText,
        modelText,
        stoppedByModel: meta.status === 'cancelled' && !isOverdue,
      });
    });
    monitors.setRegisterCallback(({ monitorId, toolUseId, description }) =>
      this.publish({ start: { taskId: monitorId, toolUseId, description } }),
    );
    monitors.setNotificationCallback((displayText, modelText, meta) =>
      this.publishNotice({
        ...meta,
        taskId: meta.monitorId,
        displayText,
        modelText,
        stoppedByModel: false,
      }),
    );
    monitors.setStatusChangeCallback((monitor) => {
      // The stop tool cancels a monitor without a notice.
      if (monitor?.status !== 'cancelled' || !monitor.notified) return;
      if (monitor.ownerAgentId) return;
      this.publishNotice({
        taskId: monitor.monitorId,
        toolUseId: monitor.toolUseId,
        status: monitor.status,
        displayText: `Monitor "${truncateNotificationLabel(monitor.description)}" was cancelled.`,
        modelText: '',
        stoppedByModel: true,
      });
    });
  }

  listen(
    onStart: (task: TaskStart) => void,
    onNotice: (notice: TaskNotice) => void,
  ): void {
    this.shells.waitsForExit = true;
    this.listener = (event) => {
      if ('start' in event) onStart(event.start);
      else onNotice(event.notice);
    };
    for (const event of this.pendingEvents.splice(0)) this.listener(event);
  }

  private publish(event: TaskEvent): void {
    if (this.listener) this.listener(event);
    else this.pendingEvents.push(event);
  }

  private publishNotice(notice: TaskNotice): void {
    const reason =
      notice.status === 'running' ? undefined : this.overdue.get(notice.taskId);
    if (reason) {
      process.stderr.write(`${reason}\n`);
      notice.modelText += `\n${reason}`;
    }
    this.publish({ notice });
  }

  /** The monitor of a subagent belongs to that agent, which waits for it. */
  private runningMonitors(): MonitorTask[] {
    return this.monitors.getRunning().filter((m) => !m.ownerAgentId);
  }

  hasRunningMonitor(): boolean {
    return this.runningMonitors().length > 0;
  }

  hasRunning(): boolean {
    return this.shells.hasRunningEntries() || this.hasRunningMonitor();
  }

  /** Counts time in which the run only waited, and stops what is overdue. */
  addWait(ms: number): void {
    for (const shell of this.shells.getAll()) {
      const { shellId, abortController } = shell;
      if (shell.status !== 'running' || abortController.signal.aborted) {
        continue;
      }
      if (!this.isOverdue(shellId, ms, 'background command', shell)) continue;
      this.shells.requestCancel(shellId, undefined, FORCE_STOP_SHELL);
      if (!abortController.signal.aborted) this.overdue.delete(shellId);
    }
    for (const monitor of this.runningMonitors()) {
      if (this.isOverdue(monitor.monitorId, ms, 'monitor', monitor)) {
        this.monitors.cancel(monitor.monitorId);
      }
    }
  }

  private isOverdue(
    taskId: string,
    ms: number,
    kind: string,
    { description }: { description: string },
  ): boolean {
    const waitedMs = (this.waitedMs.get(taskId) ?? 0) + ms;
    this.waitedMs.set(taskId, waitedMs);
    if (waitedMs < ONE_SHOT_WAIT_LIMIT_MINUTES * 60_000) return false;
    this.overdue.set(
      taskId,
      `Stopped ${kind} "${truncateNotificationLabel(description)}" after waiting ${ONE_SHOT_WAIT_LIMIT_MINUTES} minutes for it.`,
    );
    return true;
  }

  /** Unlike the `abortAll` of the shells, this reports each that it stops. */
  stopAll(): void {
    this.shells.settlePendingExits();
    for (const { shellId } of this.shells.getAll()) {
      // Stop the full process group while its wrapper is still running.
      this.shells.requestCancel(shellId, undefined, FORCE_STOP_SHELL);
      this.shells.cancel(shellId, Date.now());
    }
    this.monitors.abortAll();
  }

  close(): void {
    this.shells.waitsForExit = false;
    this.shells.setRegisterCallback(undefined);
    this.shells.setNotificationCallback(undefined);
    this.monitors.setRegisterCallback(undefined);
    this.monitors.setNotificationCallback(undefined);
    this.monitors.setStatusChangeCallback(undefined);
    // The pipes of a monitor would keep the process alive.
    this.monitors.abortAll({ notify: false });
    this.listener = undefined;
  }
}
