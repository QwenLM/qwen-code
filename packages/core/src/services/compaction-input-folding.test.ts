/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content } from '@google/genai';
import { describe, expect, it } from 'vitest';
import {
  foldCompletedToolCallsForCompaction,
  slimCompactionInput,
} from './compactionInputSlimming.js';

describe('foldCompletedToolCallsForCompaction (#20673)', () => {
  const fc = (
    id: string,
    name: string,
    args: Record<string, unknown>,
  ): Content => ({
    role: 'model',
    parts: [{ functionCall: { id, name, args } }],
  });
  const fr = (
    id: string,
    name: string,
    response: Record<string, unknown>,
  ): Content => ({
    role: 'user',
    parts: [{ functionResponse: { id, name, response } }],
  });

  it('folds repeated completed tool calls while preserving changes, errors, latest result, and pending user request', () => {
    const history: Content[] = [
      { role: 'user', parts: [{ text: 'Monitor job demo until done' }] },
      fc('c1', 'get_status', { job: 'demo' }),
      fr('c1', 'get_status', { output: 'queued' }),
      fc('c2', 'get_status', { job: 'demo' }),
      fr('c2', 'get_status', { output: 'queued' }),
      fc('c3', 'get_status', { job: 'demo' }),
      fr('c3', 'get_status', { error: 'transient 503' }),
      fc('c4', 'get_status', { job: 'demo' }),
      fr('c4', 'get_status', { output: 'running' }),
      fc('c5', 'get_status', { job: 'demo' }),
      fr('c5', 'get_status', { output: 'done' }),
      { role: 'user', parts: [{ text: 'What is the latest status?' }] },
    ];
    const snapshot = structuredClone(history);

    const { slimmedHistory, stats } = slimCompactionInput(history, undefined, {
      foldCompletedToolCalls: true,
    });

    expect(history).toEqual(snapshot);
    expect(stats.foldedToolCalls).toBe(5);
    expect(slimmedHistory).not.toBe(history);
    for (const entry of slimmedHistory) {
      for (const part of entry.parts ?? []) {
        expect(part.functionCall).toBeUndefined();
        expect(part.functionResponse).toBeUndefined();
      }
    }
    expect(slimmedHistory[0]).toEqual({
      role: 'user',
      parts: [{ text: 'Monitor job demo until done' }],
    });
    const foldedText = slimmedHistory[1]!.parts![0]!.text!;
    expect(foldedText).toContain(
      '[Folded completed tool calls: get_status({"job":"demo"}) (5 calls)]',
    );
    expect(foldedText).toContain('- #1-#2: queued');
    expect(foldedText).toContain('- #3 (error): transient 503');
    expect(foldedText).toContain('- #4: running');
    expect(foldedText).toContain('- #5 (latest): done');
    expect(slimmedHistory[2]).toEqual({
      role: 'user',
      parts: [{ text: 'What is the latest status?' }],
    });
  });

  it('folds interleaved polling calls and preserves unpaired pending function calls untouched', () => {
    const history: Content[] = [
      { role: 'user', parts: [{ text: 'Poll' }] },
      fc('c1', 'get_status', { job: 'demo' }),
      fr('c1', 'get_status', { output: 'queued' }),
      fc('s1', 'sleep', { seconds: 5 }),
      fr('s1', 'sleep', { output: 'ok' }),
      fc('c2', 'get_status', { job: 'demo' }),
      fr('c2', 'get_status', { output: 'done' }),
      fc('pending', 'notify', { message: 'hi' }),
    ];

    const { foldedHistory, foldedCallCount } =
      foldCompletedToolCallsForCompaction(history);

    expect(foldedCallCount).toBe(3);
    const modelParts = foldedHistory[1]!.parts!;
    const foldedText = modelParts.find((p) => p.text)?.text ?? '';
    const queued =
      '[Completed tool call: get_status({"job":"demo"})] -> queued';
    const slept = '[Completed tool call: sleep({"seconds":5})] -> ok';
    const done = '[Completed tool call: get_status({"job":"demo"})] -> done';
    for (const block of [queued, slept, done]) {
      expect(foldedText).toContain(block);
    }
    expect(foldedText.indexOf(queued)).toBeLessThan(foldedText.indexOf(slept));
    expect(foldedText.indexOf(slept)).toBeLessThan(foldedText.indexOf(done));
    expect(modelParts.some((p) => p.functionCall?.id === 'pending')).toBe(true);
  });

  it('keeps two call orders that end on different results distinguishable', () => {
    const writeHistory = (contents: string[]): Content[] => {
      const history: Content[] = [{ role: 'user', parts: [{ text: 'Go' }] }];
      contents.forEach((content, index) => {
        const id = `w${index}`;
        history.push(
          fc(id, 'write_file', { path: 'status.txt', content }),
          fr(id, 'write_file', { output: `wrote ${content}` }),
        );
      });
      return history;
    };
    const foldedTextOf = (contents: string[]): string =>
      foldCompletedToolCallsForCompaction(writeHistory(contents))
        .foldedHistory.flatMap((entry) => entry.parts ?? [])
        .map((part) => part.text ?? '')
        .join('\n');

    const endsWithA = foldedTextOf(['A', 'B', 'A']);
    const endsWithB = foldedTextOf(['A', 'A', 'B']);

    expect(endsWithA).not.toBe(endsWithB);
    expect(endsWithA.endsWith('-> wrote A')).toBe(true);
    expect(endsWithB.endsWith('-> wrote B')).toBe(true);
  });

  it('returns the original array identity when there are no completed tool calls', () => {
    const history: Content[] = [
      { role: 'user', parts: [{ text: 'hello' }] },
      { role: 'model', parts: [{ text: 'hi' }] },
    ];
    const { foldedHistory, foldedCallCount } =
      foldCompletedToolCallsForCompaction(history);
    expect(foldedHistory).toBe(history);
    expect(foldedCallCount).toBe(0);
  });

  it('folds repeated tool calls even when model turns carry signed thought parts', () => {
    const history: Content[] = [
      { role: 'user', parts: [{ text: 'Check demo' }] },
      {
        role: 'model',
        parts: [
          { text: 'thinking 1', thought: true, thoughtSignature: 'sig-1' },
          {
            functionCall: {
              id: 'c1',
              name: 'get_status',
              args: { job: 'demo' },
            },
          },
        ],
      },
      fr('c1', 'get_status', { output: 'queued' }),
      {
        role: 'model',
        parts: [
          { text: 'thinking 2', thought: true, thoughtSignature: 'sig-2' },
          {
            functionCall: {
              id: 'c2',
              name: 'get_status',
              args: { job: 'demo' },
            },
          },
        ],
      },
      fr('c2', 'get_status', { output: 'done' }),
    ];

    const { foldedHistory, foldedCallCount } =
      foldCompletedToolCallsForCompaction(history);

    expect(foldedCallCount).toBe(2);
    expect(foldedHistory).toHaveLength(2);
    const foldedText = foldedHistory[1]!.parts![0]!.text!;
    expect(foldedText).toContain('get_status({"job":"demo"}) (2 calls)');
    expect(foldedText).toContain('- #1: queued');
    expect(foldedText).toContain('- #2 (latest): done');
  });
});
