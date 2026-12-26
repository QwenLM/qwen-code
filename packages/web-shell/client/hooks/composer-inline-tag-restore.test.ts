import { expect, it } from 'vitest';
import type { WebShellComposerTag } from '../customization';
import {
  planInlineTagPlacementRestore,
  planInlineTagRestore,
} from './composer-inline-tag-restore';
const tag: WebShellComposerTag = {
  id: 'file:@a.ts',
  kind: 'file',
  value: 'a.ts',
  serialized: '@a.ts',
};
const serialize = (value: WebShellComposerTag) => value.serialized ?? '';
it('restores explicit inline tag placements at the validated range only', () => {
  const text = 'literal @a.ts and @a.ts';
  const second = text.lastIndexOf('@a.ts');
  const placement = { start: second, end: second + 5, tag };
  expect(
    planInlineTagPlacementRestore(text, [], [placement], serialize),
  ).toEqual([{ from: second, to: second + 5, tag }]);
  expect(
    planInlineTagPlacementRestore(
      text,
      [],
      [{ ...placement, start: 0, end: 5 }],
      serialize,
    ),
  ).toEqual([]);
  expect(
    planInlineTagPlacementRestore(text, [placement], [placement], serialize),
  ).toEqual([]);
});
it('does not guess between duplicate legacy inline tag candidates', () => {
  const ambiguous = 'literal @a.ts and @a.ts';
  expect(planInlineTagRestore(ambiguous, [], [tag], serialize)).toEqual([]);
  const unique = 'literal @a.ts only';
  expect(planInlineTagRestore(unique, [], [tag], serialize)).toEqual([
    { from: 8, to: 13, tag },
  ]);
});
it('rejects legacy inline tags embedded in a longer token', () => {
  const longer = { ...tag, id: 'f', serialized: '@src/app.ts' };
  expect(
    [
      '@src/app.tsx explain',
      'see@src/app.ts',
      '@src/app.ts文件',
      '文件@src/app.ts',
      '@src/app.ts%20',
      '@src/app.ts~',
      '@src/app.ts+',
      '@src/app.ts\u{20000}',
      '\u{20000}@src/app.ts',
      '@src/app.ts\u{1D400}',
      '@src/app.ts\u{1D7D9}',
    ].map((text) => planInlineTagRestore(text, [], [longer], serialize)),
  ).toEqual(Array(11).fill([]));
});
