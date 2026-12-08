/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  Content,
  FunctionDeclaration,
  GenerateContentConfig,
  GenerateContentResponseUsageMetadata,
  Tool,
} from '@google/genai';
import { describe, expect, it, vi } from 'vitest';
import { FunctionCallingConfigMode } from '../core/genai-compat.js';
import { markApiHistoryPrompt } from '../utils/api-history-metadata.js';
import { setGenAiUsageProvenance } from './gen-ai-usage.js';
import {
  formatPromptCacheBreak,
  PromptCacheBreakTracker,
  reportedCachedTokens,
  type PromptCacheBreak,
  type PromptCacheRequest,
} from './prompt-cache-break.js';

const MINUTE = 60_000;
const T0 = 1_000_000;
const UNCHANGED_PREFIX = 'prompt unchanged before provider conversion';

function decl(name: string, description = `${name} tool`): FunctionDeclaration {
  return {
    name,
    description,
    parametersJsonSchema: { type: 'object', properties: {} },
  };
}

const HISTORY: Content[] = [
  { role: 'user', parts: [{ text: 'fix the bug' }] },
  {
    role: 'model',
    parts: [{ functionCall: { name: 'read_file', args: { path: 'a.ts' } } }],
  },
  {
    role: 'user',
    parts: [
      { functionResponse: { name: 'read_file', response: { output: 'x' } } },
    ],
  },
];

const APPENDED: Content[] = [
  ...HISTORY,
  { role: 'model', parts: [{ text: 'fixed' }] },
  { role: 'user', parts: [{ text: 'thanks' }] },
];

function req({
  model = 'qwen-max',
  system = 'You are a coding agent.',
  tools = [{ functionDeclarations: [decl('read_file'), decl('shell')] }],
  contents = APPENDED,
  config = {},
}: {
  model?: string;
  system?: GenerateContentConfig['systemInstruction'];
  tools?: Tool[];
  contents?: Content[];
  config?: GenerateContentConfig;
} = {}): PromptCacheRequest {
  return {
    model,
    contents,
    config: { systemInstruction: system, tools, ...config },
  };
}

function warmed(
  baseline = req({ contents: HISTORY }),
  cachedTokens = 48_000,
  cacheLifetimeMs?: number,
) {
  const tracker = new PromptCacheBreakTracker();
  const attempt = tracker.beginAttempt(() => baseline, { cacheLifetimeMs });
  expect(
    tracker.completeAttempt(attempt, { cachedTokens, now: T0 }),
  ).toBeUndefined();
  return tracker;
}

function send(
  tracker: PromptCacheBreakTracker,
  request: PromptCacheRequest,
  options: { cachedTokens?: number; now?: number } = {},
): PromptCacheBreak | undefined {
  const attempt = tracker.beginAttempt(() => request);
  // `in`, not a default value: an explicit undefined means "not reported".
  return tracker.completeAttempt(attempt, {
    cachedTokens: 'cachedTokens' in options ? options.cachedTokens : 6_000,
    now: options.now ?? T0 + MINUTE,
  });
}

