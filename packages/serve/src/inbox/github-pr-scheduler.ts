/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import {
  githubPrTaskKey,
  normalizeGitHubPrTask,
  type GitHubPrTask,
} from './events.js';
import {
  PrTaskFailure,
  prFailureCode,
  type GitHubPrLedger,
  type GitHubPrRecord,
  loadGitHubPrLedger,
  MAX_CLOSED,
  MAX_TASKS,
  saveGitHubPrLedger,
  sweepGitHubPrTempFiles,
} from './github-pr-store.js';

export const MAX_RECHECK_ATTEMPTS = 5;

export type GitHubPrRunTask = GitHubPrTask & {
  taskId: string;
  modelServiceId: string;
};
export interface GitHubPrSchedulerOptions {
  file: string;
  maxConcurrentTasks: number;
  recheck(
    task: GitHubPrRunTask & { sessionId?: string },
    signal: AbortSignal,
  ): Promise<'current' | 'stale' | 'blocked' | 'closed' | 'merged'>;
  run(
    task: GitHubPrRunTask,
    signal: AbortSignal,
    onSession: (sessionId: string) => Promise<void>,
  ): Promise<void>;
}

function prKey(repository: string, prNumber: number) {
  if (
    !Number.isSafeInteger(prNumber) ||
    prNumber <= 0 ||
    repository.length > 512
  )
    throw new Error('Invalid GitHub PR identity');
  return githubPrTaskKey(repository, prNumber, 'review').slice(
    0,
    -':review'.length,
  );
}

function matches(task: GitHubPrRecord, key: string) {
  return task.taskKey === `${key}:${task.payload.action}`;
}

function active(task: GitHubPrRecord) {
  return (
    task.state === 'queued' ||
    task.state === 'running' ||
    task.state === 'cancel_requested'
  );
}

export class GitHubPrScheduler {
  private readonly workers = new Map<string, AbortController>();
  private readonly retries = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly attempts = new Map<string, number>();
  private writes = Promise.resolve();
  private stopped = false;
  private constructor(
    private readonly options: GitHubPrSchedulerOptions,
    private readonly ledger: GitHubPrLedger,
  ) {}

  static async recover(
    options: GitHubPrSchedulerOptions,
  ): Promise<GitHubPrScheduler> {
    const limit = options.maxConcurrentTasks;
    if (!Number.isInteger(limit) || limit < 1 || limit > 16)
      throw new Error('Invalid maxConcurrentTasks');
    await sweepGitHubPrTempFiles(options.file);
    const ledger = await loadGitHubPrLedger(options.file);
    const scheduler = new GitHubPrScheduler({ ...options }, ledger);
    for (const task of ledger.tasks) {
      if (task.state !== 'blocked' || task.reason !== 'guard') continue;
      const closed = ledger.closed.find((entry) => matches(task, entry.key));
      if (closed || task.previousOpen) {
        task.state = 'canceled';
        task.reason = closed?.reason ?? 'restarted';
      }
    }
    const seen = new Set<string>();
    for (const task of [...ledger.tasks].reverse()) {
      if (!active(task)) continue;
      const closed = ledger.closed.find((entry) => matches(task, entry.key));
      if (task.state === 'cancel_requested' || closed || task.previousOpen) {
        task.state = 'canceled';
        task.reason ??= closed?.reason ?? 'restarted';
      } else if (task.reason === 'new_head' || seen.has(task.taskKey)) {
        task.state = 'superseded';
        task.reason = 'new_head';
      } else {
        seen.add(task.taskKey);
        if (task.state === 'running') {
          task.state = 'queued';
          task.taskId = randomUUID();
        }
      }
    }
    if (ledger.tasks.length) await scheduler.persist();
    scheduler.pump();
    return scheduler;
  }

  snapshot() {
    return structuredClone({
      tasks: this.ledger.tasks,
      closed: this.ledger.closed,
      stopped: this.stopped,
    });
  }

  isClosed(repository: string, prNumber: number): boolean {
    const key = prKey(repository, prNumber);
    return this.ledger.closed.some(
      (entry) => entry.key === key && entry.reason === 'closed',
    );
  }

  hasBlockedGuard(
    repository: string,
    prNumber: number,
    headSha: string,
  ): boolean {
    const key = prKey(repository, prNumber);
    return this.ledger.tasks.some(
      (task) =>
        matches(task, key) &&
        task.state === 'blocked' &&
        task.reason === 'guard' &&
        task.payload.headSha === headSha,
    );
  }

  isCurrent(taskId: string): boolean {
    return (
      !this.stopped &&
      this.ledger.tasks.some(
        (task) =>
          task.taskId === taskId && task.state === 'running' && !task.reason,
      )
    );
  }

