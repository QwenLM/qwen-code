/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content } from '@google/genai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  microcompactHistory,
  MICROCOMPACT_CLEARED_MESSAGE,
} from './microcompact.js';

function resultWith(output: string): Content {
  return {
    role: 'user',
    parts: [{ functionResponse: { name: 'read_file', response: { output } } }],
  };
}

describe('microcompaction of short tool outputs', () => {
  beforeEach(() => {
    vi.stubEnv('QWEN_MC_KEEP_RECENT', undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const settings = {
    toolResultsNumToKeep: 1,
    toolResultsTotalCharsThreshold: 100,
  };

  it.each(['idle', 'force', 'size'])(
    'keeps short and equal-length text without shifting recent protection on %s',
    (trigger) => {
      const equal = 'x'.repeat(MICROCOMPACT_CLEARED_MESSAGE.length);
      const history = ['OK', equal, equal + 'x', 'done'].map(resultWith);

      const result = microcompactHistory(
        history,
        trigger === 'idle' ? Date.now() - 61 * 60_000 : null,
        { ...settings, toolResultsTotalCharsThreshold: 50 },
        { force: trigger === 'force' },
      );

      expect(result.meta).toMatchObject({
        triggerReason: trigger,
        toolsCleared: 1,
        toolsKept: 1,
        tokensSaved: 0,
      });
      expect(result.history[0]).toBe(history[0]);
      expect(result.history[1]).toBe(history[1]);
      expect(result.history[2]).toEqual(
        resultWith(MICROCOMPACT_CLEARED_MESSAGE),
      );
      expect(result.history[3]).toBe(history[3]);
      if (trigger === 'size') {
        expect(result.meta?.toolResultCharsAfter).toBe(2 + equal.length + 4);
      }
    },
  );

  it('stops at the budget watermark without charging cleared placeholders', () => {
    const history = ['a'.repeat(60), 'b'.repeat(40), 'OK'].map(resultWith);
    const result = microcompactHistory(history, null, settings);

    expect(result.meta).toMatchObject({
      toolResultCharsBefore: 102,
      toolResultCharsAfter: 42,
      toolsCleared: 1,
      tokensSaved: 6,
    });
    expect(result.history[1]).toBe(history[1]);
  });

  it('leaves an idle history of short results untouched', () => {
    const history = Array.from({ length: 6 }, () => resultWith('OK'));
    const result = microcompactHistory(history, Date.now() - 61 * 60_000, {});
    expect(result.history).toBe(history);
    expect(result.meta).toBeUndefined();
  });

  it('counts short text toward the size trigger without reporting savings', () => {
    const history = [resultWith('OK'), resultWith('x'.repeat(100))];
    const result = microcompactHistory(history, null, settings);
    expect(result.history).toBe(history);
    expect(result.meta).toMatchObject({
      triggerReason: 'size',
      toolsCleared: 0,
      tokensSaved: 0,
      toolResultCharsBefore: 102,
      toolResultCharsAfter: 102,
    });
  });

  it('still clears short results carrying media on the size path', () => {
    const old = resultWith('OK');
    old.parts![0]!.functionResponse!.parts = [
      { inlineData: { mimeType: 'image/png', data: 'AAAA' } },
    ];
    const result = microcompactHistory(
      [old, resultWith('x'.repeat(100))],
      null,
      settings,
    );
    expect(result.history[0]).toEqual(resultWith(MICROCOMPACT_CLEARED_MESSAGE));
  });
});
