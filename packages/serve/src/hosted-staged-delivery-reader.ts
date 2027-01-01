/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ManagedDeliveryEntry } from '@qwen-code/qwen-code-core/managed-runtime/managed-delivery-entry.js';
import { writeStderrLineSafe } from './support/utils/stdioHelpers.js';

const MIN_PAUSE_MS = 1_000;
const MAX_PAUSE_MS = 5_000;

export interface StagedDeliveries {
  readonly entries: ManagedDeliveryEntry[];
  /** Runs that were lost with their Worker process and can write no more. */
  readonly givenUp: readonly string[];
}

export interface StagedDeliverySource {
  list(): Promise<StagedDeliveries>;
  acknowledge(executionCallId: string, throughSeq: number): Promise<void>;
}

/**
 * Reads the background output that the Broker pulled from an external Worker.
 * Such a Worker cannot reach the Harness, so nobody announces new output.
 */
export class HostedStagedDeliveryReader {
  private running?: Promise<void>;
  private reading: Promise<unknown> = Promise.resolve();
  private endPause?: () => void;
  private closed = false;

  constructor(
    private readonly hasRuns: () => boolean,
    private readonly readOnce: () => Promise<boolean>,
  ) {}

  /** Reads again and again until no run is left. */
  follow(): void {
    this.endPause?.();
    if (this.closed || this.running || !this.hasRuns()) return;
    this.running = this.loop().finally(() => {
      this.running = undefined;
      this.follow();
    });
  }

  /** One read of its own, after any read that is already on its way. */
  read(): Promise<boolean> {
    const next = this.reading.then(() => this.readOnce());
    this.reading = next.catch(() => undefined);
    return next;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.endPause?.();
    await this.running;
    await this.reading;
  }

  private async loop(): Promise<void> {
    let pauseMs = MIN_PAUSE_MS;
    let failing = false;
    while (!this.closed && this.hasRuns()) {
      try {
        pauseMs = (await this.read())
          ? MIN_PAUSE_MS
          : Math.min(pauseMs * 2, MAX_PAUSE_MS);
        failing = false;
      } catch (cause) {
        pauseMs = MAX_PAUSE_MS;
        if (!failing)
          writeStderrLineSafe(
            `qwen serve: Reading background output from the Broker failed: ${String(cause)}`,
          );
        failing = true;
      }
      if (this.closed || !this.hasRuns()) return;
      await this.pause(pauseMs);
    }
  }

  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      timer.unref();
      this.endPause = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }
}