describe('PromptCacheBreakTracker', () => {
  describe('when a drop counts as a break', () => {
    it.each([
      { previous: 48_000, current: 45_700, isBreak: false },
      { previous: 48_000, current: 45_600, isBreak: false },
      { previous: 48_000, current: 6_000, isBreak: true },
      { previous: 20_000, current: 18_500, isBreak: false },
      { previous: 30_000, current: 28_000, isBreak: true },
      { previous: 30_000, current: 28_001, isBreak: false },
      { previous: 48_000, current: 60_000, isBreak: false },
    ])(
      'reports $previous -> $current: $isBreak',
      ({ previous, current, isBreak }) => {
        const tracker = warmed(req({ contents: HISTORY }), previous);

        const result = send(tracker, req(), { cachedTokens: current });

        expect(result !== undefined).toBe(isBreak);
      },
    );

    it('reports nothing for the first response', () => {
      const tracker = new PromptCacheBreakTracker();

      const result = send(tracker, req(), { cachedTokens: 0, now: T0 });

      expect(result).toBeUndefined();
    });

    it('keeps the baseline across a response without a cached count', () => {
      const tracker = warmed();

      const unreported = send(tracker, req(), { cachedTokens: undefined });
      const next = send(tracker, req(), { now: T0 + 2 * MINUTE });

      expect(unreported).toBeUndefined();
      expect(next?.previousCachedTokens).toBe(48_000);
    });

    it('waits for a reported count before the first comparison', () => {
      const tracker = new PromptCacheBreakTracker();
      send(tracker, req({ contents: HISTORY }), {
        cachedTokens: undefined,
        now: T0,
      });

      expect(send(tracker, req(), { cachedTokens: 6_000 })).toBeUndefined();
    });

    it('returns both counts with the causes', () => {
      const tracker = warmed();

      const result = send(tracker, req({ model: 'qwen-plus' }));

      expect(result).toEqual({
        previousCachedTokens: 48_000,
        cachedTokens: 6_000,
        causes: ['model changed (qwen-max → qwen-plus)'],
      });
    });
  });

  describe('naming the cause', () => {
    it('names added and removed tools', () => {
      const tracker = warmed();

      const result = send(
        tracker,
        req({
          tools: [{ functionDeclarations: [decl('read_file'), decl('grep')] }],
        }),
      );

      expect(result?.causes).toEqual([
        'tools changed (added grep; removed shell)',
      ]);
    });

    it('names a tool whose declaration changed in the same set', () => {
      const tracker = warmed();

      const result = send(
        tracker,
        req({
          tools: [
            {
              functionDeclarations: [
                decl('read_file'),
                decl('shell', 'Run a command'),
              ],
            },
          ],
        }),
      );

      expect(result?.causes).toEqual([
        'tools changed (declaration of shell changed)',
      ]);
    });

    it('names a reorder of the same declarations', () => {
      const tracker = warmed();

      const result = send(
        tracker,
        req({
          tools: [{ functionDeclarations: [decl('shell'), decl('read_file')] }],
        }),
      );

      expect(result?.causes).toEqual(['tools changed (order changed)']);
    });

    it('names tools that are not function declarations by their kind', () => {
      const tracker = warmed();

      const result = send(
        tracker,
        req({
          tools: [
            { functionDeclarations: [decl('read_file'), decl('shell')] },
            { googleSearch: {} },
          ],
        }),
      );

      expect(result?.causes).toEqual(['tools changed (added googleSearch)']);
    });

    it.each([
      {
        system: 'You are a coding agent. Be brief.',
        cause: 'system instruction changed (+10 chars)',
      },
      {
        system: 'You are an agent.',
        cause: 'system instruction changed (-6 chars)',
      },
      {
        system: 'You are a coding Agent.',
        cause: 'system instruction changed (same length)',
      },
      {
        system: {
          role: 'system',
          parts: [{ text: 'You are a coding agent.' }],
        },
        cause: 'system instruction changed (same length)',
      },
    ])('names a system instruction change: $cause', ({ system, cause }) => {
      const tracker = warmed();

      expect(send(tracker, req({ system }))?.causes).toEqual([cause]);
    });

    it('names tool config and thinking setting changes', () => {
      const tracker = warmed();

      const result = send(
        tracker,
        req({
          config: {
            toolConfig: {
              functionCallingConfig: { mode: FunctionCallingConfigMode.ANY },
            },
            thinkingConfig: { thinkingBudget: 1024 },
          },
        }),
      );

      expect(result?.causes).toEqual([
        'tool config changed',
        'thinking settings changed',
      ]);
    });

    it('names the first history entry that differs, with role and parts', () => {
      const tracker = warmed(req({ contents: APPENDED }));
      const edited = structuredClone(APPENDED);
      edited[2] = {
        role: 'user',
        parts: [
          { functionResponse: { name: 'read_file', response: { output: '' } } },
          { text: '[cleared]' },
        ],
      };
      edited[4] = { role: 'user', parts: [{ text: 'changed too' }] };

      const result = send(tracker, req({ contents: edited }));

      expect(result?.causes).toEqual([
        'history entry #2 changed (user: functionResponse+text)',
      ]);
    });

    it('names a thought part by its kind', () => {
      const tracker = warmed(req({ contents: APPENDED }));
      const edited = structuredClone(APPENDED);
      edited[3] = { role: 'model', parts: [{ text: 'hmm', thought: true }] };

      expect(send(tracker, req({ contents: edited }))?.causes).toEqual([
        'history entry #3 changed (model: thought)',
      ]);
    });

    it('names a history that got shorter with an unchanged prefix', () => {
      const tracker = warmed(req({ contents: APPENDED }));

      const result = send(tracker, req({ contents: APPENDED.slice(0, 3) }));

      expect(result?.causes).toEqual([
        'history shorter than before (5 → 3 entries)',
      ]);
    });

    it('lists every change in prefix order', () => {
      const tracker = warmed();
      const edited = structuredClone(APPENDED);
      edited[0] = { role: 'user', parts: [{ text: 'fix the other bug' }] };

      const result = send(
        tracker,
        req({
          model: 'qwen-plus',
          system: 'You are a coding agent!',
          tools: [{ functionDeclarations: [decl('read_file')] }],
          contents: edited,
          config: { thinkingConfig: { thinkingBudget: 1024 } },
        }),
      );

      expect(result?.causes).toEqual([
        'model changed (qwen-max → qwen-plus)',
        'tools changed (removed shell)',
        'system instruction changed (same length)',
        'thinking settings changed',
        'history entry #0 changed (user: text)',
      ]);
    });

    it.each([
      {
        cacheLifetimeMs: 5 * MINUTE,
        now: T0 + 7 * MINUTE,
        detail:
          '7 min since the last response (past the 5 min requested cache lifetime)',
      },
      {
        cacheLifetimeMs: 60 * MINUTE,
        now: T0 + 7 * MINUTE,
        detail:
          '7 min since the last response (within the 60 min requested cache lifetime)',
      },
      {
        cacheLifetimeMs: undefined,
        now: T0 + 2 * MINUTE,
        detail: '2 min since the last response (cache lifetime unknown)',
      },
    ])(
      'reports an unchanged prompt with the gap: $detail',
      ({ cacheLifetimeMs, now, detail }) => {
        const tracker = warmed(
          req({ contents: HISTORY }),
          48_000,
          cacheLifetimeMs,
        );

        const result = send(tracker, req(), { now });

        expect(result?.causes).toEqual([`${UNCHANGED_PREFIX}, ${detail}`]);
      },
    );
  });

  describe('what does not count as a change', () => {
    it('ignores key order inside declarations and history', () => {
      const tracker = warmed();
      const reordered: FunctionDeclaration = {
        parametersJsonSchema: { properties: {}, type: 'object' },
        description: 'shell tool',
        name: 'shell',
      };
      const contents = structuredClone(APPENDED);
      contents[1] = {
        parts: [
          { functionCall: { args: { path: 'a.ts' }, name: 'read_file' } },
        ],
        role: 'model',
      };

      const result = send(
        tracker,
        req({
          tools: [{ functionDeclarations: [decl('read_file'), reordered] }],
          contents,
        }),
      );

      expect(result?.causes).toEqual([
        `${UNCHANGED_PREFIX}, 1 min since the last response (cache lifetime unknown)`,
      ]);
    });

    it('ignores Symbol-keyed markers on history entries', () => {
      const tracker = warmed();
      const contents = structuredClone(APPENDED);
      for (const content of contents) markApiHistoryPrompt(content, 'turn-2');

      const result = send(tracker, req({ contents }));

      expect(result?.causes[0]).toMatch(/^prompt unchanged/);
    });

    it('ignores request settings that are not part of the prompt', () => {
      const tracker = warmed();

      const result = send(
        tracker,
        req({
          config: {
            maxOutputTokens: 1234,
            temperature: 0.3,
            abortSignal: new AbortController().signal,
          },
        }),
      );

      expect(result?.causes[0]).toMatch(/^prompt unchanged/);
    });
  });

  describe('baseline and attempts', () => {
    it('reads the request only for a response with a cached count', () => {
      const tracker = warmed();
      const read = vi.fn(() => req());

      const failed = tracker.beginAttempt(read);
      const unreported = tracker.beginAttempt(read);
      tracker.completeAttempt(unreported, {
        cachedTokens: undefined,
        now: T0 + MINUTE,
      });
      const readsBeforeCount = read.mock.calls.length;
      tracker.completeAttempt(tracker.beginAttempt(read), {
        cachedTokens: 6_000,
        now: T0 + MINUTE,
      });

      expect(failed).toBeDefined();
      expect(readsBeforeCount).toBe(0);
      expect(read).toHaveBeenCalledOnce();
    });

    it('compares a successful retry with the last successful request', () => {
      const tracker = warmed();
      const changed = req({
        tools: [
          {
            functionDeclarations: [
              decl('read_file'),
              decl('shell', 'Run a command'),
            ],
          },
        ],
      });

      tracker.beginAttempt(() => changed);
      const result = send(tracker, changed);

      expect(result?.causes).toEqual([
        'tools changed (declaration of shell changed)',
      ]);
    });

    it('keeps the baseline when an attempt never completes', () => {
      const tracker = warmed();

      tracker.beginAttempt(() =>
        req({ tools: [{ functionDeclarations: [decl('read_file')] }] }),
      );
      const result = send(tracker, req());

      expect(result?.causes[0]).toMatch(/^prompt unchanged/);
    });

    it('makes each successful request the next baseline', () => {
      const tracker = warmed();
      const withGrep = req({
        tools: [
          {
            functionDeclarations: [
              decl('read_file'),
              decl('shell'),
              decl('grep'),
            ],
          },
        ],
      });

      expect(send(tracker, withGrep, { cachedTokens: 50_000 })).toBeUndefined();
      const result = send(tracker, withGrep, { cachedTokens: 6_000 });

      expect(result?.causes[0]).toMatch(/^prompt unchanged/);
    });

    it('takes the lifetime from the request that set the baseline', () => {
      const tracker = warmed(req({ contents: HISTORY }), 48_000, 60 * MINUTE);
      const attempt = tracker.beginAttempt(() => req(), {
        cacheLifetimeMs: 5 * MINUTE,
      });

      const result = tracker.completeAttempt(attempt, {
        cachedTokens: 6_000,
        now: T0 + 7 * MINUTE,
      });

      expect(result?.causes[0]).toMatch(/within the 60 min requested/);
    });
  });

  describe('intended history rewrites', () => {
    it('labels a history change with the recorded reasons', () => {
      const tracker = warmed(req({ contents: APPENDED }));
      tracker.noteHistoryRewrite('microcompaction');
      tracker.noteHistoryRewrite('microcompaction');
      tracker.noteHistoryRewrite('thoughts stripped');
      const edited = structuredClone(APPENDED);
      edited[2] = { role: 'user', parts: [{ text: '[cleared]' }] };

      const result = send(tracker, req({ contents: edited }));

      expect(result?.causes).toEqual([
        'history entry #2 changed (user: text), expected after microcompaction, thoughts stripped',
      ]);
    });

    it('labels a shorter history with the recorded reason', () => {
      const tracker = warmed(req({ contents: APPENDED }));
      tracker.noteHistoryRewrite('truncated');

      const result = send(tracker, req({ contents: APPENDED.slice(0, 2) }));

      expect(result?.causes).toEqual([
        'history shorter than before (5 → 2 entries), expected after truncated',
      ]);
    });

    it('keeps the reason across a failed attempt and clears it after a response', () => {
      const tracker = warmed(req({ contents: APPENDED }));
      tracker.noteHistoryRewrite('compression');
      const compressed: Content[] = [
        { role: 'user', parts: [{ text: 'summary' }] },
      ];

      tracker.beginAttempt(() => req({ contents: compressed }));
      const first = send(tracker, req({ contents: compressed }), {
        cachedTokens: 40_000,
      });
      const edited: Content[] = [{ role: 'user', parts: [{ text: 'other' }] }];
      const second = send(tracker, req({ contents: edited }), {
        cachedTokens: 0,
      });

      expect(first?.causes).toEqual([
        'history entry #0 changed (user: text), expected after compression',
      ]);
      expect(second?.causes).toEqual(['history entry #0 changed (user: text)']);
    });

    it('leaves a rewrite noted during an attempt to the next request', () => {
      const tracker = warmed(req({ contents: APPENDED }));
      const edited = structuredClone(APPENDED);
      edited[2] = { role: 'user', parts: [{ text: '[cleared]' }] };
      const rewritten = structuredClone(edited);
      rewritten[3] = { role: 'model', parts: [{ text: '[cleared]' }] };

      const attempt = tracker.beginAttempt(() => req({ contents: edited }));
      tracker.noteHistoryRewrite('microcompaction');
      const during = tracker.completeAttempt(attempt, {
        cachedTokens: 6_000,
        now: T0 + MINUTE,
      });
      const after = send(tracker, req({ contents: rewritten }), {
        cachedTokens: 0,
        now: T0 + 2 * MINUTE,
      });

      expect(during?.causes).toEqual(['history entry #2 changed (user: text)']);
      expect(after?.causes).toEqual([
        'history entry #3 changed (model: text), expected after microcompaction',
      ]);
    });

    it('keeps the reason across a response without a cached count', () => {
      const tracker = warmed(req({ contents: APPENDED }));
      tracker.noteHistoryRewrite('compaction');
      const compacted: Content[] = [
        { role: 'user', parts: [{ text: 'summary' }] },
      ];

      send(tracker, req({ contents: compacted }), { cachedTokens: undefined });
      const result = send(tracker, req({ contents: compacted }));

      expect(result?.causes).toEqual([
        'history entry #0 changed (user: text), expected after compaction',
      ]);
    });

    it('does not attach the reason to causes outside history', () => {
      const tracker = warmed();
      tracker.noteHistoryRewrite('microcompaction');

      const result = send(tracker, req({ model: 'qwen-plus' }));

      expect(result?.causes).toEqual(['model changed (qwen-max → qwen-plus)']);
    });
  });
});

