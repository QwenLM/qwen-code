/**
 * @license
 * Copyright 2026 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { Config } from '../config/config.js';
import {
  MAX_TITLE_USER_DISPLAY_TEXTS,
  type ChatRecord,
} from './chatRecordingService.js';
import {
  MAX_TITLE_TAIL_RECORDS,
  extractSessionTitleInputs,
} from './session-title-inputs.js';
import { tryGenerateSessionTitleFromHistory } from './sessionTitle.js';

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

  it('keeps the display projection across a compaction boundary to match the live recorder', () => {
    const records: ChatRecord[] = [];
    for (let i = 0; i < 30; i++) {
      records.push(
        makeRecord({
          uuid: `pre-u-${i}`,
          parentUuid: i === 0 ? null : `pre-a-${i - 1}`,
          type: 'user',
          message: { role: 'user', parts: [{ text: `pre-question-${i}` }] },
          systemPayload: {
            displayText: `pre-question-${i}`,
            hookContext: '',
          },
        }),
        makeRecord({
          uuid: `pre-a-${i}`,
          parentUuid: `pre-u-${i}`,
          type: 'assistant',
          message: { role: 'model', parts: [{ text: `pre-answer-${i}` }] },
        }),
      );
    }
    records.push(
      makeRecord({
        uuid: 'comp-1',
        parentUuid: 'pre-a-29',
        type: 'system',
        subtype: 'chat_compression',
        systemPayload: {
          compressedHistory: [
            { role: 'user', parts: [{ text: 'compressed summary' }] },
          ],
        } as unknown as ChatRecord['systemPayload'],
      }),
    );
    for (let i = 0; i < 2; i++) {
      records.push(
        makeRecord({
          uuid: `post-u-${i}`,
          parentUuid: i === 0 ? 'comp-1' : `post-a-${i - 1}`,
          type: 'user',
          message: { role: 'user', parts: [{ text: `post-question-${i}` }] },
          systemPayload: {
            displayText: `post-question-${i}`,
            hookContext: '',
          },
        }),
        makeRecord({
          uuid: `post-a-${i}`,
          parentUuid: `post-u-${i}`,
          type: 'assistant',
          message: { role: 'model', parts: [{ text: `post-answer-${i}` }] },
        }),
      );
    }

    const inputs = extractSessionTitleInputs(records);

    // The live recorder's 20-entry titleText window spans the compaction
    // boundary; the cold projection must keep the same last 20 prompts.
    expect(inputs.userDisplayTexts).toEqual([
      ...Array.from({ length: 18 }, (_, k) => `pre-question-${k + 12}`),
      'post-question-0',
      'post-question-1',
    ]);
  });

  it('counts user prompts so a multi-step final turn keeps every prompt in the projection', () => {
    const records: ChatRecord[] = [];
    for (let p = 0; p < 3; p++) {
      records.push(
        makeRecord({
          uuid: `u-${p}`,
          parentUuid: p === 0 ? null : `a-${p - 1}-24`,
          type: 'user',
          message: { role: 'user', parts: [{ text: `prompt-${p}` }] },
          systemPayload: { displayText: `prompt-${p}`, hookContext: '' },
        }),
      );
      for (let s = 0; s < 25; s++) {
        records.push(
          makeRecord({
            uuid: `a-${p}-${s}`,
            parentUuid: s === 0 ? `u-${p}` : `a-${p}-${s - 1}`,
            type: 'assistant',
            message: { role: 'model', parts: [{ text: `step-${p}-${s}` }] },
          }),
        );
      }
    }

    const inputs = extractSessionTitleInputs(records);

    expect(inputs.userDisplayTexts).toEqual([
      'prompt-0',
      'prompt-1',
      'prompt-2',
    ]);
    expect(inputs.history.some((entry) => entry.role === 'user')).toBe(true);
  });

  it('keeps every prompt after a long final turn without exceeding the API-history cap', () => {
    const records: ChatRecord[] = [];
    for (let p = 0; p < 5; p++) {
      records.push(
        makeRecord({
          uuid: `u-${p}`,
          parentUuid: p === 0 ? null : `a-${p - 1}`,
          type: 'user',
          message: { role: 'user', parts: [{ text: `prompt-${p}` }] },
          systemPayload: { displayText: `prompt-${p}`, hookContext: '' },
        }),
        makeRecord({
          uuid: `a-${p}`,
          parentUuid: `u-${p}`,
          type: 'assistant',
          message: { role: 'model', parts: [{ text: `answer-${p}` }] },
        }),
      );
    }
    for (let s = 0; s < 510; s++) {
      records.push(
        makeRecord({
          uuid: `step-${s}`,
          parentUuid: s === 0 ? 'a-4' : `step-${s - 1}`,
          type: 'assistant',
          message: { role: 'model', parts: [{ text: `step-${s}` }] },
        }),
      );
    }

    const inputs = extractSessionTitleInputs(records);

    expect(inputs.userDisplayTexts).toEqual([
      'prompt-0',
      'prompt-1',
      'prompt-2',
      'prompt-3',
      'prompt-4',
    ]);
    expect(inputs.history).toHaveLength(MAX_TITLE_TAIL_RECORDS);
    expect(inputs.history.at(-1)?.parts?.[0]?.text).toBe('step-509');
  });

  it('retains the latest twenty prompts even when they straddle the record cap', () => {
    const records: ChatRecord[] = [];
    for (let p = 0; p < 21; p++) {
      records.push(
        makeRecord({
          uuid: `u-${p}`,
          parentUuid: p === 0 ? null : `a-${p - 1}-19`,
          type: 'user',
          message: { role: 'user', parts: [{ text: `prompt-${p}` }] },
          systemPayload: { displayText: `prompt-${p}`, hookContext: '' },
        }),
      );
      for (let s = 0; s < 20; s++) {
        records.push(
          makeRecord({
            uuid: `a-${p}-${s}`,
            parentUuid: s === 0 ? `u-${p}` : `a-${p}-${s - 1}`,
            type: 'assistant',
            message: { role: 'model', parts: [{ text: `step-${p}-${s}` }] },
          }),
        );
      }
    }

    const inputs = extractSessionTitleInputs(records);

    expect(inputs.userDisplayTexts).toEqual(
      Array.from({ length: 20 }, (_, p) => `prompt-${p + 1}`),
    );
    expect(inputs.history.length).toBeLessThanOrEqual(MAX_TITLE_TAIL_RECORDS);
  });

  it('keeps the only prompt when a single long turn exceeds the record cap', async () => {
    const records: ChatRecord[] = [
      makeRecord({
        uuid: 'u-0',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'Long single turn' }] },
        // Older persisted user records can omit the display projection.
      }),
    ];
    for (let i = 0; i < 600; i++) {
      records.push(
        makeRecord({
          uuid: `a-${i}`,
          parentUuid: i === 0 ? 'u-0' : `a-${i - 1}`,
          type: 'assistant',
          message: { role: 'model', parts: [{ text: `step-${i}` }] },
        }),
      );
    }

    const inputs = extractSessionTitleInputs(records);

    expect(inputs.userDisplayTexts).toEqual(['Long single turn']);
    expect(inputs.history[0]?.role).toBe('model');
    expect(inputs.history).toHaveLength(MAX_TITLE_TAIL_RECORDS);
    expect(inputs.history.at(-1)?.parts?.[0]?.text).toBe('step-599');

    const config = {
      getFastModel: () => 'fast',
      getModel: () => 'main',
      getBaseLlmClient: () => ({
        generateJson: async () => ({ title: 'Long single turn' }),
      }),
      getOutputLanguageFilePath: () => undefined,
    } as unknown as Config;
    const outcome = await tryGenerateSessionTitleFromHistory(
      config,
      inputs.history,
      new AbortController().signal,
      {
        allowMainModelFallback: true,
        userDisplayTexts: inputs.userDisplayTexts,
        modPromptKeys: inputs.modPromptKeys,
      },
    );
    expect(outcome).toMatchObject({ ok: true });
  });

  it('caps the cold projection at the recorder’s shared window constant', () => {
    const records: ChatRecord[] = [];
    const total = MAX_TITLE_USER_DISPLAY_TEXTS + 5;
    for (let i = 0; i < total; i++) {
      records.push(
        makeRecord({
          uuid: `u-${i}`,
          parentUuid: i === 0 ? null : `a-${i - 1}`,
          type: 'user',
          message: { role: 'user', parts: [{ text: `q-${i}` }] },
          systemPayload: { displayText: `q-${i}`, hookContext: '' },
        }),
        makeRecord({
          uuid: `a-${i}`,
          parentUuid: `u-${i}`,
          type: 'assistant',
          message: { role: 'model', parts: [{ text: `a-${i}` }] },
        }),
      );
    }

    const inputs = extractSessionTitleInputs(records);

    // Derives from the recorder's exported constant, so a private cold literal
    // that diverges from the live buffer reds this assertion.
    expect(inputs.userDisplayTexts).toHaveLength(MAX_TITLE_USER_DISPLAY_TEXTS);
    expect(inputs.userDisplayTexts[0]).toBe('q-5');
  });
});
