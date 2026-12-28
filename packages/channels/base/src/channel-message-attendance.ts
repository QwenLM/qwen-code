/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ChannelAgentBridge } from './ChannelAgentBridge.js';
import type { Envelope } from './types.js';

export const CHANNEL_ATTENDANCE_META_KEY = 'qwen.channel.attendance';

export type ChannelInputSource = 'human' | 'human-mention' | 'automated';
export type ChannelAttendance = 'human' | 'automated' | 'reported';

function initialAttendance(envelope: Envelope): ChannelAttendance {
  if (envelope.inputSource !== undefined) {
    return envelope.inputSource === 'automated' ? 'automated' : 'human';
  }
  return envelope.senderTag ? 'automated' : 'human';
}

export class ChannelMessageAttendance {
  private readonly states = new WeakMap<Envelope, Promise<ChannelAttendance>>();

  record(
    bridge: Pick<ChannelAgentBridge, 'reportUserMessageAccepted'>,
    sessionId: string,
    envelope: Envelope,
  ): void {
    if (
      !bridge.reportUserMessageAccepted ||
      this.states.has(envelope) ||
      initialAttendance(envelope) !== 'human'
    ) {
      return;
    }
    this.states.set(
      envelope,
      bridge.reportUserMessageAccepted(sessionId).then(
        (accepted) => (accepted ? 'reported' : 'human'),
        () => 'human',
      ),
    );
  }

  coalesce(target: Envelope, envelopes: Envelope[]): void {
    this.states.set(
      target,
      Promise.all(envelopes.map((envelope) => this.forEnvelope(envelope))).then(
        (states) => {
          if (states.includes('human')) return 'human';
          return states.includes('reported') ? 'reported' : 'automated';
        },
      ),
    );
  }

  forEnvelope(
    envelope: Envelope,
  ): ChannelAttendance | Promise<ChannelAttendance> {
    return this.states.get(envelope) ?? initialAttendance(envelope);
  }
}
