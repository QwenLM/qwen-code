/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { SdkError, SdkErrorCode } from '@modelcontextprotocol/client';
import {
  EventsError,
  type EventOccurrence,
  type EventSubscription,
} from '@modelcontextprotocol/client/ext/events';
import type {
  MonitorRegistry,
  MonitorTask,
} from '../../services/monitorRegistry.js';
import type { McpEventsConnection } from '../../tools/mcp-client.js';
import { MCPServerStatus } from '../../tools/mcp-status.js';
import { truncateNotificationLabel } from '../../utils/terminalSafe.js';

export const MAX_EVENT_SUBSCRIPTIONS = 8;
export const MAX_UNREAD_EVENTS = 200;
export const MAX_UNREAD_BYTES = 256 * 1024;
export const MAX_SUBSCRIPTION_NOTICES = 100;
/** Notices of all subscriptions together between two messages of a person. */
export const MAX_UNATTENDED_NOTICES = 20;
export const MAX_SUBSCRIPTION_TIMEOUT_MS = 24 * 60 * 60 * 1000;
export const UNREAD_NOTICE_INTERVAL_MS = 60_000;
/**
 * How long a subscription waits for its session to take up a server's new
 * connection. In a daemon the pool reports the connection before the session
 * holds it, and another session's connection to the same server may be first.
 */
export const CONNECTION_ATTACH_WAIT_MS = 30_000;
const CONNECTION_ATTACH_RECHECK_MS = 500;
export const MAX_READ_EVENTS = 50;
export const MAX_READ_BYTES = 32 * 1024;

export interface SubscribeRequest {
  server: string;
  connectionId: string;
  event: string;
  arguments?: Record<string, unknown>;
  description: string;
  timeoutMs?: number;
  toolUseId?: string;
}

/** What the subscriptions need from the rest of the session. */
export interface EventSubscriptionsHost {
  monitors: Pick<
    MonitorRegistry,
    'register' | 'emitNotice' | 'fail' | 'get' | 'getAll'
  >;
  /** The path the task registry reserves for the task's output. */
  outputFile(id: string): string;
  /** False when the server was removed from the session or disabled. */
  hasServer(server: string): boolean;
  serverConfigId(server: string): string | undefined;
  /** The Events client of the server's current connection. */
  eventsClient(server: string): McpEventsConnection | undefined;
  /**
   * Calls `listener` when a server's status changes, with `undefined` when
   * the server left the session. Returns the function that stops it.
   */
  onServerStatus(
    listener: (server: string, status: MCPServerStatus | undefined) => void,
  ): () => void;
}

interface Subscription {
  id: string;
  request: SubscribeRequest;
  serverConfigId: string | undefined;
  abort: AbortController;
  stream: EventSubscription;
  cursor: string | null;
  unread: EventOccurrence[];
  unreadBytes: number;
  /** Events may have been missed since the last read. */
  gap: boolean;
  /** Continues the loop that a full buffer paused. */
  resume?: () => void;
  changes: number;
  /** Unread events stay readable after the subscription ends. */
  keepUnread?: boolean;
  /** When the server reported a connection that this session does not hold. */
  attachWaitSince?: number;
  wake?: () => void;
  noticeTimer?: ReturnType<typeof setInterval>;
  deadline?: ReturnType<typeof setTimeout>;
}

export interface UnreadEvents {
  id: string;
  server: string;
  event: string;
  description: string;
  gap: boolean;
  events: EventOccurrence[];
}

/** The MCP event subscriptions of one session. */
export class McpEventSubscriptions {
  private readonly subscriptions = new Map<string, Subscription>();
  private pending = new AbortController();
  private readStart = 0;
  private unattendedNotices = 0;
  // A finished task owns its last batch while its server is still valid
  // and the task stays in the registry.
  private completed = new WeakMap<
    MonitorTask,
    Pick<Subscription, 'request' | 'serverConfigId' | 'unread' | 'gap'>
  >();

  constructor(private readonly host: EventSubscriptionsHost) {}

