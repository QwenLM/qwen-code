/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { BackgroundShellRegistry } from '@qwen-code/qwen-code-core/services/backgroundShellRegistry.js';
import { ONE_SHOT_WAIT_LIMIT_MINUTES } from '@qwen-code/qwen-code-core/tools/shell-background-guidance.js';
import { truncateNotificationLabel } from '@qwen-code/qwen-code-core/utils/terminalSafe.js';

export const ONE_SHOT_SHELL_TIMEOUT = Symbol('one-shot shell timeout');

export function shellWaitTimeoutMessage(description: string): string {
  return `Stopped background command "${truncateNotificationLabel(description)}" after waiting ${ONE_SHOT_WAIT_LIMIT_MINUTES} minutes for it.`;
}

export class OneShotShellWait {
  private readonly deadlines = new Map<string, number>();
  private elapsed = 0;
  private lastSample = performance.now();
  private wasBusy = false;
  private activeToolExecutions = 0;
  private timer?: ReturnType<typeof setInterval>;

  constructor(
    private readonly shells: BackgroundShellRegistry,
    private readonly hasOtherWork: () => boolean,
  ) {}

  beginIdleWait(): void {
    this.update();
    for (const { shellId, status } of this.shells.getAll()) {
      if (status === 'running' && !this.deadlines.has(shellId)) {
        this.deadlines.set(
          shellId,
          this.elapsed + ONE_SHOT_WAIT_LIMIT_MINUTES * 60_000,
        );
      }
    }
    this.timer ??= setInterval(() => this.update(), 100);
  }

  async withToolExecution<T>(execute: () => Promise<T>): Promise<T> {
    this.update();
    this.activeToolExecutions++;
    this.wasBusy = true;
    try {
      return await execute();
    } finally {
      this.activeToolExecutions--;
      this.update();
    }
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    this.deadlines.clear();
  }

  private update(): void {
    const now = performance.now();
    const busy = this.activeToolExecutions > 0 || this.hasOtherWork();
    // Do not charge the sample that crosses a busy/idle transition.
    if (!this.wasBusy && !busy) this.elapsed += now - this.lastSample;
    this.lastSample = now;
    this.wasBusy = busy;
    for (const [id, deadline] of this.deadlines) {
      const entry = this.shells.get(id);
      if (entry?.status !== 'running') {
        this.deadlines.delete(id);
      } else if (
        !busy &&
        this.elapsed >= deadline &&
        this.shells.requestCancel(id, undefined, ONE_SHOT_SHELL_TIMEOUT)
      ) {
        process.stderr.write(`${shellWaitTimeoutMessage(entry.description)}\n`);
      }
    }
  }
}
