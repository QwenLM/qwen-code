/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { SdkError, SdkErrorCode } from '@modelcontextprotocol/client';
import type {
  EventOccurrence,
  EventsClientExtension,
  EventSubscription,
} from '@modelcontextprotocol/client/ext/events';
import type { MonitorRegistry } from '../../services/monitorRegistry.js';
import { MCPServerStatus } from '../../tools/mcp-status.js';
import { truncateNotificationLabel } from '../../utils/terminalSafe.js';

export const MAX_EVENT_SUBSCRIPTIONS = 8;
export const MAX_UNREAD_EVENTS = 200;
export const MAX_UNREAD_BYTES = 256 * 1024;
export const MAX_SUBSCRIPTION_NOTICES = 100;
export const MAX_SUBSCRIPTION_TIMEOUT_MS = 24 * 60 * 60 * 1000;
export const UNREAD_NOTICE_INTERVAL_MS = 60_000;
export const MAX_READ_EVENTS = 50;
export const MAX_READ_BYTES = 32 * 1024;

export interface SubscribeRequest {
  server: string;
  event: string;
  arguments?: Record<string, unknown>;
  description: string;
  timeoutMs?: number;
  toolUseId?: string;
}

/** What the subscriptions need from the rest of the session. */
export interface EventSubscriptionsHost {
  monitors: Pick<MonitorRegistry, 'register' | 'emitNotice' | 'fail'>;
  /** The path the task registry reserves for the task's output. */
  outputFile(id: string): string;
  /** False when the server was removed from the session or disabled. */
  hasServer(server: string): boolean;
  /** The Events client of the server's current connection. */
  eventsClient(server: string): EventsClientExtension | undefined;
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
  abort: AbortController;
  stream: EventSubscription;
  cursor: string | null;
  unread: EventOccurrence[];
  unreadBytes: number;
  /** Events may have been missed since the last read. */
  gap: boolean;
  /** Continues the loop that a full buffer paused. */
  resume?: () => void;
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

  constructor(private readonly host: EventSubscriptionsHost) {}

