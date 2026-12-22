/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  SCHEDULED_TASK_WEBHOOK_MESSAGES_AR,
  SCHEDULED_TASK_WEBHOOK_MESSAGES_EN,
  SCHEDULED_TASK_WEBHOOK_MESSAGES_RU,
  SCHEDULED_TASK_WEBHOOK_MESSAGES_ZH,
  SCHEDULED_TASK_WEBHOOK_MESSAGES_ZH_TW,
} from './scheduled-task-webhook-messages';
import * as transcriptStub from './scheduled-task-webhook-messages.transcript-stub';

describe('scheduled-task-webhook-messages', () => {
  it('keeps identical message keys across all 5 locales', () => {
    const enKeys = Object.keys(SCHEDULED_TASK_WEBHOOK_MESSAGES_EN).sort();
    expect(enKeys.length).toBeGreaterThan(20);
    for (const [label, dict] of [
      ['zh-CN', SCHEDULED_TASK_WEBHOOK_MESSAGES_ZH],
      ['zh-TW', SCHEDULED_TASK_WEBHOOK_MESSAGES_ZH_TW],
      ['ru', SCHEDULED_TASK_WEBHOOK_MESSAGES_RU],
      ['ar', SCHEDULED_TASK_WEBHOOK_MESSAGES_AR],
    ] as const) {
      expect(Object.keys(dict).sort(), `${label} key parity`).toEqual(enKeys);
    }
  });

  it('exports empty dictionaries from the transcript stub', () => {
    expect(transcriptStub.SCHEDULED_TASK_WEBHOOK_MESSAGES_EN).toEqual({});
    expect(transcriptStub.SCHEDULED_TASK_WEBHOOK_MESSAGES_ZH).toEqual({});
    expect(transcriptStub.SCHEDULED_TASK_WEBHOOK_MESSAGES_ZH_TW).toEqual({});
    expect(transcriptStub.SCHEDULED_TASK_WEBHOOK_MESSAGES_RU).toEqual({});
    expect(transcriptStub.SCHEDULED_TASK_WEBHOOK_MESSAGES_AR).toEqual({});
  });
});
