/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { PartListUnion } from '@google/genai';
import type { Config } from '../config/config.js';
import type { GoalTurnPermit } from '../goals/goal-protocol.js';
import type {
  NotificationRecordPayload,
  UserPromptRecordPayload,
} from '../services/chatRecordingService.js';

export type UserTurnRecord =
  | {
      kind: 'user';
      message: PartListUnion;
      payload?: UserPromptRecordPayload;
      promptId?: string;
      daemonPromptId?: string;
      goalPermit?: GoalTurnPermit;
    }
  | {
      kind: 'goal';
      message: PartListUnion;
      goalPermit: GoalTurnPermit;
    }
  | {
      kind: 'cron';
      message: PartListUnion;
      displayText?: string;
    }
  | {
      kind: 'notification';
      message: PartListUnion;
      displayText?: string;
      backgroundTask?: NotificationRecordPayload['backgroundTask'];
    };

/** Writes the host's record at its existing timing. */
export function recordUserTurn(
  config: Config,
  record: UserTurnRecord,
): string | undefined {
  const recorder = config.getChatRecordingService();
  switch (record.kind) {
    case 'user':
      return recorder?.recordUserMessage(
        record.message,
        record.goalPermit,
        record.payload,
        record.promptId,
        record.daemonPromptId,
      );
    case 'goal':
      recorder?.recordGoalRuntimeMessage(record.message, record.goalPermit);
      break;
    case 'cron':
      recorder?.recordCronPrompt(record.message, record.displayText);
      break;
    case 'notification':
      if (record.backgroundTask !== undefined) {
        recorder?.recordNotification(
          record.message,
          record.displayText,
          record.backgroundTask,
        );
      } else {
        recorder?.recordNotification(record.message, record.displayText);
      }
      break;
    default: {
      // A new kind without a case has to fail HERE, at compile time. This runs
      // outside the caller's `try` (Session.ts), so a runtime throw escapes the
      // turn handler instead of being turned into a turn error.
      const _exhaustive: never = record;
      void _exhaustive;
    }
  }
  return undefined;
}
