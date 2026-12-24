/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  scheduledDeliveryId,
  type ScheduledDeliveryStage,
} from '@qwen-code/acp-bridge/status';
import type { CronTaskDelivery } from '@qwen-code/qwen-code-core';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { normalizeChannelDeliveryText } from '../../runtime/channel-delivery.js';

const debugLogger = createDebugLogger('SESSION');

export interface ScheduledRunDelivery {
  taskId: string;
  firedAt: number;
  targets: ReadonlyArray<CronTaskDelivery['target']>;
}

interface OpenRun {
  delivery: ScheduledRunDelivery;
  lastReply?: string;
}

/**
 * Submits a session's results for Channel delivery.
 *
 * A scheduled run can end its first turn while work it started is still
 * running. That reply goes out at once, and the run's last reply follows when
 * the work has settled.
 */
export class SessionChannelDeliveries {
  /** Runs that still owe their last reply, by work chain. */
  readonly #openRuns = new Map<string, OpenRun>();
  #settleQueued = false;

  constructor(
    private readonly host: {
      submit(params: Record<string, unknown>): Promise<unknown>;
      hasPendingWork(workChainId: string): boolean;
      /** A turn off the cron queue is running; a wakeup's is part of its run. */
      isCronTurnActive(): boolean;
    },
  ) {}

  submit(params: Record<string, unknown> & { text: string }): void {
    // Best-effort: the unref'd timer means delivery is silently dropped
    // if the process exits before the next tick — consistent with the
    // no-retry delivery contract.
    const timer = setTimeout(() => {
      void this.host
        .submit({ ...params, text: normalizeChannelDeliveryText(params.text) })
        .catch((error) => {
          try {
            debugLogger.warn(
              `Channel delivery submission failed: ${error instanceof Error ? error.message : String(error)}`,
            );
          } catch {
            // Delivery diagnostics must not create an unhandled rejection.
          }
        });
    }, 0);
    timer.unref();
  }

  submitScheduledRun(
    workChainId: string,
    delivery: ScheduledRunDelivery,
    reply: string,
  ): void {
    const isOpen = this.host.hasPendingWork(workChainId);
    if (isOpen) this.#openRuns.set(workChainId, { delivery });
    this.#submitScheduled(delivery, reply, isOpen ? 'interim' : undefined);
  }

  owesLastReply(workChainId: string | undefined): boolean {
    return workChainId !== undefined && this.#openRuns.has(workChainId);
  }

  recordReply(workChainId: string | undefined, reply: string): void {
    const run =
      workChainId === undefined ? undefined : this.#openRuns.get(workChainId);
    if (run && reply.trim()) run.lastReply = reply;
  }

  /** Sends the last reply of every open run whose work has settled. */
  settleRuns(): void {
    if (this.#openRuns.size === 0 || this.#settleQueued) return;
    this.#settleQueued = true;
    // A task leaves its registry just before its notification is queued.
    setImmediate(() => {
      this.#settleQueued = false;
      if (this.host.isCronTurnActive()) return;
      for (const [workChainId, run] of this.#openRuns) {
        if (this.host.hasPendingWork(workChainId)) continue;
        this.#openRuns.delete(workChainId);
        if (run.lastReply) {
          this.#submitScheduled(run.delivery, run.lastReply, 'final');
        }
      }
    });
  }

  #submitScheduled(
    { taskId, firedAt, targets }: ScheduledRunDelivery,
    text: string,
    stage?: ScheduledDeliveryStage,
  ): void {
    this.submit({
      deliveryId: scheduledDeliveryId(taskId, firedAt, stage),
      source: 'scheduled',
      ...(targets.length === 1 ? { target: targets[0] } : { targets }),
      text,
      taskId,
      firedAt,
      ...(stage ? { stage } : {}),
    });
  }
}
