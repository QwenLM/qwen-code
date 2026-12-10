/**
 * @license
 * Copyright 2026 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content } from '@google/genai';
import type {
  ChatRecord,
  UserPromptRecordPayload,
} from './chatRecordingService.js';
import {
  buildApiHistoryFromConversation,
  isApiHistoryCompressionCandidate,
} from './session-api-history.js';
import { modPromptTitleKey } from './sessionTitle.js';

const MAX_TITLE_USER_DISPLAY_TEXTS = 20;
// Title generation consumes at most RECENT_MESSAGE_WINDOW (10) recent dialog
// turns and MAX_TITLE_USER_DISPLAY_TEXTS (20) user display/mod projections.
// Slicing large cold transcripts to a bounded tail before building API history
// avoids copying thousands of obsolete tool results into transient heap.
const TARGET_TITLE_DIALOG_RECORDS = 40;
export const MAX_TITLE_TAIL_RECORDS = 400;

export interface SessionTitleInputs {
  history: Content[];
  userDisplayTexts: Array<string | null | undefined>;
  modPromptKeys: Set<string>;
}

function sliceTailRecordsForTitle(
  records: readonly ChatRecord[],
): readonly ChatRecord[] {
  if (records.length <= TARGET_TITLE_DIALOG_RECORDS) {
    return records;
  }
  const minStart = Math.max(0, records.length - MAX_TITLE_TAIL_RECORDS);
  let dialogCount = 0;
  let start = records.length;

  for (let i = records.length - 1; i >= minStart; i--) {
    start = i;
    const record = records[i];
    if (isApiHistoryCompressionCandidate(record)) {
      break;
    }
    if (
      (record.type === 'user' && record.subtype === undefined) ||
      (record.type === 'assistant' && record.subtype === undefined)
    ) {
      dialogCount += 1;
      if (dialogCount >= TARGET_TITLE_DIALOG_RECORDS) {
        break;
      }
    }
  }

  return start === 0 ? records : records.slice(start);
}

/**
 * Derive conversation history, user display-text projections, and Mod prompt
 * keys from a persisted session's active record chain so read-only cold and
 * archived title generation matches live ChatRecordingService behavior while
 * keeping transient heap bounded on long transcripts.
 */
export function extractSessionTitleInputs(
  records: readonly ChatRecord[],
): SessionTitleInputs {
  const tailRecords = sliceTailRecordsForTitle(records);
  const history = buildApiHistoryFromConversation({ messages: tailRecords });
  const userDisplayTexts: Array<string | null | undefined> = [];
  const modPromptKeys = new Set<string>();

  for (const record of tailRecords) {
    if (record.type !== 'user' || record.subtype !== undefined) continue;
    const payload = record.systemPayload as UserPromptRecordPayload | undefined;
    const displayText =
      record.provenance === 'mod_prompt' ? null : payload?.displayText;
    userDisplayTexts.push(displayText);
    if (userDisplayTexts.length > MAX_TITLE_USER_DISPLAY_TEXTS) {
      userDisplayTexts.shift();
    }

    const key =
      record.provenance === 'mod_prompt' && !payload?.asUser
        ? modPromptTitleKey(record.message?.parts ?? [])
        : undefined;
    if (key?.trim()) {
      modPromptKeys.delete(key);
      modPromptKeys.add(key);
      if (modPromptKeys.size > MAX_TITLE_USER_DISPLAY_TEXTS) {
        const [oldest] = modPromptKeys;
        if (oldest !== undefined) modPromptKeys.delete(oldest);
      }
    }
  }

  return { history, userDisplayTexts, modPromptKeys };
}
