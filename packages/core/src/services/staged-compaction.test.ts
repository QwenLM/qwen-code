/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Content } from '@google/genai';
import {
  AUTO_COMPACTION_CHUNK_TOKENS_CAP,
  CHUNKED_COMPACTION_DISABLED,
  planChunkedCompaction,
  resolveCompactionChunkTokens,
} from './staged-compaction.js';
import { CHUNK_NOTES_MAX_OUTPUT_TOKENS } from './chunked-compaction.js';
import { resolveCompactionTuning } from './compactionInputSlimming.js';

const MARGIN = 1_024;
const SYSTEM = 500;
/** A turn of ~`tokens` estimated tokens (4 characters per token). */
const turn = (role: 'user' | 'model', tokens: number): Content => ({
  role,
  parts: [{ text: 'x'.repeat(tokens * 4) }],
});

describe('resolveCompactionChunkTokens', () => {
  it('is off for -1', () => {
    expect(
      resolveCompactionChunkTokens(
        CHUNKED_COMPACTION_DISABLED,
        1_000_000,
        SYSTEM,
        MARGIN,
      ),
    ).toBeUndefined();
  });

  it('sizes chunks from the window when unset', () => {
    expect(resolveCompactionChunkTokens(0, 30_000, SYSTEM, MARGIN)).toBe(
      15_000,
    );
    expect(resolveCompactionChunkTokens(0, 1_000_000, SYSTEM, MARGIN)).toBe(
      AUTO_COMPACTION_CHUNK_TOKENS_CAP,
    );
  });

  it('clamps a configured size so one notes request fits the window', () => {
    expect(resolveCompactionChunkTokens(12_000, 200_000, SYSTEM, MARGIN)).toBe(
      12_000,
    );
    expect(resolveCompactionChunkTokens(50_000, 30_000, SYSTEM, MARGIN)).toBe(
      30_000 - SYSTEM - CHUNK_NOTES_MAX_OUTPUT_TOKENS - MARGIN,
    );
  });

  it('gives up on a window too small for a minimum-size chunk', () => {
    expect(
      resolveCompactionChunkTokens(0, 12_000, SYSTEM, MARGIN),
    ).toBeUndefined();
  });
});

describe('planChunkedCompaction', () => {
  const options = {
    window: 30_000,
    chunkTokensSetting: 0,
    notesSystemTokens: SYSTEM,
    safetyMargin: MARGIN,
  };

  it('splits older turns into chunks and keeps a small verbatim tail', () => {
    const history = Array.from({ length: 12 }, (_, i) =>
      turn(i % 2 ? 'model' : 'user', 3_000),
    );
    const plan = planChunkedCompaction(history, options);
    expect(plan?.chunkTokens).toBe(15_000);
    expect(plan?.chunks.map((c) => c.length)).toEqual([5, 5, 1]);
    expect(plan?.tail).toEqual(history.slice(11));
  });

  it('refuses a chunk with no cut point that is too large for one notes request', () => {
    const history = [
      turn('user', 1_000),
      turn('model', 40_000),
      turn('user', 1),
    ];
    expect(planChunkedCompaction(history, options)).toBeUndefined();
  });

  it('refuses when staged compaction is off', () => {
    const history = Array.from({ length: 12 }, (_, i) =>
      turn(i % 2 ? 'model' : 'user', 3_000),
    );
    expect(
      planChunkedCompaction(history, {
        ...options,
        chunkTokensSetting: CHUNKED_COMPACTION_DISABLED,
      }),
    ).toBeUndefined();
  });
});

describe('chatCompression.chunkTokens resolution', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('defaults to automatic sizing', () => {
    expect(resolveCompactionTuning(undefined).chunkTokens).toBe(0);
  });

  it('accepts -1 from settings or the environment to turn it off', () => {
    expect(resolveCompactionTuning({ chunkTokens: -1 }).chunkTokens).toBe(-1);
    vi.stubEnv('QWEN_COMPACT_CHUNK_TOKENS', '-1');
    expect(resolveCompactionTuning({ chunkTokens: 50_000 }).chunkTokens).toBe(
      -1,
    );
  });

  it('ignores other negative values', () => {
    expect(resolveCompactionTuning({ chunkTokens: -5 }).chunkTokens).toBe(0);
  });
});
