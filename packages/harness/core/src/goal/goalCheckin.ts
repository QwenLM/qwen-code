/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { type Goal, GoalStatus } from './types.js';
import { isTerminalStatus, type UnifiedTask } from '../tasks/unified-task.js';
import { runLogger } from '../utils/runLogger.js';
import { escapeXml } from '../constants/xmlTags.js';
import { wrapUntrustedObjective } from './template-renderer.js';

const BASE_INTERVAL = 30 * 60_000;
const BUSY_RECHECK_INTERVAL = 60_000;
const IDLE_CHECKIN_LIMIT = 3;

export interface GoalCheckinRuntime {
  getTasks(): readonly UnifiedTask[];
  isBusy(): boolean;
  hasPendingInput(sessionId: string): boolean;
  hasPendingNotification(sessionId: string): boolean;
  enqueue(sessionId: string, text: string): void;
}

interface CheckinState {
  goalId: string;
  deferredSince?: number;
  lastDeferralPassAt?: number;
  checkinCount: number;
  idleCheckinCount: number;
}

export function getGoalWaitingTasks(
  tasks: readonly UnifiedTask[],
  sessionId: string,
): UnifiedTask[] {
  return tasks.filter((task) => {
    if (task.sessionId !== undefined && task.sessionId !== sessionId)
      return false;
    if (isTerminalStatus(task.status)) return false;
    switch (task.type) {
      case 'monitor_ws':
      case 'local_bash':
      case 'local_workflow':
      case 'local_agent':
        return true;
      case 'in_process_teammate':
        return !task.isIdle;
      default:
        return false;
    }
  });
}

/** 检查数据独立于磁盘 Goal；同一 active Goal 的 refresh 不重置等待。 */
export class GoalCheckin {
  private state?: CheckinState;
  private timer?: ReturnType<typeof setTimeout>;
  private runtime?: GoalCheckinRuntime;

  constructor(
    private readonly sessionId: string,
    private readonly getActiveGoal: () => Promise<Goal | null>,
  ) {}

  syncGoal(goal: Goal | null): void {
    if (goal?.status === GoalStatus.Active && goal.id === this.state?.goalId)
      return;
    this.cancelTimer();
    this.state =
      goal?.status === GoalStatus.Active
        ? { goalId: goal.id, checkinCount: 0, idleCheckinCount: 0 }
        : undefined;
  }

  bindRuntime(runtime: GoalCheckinRuntime | undefined): void {
    this.cancelTimer();
    this.runtime = runtime;
    this.schedule();
  }

  dispose(): void {
    this.bindRuntime(undefined);
    this.state = undefined;
  }

  noteHumanInput(): void {
    if (this.state) this.state.idleCheckinCount = 0;
    this.schedule();
  }

  onStop(goal: Goal, tasks: readonly UnifiedTask[]): string | undefined {
    this.cancelTimer();
    const state = this.state!;
    if (!tasks.length) {
      state.deferredSince = undefined;
      state.lastDeferralPassAt = undefined;
      state.checkinCount = 0;
      return undefined;
    }
    const now = Date.now();
    this.startBatch(state, tasks, now);
    const elapsedMs = now - state.deferredSince!;
    state.lastDeferralPassAt = now;
    let text: string | undefined;
    if (elapsedMs >= this.interval(state)) {
      this.recordCheckin(state, now, false);
      text = this.render(goal, tasks, elapsedMs, false).body;
      this.log(state, 'turn_end', elapsedMs);
    }
    this.schedule();
    return text;
  }

  private interval(state: CheckinState): number {
    return BASE_INTERVAL * 2 ** Math.min(state.checkinCount, 2);
  }

  private startBatch(
    state: CheckinState,
    tasks: readonly UnifiedTask[],
    now: number,
  ): boolean {
    const earliestStart = Math.min(...tasks.map((task) => task.startTime));
    const newBatch =
      tasks.length > 0 &&
      state.lastDeferralPassAt !== undefined &&
      earliestStart > state.lastDeferralPassAt &&
      now - state.lastDeferralPassAt > BASE_INTERVAL;
    if (state.deferredSince !== undefined && !newBatch) return false;
    state.deferredSince = now;
    state.checkinCount = 0;
    state.lastDeferralPassAt = now;
    return true;
  }

  private recordCheckin(state: CheckinState, now: number, idle: boolean): void {
    state.deferredSince = now;
    state.lastDeferralPassAt = now;
    state.checkinCount++;
    if (idle) state.idleCheckinCount++;
  }

