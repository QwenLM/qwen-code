import type { DaemonInputAnnotation } from '@qwen-code/sdk/daemon';
import { expect, it } from 'vitest';
import {
  collectPreviewTexts,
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
