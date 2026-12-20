/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { TurnTiming } from './turn-timing.js';

/** Bounded, per-user-turn timings. All offsets use the same monotonic clock. */
export class RequestPreparationTiming {
  readonly turn: TurnTiming;
  private agentAt?: number;
  private transportAt?: number;
  private dispatchAt?: number;
  private requestId?: string;
  private readyMs = 0;
  private readyDepth = 0;
  private readyStartedAt?: number;

  constructor(
    private readonly submittedAt: number,
    private readonly now: () => number = () => performance.now(),
  ) { this.turn = new TurnTiming(submittedAt, now); }

  async waitForReady<T>(work: () => Promise<T>): Promise<T> {
    const endWait = this.turn.begin('ready_wait');
    const tracked = this.agentAt === undefined;
    if (tracked && this.readyDepth++ === 0) this.readyStartedAt = this.now();
    try {
      return await work();
    } finally {
      endWait();
      if (tracked && --this.readyDepth === 0 && this.readyStartedAt !== undefined) {
        this.readyMs += Math.max(0, this.now() - this.readyStartedAt);
        this.readyStartedAt = undefined;
      }
    }
  }

  markAgentStart(): void {
    if (this.agentAt !== undefined) return;
    this.turn.phase('request_prepare');
    this.agentAt = this.now();
    // Count the union of readiness waits, clipped to the entry phase.
    if (this.readyStartedAt !== undefined) {
      this.readyMs += Math.max(0, this.agentAt - this.readyStartedAt);
      this.readyStartedAt = undefined;
    }
  }
  markTransportStart(requestId: string): void {
    if (this.transportAt !== undefined) return;
    this.requestId = requestId;
    this.transportAt = this.now();
  }
  markNetworkDispatch(requestId: string, observedAtMs = this.now()): void {
    if (this.requestId === requestId) this.dispatchAt ??= observedAtMs;
  }

  toJSON(requestId: string): string | undefined {
    if (
      requestId !== this.requestId ||
      this.agentAt === undefined ||
      this.transportAt === undefined
    )
      return undefined;
    const entryMs = this.agentAt - this.submittedAt;
    const requestMs = this.transportAt - this.agentAt;
    const transportMs = this.dispatchAt === undefined
      ? undefined : this.dispatchAt - this.transportAt;
    if (![entryMs, requestMs, this.readyMs, ...(transportMs === undefined ? [] : [transportMs])]
      .every((value) => Number.isFinite(value) && value >= 0)) return undefined;
    const readyMs = Math.min(this.readyMs, entryMs);
    // Four exclusive phases.
    // A missing dispatch means unsupported transport or failure before dispatch, never zero.
    return JSON.stringify({
      version: 2,
      ready_wait_ms: Math.round(readyMs),
      input_prepare_ms: Math.round(entryMs - readyMs),
      request_prepare_ms: Math.round(requestMs),
      ...(this.dispatchAt === undefined
        ? {}
        : {
            transport_prepare_ms: Math.round(
              this.dispatchAt - this.transportAt,
            ),
          }),
    });
  }
}
