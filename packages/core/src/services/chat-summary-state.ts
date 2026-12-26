/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { getCurrentAgentId } from '../agents/runtime/agent-context.js';
import { CompressionStatus } from '../core/compression-status.js';
import type {
  ChatCompressionRecordPayload,
  ChatRecord,
} from './chatRecordingService.js';

export function getSummaryTurns(record: ChatRecord | undefined): number[] {
  const payload = record?.systemPayload as
    | ChatCompressionRecordPayload
    | undefined;
  const turns = payload?.summaryTurns;
  return Array.isArray(turns) &&
    turns.every((turn) => Number.isSafeInteger(turn) && turn >= 0)
    ? turns
    : [];
}

export class ChatSummaryState {
  private turns: number[] = [];
  onChange?: (count: number) => void;

  get count(): number {
    return this.turns.length;
  }

  restore(turns: number[] = []): void {
    const previous = this.count;
    this.turns = turns;
    if (this.count !== previous) this.onChange?.(this.count);
  }

  append(record: ChatRecord, turnCount: number): void {
    if (record.subtype === 'rewind') {
      this.restore(this.turns.filter((turn) => turn <= turnCount));
      return;
    }
    if (record.subtype !== 'chat_compression') return;
    const payload = record.systemPayload as ChatCompressionRecordPayload;
    // Fast compression can keep an earlier prefix on the checkpoint. Only
    // a full summary sets the prefix on the new result itself.
    if (
      !getCurrentAgentId() &&
      payload.info.compressionStatus === CompressionStatus.COMPRESSED &&
      (payload.info.summaryPrefixLength ?? 0) > 0
    ) {
      this.restore([...this.turns, turnCount]);
    }
    if (this.count) payload.summaryTurns = this.turns;
  }
}