describe('reportedCachedTokens', () => {
  function usage(
    fields: GenerateContentResponseUsageMetadata,
    reported?: boolean,
  ): GenerateContentResponseUsageMetadata {
    if (reported !== undefined)
      setGenAiUsageProvenance(fields, { cachedInputTokensReported: reported });
    return fields;
  }

  it.each([
    {
      name: 'provider reported a count',
      value: usage({ cachedContentTokenCount: 1_200 }, true),
      expected: 1_200,
    },
    {
      name: 'provider reported zero',
      value: usage({ cachedContentTokenCount: 0 }, true),
      expected: 0,
    },
    {
      name: 'converter filled zero for a missing count',
      value: usage({ cachedContentTokenCount: 0 }, false),
      expected: undefined,
    },
    {
      name: 'no provenance, count present',
      value: usage({ cachedContentTokenCount: 300 }),
      expected: 300,
    },
    {
      name: 'no provenance, count absent',
      value: usage({ promptTokenCount: 10 }),
      expected: undefined,
    },
    { name: 'no usage', value: undefined, expected: undefined },
    {
      name: 'negative count',
      value: usage({ cachedContentTokenCount: -1 }, true),
      expected: undefined,
    },
    {
      name: 'non-finite count',
      value: usage({ cachedContentTokenCount: Number.NaN }, true),
      expected: undefined,
    },
  ])('$name -> $expected', ({ value, expected }) => {
    expect(reportedCachedTokens(value)).toBe(expected);
  });
});

describe('formatPromptCacheBreak', () => {
  it('writes one line with both counts, the chat label and every cause', () => {
    const line = formatPromptCacheBreak(
      {
        previousCachedTokens: 48_000,
        cachedTokens: 6_000,
        causes: [
          'tools changed (declaration of agent changed)',
          'history entry #3 changed (user: text)',
        ],
      },
      'main',
    );

    expect(line).toBe(
      '[prompt-cache] cached input fell 48,000 → 6,000 (main): tools changed (declaration of agent changed); history entry #3 changed (user: text)',
    );
  });
});
