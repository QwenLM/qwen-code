/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import type {
  RequestPermissionRequest,
  SessionNotification,
} from '@agentclientprotocol/sdk';
import { META_KEYS } from '@qwen-code/acp-protocol/child/meta-keys.js';
import { CHILD_NOTIFICATIONS } from '@qwen-code/acp-protocol/child/methods.js';
import type { DaemonNotificationSender } from './child-protocol.js';
import { normalizeSessionId } from './session-id.js';

export interface PermissionCancellationThreadEvent {
  kind: string;
  commandUuid?: string;
  state?: string;
  message?: unknown;
}

export interface PermissionCancellationHost {
  isDaemonChild(): boolean;
  isTurnCommand?(sessionId: string, commandUuid?: string): boolean;
  extNotification?: DaemonNotificationSender;
}

interface PendingPermissionEntry {
  readonly rawSessionId: string;
  readonly childRequestId: string;
  readonly toolCallId: string | undefined;
  cancelled: boolean;
}

/**
 * Stamps `META_KEYS.childPermissionRequestId` onto outbound ACP
 * `session/request_permission` requests and emits
 * `qwen/notify/session/permission-cancelled` when a turn is cancelled, a tool
 * call settles while its permission RPC is still pending, or the session closes.
 */
export class PermissionCancellationTracker {
  private readonly pendingBySession = new Map<
    string,
    Set<PendingPermissionEntry>
  >();

  constructor(private readonly host: PermissionCancellationHost) {}

  prepareRequest(params: RequestPermissionRequest): {
    params: RequestPermissionRequest;
    finish: () => void;
  } {
    if (!this.host.isDaemonChild()) {
      return { params, finish: () => {} };
    }
    const existingMeta = isRecord(params._meta) ? params._meta : undefined;
    const suppliedId = existingMeta?.[META_KEYS.childPermissionRequestId];
    const childRequestId =
      typeof suppliedId === 'string' && suppliedId.length > 0
        ? suppliedId
        : randomUUID();
    const decorated: RequestPermissionRequest =
      suppliedId === childRequestId
        ? params
        : {
            ...params,
            _meta: {
              ...existingMeta,
              [META_KEYS.childPermissionRequestId]: childRequestId,
            },
          };

    const key = normalizeSessionId(params.sessionId);
    const entry: PendingPermissionEntry = {
      rawSessionId: params.sessionId,
      childRequestId,
      toolCallId:
        typeof params.toolCall?.toolCallId === 'string' &&
        params.toolCall.toolCallId.length > 0
          ? params.toolCall.toolCallId
          : undefined,
      cancelled: false,
    };
    let set = this.pendingBySession.get(key);
    if (!set) {
      set = new Set();
      this.pendingBySession.set(key, set);
    }
    set.add(entry);

    const finish = () => {
      const current = this.pendingBySession.get(key);
      if (!current) return;
      current.delete(entry);
      if (current.size === 0) {
        this.pendingBySession.delete(key);
      }
    };

    return { params: decorated, finish };
  }

  cancelSession(sessionId: string): void {
    const key = normalizeSessionId(sessionId);
    const pending = this.pendingBySession.get(key);
    if (!pending || pending.size === 0) return;
    this.pendingBySession.delete(key);
    for (const entry of pending) {
      this.emitCancelled(entry);
    }
  }

  cancelToolCall(sessionId: string, toolCallId: string): void {
    if (!toolCallId) return;
    const key = normalizeSessionId(sessionId);
    const pending = this.pendingBySession.get(key);
    if (!pending || pending.size === 0) return;
    for (const entry of [...pending]) {
      if (entry.toolCallId !== toolCallId) continue;
      pending.delete(entry);
      this.emitCancelled(entry);
    }
    if (pending.size === 0) {
      this.pendingBySession.delete(key);
    }
  }

  observeOutboundUpdate(notification: SessionNotification): void {
    const update = notification.update;
    if (update.sessionUpdate !== 'tool_call_update') return;
    const status: string | null | undefined = update.status;
    if (
      status === 'completed' ||
      status === 'failed' ||
      status === 'cancelled'
    ) {
      if (typeof update.toolCallId === 'string' && update.toolCallId) {
        this.cancelToolCall(notification.sessionId, update.toolCallId);
      }
    }
  }

  onThreadEvent(
    sessionId: string,
    event: PermissionCancellationThreadEvent,
  ): void {
    if (event.kind === 'commandLifecycle') {
      if (
        (event.state === 'completed' ||
          event.state === 'cancelled' ||
          event.state === 'discarded') &&
        (this.host.isTurnCommand?.(sessionId, event.commandUuid) ?? true)
      ) {
        this.cancelSession(sessionId);
      }
      return;
    }

    if (event.kind === 'turnFailed') {
      this.cancelSession(sessionId);
      return;
    }

    if (event.kind !== 'threadMessage') return;

    const message = event.message as
      | {
          type?: string;
          message?: { content?: unknown };
        }
      | undefined;
    if (!message) return;

    if (message.type === 'result') {
      this.cancelSession(sessionId);
      return;
    }

    if (message.type === 'user' && Array.isArray(message.message?.content)) {
      for (const block of message.message.content) {
        if (
          isRecord(block) &&
          block['type'] === 'tool_result' &&
          typeof block['tool_use_id'] === 'string' &&
          block['tool_use_id'].length > 0
        ) {
          this.cancelToolCall(sessionId, block['tool_use_id']);
        }
      }
    }
  }

  cancelAll(): void {
    for (const key of [...this.pendingBySession.keys()]) {
      this.cancelSession(key);
    }
  }

  private emitCancelled(entry: PendingPermissionEntry): void {
    if (entry.cancelled) return;
    entry.cancelled = true;
    if (
      !this.host.isDaemonChild() ||
      typeof this.host.extNotification !== 'function'
    ) {
      return;
    }
    void this.host
      .extNotification(CHILD_NOTIFICATIONS.permissionCancelled, {
        sessionId: entry.rawSessionId,
        childRequestId: entry.childRequestId,
      })
      .catch(() => {});
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
