/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { write } from 'node:fs';
import type { TeamManager } from '@qwen-code/qwen-code-core/agents/team/TeamManager.js';
import { TeamEventType } from '@qwen-code/qwen-code-core/agents/team/team-events.js';
import { MAX_BACKGROUND_NOTIFICATION_QUEUE } from '@qwen-code/qwen-code-core/agents/background-notification-queue.js';
import { truncateNotificationLabel } from '@qwen-code/qwen-code-core/utils/terminalSafe.js';
import { sanitizeDaemonLogLine } from '../../utils/stdioHelpers.js';
import type {
  QueuedBackgroundNotification,
  TeamInboxBinding,
} from './session-notification-queue.js';

interface SessionTeamInboxHost {
  getSessionId(): string;
  isDisposed(): boolean;
  canAcceptMessages(queueWhilePaused: boolean): boolean;
  hasPendingPrompt(): boolean;
  getQueue(): QueuedBackgroundNotification[];
  replaceQueue(queue: QueuedBackgroundNotification[]): void;
  getActiveWorkListener(): (() => void) | undefined;
  activeWorkChanged(): void;
  drainQueue(): Promise<void>;
}

/** Owns the binding and admission state for teammate delivery in one session. */
export class SessionTeamInbox {
  #binding?: TeamInboxBinding;
  admissionPending = false;

  constructor(private readonly host: SessionTeamInboxHost) {}

  get workHoldId(): string | undefined {
    const team = this.#binding?.manager;
    return team?.hasLeaderInboxWork()
      ? `team:${team.getTeamFile().name}`
      : undefined;
  }

  bind = (manager: TeamManager | null): void => {
    const sessionId = this.host.getSessionId();
    const previous = this.#binding;
    if (previous?.manager === manager && previous.sessionId === sessionId) {
      return;
    }
    previous?.manager.setLeaderMessageCallback(null);
    const onActiveWorkChanged = this.host.getActiveWorkListener();
    if (previous && onActiveWorkChanged) {
      const emitter = previous.manager.getEventEmitter();
      emitter.off(TeamEventType.LEADER_INBOX_WORK_CHANGED, onActiveWorkChanged);
    }
    this.#binding = manager ? { manager, sessionId } : undefined;
    const queue = this.host.getQueue().filter((item) => {
      if (!item.team) return true;
      item.onExpired?.();
      return false;
    });
    const droppedReports = queue.length !== this.host.getQueue().length;
    if (droppedReports) this.host.replaceQueue(queue);
    if (
      !this.host.isDisposed() &&
      (droppedReports ||
        previous?.manager.hasLeaderInboxWork() ||
        manager?.hasLeaderInboxWork())
    ) {
      this.host.activeWorkChanged();
    }
    const team = this.#binding;
    if (!team) return;
    if (onActiveWorkChanged) {
      const emitter = team.manager.getEventEmitter();
      emitter.on(TeamEventType.LEADER_INBOX_WORK_CHANGED, onActiveWorkChanged);
    }

    const isCurrent = () => this.owns(team);
    team.manager.setLeaderMessageCallback(
      (modelText, displayText, onExpired, acceptedFromInbox) => {
        // Core coordination notices have no sender to notify on expiry. Keep
        // them queued through Stop, but honor the binding and queue capacity.
        const expire =
          onExpired ??
          (() => {
            // A closed stderr pipe must not escape as a stream error.
            write(
              process.stderr.fd,
              `Team coordination notice expired before delivery: ${sanitizeDaemonLogLine(displayText)}\n`,
              () => {},
            );
          });
        // Acknowledged mail survives a transient pause. Only a lost binding
        // can invalidate it; direct deliveries still need their own slot.
        if (
          !isCurrent() ||
          (!acceptedFromInbox &&
            !this.canAcceptMessage(
              'teammate',
              Number(team.manager.hasReservedLeaderInboxSlot()),
              onExpired === undefined,
            ))
        ) {
          expire();
          return;
        }
        // Teammate messages, like session peers, start their own turn and
        // have no completed subagent task for the client to open.
        // The transcript uses Markdown, but ACP status labels are plain text.
        // Unwrap only TeamManager's sender prefix, never the report summary.
        const label = displayText.replace(
          /^(\*\*[^*\n]+\*\*(?:, \*\*[^*\n]+\*\*)*)(?=: | reported back$)/,
          (names) => names.replaceAll('**', ''),
        );
        this.host.getQueue().push({
          modelText,
          displayText,
          taskId: randomUUID(),
          status: 'completed',
          kind: 'teammate',
          label: truncateNotificationLabel(label),
          team,
          onExpired: expire,
        });
        this.host.activeWorkChanged();
        void this.host.drainQueue();
      },
      () =>
        isCurrent() &&
        !this.host.hasPendingPrompt() &&
        this.canAcceptMessage('teammate'),
    );
  };

  owns(team: TeamInboxBinding): boolean {
    return (
      !this.host.isDisposed() &&
      team === this.#binding &&
      team.sessionId === this.host.getSessionId()
    );
  }

  canAcceptMessage(
    kind: 'peer' | 'teammate',
    reservedSlots = 0,
    queueWhilePaused = false,
  ): boolean {
    // Until remote admission settles, an attempted delivery can reenter the queue.
    const returningTurn = kind === 'teammate' && this.admissionPending;
    return (
      !this.host.isDisposed() &&
      this.host.canAcceptMessages(queueWhilePaused) &&
      this.host.getQueue().filter((item) => item.kind === kind).length +
        reservedSlots +
        Number(returningTurn) <
        MAX_BACKGROUND_NOTIFICATION_QUEUE
    );
  }
}
