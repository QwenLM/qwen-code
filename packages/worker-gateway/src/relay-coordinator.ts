/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { newRequestId } from './crypto-utils.js';
import { GatewayError } from './errors.js';
import type {
  RelayKind,
  RelayedWorkerReply,
  RelayedWorkerRequest,
} from './types.js';

const MAX_PENDING_PER_NODE = 64;
const DEFAULT_RELAY_TIMEOUT_MS = 30_000;
const MAX_POLL_WAIT_MS = 30_000;
const MAX_POLL_ITEMS = 16;

interface PendingRelayEntry {
  readonly tenantId: string;
  readonly nodeId: string;
  readonly request: RelayedWorkerRequest;
  claimedByConnectionId: string | null;
  claimedByOwnerToken: symbol | null;
  readonly timer: NodeJS.Timeout;
  readonly resolve: (reply: RelayedWorkerReply) => void;
  readonly reject: (error: Error) => void;
}

interface LongPollWaiter {
  readonly connectionId: string;
  readonly tokenGeneration: number;
  readonly maxItems: number;
  readonly timer: NodeJS.Timeout;
  readonly cleanupAbort: () => void;
  readonly resolve: (requests: RelayedWorkerRequest[]) => void;
  readonly reject: (error: Error) => void;
}

export type StreamNotifyHandler = (tenantId: string, nodeId: string) => void;

function nodeKey(tenantId: string, nodeId: string): string {
  return `${tenantId}\0${nodeId}`;
}

export interface SendRelayOptions {
  readonly kind: RelayKind;
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly timeoutMs?: number;
}

/**
 * Coordinates request/reply relaying from the gateway to Personal NAT Workers
 * over either an active WSS stream (push) or HTTP long-poll fallback.
 */
export class RelayCoordinator {
  readonly #now: () => number;
  readonly #defaultTimeoutMs: number;
  readonly #byRequestId = new Map<string, PendingRelayEntry>();
  readonly #queuesByNode = new Map<string, PendingRelayEntry[]>();
  readonly #pollWaitersByNode = new Map<string, LongPollWaiter>();
  readonly #streamNotifiers = new Set<StreamNotifyHandler>();
  #closed = false;

  constructor(options?: { now?: () => number; defaultTimeoutMs?: number }) {
    this.#now = options?.now ?? (() => Date.now());
    this.#defaultTimeoutMs =
      options?.defaultTimeoutMs ?? DEFAULT_RELAY_TIMEOUT_MS;
  }

  addStreamNotifier(handler: StreamNotifyHandler): () => void {
    this.#streamNotifiers.add(handler);
    return () => {
      this.#streamNotifiers.delete(handler);
    };
  }

  send(
    tenantId: string,
    nodeId: string,
    options: SendRelayOptions,
  ): Promise<RelayedWorkerReply> {
    if (this.#closed) {
      return Promise.reject(
        new GatewayError(
          503,
          'gateway_shutting_down',
          'Worker gateway is shutting down.',
        ),
      );
    }

    const key = nodeKey(tenantId, nodeId);
    const existingQueue = this.#queuesByNode.get(key) ?? [];
    if (existingQueue.length >= MAX_PENDING_PER_NODE) {
      return Promise.reject(
        new GatewayError(
          503,
          'personal_worker_queue_full',
          'Personal worker relay queue is full; retry later.',
        ),
      );
    }

    const timeoutMs = Math.max(
      200,
      options.timeoutMs ?? this.#defaultTimeoutMs,
    );
    const requestId = newRequestId();
    const expiresAt = this.#now() + timeoutMs;
    const request: RelayedWorkerRequest = {
      requestId,
      kind: options.kind,
      method: options.method,
      path: options.path,
      headers: { ...options.headers },
      ...(options.body !== undefined ? { body: options.body } : {}),
      expiresAt,
    };

    return new Promise<RelayedWorkerReply>((resolve, reject) => {
      const timer = setTimeout(() => {
        const entry = this.#removeEntry(requestId);
        if (entry) {
          entry.reject(
            new GatewayError(
              503,
              'personal_worker_timeout',
              'Timed out waiting for Personal NAT Worker response.',
            ),
          );
        }
      }, timeoutMs);
      timer.unref();

      const entry: PendingRelayEntry = {
        tenantId,
        nodeId,
        request,
        claimedByConnectionId: null,
        claimedByOwnerToken: null,
        timer,
        resolve,
        reject,
      };
      this.#byRequestId.set(requestId, entry);
      existingQueue.push(entry);
      this.#queuesByNode.set(key, existingQueue);

      // Prefer active WSS stream delivery first.
      for (const notifier of this.#streamNotifiers) {
        try {
          notifier(tenantId, nodeId);
        } catch {
          // Best-effort push; poll fallback still drains unclaimed entries.
        }
      }

      // If still unclaimed and an HTTP long-poll waiter is parked, wake it now.
      if (entry.claimedByConnectionId === null) {
        this.#wakePollWaiter(key);
      }
    });
  }

