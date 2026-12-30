/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  STATUS_SCHEMA_VERSION,
  type ServeSessionWakeupStatus,
} from '@qwen-code/acp-bridge/status';
import type { Config } from '@qwen-code/qwen-code-core';

/**
 * Legacy runtimes only: the read source is the session's in-memory
 * CronScheduler. A Hosted/Managed self-paced loop arms its wakeup through
 * HostedLoopSession.arm() instead, which commits a Session journal input
 * (source `loop`, notBefore fire time) that this method does not see;
 * Hosted wakeup visibility is out of scope for this PR.
 */
export function buildSessionWakeupStatus(
  sessionId: string,
  config: Pick<Config, 'getCronScheduler'>,
): ServeSessionWakeupStatus {
  const pending = config.getCronScheduler().getPendingWakeup();
  return {
    v: STATUS_SCHEMA_VERSION,
    sessionId,
    pendingWakeup: pending
      ? {
          id: pending.id,
          fireAtMs: pending.fireAtMs,
          createdAt: pending.createdAt,
          prompt: pending.prompt.slice(0, 200),
          ...(pending.todoWorkChainId
            ? { todoWorkChainId: pending.todoWorkChainId }
            : {}),
        }
      : null,
  };
}
