/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

interface RefreshWaiter {
  revision: number;
  resolve(): void;
  reject(error: Error): void;
}

/**
 * Builds a private candidate and publishes it synchronously. Requests arriving
 * after a build started need a new build; finishing the old promise is not a
 * refresh barrier for those requests.
 */
export class SkillStateRefresh {
  private requestedRevision = 0;
  private publishedRevision = 0;
  private running = false;
  private disposed = false;
  private failure: Error | undefined;
  private waiters: RefreshWaiter[] = [];

  constructor(private readonly build: () => Promise<() => void>) {}

  get revision(): number {
    return this.publishedRevision;
  }

  request(): Promise<void> {
    if (this.disposed) return Promise.reject(this.closedError());
    const revision = ++this.requestedRevision;
    const result = this.waitFor(revision);
    if (!this.running) {
      this.running = true;
      this.failure = undefined;
      void this.drain();
    }
    return result;
  }

  async wait(): Promise<void> {
    for (;;) {
      if (this.disposed) throw this.closedError();
      if (this.failure && !this.running) throw this.failure;
      const revision = this.requestedRevision;
      await this.waitFor(revision);
      if (revision !== this.requestedRevision) continue;
      this.assertCurrent();
      return;
    }
  }

  assertCurrent(): void {
    if (this.disposed) throw this.closedError();
    if (this.failure) throw this.failure;
    if (this.publishedRevision !== this.requestedRevision) {
      throw new Error(
        'Skill settings are still refreshing. Retry after reload_skills completes.',
      );
    }
  }

  dispose(): void {
    this.disposed = true;
    this.rejectWaiters(this.closedError());
  }

  private closedError(): Error {
    return new Error('Skill settings session has closed.');
  }

  private waitFor(revision: number): Promise<void> {
    if (revision <= this.publishedRevision) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      this.waiters.push({ revision, resolve, reject });
    });
  }

  private rejectWaiters(error: Error): void {
    for (const waiter of this.waiters.splice(0)) waiter.reject(error);
  }

  private async drain(): Promise<void> {
    try {
      while (
        !this.disposed &&
        this.publishedRevision < this.requestedRevision
      ) {
        const revision = this.requestedRevision;
        let publish: () => void;
        try {
          publish = await this.build();
        } catch (error) {
          if (this.disposed) return;
          // A newer accepted input can fix a failure in the obsolete candidate.
          if (revision !== this.requestedRevision) continue;
          this.failure = new Error(
            `Skill settings refresh failed: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error },
          );
          this.rejectWaiters(this.failure);
          return;
        }
        if (this.disposed) return;
        if (revision !== this.requestedRevision) continue;
        try {
          publish();
        } catch (error) {
          this.failure =
            error instanceof Error ? error : new Error(String(error));
          this.rejectWaiters(this.failure);
          return;
        }
        this.publishedRevision = revision;
        this.failure = undefined;
        const completed = this.waiters.filter(
          (waiter) => waiter.revision <= revision,
        );
        this.waiters = this.waiters.filter(
          (waiter) => waiter.revision > revision,
        );
        for (const waiter of completed) waiter.resolve();
      }
    } finally {
      this.running = false;
    }
  }
}
