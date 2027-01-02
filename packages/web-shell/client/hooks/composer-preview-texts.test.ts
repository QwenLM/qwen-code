/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonInputAnnotation } from '@qwen-code/sdk/daemon';
import { expect, it } from 'vitest';
import {
  collectPreviewTexts,
  previewValueIndices,
  rememberPreviewSelectionTexts,
  rememberPreviewTexts,
} from './composer-preview-texts';

function annotation(
  text: string,
  kind: 'table-selection' | 'file' = 'table-selection',
): DaemonInputAnnotation {
  return {
    type: 'reference',
    text,
    start: 0,
    end: text.length,
    reference: { id: text, kind },
  };
}

it('remembers restored table previews with bounded deduplication', () => {
  const target = new Set<string>();
  rememberPreviewTexts(target, [
    annotation('preview-a'),
    annotation('preview-a'),
    annotation('@notes.txt', 'file'),
  ]);
  expect([...target]).toEqual(['preview-a']);
  for (let index = 0; index < 70; index += 1) {
    rememberPreviewTexts(target, [annotation(`preview-${index}`)]);
  }
  expect(target.size).toBe(64);
  expect(target.has('preview-a')).toBe(false);
  expect(target.has('preview-69')).toBe(true);
});

it('restores only the matching values line when an example shares the draft', () => {
  const example = '"values":["Bob",27]}]}';
  const nested = '"values":[{"values":["Alice"],"name":"Bob"}]}]}';
  const sample = '"values":["Alice"]}]}';
  const text = [example, nested, sample].join('\n\n');
  const known = new Set(['{"rows":[{"values":["Alice"]},{"values":[5]}]}']);
  const indices = previewValueIndices(text, known);
  expect(indices).toEqual([2]);
  const restored = new Set<string>();
  rememberPreviewTexts(restored, [], {
    text,
    inlineTags: [],
    tags: [],
    previewValueIndices: indices,
  });
  expect([...restored]).toEqual(['"values":["Alice"]']);
  expect(previewValueIndices(example, restored)).toBeUndefined();
  expect(previewValueIndices(nested, restored)).toBeUndefined();
  expect(previewValueIndices([...known][0]!, restored)).toEqual([0]);
});

it('collects known previews from restored, top, and inline tags', () => {
  const restored = new Set(['restored-preview', 'shared-preview']);
  const texts = collectPreviewTexts(
    restored,
    [
      {
        id: 'top',
        kind: 'table-selection',
        serialized: 'top-preview',
        value: 'top',
      },
      { id: 'file', kind: 'file', serialized: '@a.txt', value: '@a.txt' },
    ],
    [
      {
        start: 0,
        end: 4,
        tag: {
          id: 'inline',
          kind: 'table-selection',
          serialized: 'inline-preview',
          value: 'inline',
        },
      },
      {
        start: 0,
        end: 4,
        tag: {
          id: 'inline-file',
          kind: 'file',
          serialized: '@b.txt',
          value: '@b.txt',
        },
      },
    ],
  );
  expect(texts).toEqual(
    expect.arrayContaining([
      'restored-preview',
      'shared-preview',
      'top-preview',
      'inline-preview',
    ]),
  );
  expect(texts).toHaveLength(4);
});

it('keeps preview-selection serializations separate from the table registry', () => {
  const table = new Set<string>();
  const selections = new Set<string>();
  rememberPreviewTexts(table, [annotation('table-text', 'table-selection')]);
  rememberPreviewSelectionTexts(selections, [
    annotation('selection-text', 'preview-selection'),
    annotation('@a.txt', 'file'),
  ]);
  expect([...table]).toEqual(['table-text']);
  expect([...selections]).toEqual(['selection-text']);

  const texts = collectPreviewTexts(
    table,
    [
      {
        id: 'selection',
        kind: 'preview-selection',
        serialized: '[Web Preview Element]\n#save',
        value: '#save',
      },
    ],
    [
      {
        start: 0,
        end: 4,
        tag: {
          id: 'inline-selection',
          kind: 'preview-selection',
          serialized: '[Web Preview Element]\n#inline',
          value: '#inline',
        },
      },
    ],
    selections,
  );
  expect(texts).toEqual(
    expect.arrayContaining([
      'table-text',
      'selection-text',
      '[Web Preview Element]\n#save',
      '[Web Preview Element]\n#inline',
    ]),
  );
});
