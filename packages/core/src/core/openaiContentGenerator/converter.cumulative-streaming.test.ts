/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { OpenAIContentConverter } from './converter.js';
import { StreamingToolCallParser } from './streamingToolCallParser.js';
import type { RequestContext } from './types.js';
import type { GenerateContentResponse, Part } from '@google/genai';
import type OpenAI from 'openai';

const baseRequestContext = (): RequestContext => ({
  model: 'test-model',
  modalities: { image: true, pdf: true, audio: true, video: true },
  startTime: 0,
});

function openAIStreamChunk(
  delta: Record<string, unknown>,
  finishReason: string | null = null,
): OpenAI.Chat.ChatCompletionChunk {
  return {
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  } as unknown as OpenAI.Chat.ChatCompletionChunk;
}

const partsOf = (response: GenerateContentResponse) =>
  response.candidates?.[0]?.content?.parts;

/** Streams one delta chunk and returns the converted parts. */
const streamParts = (
  ctx: RequestContext,
  delta: Record<string, unknown>,
  finishReason: string | null = null,
) =>
  partsOf(
    OpenAIContentConverter.convertOpenAIChunkToLlm(
      openAIStreamChunk(delta, finishReason),
      ctx,
    ),
  );

/**
 * Streams each step's delta through `ctx`, then expects each step's parts in
 * order; returns the parts.
 */
const expectSteps = (
  ctx: RequestContext,
  steps: Array<[Record<string, unknown>, Part[], string?]>,
) => {
  const results = steps.map(([delta, , finishReason = null]) =>
    streamParts(ctx, delta, finishReason),
  );
  steps.forEach(([, expected], i) => expect(results[i]).toEqual(expected));
  return results;
};

/** One assertion per expected item, in order. */
const expectEach = (actual: unknown[], expected: unknown[]) =>
  expected.forEach((value, index) => expect(actual[index]).toEqual(value));

const thoughtPart = (text: string): Part => ({ text, thought: true });

