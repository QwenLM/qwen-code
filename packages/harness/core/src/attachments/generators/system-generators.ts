/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview System-level attachment generators.
 *
 * Generators:
 *   - getDateChangeAttachments(): Announce the current date when the model has not seen it
 *   - getCriticalSystemReminderAttachment(): Build a critical reminder
 *   - getTokenUsageAttachment(): Report token budget status
 *   - getCompactionReminderAttachment(): Prompt compaction reminder
 *   - getCodeModeReceiptAttachments(): Receipts of undelivered CodeMode scripts
 */

import {
  type AttachmentToolUseContext,
  type AttachmentMessage,
  DateChangeAttachment,
  CriticalSystemReminderAttachment,
  TokenUsageAttachment,
  CompactionReminderAttachment,
  CodeModeReceiptAttachment,
} from '../types.js';
import { drainCodeModeReceipts } from '../../codemode/session.js';
import { isDateChangeMessage } from '../models/system-attachments.js';
import { getCurrentLocalDate } from '../../utils/date.js';
import type { Message } from '../../protocol/transcript/message.js';

/**
 * Compare with the most recent date the model saw. An empty retained
 * history (including after compaction) needs an initial announcement.
 */
export async function getDateChangeAttachments(
  ctx: AttachmentToolUseContext,
  messages?: ReadonlyArray<Message | AttachmentMessage>,
): Promise<DateChangeAttachment[]> {
  const currentDate = getCurrentLocalDate();
  // Older callers without transcript access use their local delivery state.
  const previousDate = messages
    ? messages.findLast(isDateChangeMessage)?.attachment.newDate
    : ctx.lastDateSeen;
  if (!messages) ctx.lastDateSeen = currentDate;
  if (previousDate === currentDate) return [];

  return [
    new DateChangeAttachment({
      type: 'date_change',
      newDate: currentDate,
      ...(previousDate === undefined && { isInitial: true }),
    }),
  ];
}

/**
 * Build a CriticalSystemReminderAttachment with the given content.
 *
 * This is a utility function, not a generator — callers decide when to inject.
 */
export function getCriticalSystemReminderAttachment(
  content: string,
): CriticalSystemReminderAttachment {
  return new CriticalSystemReminderAttachment({
    type: 'critical_system_reminder',
    content,
  });
}

/**
 * Build a TokenUsageAttachment reporting current budget status.
 */
export function getTokenUsageAttachment(
  used: number,
  total: number,
): TokenUsageAttachment {
  return new TokenUsageAttachment({
    type: 'token_usage',
    used,
    total,
    remaining: Math.max(0, total - used),
  });
}

/**
 * Build a CompactionReminderAttachment.
 *
 * Callers should throttle this — it should only be emitted when context
 * is nearing the window limit.
 */
export function getCompactionReminderAttachment(): CompactionReminderAttachment {
  return new CompactionReminderAttachment({ type: 'compaction_reminder' });
}

/**
 * Receipts of CodeMode scripts whose results never reached the model. Pass the
 * agent's id for a subagent; the main agent's receipts are keyed without one.
 */
export function getCodeModeReceiptAttachments(
  ctx: AttachmentToolUseContext,
  agentId?: string,
): CodeModeReceiptAttachment[] {
  if (!ctx.config) return [];
  const receipts = drainCodeModeReceipts(ctx.config, agentId);
  return receipts.length
    ? [new CodeModeReceiptAttachment({ type: 'code_mode_receipt', receipts })]
    : [];
}
