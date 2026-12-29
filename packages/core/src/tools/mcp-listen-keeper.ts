/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ProtocolError,
  type Client,
  type McpSubscription,
} from '@modelcontextprotocol/client';

export const LISTEN_FIRST_WAIT_MS = 1_000;
export const LISTEN_MAX_WAIT_MS = 60_000;
/** A stream that stayed open this long starts the waits over. */
export const LISTEN_SETTLED_STREAM_MS = 30_000;
export const LISTEN_MAX_FAILURES = 3;

export interface McpListenKeeperHost {
  /** Whether the connection is up and nobody is closing it. */
  isConnected(): boolean;
  /** A new stream is open; changes made while none was open were lost. */
  reopened(): void;
  /** The server answered and refused a new stream. */
  refused(error: unknown): void;
  /** Reopening failed `LISTEN_MAX_FAILURES` times in a row. */
  lost(error: unknown): void;
}

/**
 * Keeps a 2026-07-28 connection's listen stream open. The SDK opens one at
 * connect and never reopens it, so change notifications stop when it ends.
 */
export class McpListenKeeper {
  private readonly filter: McpSubscription['honoredFilter'];
  private wait = LISTEN_FIRST_WAIT_MS;
  private failures = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;
  /** The latest stream this keeper opened; the first one belongs to the SDK. */
  private own: McpSubscription | undefined;

  constructor(
    private readonly client: Pick<Client, 'listen'>,
    first: McpSubscription,
    private readonly timeout: number | undefined,
    private readonly host: McpListenKeeperHost,
  ) {
    this.filter = first.honoredFilter;
    this.watch(first);
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    void this.own?.close().catch(() => {});
  }

  private watch(stream: McpSubscription): void {
    const openedAt = Date.now();
    void stream.closed.then(() => {
      if (this.stopped) return;
      if (Date.now() - openedAt >= LISTEN_SETTLED_STREAM_MS) {
        this.wait = LISTEN_FIRST_WAIT_MS;
      }
      this.schedule();
    });
  }

  private schedule(): void {
    if (this.stopped || !this.host.isConnected()) return;
    this.timer = setTimeout(() => void this.reopen(), this.wait);
    this.timer.unref?.();
    this.wait = Math.min(this.wait * 2, LISTEN_MAX_WAIT_MS);
  }

  private async reopen(): Promise<void> {
    if (this.stopped || !this.host.isConnected()) return;
    let stream: McpSubscription;
    try {
      stream = await this.client.listen(this.filter, {
        timeout: this.timeout,
      });
    } catch (error) {
      if (this.stopped || !this.host.isConnected()) return;
      if (error instanceof ProtocolError) {
        this.host.refused(error);
      } else if (++this.failures >= LISTEN_MAX_FAILURES) {
        this.host.lost(error);
      } else {
        this.schedule();
      }
      return;
    }
    if (this.stopped) {
      void stream.close().catch(() => {});
      return;
    }
    this.failures = 0;
    this.own = stream;
    this.watch(stream);
    this.host.reopened();
  }
}
