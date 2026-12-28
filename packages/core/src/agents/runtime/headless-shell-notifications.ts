/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../../config/config.js';
import type { AgentExternalInput } from './agent-types.js';

type Notice = Exclude<AgentExternalInput, string>;

// Keep routing state out of transcripts and distinguish identical notification
// text (including monitor messages) by the actual queued object.
const claims = new WeakMap<Notice, () => void>();

export function isPendingShell(input: AgentExternalInput): boolean {
  return typeof input !== 'string' && claims.has(input);
}

export function confirmShellInputs(inputs: AgentExternalInput[]): void {
  for (const input of inputs) {
    if (typeof input === 'string') continue;
    claims.get(input)?.();
    claims.delete(input);
  }
}

/** Admission to the queue is tentative until the model stream opens.
 * A hook, timeout or abort may stop the loop even after it drained the queue.
 */
export function registerHeadlessShellNotifications(
  config: Config,
  agentId: string,
  canAccept: () => boolean,
): () => void {
  const shells = config.getBackgroundShellRegistry();
  const tasks = config.getBackgroundTaskRegistry();
  const pending = new Map<Notice, () => void>();
  shells.setAgentNotificationCallback(
    agentId,
    (_display, text, _meta, onUndelivered) => {
      if (!canAccept()) return false;
      const input: Notice = { kind: 'notification', text };
      if (!tasks.queueExternalInput(agentId, input)) return false;
      if (onUndelivered) {
        pending.set(input, onUndelivered);
        claims.set(input, () => pending.delete(input));
      }
      return true;
    },
  );
  return () => {
    shells.setAgentNotificationCallback(agentId, undefined);
    if (!pending.size) return;
    const queue = tasks.get(agentId)?.pendingMessages;
    for (const [input, fallback] of pending) {
      if (queue) {
        const index = queue.indexOf(input);
        if (index >= 0) queue.splice(index, 1);
      }
      claims.delete(input);
      pending.delete(input);
      fallback();
    }
  };
}