  /** Subscribes and returns the id of the task that represents it. */
  async subscribe(
    request: SubscribeRequest,
    signal: AbortSignal,
  ): Promise<string> {
    // A person approved this call.
    this.attended();
    this.checkLimit();
    const id = `mcpev_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const state: Omit<Subscription, 'stream'> = {
      id,
      request,
      serverConfigId: this.host.serverConfigId(request.server),
      abort: new AbortController(),
      cursor: null,
      unread: [],
      unreadBytes: 0,
      gap: false,
      changes: 0,
    };
    const opening = AbortSignal.any([signal, this.pending.signal]);
    const subscription: Subscription = Object.assign(state, {
      stream: await this.open(state, opening),
    });
    try {
      opening.throwIfAborted();
      const reason = this.stopReason(subscription);
      if (reason) throw new Error(reason);
      // Calls that waited for the server at the same time all passed the
      // first check.
      this.checkLimit();
    } catch (error) {
      void subscription.stream.cancel().catch(() => {});
      throw error;
    }
    this.subscriptions.set(id, subscription);
    subscription.abort.signal.addEventListener(
      'abort',
      () => this.release(subscription),
      { once: true },
    );
    try {
      this.host.monitors.register({
        monitorId: id,
        command: `MCP events: ${request.server} / ${request.event}`,
        description: request.description,
        status: 'running',
        startTime: Date.now(),
        abortController: subscription.abort,
        outputFile: this.host.outputFile(id),
        toolUseId: request.toolUseId,
        eventCount: 0,
        lastEventTime: 0,
        maxEvents: MAX_SUBSCRIPTION_NOTICES,
        idleTimeoutMs: 0,
        droppedLines: 0,
        source: {
          type: 'mcp_events',
          server: request.server,
          event: request.event,
        },
      });
    } catch (error) {
      subscription.abort.abort();
      throw error;
    }
    if (request.timeoutMs !== undefined) {
      subscription.deadline = setTimeout(
        () =>
          this.end(
            subscription,
            'The subscription reached its deadline.',
            true,
          ),
        Math.min(request.timeoutMs, MAX_SUBSCRIPTION_TIMEOUT_MS),
      );
      subscription.deadline.unref?.();
    }
    void this.run(subscription);
    return id;
  }

  private checkLimit(): void {
    if (this.subscriptions.size >= MAX_EVENT_SUBSCRIPTIONS) {
      throw new Error(
        `This session already has ${MAX_EVENT_SUBSCRIPTIONS} event subscriptions. Stop one with task_stop first.`,
      );
    }
  }

  /** Opens the SDK subscription; a cancelled wait cancels a late result. */
  private async open(
    subscription: Pick<Subscription, 'request' | 'cursor' | 'gap'>,
    signal: AbortSignal,
  ): Promise<EventSubscription> {
    const { request } = subscription;
    const connection = this.host.eventsClient(request.server);
    if (!connection?.client.supported) {
      throw new Error(
        `MCP server "${request.server}" does not offer events on its current connection.`,
      );
    }
    if (connection.connectionId !== request.connectionId) {
      throw new Error('The MCP server changed. A new approval is required.');
    }
    signal.throwIfAborted();
    const opening = connection.client.subscribe({
      name: request.event,
      arguments: request.arguments,
      cursor: subscription.cursor,
      onGap: () => {
        subscription.gap = true;
      },
    });
    let onAbort!: () => void;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      return await Promise.race([opening, aborted]);
    } catch (error) {
      if (signal.aborted) {
        void opening.then(
          (late) => late.cancel().catch(() => {}),
          () => {},
        );
      }
      throw error;
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  /** Moves events from the SDK into the unread buffer until the task ends. */
  private async run(subscription: Subscription): Promise<void> {
    const { signal } = subscription.abort;
    const { server } = subscription.request;
    // The iterator cannot report a disconnect while the buffer is full.
    const stop = this.host.onServerStatus((name, status) => {
      if (name !== server) return;
      subscription.changes++;
      const reason = this.stopReason(subscription, status);
      if (reason) this.end(subscription, reason);
      else subscription.wake?.();
    });
    try {
      for (;;) {
        try {
          for await (const event of subscription.stream) {
            if (signal.aborted) return;
            subscription.unread.push(event);
            subscription.unreadBytes += Buffer.byteLength(
              JSON.stringify(event),
            );
            if (subscription.unread.length === 1) {
              this.startNotices(subscription);
              if (signal.aborted) return;
            }
            if (
              subscription.unread.length >= MAX_UNREAD_EVENTS ||
              subscription.unreadBytes >= MAX_UNREAD_BYTES
            ) {
              // The SDK keeps what arrives meanwhile and resumes from the
              // cursor.
              await new Promise<void>((resolve) => {
                subscription.resume = resolve;
              });
              subscription.resume = undefined;
              if (signal.aborted) return;
            }
          }
          if (signal.aborted) return;
          return this.end(
            subscription,
            'The server ended the subscription.',
            true,
          );
        } catch (error) {
          if (signal.aborted) return;
          if (!isConnectionClosed(error)) throw error;
        }
        // The connection closed: the SDK cannot repair that. Subscribe again
        // on the server's next connection, from where this one stopped.
        subscription.cursor = subscription.stream.cursor;
        if (subscription.cursor === null) subscription.gap = true;
        const stream = await this.reopen(subscription);
        if (!stream) return;
        if (signal.aborted) {
          void stream.cancel().catch(() => {});
          return;
        }
        subscription.stream = stream;
      }
    } catch (error) {
      if (signal.aborted) return;
      // The SDK error message can contain server text. An automatic turn
      // should receive only a local reason.
      const kind = error instanceof EventsError ? ` (${error.kind})` : '';
      this.end(subscription, `MCP event subscription failed${kind}.`, true);
    } finally {
      stop();
    }
  }

  private stopReason(
    subscription: Subscription,
    status?: MCPServerStatus,
  ): string | undefined {
    const { server, connectionId } = subscription.request;
    if (!this.host.hasServer(server)) {
      return `MCP server "${server}" was removed or disabled.`;
    }
    const connection = this.host.eventsClient(server);
    if (connection && connection.connectionId !== connectionId) {
      return 'The MCP server changed. A new approval is required.';
    }
    // Statuses are shared by server name, so CONNECTED may be about another
    // session's connection.
    const attached = connection?.connected;
    const checkingAttachment =
      status === undefined && subscription.attachWaitSince !== undefined;
    if (attached || (status && status !== MCPServerStatus.CONNECTED)) {
      subscription.attachWaitSince = undefined;
    } else if (status === MCPServerStatus.CONNECTED) {
      subscription.attachWaitSince ??= Date.now();
    }
    const attachTimedOut =
      subscription.attachWaitSince !== undefined &&
      Date.now() - subscription.attachWaitSince >= CONNECTION_ATTACH_WAIT_MS;
    if (
      ((status === MCPServerStatus.CONNECTED || checkingAttachment) &&
        attached &&
        !connection.client.supported) ||
      attachTimedOut
    ) {
      subscription.keepUnread = true;
      return `MCP server "${server}" reconnected without events.`;
    }
    return undefined;
  }

  private async reopen(
    subscription: Subscription,
  ): Promise<EventSubscription | undefined> {
    const { server } = subscription.request;
    const { signal } = subscription.abort;
    const usable = () => this.host.eventsClient(server)?.client.supported;
    while (!signal.aborted) {
      const reason = this.stopReason(subscription);
      if (reason) {
        this.end(subscription, reason);
        return undefined;
      }
      const seen = subscription.changes;
      if (usable()) {
        try {
          return await this.open(subscription, signal);
        } catch (error) {
          if (usable() && !isConnectionClosed(error)) throw error;
        }
      }
      // A new connection may already have arrived during the open.
      if (subscription.changes === seen && !signal.aborted) {
        await new Promise<void>((resolve) => {
          subscription.wake = resolve;
          if (subscription.attachWaitSince !== undefined) {
            setTimeout(resolve, CONNECTION_ATTACH_RECHECK_MS).unref?.();
          }
        });
        subscription.wake = undefined;
      }
    }
    return undefined;
  }

  /**
   * Tells the model that events wait, now and then once a minute while they
   * stay unread: the notification queue may evict a single notice. The text
   * carries the count and the model's own description, nothing from the server.
   * Each notice can start a turn, so they pause when nobody is there.
   */
  private startNotices(subscription: Subscription): void {
    const notify = () => {
      if (this.unattendedNotices >= MAX_UNATTENDED_NOTICES) return;
      const last = ++this.unattendedNotices === MAX_UNATTENDED_NOTICES;
      this.host.monitors.emitNotice(
        subscription.id,
        `MCP events "${truncateNotificationLabel(subscription.request.description)}": ${subscription.unread.length} unread${subscription.gap ? ', and some may have been missed' : ''}. Get them with mcp_events, action "read".${last ? ' Notices of all event subscriptions now pause until the user sends a message. Events are still collected.' : ''}`,
      );
    };
    // The timer goes first: a notice at the limit ends the subscription, and
    // its release must clear this timer.
    clearInterval(subscription.noticeTimer);
    subscription.noticeTimer = setInterval(notify, UNREAD_NOTICE_INTERVAL_MS);
    subscription.noticeTimer.unref?.();
    notify();
  }

  /** A person is there: notices start again if they had paused. */
  attended(): void {
    const paused = this.unattendedNotices >= MAX_UNATTENDED_NOTICES;
    this.unattendedNotices = 0;
    if (!paused) return;
    for (const subscription of [...this.subscriptions.values()]) {
      if (subscription.unread.length) this.startNotices(subscription);
    }
  }

  /** Offer each event (or a gap alone) before removing it from the buffer. */
  read(
    accept?: (
      group: UnreadEvents,
      next: EventOccurrence | undefined,
      remaining: number,
    ) => boolean,
  ): { groups: UnreadEvents[]; remaining: number } {
    const groups: UnreadEvents[] = [];
    let count = 0;
    let bytes = 0;
    // Each read starts at the next task, so a busy subscription cannot keep
    // the budget from the others.
    const tasks = this.host.monitors.getAll();
    const start = this.readStart++ % Math.max(tasks.length, 1);
    const rotated = [...tasks.slice(start), ...tasks.slice(0, start)];
    const entries = rotated.map((task) => {
      const active = this.subscriptions.get(task.monitorId);
      return { task, active, subscription: active ?? this.getCompleted(task) };
    });
    let remaining = entries.reduce(
      (total, { subscription }) => total + (subscription?.unread.length ?? 0),
      0,
    );
    for (const { task, active, subscription } of entries) {
      if (!subscription || (!subscription.gap && !subscription.unread.length)) {
        continue;
      }
      const { server, event, description } = subscription.request;
      const group: UnreadEvents = {
        id: task.monitorId,
        server,
        event,
        description,
        gap: subscription.gap,
        events: [],
      };
      if (
        !subscription.unread.length &&
        accept &&
        !accept(group, undefined, remaining)
      ) {
        continue;
      }
      while (subscription.unread.length > 0 && count < MAX_READ_EVENTS) {
        const next = subscription.unread[0];
        const size = Buffer.byteLength(JSON.stringify(next));
        if (count > 0 && bytes + size > MAX_READ_BYTES) break;
        if (accept && !accept(group, next, remaining - 1)) break;
        group.events.push(subscription.unread.shift()!);
        if (active) active.unreadBytes -= size;
        count++;
        remaining--;
        bytes += size;
      }
      if (subscription.unread.length && !group.events.length) {
        // On an empty page the first event may have been delivered in part.
        if (!groups.length) break;
        continue;
      }
      groups.push(group);
      subscription.gap = false;
      if (subscription.unread.length === 0) {
        clearInterval(active?.noticeTimer);
        this.completed.delete(task);
      }
      active?.resume?.();
    }
    return { groups, remaining };
  }

  /** Ends every subscription, for example when the session enters YOLO. */
  stopAll(reason: string): void {
    this.pending.abort(new Error(reason));
    this.pending = new AbortController();
    for (const subscription of [...this.subscriptions.values()]) {
      this.end(subscription, reason);
    }
    this.completed = new WeakMap();
  }

  discardInvalidCompleted(): void {
    for (const task of this.host.monitors.getAll()) {
      this.getCompleted(task);
    }
  }

  private getCompleted(task: MonitorTask) {
    const completed = this.completed.get(task);
    if (!completed) return undefined;

    const { server, connectionId } = completed.request;
    if (this.host.serverConfigId(server) === completed.serverConfigId) {
      const currentConnection = this.host.eventsClient(server);
      if (
        !currentConnection ||
        currentConnection.connectionId === connectionId
      ) {
        return completed;
      }
    }
    this.completed.delete(task);
    return undefined;
  }

  /** Ends a running subscription with a final notification. */
  private end(
    subscription: Subscription,
    reason: string,
    keepUnread = false,
  ): void {
    subscription.keepUnread ||= keepUnread;
    this.host.monitors.fail(subscription.id, reason);
    subscription.abort.abort();
  }

  /** Frees what a finished subscription holds. Runs once, on abort. */
  private release(subscription: Subscription): void {
    this.subscriptions.delete(subscription.id);
    const task = this.host.monitors.get(subscription.id);
    if (
      task &&
      subscription.serverConfigId !== undefined &&
      (task.status === 'completed' || subscription.keepUnread) &&
      subscription.unread.length
    ) {
      const { request, serverConfigId, unread, gap } = subscription;
      this.completed.set(task, { request, serverConfigId, unread, gap });
      this.getCompleted(task);
    }
    clearInterval(subscription.noticeTimer);
    clearTimeout(subscription.deadline);
    subscription.resume?.();
    subscription.wake?.();
    void subscription.stream?.cancel().catch(() => {});
  }
}

function isConnectionClosed(error: unknown): boolean {
  return (
    error instanceof SdkError &&
    (error.code === SdkErrorCode.ConnectionClosed ||
      error.code === SdkErrorCode.NotConnected)
  );
}
