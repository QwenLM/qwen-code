/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ChannelAgentBridge } from './ChannelAgentBridge.js';
import type { Envelope } from './types.js';

export function isAutomatedEnvelope(envelope: Envelope): boolean {
  return envelope.automated ?? Boolean(envelope.senderTag);
}

export class ChannelMessageAttendance {
  private readonly reports = new WeakMap<Envelope, Promise<boolean>>();

  record(
    bridge: ChannelAgentBridge,
    sessionId: string,
    envelope: Envelope,
  ): void {
    if (
      !bridge.reportUserMessageAccepted ||
      isAutomatedEnvelope(envelope) ||
      this.reports.has(envelope)
    ) {
      return;
    }
    this.reports.set(
      envelope,
      bridge.reportUserMessageAccepted(sessionId).catch(() => false),
    );
  }

  coalesce(target: Envelope, envelopes: Envelope[]): void {
    const reports = envelopes
      .filter((envelope) => !isAutomatedEnvelope(envelope))
      .map((envelope) => this.reports.get(envelope));
    // If any human message went unreported, the replay still counts once.
    if (reports.length > 0 && reports.every((report) => report !== undefined)) {
      this.reports.set(
        target,
        Promise.all(reports).then((results) => results.every(Boolean)),
      );
    }
  }

  forEnvelope(envelope: Envelope): Promise<boolean> | undefined {
    return this.reports.get(envelope);
  }
}
