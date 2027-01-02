/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import { truncateAndSaveToFile } from './truncation.js';

vi.mock('node:fs/promises');
vi.mock('../utils/atomicFileWrite.js');
vi.mock('../telemetry/loggers.js', () => ({
  logToolOutputTruncated: vi.fn(),
  logToolResultSize: vi.fn(),
  logToolResultPersisted: vi.fn(),
}));

const PREVIEW_MARKER = 'Truncated part of the output:\n';

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(fs.mkdir).mockResolvedValue(undefined);
  vi.mocked(fs.writeFile).mockResolvedValue(undefined);
});

describe('truncateAndSaveToFile cuts inside a long line', () => {
  // With a preview budget of 100 the separator takes 39 and the ellipsis 3,
  // so 58 units of a line that alone exceeds the budget are kept. The line
  // is padded to a thousand units so that wrapping it is still the shorter
  // result; the padding sits on the side that is dropped.
  const SEPARATOR = '\n\n---\n... [CONTENT TRUNCATED] ...\n---\n\n';
  const G_CLEF = '\u{1D11E}';
  // The lowest two-unit character: its units are the first of each surrogate
  // range, which is where a guard that starts one unit late lets it through.
  const LOWEST_PAIR = '\u{10000}';
  const POWERLINE = '\uE0B0';
  const PAD = 'p'.repeat(1_000);

  /** What follows the preview marker when `line` is kept from `keep`. */
  const previewOf = async (line: string, keep: 'head' | 'tail') => {
    const wrapped = (
      await truncateAndSaveToFile(line, 'cut', '/tmp', 100, 20, keep, 100)
    ).content;
    return wrapped.slice(
      wrapped.indexOf(PREVIEW_MARKER) + PREVIEW_MARKER.length,
    );
  };

  it.each([
    [
      'backs the cut off a character it lands inside',
      'a'.repeat(57) + G_CLEF + PAD,
      'a'.repeat(57) + '...' + SEPARATOR,
    ],
    [
      'backs the cut off the lowest two-unit character',
      'a'.repeat(57) + LOWEST_PAIR + PAD,
      'a'.repeat(57) + '...' + SEPARATOR,
    ],
    [
      'keeps a character that ends exactly at the cut',
      'a'.repeat(56) + G_CLEF + PAD,
      'a'.repeat(56) + G_CLEF + '...' + SEPARATOR,
    ],
  ])('keeping the head, %s', async (_name, line, preview) => {
    expect(await previewOf(line, 'head')).toBe(preview);
  });

  it.each([
    [
      'backs the cut off a character it lands inside',
      PAD + G_CLEF + 'b'.repeat(57),
      SEPARATOR + '...' + 'b'.repeat(57),
    ],
    [
      'backs the cut off the lowest two-unit character',
      PAD + LOWEST_PAIR + 'b'.repeat(57),
      SEPARATOR + '...' + 'b'.repeat(57),
    ],
    [
      'keeps a character that starts exactly at the cut',
      PAD + G_CLEF + 'b'.repeat(56),
      SEPARATOR + '...' + G_CLEF + 'b'.repeat(56),
    ],
    [
      'keeps a private use character that sits exactly at the cut',
      PAD + POWERLINE + 'b'.repeat(57),
      SEPARATOR + '...' + POWERLINE + 'b'.repeat(57),
    ],
    [
      'leaves the cut where it is when a character ends exactly at it',
      'p'.repeat(999) + G_CLEF + 'b'.repeat(58),
      SEPARATOR + '...' + 'b'.repeat(58),
    ],
  ])('keeping the tail, %s', async (_name, line, preview) => {
    expect(await previewOf(line, 'tail')).toBe(preview);
  });
});