describe('OpenAIContentConverter', () => {
  let converter: typeof OpenAIContentConverter;
  let requestContext: RequestContext;

  beforeEach(() => {
    converter = OpenAIContentConverter;
    requestContext = baseRequestContext();
  });

  const withStreamParser = (
    toolCallParser = new StreamingToolCallParser(),
  ): RequestContext => ({ ...requestContext, toolCallParser });

  describe('convertOpenAIResponseToLlm', () => {
    const usage = (
      prompt_tokens: number,
      completion_tokens: number,
      total_tokens: number,
      extra: Record<string, unknown> = {},
    ) => ({ prompt_tokens, completion_tokens, total_tokens, ...extra });
    const usageChunk = (
      context: RequestContext,
      chunkUsage: Record<string, unknown>,
    ) =>
      converter.convertOpenAIChunkToLlm(
        {
          object: 'chat.completion.chunk',
          id: 'chunk-usage',
          created: 123,
          model: 'test-model',
          choices: [],
          usage: chunkUsage,
        } as unknown as OpenAI.Chat.ChatCompletionChunk,
        context,
      );

    it('estimates normalized cumulative reasoning without a completion count', () => {
      const context: RequestContext = {
        ...withStreamParser(),
        cumulativeStreamingDeltas: true,
      };
      for (const reasoning_content of ['先仔细想', '先仔细想再检查']) {
        streamParts(context, { reasoning_content });
      }
      const response = usageChunk(context, usage(1, 0, 1));

      expect(response.usageMetadata?.thoughtsTokenCount).toBe(8);
    });
  });

  describe('OpenAI -> Gemini reasoning content', () => {
    /** Streams content deltas through one context; returns each chunk's first-part text ('' when none). */
    const streamContent = (
      chunks: string[],
      options?: { cumulativeStreamingDeltas?: boolean },
    ) => {
      const ctx: RequestContext = { ...withStreamParser(), ...options };
      return chunks.map(
        (content) => streamParts(ctx, { content })?.[0]?.text ?? '',
      );
    };
    /** Same for reasoning_content, returning `{ text, thought }` of each chunk's first part. */
    const streamReasoning = (
      chunks: string[],
      options?: { cumulativeStreamingDeltas?: boolean },
    ) => {
      const ctx: RequestContext = { ...withStreamParser(), ...options };
      return chunks.map((reasoning_content) => {
        const part = streamParts(ctx, { reasoning_content })?.[0];
        return { text: part?.text ?? '', thought: part?.thought ?? false };
      });
    };

    it('should normalize cumulative streaming content deltas to suffixes', () => {
      const chunks = [
        'Here',
        'Here is a Flowchart Syntax Reference:',
        'Here is a Flowchart Syntax Reference:\n| `flowchart TD` | Direction |',
        'Here is a Flowchart Syntax Reference:\n| `flowchart TD` | Direction |\n| `A[Text]` | Node |',
      ];
      const emitted = streamContent(chunks, {
        cumulativeStreamingDeltas: true,
      });

      expect(emitted).toEqual([
        'Here',
        ' is a Flowchart Syntax Reference:',
        '\n| `flowchart TD` | Direction |',
        '\n| `A[Text]` | Node |',
      ]);
      expect(emitted.join('')).toBe(chunks[chunks.length - 1]);
    });

    it('should ignore repeated cumulative chunks with no new suffix', () => {
      // ≥ CUMULATIVE_DELTA_EXACT_REPEAT_MIN_LENGTH (64) so the exact repeat
      // enters cumulative mode instead of passing as a short legit repeat.
      const content =
        'The following section starts with more than enough text for cumulative-mode detection.';

      expect(
        streamContent([content, content], { cumulativeStreamingDeltas: true }),
      ).toEqual([content, '']);
    });

    it('should preserve repeated short incremental content chunks', () => {
      expect(
        streamContent(['ha', 'ha'], { cumulativeStreamingDeltas: true }),
      ).toEqual(['ha', 'ha']);
    });

    it('should normalize cumulative streaming reasoning_content deltas to suffixes', () => {
      const chunks = [
        'Let me think',
        'Let me think about the request carefully.',
        'Let me think about the request carefully.\nFirst, identify the table format.',
      ];
      const emitted = streamReasoning(chunks, {
        cumulativeStreamingDeltas: true,
      });

      expect(emitted).toEqual([
        thoughtPart('Let me think'),
        thoughtPart(' about the request carefully.'),
        thoughtPart('\nFirst, identify the table format.'),
      ]);
      expect(emitted.map((e) => e.text).join('')).toBe(
        chunks[chunks.length - 1],
      );
    });

    it('should exit cumulative mode when a chunk does not match prior accumulated text', () => {
      // Chunk 2 enters cumulative mode; chunk 3 is not a prefix extension, so
      // the mode exits and it is appended verbatim (no silent loss).
      expectEach(
        streamContent(
          [
            'Step one is to gather inputs.',
            'Step one is to gather inputs.\nStep two is to validate them.',
            'Brand new unrelated message.',
          ],
          { cumulativeStreamingDeltas: true },
        ),
        [
          'Step one is to gather inputs.',
          '\nStep two is to validate them.',
          'Brand new unrelated message.',
        ],
      );
    });

    it('should resume prefix detection cleanly after exiting cumulative mode', () => {
      // After the exit (chunk 3 becomes the fresh baseline), chunk 4
      // prefix-extends it and re-enters cumulative mode: suffix only.
      expectEach(
        streamContent(
          [
            'Step one is to gather inputs.',
            'Step one is to gather inputs.\nStep two is to validate them.',
            'Brand new unrelated message.',
            'Brand new unrelated message. And more.',
          ],
          { cumulativeStreamingDeltas: true },
        ),
        [
          'Step one is to gather inputs.',
          '\nStep two is to validate them.',
          'Brand new unrelated message.',
          ' And more.',
        ],
      );
    });

    it('should not poison the baseline when short chunks repeat before threshold', () => {
      // The short repeat must not corrupt emittedText (baseline stays 'Hi').
      expectEach(
        streamContent(['Hi', 'Hi', 'Hi there, how are you today?'], {
          cumulativeStreamingDeltas: true,
        }),
        ['Hi', 'Hi', ' there, how are you today?'],
      );
    });

    it('should normalize cumulative reasoning_content deltas across multi-line growth (newline-prefixed suffixes)', () => {
      // Suffixes start with '\n', exercising the slice arithmetic there.
      expectEach(
        streamReasoning(
          [
            'Let me reason step by step.',
            'Let me reason step by step.\nFirst: check the inputs.',
            'Let me reason step by step.\nFirst: check the inputs.\nSecond: validate.',
          ],
          { cumulativeStreamingDeltas: true },
        ),
        [
          thoughtPart('Let me reason step by step.'),
          thoughtPart('\nFirst: check the inputs.'),
          thoughtPart('\nSecond: validate.'),
        ],
      );
    });

    it('should ignore repeated cumulative reasoning_content chunks with no new suffix', () => {
      // The reasoning channel has its own state, so its exact-repeat entry
      // (≥ 64 chars) is exercised separately; the repeat yields no part.
      const reasoning =
        'The reasoning section also starts with more than enough text to pass detection.';

      expectEach(
        streamReasoning([reasoning, reasoning], {
          cumulativeStreamingDeltas: true,
        }),
        [thoughtPart(reasoning), { text: '', thought: false }],
      );
    });

    it('should exit cumulative mode on reasoning_content channel when chunk does not match prior accumulated text', () => {
      // Content-channel exit case, against the reasoning channel's own state.
      expectEach(
        streamReasoning(
          [
            'Step one of my reasoning is to gather inputs.',
            'Step one of my reasoning is to gather inputs.\nStep two: validate.',
            'Brand new unrelated reasoning.',
          ],
          { cumulativeStreamingDeltas: true },
        ),
        [
          thoughtPart('Step one of my reasoning is to gather inputs.'),
          thoughtPart('\nStep two: validate.'),
          thoughtPart('Brand new unrelated reasoning.'),
        ],
      );
    });

    it('should resume prefix detection on reasoning_content channel after exiting cumulative mode', () => {
      // Content-channel re-entry case, against the reasoning channel's state.
      expectEach(
        streamReasoning(
          [
            'Step one of my reasoning is to gather inputs.',
            'Step one of my reasoning is to gather inputs.\nStep two: validate.',
            'Brand new unrelated reasoning.',
            'Brand new unrelated reasoning. And further reflection.',
          ],
          { cumulativeStreamingDeltas: true },
        ),
        [
          thoughtPart('Step one of my reasoning is to gather inputs.'),
          thoughtPart('\nStep two: validate.'),
          thoughtPart('Brand new unrelated reasoning.'),
          thoughtPart(' And further reflection.'),
        ],
      );
    });

    it('should deduplicate interleaved reasoning_content and content channels independently', () => {
      // Cumulative detection in one channel must not bleed into the other.
      expectSteps({ ...withStreamParser(), cumulativeStreamingDeltas: true }, [
        [
          { reasoning_content: 'Let me think about this carefully.' },
          [thoughtPart('Let me think about this carefully.')],
        ],
        [{ content: 'Here' }, [{ text: 'Here' }]],
        [
          {
            reasoning_content: 'Let me think about this carefully.\nStep two.',
          },
          [thoughtPart('\nStep two.')],
        ],
        [{ content: 'Here is the answer.' }, [{ text: ' is the answer.' }]],
      ]);
    });

    it('should enter cumulative mode on exact 64-char repeat (at threshold)', () => {
      // Exactly the 64-char threshold: the repeat is suppressed and chunk 3
      // emits its suffix. The threshold sits well above realistic legit
      // repeats (a duplicate import line is ~31 chars).
      const atThreshold = 'A'.repeat(64);

      expectEach(
        streamContent([atThreshold, atThreshold, atThreshold + ' and more'], {
          cumulativeStreamingDeltas: true,
        }),
        [atThreshold, '', ' and more'],
      );
    });

    it('should pass through 63-char exact repeat without entering cumulative mode (below threshold)', () => {
      // One short: the repeat passes through; chunk 3 enters cumulative mode.
      const belowThreshold = 'A'.repeat(63);

      expectEach(
        streamContent(
          [belowThreshold, belowThreshold, belowThreshold + ' extra'],
          { cumulativeStreamingDeltas: true },
        ),
        [belowThreshold, belowThreshold, ' extra'],
      );
    });

    it('should preserve legitimate duplicate import-line chunks (regression: silent data loss)', () => {
      // Regression for PR #3896 review (wenshao, 2026-05-13, finding #1):
      // incremental streams emit duplicate import/boilerplate lines, which the
      // exact-repeat threshold must not silently suppress.
      const importLine = "import { foo } from './module';"; // 31 chars
      const emitted = streamContent(
        [importLine, importLine, '\nconst x = 1;'],
        { cumulativeStreamingDeltas: true },
      );

      expectEach(emitted, [importLine, importLine, '\nconst x = 1;']);
      expect(emitted.join('')).toBe(importLine + importLine + '\nconst x = 1;');
    });

    it('should detect cumulative mode even when the first chunk exceeds the detection window cap', () => {
      // Regression for PR #3896 review: a large (>1024 char) first chunk must
      // not short-circuit prefix detection, or the whole chunk is duplicated.
      const firstChunk = 'A'.repeat(1500); // past CUMULATIVE_DETECTION_WINDOW_BYTES (1024)
      const secondChunk = firstChunk + 'B'.repeat(200);
      const thirdChunk = secondChunk + 'C'.repeat(50);

      expectEach(
        streamContent([firstChunk, secondChunk, thirdChunk], {
          cumulativeStreamingDeltas: true,
        }),
        [firstChunk, 'B'.repeat(200), 'C'.repeat(50)],
      );
    });

    it('should not duplicate emitted bytes when an incremental stream transitions into cumulative mode past the window cap', () => {
      // Regression for PR #3896 review (wenshao, 2026-05-13, finding #2):
      // 200 distinct 8-byte chunks (past the 1024-byte cap), then one
      // cumulative replay plus new content. The baseline froze at 1024, so
      // without the separately tracked emittedLength bytes 1024..1600 would be
      // shown twice. Chunks must be distinct, or the short-repeat branch pins
      // emittedText and the cap is never reached.
      const incremental = Array.from(
        { length: 200 },
        (_, i) => `c${String(i).padStart(3, '0')}=AB_`, // 8 bytes, distinct per chunk
      );
      const tail = '|CONTINUATION|'; // 14 bytes
      const cumulativeChunk = incremental.join('') + tail; // 1614 bytes

      const emitted = streamContent([...incremental, cumulativeChunk], {
        cumulativeStreamingDeltas: true,
      });
      const incrementalEmitted = emitted.slice(0, -1);
      const cumulativeEmitted = emitted.at(-1);

      expect(incrementalEmitted).toEqual(incremental);
      // Only the new 14-byte tail, not the ~576 bytes between cap and total.
      expect(cumulativeEmitted).toBe(tail);
      const userVisible = incrementalEmitted.join('') + cumulativeEmitted;
      expect(userVisible).toBe(cumulativeChunk);
      expect(userVisible.length).toBe(1614);
    });

    it('should suppress cumulative rewind (provider re-sends shorter accumulated string)', () => {
      // 'Hello' after 'Hello World' is a rewind (strict prefix): suppressed.
      expectEach(
        streamContent(['Hello', 'Hello World', 'Hello', 'Hello World!'], {
          cumulativeStreamingDeltas: true,
        }),
        ['Hello', ' World', '', '!'],
      );
    });

    it('should still call into convertOpenAITextToParts on finish_reason when the cumulative-mode normalized delta is empty', () => {
      // Targets the `normalizedContent || choice.finish_reason` guard: an
      // exact-repeat final chunk normalizes to '' in cumulative mode (set up by
      // the prefix-extension pair) but must still reach the text conversion
      // for finish-time effects such as flushing buffered tagged thinking. The
      // other cumulative cases all use `finish_reason: null`.
      const ctx: RequestContext = {
        ...withStreamParser(),
        cumulativeStreamingDeltas: true,
      };
      streamParts(ctx, { content: 'Answer: forty-two' });
      streamParts(ctx, { content: 'Answer: forty-two and more.' });
      const finalChunk = converter.convertOpenAIChunkToLlm(
        openAIStreamChunk({ content: 'Answer: forty-two and more.' }, 'stop'),
        ctx,
      );

      // Clean state (no buffered tag): no exception, finishReason propagates,
      // no duplicate text.
      expect(finalChunk.candidates?.[0]?.finishReason).toBe('STOP');
      expect(
        partsOf(finalChunk)
          ?.map((p) => p.text ?? '')
          .join(''),
      ).toBe('');
    });

    it('should preserve incremental content chunks with coincidental prefix overlap by default (issue #19435)', () => {
      const emitted = streamContent(['1', '10', ' days']);

      expect(emitted).toEqual(['1', '10', ' days']);
      expect(emitted.join('')).toBe('110 days');
    });

    it('should preserve incremental reasoning chunks with coincidental prefix overlap by default (issue #19435)', () => {
      const emitted = streamReasoning(['1', '10', ' days']);

      expect(emitted).toEqual([
        thoughtPart('1'),
        thoughtPart('10'),
        thoughtPart(' days'),
      ]);
      expect(emitted.map((e) => e.text).join('')).toBe('110 days');
    });

    it('should keep identical >=64-char incremental chunks verbatim by default on content and reasoning (issue #19435)', () => {
      const repeated =
        'The following line is repeated verbatim across two incremental chunks.';
      expect(repeated.length).toBeGreaterThanOrEqual(64);

      expect(streamContent([repeated, repeated])).toEqual([repeated, repeated]);
      expect(streamReasoning([repeated, repeated])).toEqual([
        thoughtPart(repeated),
        thoughtPart(repeated),
      ]);
    });

    it('should pass cumulative-shaped chunks verbatim when cumulativeStreamingDeltas is off, and normalize when opted in (issue #19435)', () => {
      const snapshots = ['Hel', 'Hello', 'Hello world'];

      expect(streamContent(snapshots)).toEqual(snapshots);
      expect(streamReasoning(snapshots)).toEqual(
        snapshots.map((text) => thoughtPart(text)),
      );

      const normalizedContent = streamContent(snapshots, {
        cumulativeStreamingDeltas: true,
      });
      expect(normalizedContent).toEqual(['Hel', 'lo', ' world']);
      expect(normalizedContent.join('')).toBe('Hello world');

      const normalizedReasoning = streamReasoning(snapshots, {
        cumulativeStreamingDeltas: true,
      });
      expect(normalizedReasoning).toEqual([
        thoughtPart('Hel'),
        thoughtPart('lo'),
        thoughtPart(' world'),
      ]);
      expect(normalizedReasoning.map((e) => e.text).join('')).toBe(
        'Hello world',
      );
    });
  });
});
