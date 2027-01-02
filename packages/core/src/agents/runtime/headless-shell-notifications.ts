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

// Each agent instance owns its outstanding claims. Abort and teardown may
// both run, so remove each claim before invoking its fallback.
export class PendingShellInputs {
  private readonly pending = new Map<Notice, () => void>();

  track(input: Notice, fallback: () => void): void {
    this.pending.set(input, fallback);
    claims.set(input, () => this.pending.delete(input));
  }

  release(input: Notice): void {
    const fallback = this.pending.get(input);
    if (!fallback) return;
    this.pending.delete(input);
    claims.delete(input);
    fallback();
  }

  releaseAll(queue?: AgentExternalInput[]): void {
    for (const input of this.pending.keys()) {
      if (queue) {
        const index = queue.indexOf(input);
        if (index >= 0) queue.splice(index, 1);
      }
      this.release(input);
    }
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
  const pending = new PendingShellInputs();
  shells.setAgentNotificationCallback(
    agentId,
    (_display, text, _meta, onUndelivered) => {
      if (!canAccept()) return false;
      const input: Notice = { kind: 'notification', text };
      if (!tasks.queueExternalInput(agentId, input)) return false;
      if (onUndelivered) pending.track(input, onUndelivered);
      return true;
    },
  );
  return () => {
    shells.setAgentNotificationCallback(agentId, undefined);
    pending.releaseAll(tasks.get(agentId)?.pendingMessages);
  };
}
