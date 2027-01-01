/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import type { ChannelAgentBridge } from './ChannelAgentBridge.js';
import type { Envelope } from './types.js';

export const CHANNEL_ATTENDANCE_META_KEY = 'qwen.channel.attendance';

export type ChannelInputSource = 'human' | 'human-mention' | 'automated';
export type ChannelAttendance = 'human' | readonly string[];

function isHuman(envelope: Envelope): boolean {
  return envelope.inputSource === undefined
    ? !envelope.senderTag
    : envelope.inputSource !== 'automated';
}

export class ChannelMessageAttendance {
  private readonly keys = new WeakMap<Envelope, readonly string[]>();

  record(
    bridge: Pick<ChannelAgentBridge, 'reportUserMessageAccepted'>,
    sessionId: string,
    envelope: Envelope,
  ): void {
    const keys = this.forEnvelope(envelope);
    if (keys.length > 0) {
      // Prompt admission can still report the same keys if early reporting fails.
      void bridge.reportUserMessageAccepted?.(sessionId, keys).catch(() => {});
    }
  }

  coalesce(target: Envelope, envelopes: Envelope[]): void {
    this.keys.set(
      target,
      envelopes.flatMap((envelope) => this.forEnvelope(envelope)),
    );
  }

  forEnvelope(envelope: Envelope): readonly string[] {
    const existing = this.keys.get(envelope);
    if (existing) return existing;
    if (!isHuman(envelope)) return [];
    const id = envelope.attendanceEventId || envelope.messageId || randomUUID();
    const key = createHash('sha256')
      .update(
        JSON.stringify([
          envelope.channelName,
          envelope.chatId,
          envelope.threadId,
          id,
        ]),
      )
      .digest('hex');
    const keys = [key];
    this.keys.set(envelope, keys);
    return keys;
  }
}
