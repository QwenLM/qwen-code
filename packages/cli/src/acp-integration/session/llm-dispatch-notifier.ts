/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AgentSideConnection } from '@agentclientprotocol/sdk';
import { CHILD_NOTIFICATIONS } from '@qwen-code/acp-protocol/child/methods.js';
import { observeRequestDispatch } from '@qwen-code/qwen-code-core/core/loggingContentGenerator/request-dispatch.js';
import { notifyDaemon } from '../child-protocol.js';

/**
 * Wraps a prompt turn in `observeRequestDispatch` and emits a single
 * one-shot `llmRequestDispatched` ACP notification when the first outbound
 * provider request leaves the process. Notification failures are swallowed so
 * prompt execution is never disrupted.
 */
export function observeFirstLlmRequestDispatch<T>(
  client: Pick<AgentSideConnection, 'extNotification'>,
  sessionId: string,
  promptId: string | undefined,
  fn: () => T,
): T {
  if (!promptId) return fn();
  let sent = false;
  return observeRequestDispatch(() => {
    if (sent) return;
    sent = true;
    const dispatchedAtMs = Date.now();
    try {
      const pending = notifyDaemon(
        client,
        CHILD_NOTIFICATIONS.llmRequestDispatched,
        {
          sessionId,
          promptId,
          dispatchedAtMs,
        },
      );
      void Promise.resolve(pending).catch(() => {});
    } catch {
      // Best-effort timing telemetry; never disrupt prompt execution.
    }
  }, fn);
}