  async enqueue(
    input: GitHubPrTask,
    modelServiceId: string,
    confirmedOpen = false,
  ): Promise<void> {
    this.checkOpen();
    const task = normalizeGitHubPrTask({ ...input.payload, kind: input.kind });
    const { repository, prNumber, headSha, deliveryId } = task.payload;
    const key = prKey(repository, prNumber);
    if (
      task.kind !== 'pr_push' ||
      !modelServiceId.trim() ||
      [headSha, deliveryId, modelServiceId].some((value) => value.length > 512)
    )
      throw new Error('Invalid GitHub PR push');
    const { tasks, closed, deliveries } = this.ledger;
    if (
      deliveries.some(([k, id]) => k === task.taskKey && id === deliveryId) ||
      tasks.some(
        (t) =>
          t.taskKey === task.taskKey && t.payload.deliveryId === deliveryId,
      )
    )
      return this.writes;
    const marker = closed.find((entry) => entry.key === key);
    const reopening = confirmedOpen && marker?.reason === 'closed';
    const same = tasks.filter(
      (t) => t.taskKey === task.taskKey && !t.previousOpen,
    );
    const blocked = confirmedOpen
      ? !marker &&
        same.find(
          (t) =>
            t.payload.headSha === headSha &&
            t.state === 'blocked' &&
            t.reason === 'guard',
        )
      : undefined;
    if (blocked) {
      blocked.state = 'queued';
      blocked.payload = task.payload;
      blocked.modelServiceId = modelServiceId.trim();
      delete blocked.reason;
      this.clearRetry(blocked.taskId);
      deliveries.push([task.taskKey, deliveryId]);
      if (deliveries.length > 2048) deliveries.shift();
      await this.persist();
      this.pump();
      return;
    }
    if (confirmedOpen) {
      for (const old of same) {
        if (old.payload.headSha === headSha) continue;
        if (old.state === 'queued') old.state = 'superseded';
        else if (old.state === 'blocked' && old.reason === 'guard') {
          old.state = 'superseded';
          old.reason = 'new_head';
        } else if (old.state === 'running') old.reason = 'new_head';
      }
    }
    const duplicate = same.some(
      (t) =>
        t.payload.headSha === headSha &&
        t.state !== 'blocked' &&
        t.state !== 'failed' &&
        !(
          confirmedOpen &&
          !t.dispatched &&
          (t.state === 'superseded' ||
            (t.state === 'running' && t.reason === 'new_head'))
        ),
    );
    if (reopening || (!duplicate && !marker)) {
      const pending = same.find((t) => t.state === 'queued');
      if (tasks.length === MAX_TASKS) {
        const index = tasks.findIndex((t) => !active(t) || t === pending);
        if (index < 0) throw new Error('GitHub PR queue full');
        const [evicted] = tasks.splice(index, 1);
        this.clearRetry(evicted!.taskId);
      }
      if (reopening) this.clearClosed(key);
      for (const old of same) {
        if (old.state === 'queued') old.state = 'superseded';
        else if (old.state === 'blocked' && old.reason === 'guard')
          old.state = 'superseded';
        else if (old.state !== 'running') continue;
        old.reason = 'new_head';
        this.clearRetry(old.taskId);
      }
      tasks.push({
        kind: task.kind,
        payload: task.payload,
        taskKey: task.taskKey,
        taskId: randomUUID(),
        modelServiceId: modelServiceId.trim(),
        state: 'queued',
      });
    }
    deliveries.push([task.taskKey, deliveryId]);
    if (deliveries.length > 2048) deliveries.shift();
    await this.persist();
    this.pump();
  }

  async close(
    repository: string,
    prNumber: number,
    reason: 'closed' | 'merged' = 'closed',
  ): Promise<void> {
    this.checkOpen();
    const key = prKey(repository, prNumber);
    const { tasks, closed } = this.ledger;
    const existing = closed.find((entry) => entry.key === key);
    if (existing) {
      if (existing.reason === reason || existing.reason === 'merged') {
        const stuck = tasks.filter(
          (task) =>
            matches(task, key) &&
            task.state === 'blocked' &&
            task.reason === 'guard',
        );
        if (!stuck.length) return this.writes;
        for (const task of stuck) {
          task.state = 'canceled';
          task.reason = existing.reason;
          this.clearRetry(task.taskId);
        }
        await this.persist();
        return;
      }
      closed.splice(closed.indexOf(existing), 1);
      closed.push({ key, reason });
    } else {
      if (closed.length >= MAX_CLOSED) {
        const index = closed.findIndex((entry) => entry.reason === 'closed');
        const [evicted] = closed.splice(index < 0 ? 0 : index, 1);
        if (evicted) this.markPreviousOpen(evicted.key);
      }
      closed.push({ key, reason });
    }
    this.markPreviousOpen(key);
    for (const task of tasks) {
      if (!matches(task, key)) continue;
      if (task.state === 'blocked' && task.reason === 'guard') {
        task.state = 'canceled';
        task.reason = reason;
        this.clearRetry(task.taskId);
        continue;
      }
      if (!active(task)) continue;
      task.state = task.state === 'queued' ? 'canceled' : 'cancel_requested';
      task.reason = reason;
      this.clearRetry(task.taskId);
    }
    const saved = this.persist();
    for (const [taskKey, controller] of this.workers) {
      if (taskKey.startsWith(`${key}:`)) controller.abort();
    }
    await saved;
  }

