/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonEvent } from '@qwen-code/sdk/daemon';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isQueuedOnlyTerminalEvent(event: DaemonEvent): boolean {
  return (
    (event.type === 'turn_complete' || event.type === 'turn_error') &&
    isRecord(event.data) &&
    event.data['queuedOnly'] === true
  );
}