  private cancelTimer(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private schedule(delay?: number): void {
    this.cancelTimer();
    const state = this.state;
    if (!this.runtime || state?.deferredSince === undefined) return;
    const elapsed =
      state.idleCheckinCount >= IDLE_CHECKIN_LIMIT
        ? 0
        : Date.now() - state.deferredSince;
    this.timer = setTimeout(
      () => {
        void this.tick();
      },
      delay ?? Math.max(BUSY_RECHECK_INTERVAL, this.interval(state) - elapsed),
    );
    this.timer.unref();
  }

  private async tick(): Promise<void> {
    this.timer = undefined;
    const state = this.state;
    const runtime = this.runtime;
    if (!state || !runtime) return;
    try {
      const goal = await this.getActiveGoal();
      // 读取 Goal 可能等待已有状态变更；关闭或替换后不能投递给旧会话。
      if (
        !goal ||
        goal.id !== state.goalId ||
        state.deferredSince === undefined ||
        this.state !== state ||
        this.runtime !== runtime
      )
        return;
      if (state.idleCheckinCount >= IDLE_CHECKIN_LIMIT) {
        this.schedule();
        return;
      }
      if (runtime.isBusy() || runtime.hasPendingInput(this.sessionId)) {
        this.schedule(BUSY_RECHECK_INTERVAL);
        return;
      }
      const tasks = getGoalWaitingTasks(runtime.getTasks(), this.sessionId);
      if (!tasks.length && runtime.hasPendingNotification(this.sessionId)) {
        this.schedule(BUSY_RECHECK_INTERVAL);
        return;
      }
      const now = Date.now();
      if (this.startBatch(state, tasks, now)) {
        this.schedule();
        return;
      }
      const elapsedMs = now - state.deferredSince!;
      this.recordCheckin(state, now, true);
      const { summary, body } = this.render(
        goal,
        tasks,
        elapsedMs,
        state.idleCheckinCount === IDLE_CHECKIN_LIMIT,
      );
      runtime.enqueue(
        this.sessionId,
        `<task-notification>\n<summary>${summary}</summary>\n${body}\n</task-notification>`,
      );
      this.log(state, 'idle', elapsedMs);
    } catch (error) {
      runLogger.error('[GoalCheckin] Failed to check background work', error);
    }
    this.schedule();
  }

  private render(
    goal: Goal,
    tasks: readonly UnifiedTask[],
    elapsedMs: number,
    finalIdleCheckin: boolean,
  ): { summary: string; body: string } {
    const taskLines = tasks.map((task) =>
      escapeXml(
        `- ${task.publicId ?? task.id} (${task.type}, ${task.status}): ${task.description.replace(/\s+/g, ' ').trim()}`.slice(0, 120),
      ),
    );
    const minutes = Math.max(1, Math.round(elapsedMs / 60_000));
    const summary = tasks.length
      ? 'Goal check-in: background work still running'
      : 'Goal check-in: background work no longer running';
    const work = tasks.length
      ? `Background tasks still awaiting completion:\n${taskLines.join('\n')}\nCheck their actual progress and whether they are still needed for the goal. If they are progressing, briefly report their state and keep waiting. If they are stuck or no longer needed, address that and continue toward the goal. A paused task may need attention; do not assume it is making progress.`
      : 'The background tasks you were waiting for have ended or stopped without reporting back. Inspect their results and continue toward the active goal.';
    return {
      summary: `${summary}${finalIdleCheckin ? ' · idle check-ins paused until your next message' : ''}`,
      body: `${wrapUntrustedObjective(goal.objective)}\nThis goal is still active. Its evaluation has been deferred for ${minutes} min while waiting for background work.\n${work}\nContinue any useful work toward the goal, or keep waiting if appropriate. A wait timeout alone does not mean the task failed; do not restart it merely because a wait timed out.${finalIdleCheckin ? '\nThis is the final automatic idle check-in. No more idle check-ins will be sent until the user sends a new message. Task notifications can still arrive.' : ''}`,
    };
  }

  private log(
    state: CheckinState,
    trigger: 'turn_end' | 'idle',
    elapsedMs: number,
  ): void {
    runLogger.log('[GoalCheckin]', {
      sessionId: this.sessionId,
      goalId: state.goalId,
      trigger,
      elapsedMs,
      checkinCount: state.checkinCount,
      idleCheckinCount: state.idleCheckinCount,
      idle_cap_reached: state.idleCheckinCount >= IDLE_CHECKIN_LIMIT,
    });
  }
}