  async reopen(repository: string, prNumber: number): Promise<void> {
    this.checkOpen();
    if (!this.clearClosed(prKey(repository, prNumber))) return this.writes;
    await this.persist();
  }

  private clearClosed(key: string) {
    const index = this.ledger.closed.findIndex(
      (entry) => entry.key === key && entry.reason === 'closed',
    );
    if (index < 0) return false;
    this.ledger.closed.splice(index, 1);
    this.markPreviousOpen(key);
    return true;
  }

  private markPreviousOpen(key: string) {
    for (const task of this.ledger.tasks) {
      if (matches(task, key)) task.previousOpen = true;
    }
  }

  dispose(): Promise<void> {
    this.stop();
    return this.writes;
  }

  private clearRetry(taskId: string) {
    const timer = this.retries.get(taskId);
    if (timer) clearTimeout(timer);
    this.retries.delete(taskId);
    this.attempts.delete(taskId);
  }

  private stop() {
    this.stopped = true;
    for (const controller of this.workers.values()) controller.abort();
    for (const timer of this.retries.values()) clearTimeout(timer);
    this.retries.clear();
    this.attempts.clear();
  }

  private checkOpen() {
    if (this.stopped) throw new Error('GitHub PR scheduler stopped');
  }

  private persist() {
    this.writes = this.writes.then(async () => {
      try {
        await saveGitHubPrLedger(
          this.options.file,
          JSON.stringify(this.ledger),
        );
      } catch (error) {
        this.stop();
        throw error;
      }
    });
    return this.writes;
  }

  private pump() {
    if (this.stopped) return;
    for (const task of this.ledger.tasks) {
      if (this.workers.size >= this.options.maxConcurrentTasks) return;
      if (
        task.state !== 'queued' ||
        this.workers.has(task.taskKey) ||
        this.retries.has(task.taskId)
      )
        continue;
      const controller = new AbortController();
      this.workers.set(task.taskKey, controller);
      void this.execute(task, controller.signal).then(
        () => {
          this.workers.delete(task.taskKey);
          this.pump();
        },
        () => {
          this.stop();
        },
      );
    }
  }

  private async execute(task: GitHubPrRecord, signal: AbortSignal) {
    const { kind, payload, taskKey, taskId, modelServiceId } = task;
    const input = {
      kind,
      payload: { ...payload },
      taskKey,
      taskId,
      modelServiceId,
    };
    await this.writes;
    if (this.stopped || task.state !== 'queued') return;
    let verdict;
    try {
      verdict = await this.options.recheck(
        { ...structuredClone(input), sessionId: task.sessionId },
        signal,
      );
    } catch {
      if (this.stopped || signal.aborted || task.state !== 'queued') return;
      const attempt = (this.attempts.get(taskId) ?? 0) + 1;
      if (attempt >= MAX_RECHECK_ATTEMPTS) {
        this.attempts.delete(taskId);
        task.state = 'blocked';
        task.reason = 'guard';
        return this.persist();
      }
      this.attempts.set(taskId, attempt);
      let marked = false;
      if (task.reason === undefined) {
        task.reason = 'guard';
        marked = true;
      }
      const delay =
        attempt === 1 ? 0 : Math.min(60_000, 1_000 * 2 ** (attempt - 2));
      const timer = setTimeout(() => {
        this.retries.delete(taskId);
        if (task.state !== 'queued') this.attempts.delete(taskId);
        this.pump();
      }, delay);
      timer.unref();
      this.retries.set(taskId, timer);
      if (marked) await this.persist();
      return;
    }
    this.attempts.delete(taskId);
    if (this.stopped || task.state !== 'queued') return;
    if (verdict === 'closed' || verdict === 'merged')
      return this.close(payload.repository, payload.prNumber, verdict);
    if (verdict !== 'current') {
      task.state = verdict === 'stale' ? 'superseded' : 'blocked';
      task.reason = 'guard';
      return this.persist();
    }
    task.state = 'running';
    delete task.sessionId;
    delete task.reason;
    await this.persist();
    if (this.stopped) return;
    let failed = false;
    let failureCode: GitHubPrRecord['failureCode'];
    if (this.isCurrent(taskId)) {
      task.dispatched = true;
      // Queue the write without yielding before run or extending ownership
      // after it returns. A write failure stops the scheduler in persist().
      void this.persist().catch(() => undefined);
      try {
        await this.options.run(input, signal, async (sessionId) => {
          if (!this.isCurrent(taskId))
            throw new Error('Task no longer current');
          if (!sessionId.trim() || sessionId.length > 512)
            throw new Error('Invalid session ID');
          task.sessionId = sessionId;
          await this.persist();
        });
      } catch (error) {
        failed = true;
        if (error instanceof PrTaskFailure)
          failureCode = prFailureCode.safeParse(error.code).data;
      }
    }
    if (this.stopped) return;
    if (signal.aborted) task.state = 'canceled';
    else if (task.reason === 'new_head') task.state = 'superseded';
    else {
      task.state = failed ? 'failed' : 'succeeded';
      task.reason = 'worker';
      if (failureCode) task.failureCode = failureCode;
    }
    await this.persist();
  }
}
