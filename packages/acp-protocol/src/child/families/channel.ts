/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SERVE_CONTROL_EXT_METHODS } from '../methods.js';

export interface ChannelRequestsToDaemon {
  /**
   * Sends the last answer of a turn to a user or a chat of a Channel. The
   * daemon refuses a field that is not listed here.
   */
  [SERVE_CONTROL_EXT_METHODS.channelDelivery]: {
    params: ChannelDeliveryParams;
    result: ChannelDeliveryHostResult;
  };
}

export type ChannelDeliveryParams = { sessionId: string } & ChannelDelivery;

export type ChannelDelivery = {
  deliveryId: string;
  /** At most 100,000 characters. */
  text: string;
} & (PromptDelivery | ScheduledDelivery);

/** After a prompt that came with `DAEMON_CHANNEL_DELIVERY_META_KEY`. */
interface PromptDelivery {
  source: 'prompt';
  target: ChannelDeliveryTarget;
  /** The same as `deliveryId`, which is the one from the prompt. */
  promptId: string;
}

/**
 * After a run of a scheduled task. Its `deliveryId` is `<taskId>:<firedAt>`,
 * with `:final` at the end in that stage.
 */
type ScheduledDelivery = {
  source: 'scheduled';
  taskId: string;
  firedAt: number;
  stage?: ScheduledDeliveryStage;
  /**
   * Only in the final stage: where each answer but the first starts in
   * `text`, which has several.
   */
  replyStarts?: number[];
} & (
  | { target: ChannelDeliveryTarget }
  /** Two or more, each of another Channel. */
  | { targets: readonly ChannelDeliveryTarget[] }
);

/**
 * Which of a scheduled run's two messages a delivery is. A run whose work
 * settles within its first turn sends one message and names no stage.
 */
export type ScheduledDeliveryStage = 'interim' | 'final';

export interface ChannelDeliveryTarget {
  channelName: string;
  type: 'user' | 'chat';
  id: string;
}

export type ChannelDeliveryErrorCode =
  | 'channel_worker_unavailable'
  | 'channel_delivery_timeout'
  | 'channel_delivery_invalid'
  | 'channel_delivery_rejected'
  | 'channel_delivery_queue_full'
  | 'channel_delivery_failed';

export type ChannelDeliverySingleHostResult =
  | { status: 'delivered' }
  | { status: 'skipped' }
  | {
      status: 'failed';
      code: ChannelDeliveryErrorCode;
      error: string;
    };

export type ChannelDeliveryHostResult =
  | ChannelDeliverySingleHostResult
  /** For `targets`. */
  | {
      status: 'batch';
      results: Array<
        ChannelDeliverySingleHostResult & {
          deliveryId: string;
          channelName: string;
        }
      >;
    };
