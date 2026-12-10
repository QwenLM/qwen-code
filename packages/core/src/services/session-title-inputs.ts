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
import { buildApiHistoryFromConversation } from './session-api-history.js';
import { modPromptTitleKey } from './sessionTitle.js';

const MAX_TITLE_USER_DISPLAY_TEXTS = 20;

export interface SessionTitleInputs {
  history: Content[];
  userDisplayTexts: Array<string | null | undefined>;
  modPromptKeys: Set<string>;
}

/**
 * Derive conversation history, user display-text projections, and Mod prompt
 * keys from a persisted session's active record chain so read-only cold and
 * archived title generation matches live ChatRecordingService behavior.
 */
export function extractSessionTitleInputs(
  records: readonly ChatRecord[],
): SessionTitleInputs {
  const history = buildApiHistoryFromConversation({ messages: records });
  const userDisplayTexts: Array<string | null | undefined> = [];
  const modPromptKeys = new Set<string>();

  for (const record of records) {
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
