/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { setTimeout as delay } from 'node:timers/promises';
import {
  scheduledDeliveryId,
  type ScheduledDeliveryStage,
} from '@qwen-code/acp-bridge/status';
import type { CronTaskDelivery } from '@qwen-code/qwen-code-core';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import {
  MAX_CHANNEL_DELIVERY_TEXT_LENGTH,
  normalizeChannelDeliveryText,
} from '../../runtime/channel-delivery.js';

const debugLogger = createDebugLogger('SESSION');

export interface ScheduledRunDelivery {
  taskId: string;
  firedAt: number;
  targets: ReadonlyArray<CronTaskDelivery['target']>;
}

interface LaterReply {
  text: string;
  activeJobId?: string;
}

interface OpenRun {
  delivery: ScheduledRunDelivery;
  interim: Promise<void>;
  laterReplies: LaterReply[];
}

const REPLY_SEPARATOR = '\n\n';

/** Joins the replies; over the size limit, the oldest text goes. */
function joinReplies(replies: readonly LaterReply[]): {
  text: string;
  replyStarts: number[];
} {
  let text = '';
  const starts: number[] = [];
  for (const reply of replies) {
    if (text) {
      text += REPLY_SEPARATOR;
      starts.push(text.length);
    }
    text += reply.text;
  }
  let dropped = Math.max(0, text.length - MAX_CHANNEL_DELIVERY_TEXT_LENGTH);
  // A code point starting just before the cut may span both sides of it.
  if ((text.codePointAt(dropped - 1) ?? 0) > 0xffff) dropped++;
  return {
    text: text.slice(dropped),
    replyStarts: starts
      .filter((offset) => offset > dropped)
      .map((offset) => offset - dropped),
  };
}

/**
 * Submits a session's results for Channel delivery.
 *
 * A scheduled run can end its first turn while work it started is still
 * running. That reply goes out at once, and the replies the run writes after it
 * follow in one message when the work has settled.
 */
export class SessionChannelDeliveries {
  /** Runs that still owe their second message, by work chain. */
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

  async submit(
    params: Record<string, unknown> & { text: string },
  ): Promise<void> {
    // Best-effort: the unref'd timer means delivery is silently dropped
    // if the process exits before the next tick — consistent with the
    // no-retry delivery contract.
    await delay(0, undefined, { ref: false });
    try {
      await this.host.submit({
        ...params,
        text: normalizeChannelDeliveryText(params.text),
      });
    } catch (error) {
      try {
        debugLogger.warn(
          `Channel delivery submission failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      } catch {
        // Delivery diagnostics must not create an unhandled rejection.
      }
    }
  }

  submitScheduledRun(
    workChainId: string,
    delivery: ScheduledRunDelivery,
    reply: string,
  ): void {
    if (!this.host.hasPendingWork(workChainId)) {
      void this.#submitScheduled(delivery, reply);
      return;
    }
    const interim = this.#submitScheduled(delivery, reply, 'interim');
    this.#openRuns.set(workChainId, { delivery, interim, laterReplies: [] });
  }

  owesLastReply(workChainId: string | undefined): boolean {
    return workChainId !== undefined && this.#openRuns.has(workChainId);
  }

  /**
   * `activeJobId` names the recurring job whose check wrote the reply, if that
   * job stays scheduled. Such a reply reports progress, so the next check of
   * the same job replaces it. The check that ends the job replaces nothing: the
   * report may have come one check earlier.
   */
  recordReply(
    workChainId: string | undefined,
    reply: string,
    activeJobId?: string,
  ): void {
    const run =
      workChainId === undefined ? undefined : this.#openRuns.get(workChainId);
    if (!run || !reply.trim()) return;
    // The report may not be the last reply: a late notice from other work of
    // the run can start one more turn.
    const replies = run.laterReplies.filter(
      (earlier) =>
        activeJobId === undefined || earlier.activeJobId !== activeJobId,
    );
    replies.push({ text: reply, activeJobId });
    // Text that the size limit would cut anyway is not retained.
    let size = 0;
    let first = replies.length;
    while (first > 0 && size < MAX_CHANNEL_DELIVERY_TEXT_LENGTH) {
      size += replies[--first]!.text.length;
    }
    run.laterReplies = replies.slice(first);
  }

  /** Sends the later replies of every open run whose work has settled. */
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
        const { delivery, interim, laterReplies } = run;
        if (laterReplies.length > 0) {
          const { text, replyStarts } = joinReplies(laterReplies);
          void interim.then(() =>
            this.#submitScheduled(delivery, text, 'final', replyStarts),
          );
        }
      }
    });
  }

  #submitScheduled(
    { taskId, firedAt, targets }: ScheduledRunDelivery,
    text: string,
    stage?: ScheduledDeliveryStage,
    replyStarts?: number[],
  ): Promise<void> {
    return this.submit({
      deliveryId: scheduledDeliveryId(taskId, firedAt, stage),
      source: 'scheduled',
      ...(targets.length === 1 ? { target: targets[0] } : { targets }),
      text,
      taskId,
      firedAt,
      ...(stage ? { stage } : {}),
      ...(replyStarts?.length ? { replyStarts } : {}),
    });
  }
}
