/**
 * @license
 * Copyright 2026 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content } from '@google/genai';
import {
  MAX_TITLE_USER_DISPLAY_TEXTS,
  type ChatRecord,
  type UserPromptRecordPayload,
} from './chatRecordingService.js';
import { buildApiHistoryFromConversation } from './session-api-history.js';
import { modPromptTitleKey } from './sessionTitle.js';

// The live recorder's titleText buffer keeps the last
// MAX_TITLE_USER_DISPLAY_TEXTS user prompts regardless of compaction, so the
// cold tail window counts user prompts — not all dialog records — to reach the
// same projection. Both the window target and the projection cap derive from
// the recorder's exported constant so the two sides cannot diverge. A turn
// that emits many assistant records per prompt must not exhaust the budget
// before its prompts are covered, and a compaction boundary must not truncate
// the projection. MAX_TITLE_TAIL_RECORDS bounds transient heap on long
// transcripts; the slicer still walks back to the nearest prompt when the cap
// would otherwise leave the tail with no prompt at all.
const TARGET_TITLE_USER_PROMPTS = MAX_TITLE_USER_DISPLAY_TEXTS;
export const MAX_TITLE_TAIL_RECORDS = 400;

export interface SessionTitleInputs {
  history: Content[];
  userDisplayTexts: Array<string | null | undefined>;
  modPromptKeys: Set<string>;
}

function sliceTailRecordsForTitle(
  records: readonly ChatRecord[],
): readonly ChatRecord[] {
  if (records.length <= TARGET_TITLE_USER_PROMPTS) {
    return records;
  }
  const minStart = Math.max(0, records.length - MAX_TITLE_TAIL_RECORDS);
  let userPrompts = 0;
  let start = records.length;

  for (let i = records.length - 1; i >= minStart; i--) {
    start = i;
    const record = records[i];
    if (record.type === 'user' && record.subtype === undefined) {
      userPrompts += 1;
      if (userPrompts >= TARGET_TITLE_USER_PROMPTS) {
        break;
      }
    }
  }

  // A single long agentic turn can push every prompt before the cap, leaving
  // the bounded scan with zero prompts and an assistant-only tail that fails
  // closed as empty_history. Walk back to the nearest prompt so the tail never
  // begins mid-turn and always holds at least one prompt when one exists.
  if (userPrompts === 0) {
    for (let i = minStart - 1; i >= 0; i--) {
      const record = records[i];
      if (record.type === 'user' && record.subtype === undefined) {
        start = i;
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
