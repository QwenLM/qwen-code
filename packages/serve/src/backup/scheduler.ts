/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export interface BackupJob {
  id: string;
  name: string;
  type: 'directory' | 'oss';
  intervalMinutes: number;
  run(signal: AbortSignal): Promise<void>;
}

export function isValidBackupInterval(intervalMinutes: number): boolean {
  return (
    Number.isInteger(intervalMinutes) &&
    intervalMinutes >= 1 &&
    intervalMinutes * 60_000 <= 0x7fffffff
  );
}

export type BackupWarning =
  | 'Invalid id'
  | 'Invalid type'
  | 'Invalid name'
  | 'Invalid intervalMinutes'
  | 'Duplicate id (all matching schedules disabled)'
  | 'Possible backup source loss'
  | 'Backup failed'
  | 'Backup cancelled'
  | 'Backup shutdown timeout';

interface State {
  controller?: AbortController;
  job: BackupJob;
  status: 'idle' | 'running' | 'failed';
  lastSuccessAt?: number;
  timer?: NodeJS.Timeout;
  pending?: Promise<void>;
}

export class BackupScheduler {
  readonly #states = new Map<string, State>();
  #phase: 'waiting' | 'active' | 'closed' = 'waiting';

  #closing?: Promise<void>;
  readonly #onWarning?: (id: string, category: BackupWarning) => void;

  constructor(
    jobs: readonly BackupJob[],
    onWarning?: (id: string, category: BackupWarning) => void,
  ) {
    this.#onWarning = onWarning;
    const seen = new Map<string, number>();
    const duplicateReported = new Set<string>();
    for (const [index, job] of jobs.entries()) {
      const { id, name, intervalMinutes } = job;
      const position = `#${index + 1}`;
      if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(id)) {
        this.#warn(position, 'Invalid id');
        continue;
      }
      if (job.type !== 'directory' && job.type !== 'oss') {
        this.#warn(position, 'Invalid type');
        continue;
      }
      if (
        typeof name !== 'string' ||
        !/^[\p{L}\p{N} _-]{1,80}$/u.test(name) ||
        !name.trim()
      ) {
        this.#warn(position, 'Invalid name');
        continue;
      }
      if (!isValidBackupInterval(intervalMinutes)) {
        this.#warn(position, 'Invalid intervalMinutes');
        continue;
      }
      const first = seen.get(id);
      if (first !== undefined) {
        if (!duplicateReported.has(id)) {
          duplicateReported.add(id);
          this.#warn(
            `#${first}`,
            'Duplicate id (all matching schedules disabled)',
          );
        }
        this.#warn(position, 'Duplicate id (all matching schedules disabled)');
        this.#states.delete(id);
        continue;
      }
      seen.set(id, index + 1);
      this.#states.set(id, { job, status: 'idle' });
    }
  }

  start() {
    if (this.#phase !== 'waiting') return;
    this.#phase = 'active';
    for (const [id, state] of this.#states) {
      state.timer = setInterval(
        () => this.run(id),
        state.job.intervalMinutes * 60_000,
      );
      state.timer.unref();
    }
  }

  list() {
    return Array.from(
      this.#states.values(),
      ({ job, status, lastSuccessAt }) => ({
        id: job.id,
        name: job.name,
        type: job.type,
        intervalMinutes: job.intervalMinutes,
        status,
        ...(lastSuccessAt === undefined ? {} : { lastSuccessAt }),
      }),
    );
  }

  run(id: string) {
    if (this.#phase !== 'active') return 'unavailable';
    const state = this.#states.get(id);
    if (!state) return 'unknown';
    if (state.pending) return 'busy';
    state.status = 'running';
    state.controller = new AbortController();
    const { signal } = state.controller;
    state.pending = Promise.resolve()
      .then(() => state.job.run(signal))
      .then(
        () => {
          if (!state.pending) return;
          state.lastSuccessAt = Date.now();
          state.status = 'idle';
        },
        (error: unknown) => {
          if (!state.pending) return;
          state.status = 'failed';
          if (
            error instanceof Error &&
            error.message === 'Possible backup source loss'
          ) {
            this.#warn(id, 'Possible backup source loss');
          } else {
            this.#warn(
              id,
              signal.aborted ? 'Backup cancelled' : 'Backup failed',
            );
          }
        },
      )
      .finally(() => {
        state.pending = undefined;
        state.controller = undefined;
      });
    return 'accepted';
  }

  #warn(id: string, category: BackupWarning) {
    void Promise.resolve()
      .then(() => this.#onWarning?.(id, category))
      .catch(() => {});
  }

  close() {
    this.#phase = 'closed';
    return (this.#closing ??= this.#drain());
  }

  async #drain() {
    const states = [...this.#states.values()];
    for (const state of states) clearInterval(state.timer);
    const abort = setTimeout(() => {
      for (const state of states) state.controller?.abort();
    }, 1000);
    let deadline: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      deadline = setTimeout(resolve, 2000);
    });
    try {
      await Promise.race([
        Promise.all(states.map((state) => state.pending)),
        timeout,
      ]);
    } finally {
      clearTimeout(abort);
      clearTimeout(deadline);
    }
    for (const [id, state] of this.#states) {
      if (!state.pending) continue;
      state.pending = undefined;
      state.controller = undefined;
      state.status = 'failed';
      this.#warn(id, 'Backup shutdown timeout');
    }
  }
}