  claimQueued(
    tenantId: string,
    nodeId: string,
    connectionId: string,
    maxItems: number,
    ownerToken?: symbol,
  ): RelayedWorkerRequest[] {
    const key = nodeKey(tenantId, nodeId);
    const queue = this.#queuesByNode.get(key);
    if (!queue || queue.length === 0) {
      return [];
    }
    const limit = Math.max(1, Math.min(MAX_POLL_ITEMS, maxItems));
    const claimed: RelayedWorkerRequest[] = [];
    const now = this.#now();

    for (const entry of queue) {
      if (claimed.length >= limit) {
        break;
      }
      if (entry.claimedByConnectionId !== null) {
        continue;
      }
      if (entry.request.expiresAt <= now) {
        continue;
      }
      entry.claimedByConnectionId = connectionId;
      entry.claimedByOwnerToken = ownerToken ?? null;
      claimed.push(entry.request);
    }
    return claimed;
  }

  pollWait(
    tenantId: string,
    nodeId: string,
    connectionId: string,
    tokenGeneration: number,
    maxItems: number,
    waitMillis: number,
    signal?: AbortSignal,
  ): Promise<RelayedWorkerRequest[]> {
    if (this.#closed || signal?.aborted) {
      return Promise.resolve([]);
    }
    const immediate = this.claimQueued(
      tenantId,
      nodeId,
      connectionId,
      maxItems,
    );
    if (immediate.length > 0) {
      return Promise.resolve(immediate);
    }
    const clampedWait = Math.max(
      0,
      Math.min(MAX_POLL_WAIT_MS, Math.floor(waitMillis)),
    );
    if (clampedWait === 0) {
      return Promise.resolve([]);
    }

    const key = nodeKey(tenantId, nodeId);
    const previous = this.#pollWaitersByNode.get(key);
    if (previous) {
      clearTimeout(previous.timer);
      previous.cleanupAbort();
      this.#pollWaitersByNode.delete(key);
      previous.resolve([]);
    }

    return new Promise<RelayedWorkerRequest[]>((resolve, reject) => {
      const onAbort = () => {
        const current = this.#pollWaitersByNode.get(key);
        if (current && current.resolve === resolve) {
          clearTimeout(current.timer);
          current.cleanupAbort();
          this.#pollWaitersByNode.delete(key);
          resolve([]);
        }
      };
      const cleanupAbort = () => {
        signal?.removeEventListener('abort', onAbort);
      };
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      const timer = setTimeout(() => {
        const current = this.#pollWaitersByNode.get(key);
        if (current && current.resolve === resolve) {
          current.cleanupAbort();
          this.#pollWaitersByNode.delete(key);
          resolve([]);
        }
      }, clampedWait);
      timer.unref();

      this.#pollWaitersByNode.set(key, {
        connectionId,
        tokenGeneration,
        maxItems: Math.max(1, Math.min(MAX_POLL_ITEMS, maxItems)),
        timer,
        cleanupAbort,
        resolve,
        reject,
      });
    });
  }

  submitReply(
    tenantId: string,
    nodeId: string,
    requestId: string,
    connectionId: string | null,
    reply: RelayedWorkerReply,
    ownerToken?: symbol,
  ): boolean {
    const entry = this.#byRequestId.get(requestId);
    if (!entry) {
      return false;
    }
    if (entry.tenantId !== tenantId || entry.nodeId !== nodeId) {
      return false;
    }
    if (
      entry.claimedByConnectionId === null ||
      connectionId === null ||
      entry.claimedByConnectionId !== connectionId
    ) {
      return false;
    }
    if (ownerToken !== undefined) {
      if (entry.claimedByOwnerToken !== ownerToken) {
        return false;
      }
    } else if (entry.claimedByOwnerToken !== null) {
      return false;
    }
    this.#removeEntry(requestId);
    entry.resolve(reply);
    return true;
  }

  failInFlightForConnection(
    tenantId: string,
    nodeId: string,
    connectionId: string,
    errorCode: string,
    ownerToken?: symbol,
  ): void {
    const key = nodeKey(tenantId, nodeId);
    const queue = this.#queuesByNode.get(key);
    if (!queue) {
      return;
    }
    const toFail = queue.filter((entry) =>
      ownerToken !== undefined
        ? entry.claimedByOwnerToken === ownerToken
        : entry.claimedByConnectionId === connectionId,
    );
    for (const entry of toFail) {
      this.#removeEntry(entry.request.requestId);
      entry.reject(
        new GatewayError(
          503,
          errorCode,
          'Personal worker connection closed while handling request.',
        ),
      );
    }
  }

  failAllForNode(
    tenantId: string,
    nodeId: string,
    errorCode: string,
    status = 503,
  ): void {
    const key = nodeKey(tenantId, nodeId);
    const waiter = this.#pollWaitersByNode.get(key);
    if (waiter) {
      clearTimeout(waiter.timer);
      waiter.cleanupAbort();
      this.#pollWaitersByNode.delete(key);
      waiter.reject(
        new GatewayError(
          status === 401 ? 401 : 503,
          errorCode,
          'Worker credential is no longer active.',
        ),
      );
    }

    const queue = this.#queuesByNode.get(key);
    if (!queue) {
      return;
    }
    for (const entry of [...queue]) {
      this.#removeEntry(entry.request.requestId);
      entry.reject(
        new GatewayError(503, errorCode, 'Personal worker became unavailable.'),
      );
    }
  }

  close(): void {
    this.#closed = true;
    for (const waiter of this.#pollWaitersByNode.values()) {
      clearTimeout(waiter.timer);
      waiter.cleanupAbort();
      waiter.resolve([]);
    }
    this.#pollWaitersByNode.clear();

    for (const entry of [...this.#byRequestId.values()]) {
      this.#removeEntry(entry.request.requestId);
      entry.reject(
        new GatewayError(
          503,
          'gateway_shutting_down',
          'Worker gateway closed while request was in flight.',
        ),
      );
    }
  }

  #wakePollWaiter(key: string): void {
    const waiter = this.#pollWaitersByNode.get(key);
    if (!waiter) {
      return;
    }
    const [tenantId, nodeId] = key.split('\0');
    if (!tenantId || !nodeId) {
      return;
    }
    const claimed = this.claimQueued(
      tenantId,
      nodeId,
      waiter.connectionId,
      waiter.maxItems,
    );
    if (claimed.length === 0) {
      return;
    }
    clearTimeout(waiter.timer);
    waiter.cleanupAbort();
    this.#pollWaitersByNode.delete(key);
    waiter.resolve(claimed);
  }

  #removeEntry(requestId: string): PendingRelayEntry | null {
    const entry = this.#byRequestId.get(requestId);
    if (!entry) {
      return null;
    }
    this.#byRequestId.delete(requestId);
    clearTimeout(entry.timer);
    const key = nodeKey(entry.tenantId, entry.nodeId);
    const queue = this.#queuesByNode.get(key);
    if (queue) {
      const idx = queue.indexOf(entry);
      if (idx >= 0) {
        queue.splice(idx, 1);
      }
      if (queue.length === 0) {
        this.#queuesByNode.delete(key);
      }
    }
    return entry;
  }
}
