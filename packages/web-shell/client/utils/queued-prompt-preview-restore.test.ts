/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import type { DaemonInputAnnotation } from '@qwen-code/sdk/daemon';
import { extractQueuedPromptPreviewSelections } from './queued-prompt-preview-restore';

const BLOCK1 = '[block1]';
const BLOCK2 = '[block2]';

function previewAnnotation(
  text: string,
  start: number,
  bodyStartOffset = 0,
): DaemonInputAnnotation {
  return {
    type: 'reference',
    start: start + bodyStartOffset,
    end: start + text.length + bodyStartOffset,
    text,
    reference: {
      id: `preview:${start}`,
      kind: 'preview-selection',
      serialized: text,
      removable: true,
    },
  } as DaemonInputAnnotation;
}

function fileAnnotation(
  text: string,
  start: number,
  bodyStartOffset = 0,
): DaemonInputAnnotation {
  return {
    type: 'reference',
    start: start + bodyStartOffset,
    end: start + text.length + bodyStartOffset,
    text,
    reference: { id: 'file:report.md', kind: 'file', value: 'report.md' },
  } as DaemonInputAnnotation;
}

it('remaps a mention after a block at the top', () => {
  const body = `${BLOCK1}\n@report.md\n\nAsk`;
  const mentionStart = body.indexOf('@report.md');
  const result = extractQueuedPromptPreviewSelections(
    body,
    [
      previewAnnotation(BLOCK1, 0, 5),
      fileAnnotation('@report.md', mentionStart, 5),
    ],
    5,
  );
  expect(result?.text).toBe('@report.md\n\nAsk');
  expect(result?.tags).toHaveLength(1);
  expect(result?.annotations).toEqual([
    expect.objectContaining({
      start: 0,
      end: 10,
      text: '@report.md',
    }),
  ]);
  for (const annotation of result?.annotations ?? []) {
    expect(result?.text.slice(annotation.start, annotation.end)).toBe(
      annotation.text,
    );
  }
});

it('remaps a mention before a block at the end', () => {
  const body = `Ask @report.md\n${BLOCK2}`;
  const mentionStart = body.indexOf('@report.md');
  const blockStart = body.indexOf(BLOCK2);
  const result = extractQueuedPromptPreviewSelections(
    body,
    [
      fileAnnotation('@report.md', mentionStart),
      previewAnnotation(BLOCK2, blockStart),
    ],
    0,
  );
  expect(result?.text).toBe('Ask @report.md');
  expect(result?.tags).toHaveLength(1);
  expect(result?.annotations).toEqual([
    expect.objectContaining({
      start: mentionStart,
      end: mentionStart + '@report.md'.length,
      text: '@report.md',
    }),
  ]);
});

it('keeps the mention offset between two removed blocks', () => {
  const body = `${BLOCK1}\n@report.md\n${BLOCK2}\n\nAsk`;
  const mentionStart = body.indexOf('@report.md');
  const secondStart = body.indexOf(BLOCK2);
  const result = extractQueuedPromptPreviewSelections(
    body,
    [
      previewAnnotation(BLOCK1, 0),
      fileAnnotation('@report.md', mentionStart),
      previewAnnotation(BLOCK2, secondStart),
    ],
    0,
  );
  expect(result?.text).toBe('@report.md\nAsk');
  expect(result?.tags).toHaveLength(2);
  expect(result?.annotations).toEqual([
    expect.objectContaining({ start: 0, end: 10, text: '@report.md' }),
  ]);
  for (const annotation of result?.annotations ?? []) {
    expect(result?.text.slice(annotation.start, annotation.end)).toBe(
      annotation.text,
    );
  }
});

it('drops an annotation spanning a removed block while keeping preview tags', () => {
  const body = `${BLOCK1}\n@report.md\n\nAsk`;
  const result = extractQueuedPromptPreviewSelections(
    body,
    [previewAnnotation(BLOCK1, 0), fileAnnotation(body.slice(5, 15), 5)],
    0,
  );
  expect(result?.text).toBe('@report.md\n\nAsk');
  expect(result?.tags).toHaveLength(1);
  expect(result?.annotations).toEqual([]);
});
