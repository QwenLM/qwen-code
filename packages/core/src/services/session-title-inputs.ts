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
import { isApiHistoryDirectoryContext } from '../utils/api-history-metadata.js';

// The live recorder's titleText buffer keeps the last
// MAX_TITLE_USER_DISPLAY_TEXTS user prompts regardless of compaction. Keep
// that projection independent of the bounded API-history tail: a sufficiently
// long turn may place every user prompt before the last
// MAX_TITLE_TAIL_RECORDS records.
const TARGET_TITLE_USER_PROMPTS = MAX_TITLE_USER_DISPLAY_TEXTS;
export const MAX_TITLE_TAIL_RECORDS = 400;

export interface SessionTitleInputs {
  history: Content[];
  userDisplayTexts: Array<string | null | undefined>;
  modPromptKeys: Set<string>;
}

function takeRecentTitlePromptRecords(
  records: readonly ChatRecord[],
): readonly ChatRecord[] {
  const prompts: ChatRecord[] = [];
  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i];
    if (record.type !== 'user' || record.subtype !== undefined) continue;
    prompts.unshift(record);
    if (prompts.length >= TARGET_TITLE_USER_PROMPTS) break;
  }
  return prompts;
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
  const titleRecords = takeRecentTitlePromptRecords(records);
  const tailRecords = records.slice(
    Math.max(0, records.length - MAX_TITLE_TAIL_RECORDS),
  );
  const history = buildApiHistoryFromConversation({ messages: tailRecords });
  const needsRawPromptFallback = !history.some(
    (message) =>
      message.role === 'user' &&
      !isApiHistoryDirectoryContext(message) &&
      message.parts?.some(
        (part) => !part.thought && !part.thoughtSignature && part.text?.trim(),
      ),
  );
  const userDisplayTexts: Array<string | null | undefined> = [];
  const modPromptKeys = new Set<string>();

  for (const record of titleRecords) {
    const payload = record.systemPayload as UserPromptRecordPayload | undefined;
    const [rawPart] = record.message?.parts ?? [];
    const rawText =
      !needsRawPromptFallback ||
      record.message?.role !== 'user' ||
      rawPart?.thought ||
      rawPart?.thoughtSignature
        ? undefined
        : rawPart?.text;
    const displayText =
      record.provenance === 'mod_prompt'
        ? null
        : (payload?.displayText ?? (rawText?.trim() ? rawText : undefined));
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
