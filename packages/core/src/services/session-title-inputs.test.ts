/**
 * @license
 * Copyright 2026 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { ChatRecord } from './chatRecordingService.js';
import {
  MAX_TITLE_TAIL_RECORDS,
  extractSessionTitleInputs,
} from './session-title-inputs.js';

function makeRecord(overrides: Partial<ChatRecord>): ChatRecord {
  return {
    uuid: 'u-1',
    parentUuid: null,
    sessionId: 'sess-1',
    timestamp: '2026-12-10T00:00:00.000Z',
    type: 'user',
    cwd: '/tmp/workspace',
    version: '0.29.8',
    ...overrides,
  };
}

describe('extractSessionTitleInputs', () => {
  it('builds API history and extracts displayText and mod prompt keys', () => {
    const records: ChatRecord[] = [
      makeRecord({
        uuid: 'u-1',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'raw expanded prompt' }] },
        systemPayload: {
          displayText: 'Fix sidebar rename button',
          hookContext: '',
        },
      }),
      makeRecord({
        uuid: 'a-1',
        parentUuid: 'u-1',
        type: 'assistant',
        message: { role: 'model', parts: [{ text: 'Sure, checking it now.' }] },
      }),
      makeRecord({
        uuid: 'u-2',
        parentUuid: 'a-1',
        type: 'user',
        provenance: 'mod_prompt',
        message: { role: 'user', parts: [{ text: 'mod injected prompt' }] },
      }),
      makeRecord({
        uuid: 'u-3',
        parentUuid: 'u-2',
        type: 'user',
        provenance: 'mod_prompt',
        message: { role: 'user', parts: [{ text: 'mod as user prompt' }] },
        systemPayload: {
          displayText: 'mod as user prompt',
          hookContext: '',
          asUser: true,
        },
      }),
    ];

    const inputs = extractSessionTitleInputs(records);

    expect(inputs.history).toHaveLength(4);
    expect(inputs.userDisplayTexts).toEqual([
      'Fix sidebar rename button',
      null,
      null,
    ]);
    expect(inputs.modPromptKeys.has('mod injected prompt')).toBe(true);
    expect(inputs.modPromptKeys.has('mod as user prompt')).toBe(false);
  });

  it('caps tracked userDisplayTexts and modPromptKeys to the latest 20 entries', () => {
    const records: ChatRecord[] = [];
    for (let i = 0; i < 25; i++) {
      records.push(
        makeRecord({
          uuid: `u-${i}`,
          parentUuid: i === 0 ? null : `u-${i - 1}`,
          type: 'user',
          provenance: 'mod_prompt',
          message: { role: 'user', parts: [{ text: `mod-${i}` }] },
        }),
      );
    }

    const inputs = extractSessionTitleInputs(records);

    expect(inputs.userDisplayTexts).toHaveLength(20);
    expect(inputs.modPromptKeys.size).toBe(20);
    expect(inputs.modPromptKeys.has('mod-0')).toBe(false);
    expect(inputs.modPromptKeys.has('mod-24')).toBe(true);
  });

  it('ignores non-prompt system records and tool_result records for displayText tracking', () => {
    const records: ChatRecord[] = [
      makeRecord({
        uuid: 's-1',
        type: 'system',
        subtype: 'custom_title',
        systemPayload: { customTitle: 'Old name', titleSource: 'manual' },
      }),
      makeRecord({
        uuid: 'u-1',
        parentUuid: 's-1',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'Investigate build error' }] },
      }),
      makeRecord({
        uuid: 't-1',
        parentUuid: 'u-1',
        type: 'tool_result',
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'call-1',
                name: 'read_file',
                response: { output: 'file contents' },
              },
            },
          ],
        },
      }),
      makeRecord({
        uuid: 'a-1',
        parentUuid: 't-1',
        type: 'assistant',
        message: {
          role: 'model',
          parts: [{ text: 'Found the syntax issue.' }],
        },
      }),
    ];

    const inputs = extractSessionTitleInputs(records);

    expect(inputs.userDisplayTexts).toEqual([undefined]);
    expect(inputs.modPromptKeys.size).toBe(0);
    expect(inputs.history.length).toBeGreaterThanOrEqual(2);
  });

  it('slices very long transcripts to a bounded tail before building API history', () => {
    const records: ChatRecord[] = [];
    for (let i = 0; i < 600; i++) {
      records.push(
        makeRecord({
          uuid: `u-${i}`,
          parentUuid: i === 0 ? null : `a-${i - 1}`,
          type: 'user',
          message: { role: 'user', parts: [{ text: `question-${i}` }] },
        }),
        makeRecord({
          uuid: `a-${i}`,
          parentUuid: `u-${i}`,
          type: 'assistant',
          message: { role: 'model', parts: [{ text: `answer-${i}` }] },
        }),
      );
    }

    const inputs = extractSessionTitleInputs(records);

    expect(inputs.history.length).toBeLessThanOrEqual(MAX_TITLE_TAIL_RECORDS);
    expect(inputs.history.length).toBeLessThan(records.length);
    const lastText = inputs.history.at(-1)?.parts?.[0]?.text;
    expect(lastText).toBe('answer-599');
    expect(inputs.userDisplayTexts).toHaveLength(20);
  });
});
