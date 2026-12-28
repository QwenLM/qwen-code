/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { MAX_SCHEDULED_TASK_DELIVERIES } from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import type { ChannelDeliveryTarget } from './bridgeOptions.js';
import type { ScheduledDeliveryStage } from './status.js';

const MAX_CHANNEL_DELIVERY_FIELD_CHARS = 2048;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isBoundedChannelDeliveryString(
  value: unknown,
): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= MAX_CHANNEL_DELIVERY_FIELD_CHARS
  );
}

export function isChannelDeliveryTarget(
  value: unknown,
): value is ChannelDeliveryTarget {
  if (!isRecord(value)) return false;
  return (
    isBoundedChannelDeliveryString(value['channelName']) &&
    (value['type'] === 'user' || value['type'] === 'chat') &&
    isBoundedChannelDeliveryString(value['id']) &&
    Object.keys(value).every(
      (key) => key === 'channelName' || key === 'type' || key === 'id',
    )
  );
}

export function isScheduledDeliveryTargetList(
  value: unknown,
): value is ChannelDeliveryTarget[] {
  return (
    Array.isArray(value) &&
    value.length >= 2 &&
    value.length <= MAX_SCHEDULED_TASK_DELIVERIES &&
    value.every(isChannelDeliveryTarget) &&
    new Set(value.map((target) => target.channelName)).size === value.length
  );
}

export function isScheduledDeliveryStage(
  value: unknown,
): value is ScheduledDeliveryStage {
  return value === 'interim' || value === 'final';
}
