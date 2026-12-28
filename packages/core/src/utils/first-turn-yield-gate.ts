/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createDebugLogger } from './debugLogger.js';

const log = createDebugLogger('FIRST_TURN_YIELD_GATE');
export const DEFAULT_FIRST_TURN_YIELD_CEILING_MS = 2_000;
export const FIRST_TURN_GIT_STATUS_MAX_WAIT_MS = 0;
export const FIRST_TURN_YIELD_DRAIN_DELAY_MS = 15;
export type FirstTurnYieldState = 'idle' | 'armed' | 'released';
let armedCount = 0;
export const isFirstTurnYieldActive = (): boolean => armedCount > 0;

export class FirstTurnYieldGate {
  private state: FirstTurnYieldState = 'idle';
  private queue: Array<() => unknown> = [];
  private timer?: ReturnType<typeof setTimeout>;
  private drain?: ReturnType<typeof setTimeout>;
  private disposed = false;
  constructor(
    private readonly ceilingMs = DEFAULT_FIRST_TURN_YIELD_CEILING_MS,
    private readonly onError?: (err: unknown) => void,
  ) {}
  getState = (): FirstTurnYieldState => this.state;
  isArmed = (): boolean => this.state === 'armed';
  arm(): void {
    if (this.disposed || this.state !== 'idle') return;
    this.state = 'armed';
    armedCount += 1;
    const ms = this.ceilingMs > 0 ? Math.floor(this.ceilingMs) : 2_000;
    (this.timer = setTimeout(() => this.release(), ms)).unref?.();
  }
  release(): void {
    if (this.state === 'released') return;
    if (this.state === 'armed') armedCount = Math.max(0, armedCount - 1);
    this.state = 'released';
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.disposed || !this.queue.length || this.drain) return;
    (this.drain = setTimeout(() => {
      this.drain = undefined;
      for (const fn of this.queue.splice(0)) if (!this.disposed) this.run(fn);
    }, FIRST_TURN_YIELD_DRAIN_DELAY_MS)).unref?.();
  }
  runAfterDispatch(fn: () => unknown): void {
    if (!this.disposed)
      if (this.state === 'armed') this.queue.push(fn);
      else this.run(fn);
  }
  dispose(): void {
    this.disposed = true;
    this.queue.length = 0;
    if (this.drain) clearTimeout(this.drain);
    this.drain = undefined;
    this.release();
  }
  private run(fn: () => unknown): void {
    const fail = (e: unknown) => (this.onError ?? log.warn.bind(log))(e);
    try {
      void Promise.resolve(fn()).catch(fail);
    } catch (e) {
      fail(e);
    }
  }
}