  /** Subscribes and returns the id of the task that represents it. */
  async subscribe(
    request: SubscribeRequest,
    signal: AbortSignal,
  ): Promise<string> {
    this.checkLimit();
    const id = `mcpev_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const state: Omit<Subscription, 'stream'> = {
      id,
      request,
      abort: new AbortController(),
      cursor: null,
      unread: [],
      unreadBytes: 0,
      gap: false,
    };
    const subscription: Subscription = Object.assign(state, {
      stream: await this.open(state, signal),
    });
    try {
      // Calls that waited for the server at the same time all passed the
      // first check.
      this.checkLimit();
    } catch (error) {
      void subscription.stream.cancel().catch(() => {});
      throw error;
    }
    this.subscriptions.set(id, subscription);
    subscription.abort.signal.addEventListener('abort', () =>
      this.release(subscription),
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
        () => this.end(subscription, 'The subscription reached its deadline.'),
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
    const events = this.host.eventsClient(request.server);
    if (!events?.supported) {
      throw new Error(
        `MCP server "${request.server}" does not offer events on its current connection.`,
      );
    }
    signal.throwIfAborted();
    const opening = events.subscribe({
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
          (late) => late.cancel(),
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
          throw new Error('The server ended the subscription.');
        } catch (error) {
          if (signal.aborted) return;
          if (!isConnectionClosed(error)) throw error;
        }
        // The connection closed: the SDK cannot repair that. Subscribe again
        // on the server's next connection, from where this one stopped.
        subscription.cursor = subscription.stream.cursor;
        if (subscription.cursor === null) subscription.gap = true;
        subscription.stream = await this.reopen(subscription);
      }
    } catch (error) {
      if (signal.aborted) return;
      this.end(
        subscription,
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  /**
   * Subscribes again once the server offers events again. One status listener
   * covers the whole wait, so a change that arrives while a subscribe request
   * is pending is not lost.
   */
  private async reopen(subscription: Subscription): Promise<EventSubscription> {
    const { server } = subscription.request;
    const { signal } = subscription.abort;
    const usable = () => this.host.eventsClient(server)?.supported === true;
    let changes = 0;
    let withoutEvents = false;
    let wake: (() => void) | undefined;
    const stop = this.host.onServerStatus((name, status) => {
      if (name !== server) return;
      changes++;
      withoutEvents = status === MCPServerStatus.CONNECTED && !usable();
      wake?.();
    });
    const onAbort = () => wake?.();
    signal.addEventListener('abort', onAbort);
    try {
      for (;;) {
        signal.throwIfAborted();
        if (!this.host.hasServer(server)) {
          throw new Error(`MCP server "${server}" was removed or disabled.`);
        }
        if (withoutEvents) {
          throw new Error(`MCP server "${server}" reconnected without events.`);
        }
        const seen = changes;
        if (usable()) {
          try {
            return await this.open(subscription, signal);
          } catch (error) {
            // A client that is between two connections can look connected
            // for a moment: any failure while it offers no events means
            // "not yet".
            if (usable() && !isConnectionClosed(error)) throw error;
          }
        }
        if (changes === seen) {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          wake = undefined;
        }
      }
    } finally {
      stop();
      signal.removeEventListener('abort', onAbort);
    }
  }

  /**
   * Tells the model that events wait, now and then once a minute while they
   * stay unread: the notification queue may evict a single notice. The text
   * carries the count and the model's own description, nothing from the server.
   */
  private startNotices(subscription: Subscription): void {
    const notify = () =>
      this.host.monitors.emitNotice(
        subscription.id,
        `MCP events "${truncateNotificationLabel(subscription.request.description)}": ${subscription.unread.length} unread${subscription.gap ? ', and some may have been missed' : ''}. Get them with mcp_events, action "read".`,
      );
    notify();
    clearInterval(subscription.noticeTimer);
    subscription.noticeTimer = setInterval(notify, UNREAD_NOTICE_INTERVAL_MS);
    subscription.noticeTimer.unref?.();
  }

  /** Takes unread events out of the buffers, oldest subscription first. */
  read(): { groups: UnreadEvents[]; remaining: number } {
    const groups: UnreadEvents[] = [];
    let count = 0;
    let bytes = 0;
    for (const subscription of this.subscriptions.values()) {
      const events: EventOccurrence[] = [];
      while (subscription.unread.length > 0 && count < MAX_READ_EVENTS) {
        const size = Buffer.byteLength(JSON.stringify(subscription.unread[0]));
        if (count > 0 && bytes + size > MAX_READ_BYTES) break;
        events.push(subscription.unread.shift()!);
        subscription.unreadBytes -= size;
        count++;
        bytes += size;
      }
      if (events.length === 0 && !subscription.gap) continue;
      const { server, event, description } = subscription.request;
      groups.push({
        id: subscription.id,
        server,
        event,
        description,
        gap: subscription.gap,
        events,
      });
      subscription.gap = false;
      if (subscription.unread.length === 0) {
        clearInterval(subscription.noticeTimer);
      }
      subscription.resume?.();
    }
    let remaining = 0;
    for (const subscription of this.subscriptions.values()) {
      remaining += subscription.unread.length;
    }
    return { groups, remaining };
  }

  /** Ends every subscription, for example when the session enters YOLO. */
  stopAll(reason: string): void {
    for (const subscription of [...this.subscriptions.values()]) {
      this.end(subscription, reason);
    }
  }

  /** Ends a running subscription with a final notification. */
  private end(subscription: Subscription, reason: string): void {
    this.host.monitors.fail(subscription.id, reason);
    subscription.abort.abort();
  }

  /** Frees what a finished subscription holds. Runs once, on abort. */
  private release(subscription: Subscription): void {
    this.subscriptions.delete(subscription.id);
    clearInterval(subscription.noticeTimer);
    clearTimeout(subscription.deadline);
    subscription.resume?.();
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
