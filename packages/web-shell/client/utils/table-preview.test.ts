/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import { selectionTag } from '../components/table-selection/selection';
import {
  TABLE_PREVIEW_PREFIX,
  hasPossibleTablePreview,
  hasTablePreview,
  tablePreviewSamples,
} from './table-preview';

it('recognizes intact and edited table previews without matching quoted prose', () => {
  const serialized = selectionTag(
    {
      source: 'CSV',
      columns: [0],
      rowCount: 1,
      sourceRow: () => 2,
      heading: () => 'heading',
      value: () => 'sample',
    },
    'en',
  ).serialized!;
  const withoutBanner = serialized.slice(TABLE_PREVIEW_PREFIX.length);
  const omitted = withoutBanner.lastIndexOf(',"omitted":');
  expect(omitted).toBeGreaterThan(0);
  const structural = withoutBanner.slice(0, omitted);
  expect(structural).toContain('"rowBasis":"');
  expect(structural).toContain('"columns":[');
  expect(hasTablePreview(structural)).toBe(true);
  expect(hasTablePreview(TABLE_PREVIEW_PREFIX + '{}')).toBe(true);
  expect(
    hasTablePreview('"rowBasis":"worksheet","rowCount":1,"rows":[{"row":1}]}'),
  ).toBe(true);
  expect(hasTablePreview('"omitted":{"rows":1}')).toBe(true);
  expect(hasTablePreview('What does "rowBasis": mean?')).toBe(false);
  expect(hasTablePreview('Why does "rowBasis": 1-based matter?')).toBe(false);
  expect(
    hasTablePreview('Why does "rowBasis":"worksheet" 1-based matter?'),
  ).toBe(false);
  expect(hasTablePreview('"rowBasis": "worksheet","rows":[{"row":1}]}')).toBe(
    false,
  );
  expect(
    hasPossibleTablePreview('"rowBasis": "worksheet","rows":[{"row":1}]}'),
  ).toBe(true);
  expect(
    hasPossibleTablePreview('What does "rowBasis":"worksheet" mean?'),
  ).toBe(true);
  expect(hasPossibleTablePreview('What does "rowBasis": mean?')).toBe(true);
  expect(hasPossibleTablePreview('"cell"]}],')).toBe(true);
  expect(hasPossibleTablePreview('Why does "cell"]}], appear?')).toBe(false);
  expect(hasPossibleTablePreview('@report.csv')).toBe(false);
});

it('still suppresses raw history for a values example between paragraphs', () => {
  expect(
    hasPossibleTablePreview('Explain\n\n"values":["Bob",27]}]}\n\nwhy?'),
  ).toBe(true);
});

it('finds complete sample arrays through escaped quotes and brackets', () => {
  const row = '"values":' + JSON.stringify(['He said "hi]"', 'a[b]', null, 1]);
  expect(tablePreviewSamples('"values" : [ "a b", 2 ]')).toEqual([
    '"values":["a b",2]',
  ]);
  expect(tablePreviewSamples(`{"rows":[{${row}},{"values":[2]}]}`)).toEqual([
    row,
    '"values":[2]',
  ]);
});

it('finds nested sample arrays and ignores unclosed openers', () => {
  const row = '"values":[{"values":[1]},\n"last"\n]';
  expect(tablePreviewSamples(`${row}}],"omitted":{}\n"values":[2]`)).toEqual([
    '"values":[{"values":[1]},"last"]',
    '"values":[2]',
  ]);
  expect(
    tablePreviewSamples('"values":[["a",1],["b[c]",2]] and "values":[1]'),
  ).toEqual(['"values":[["a",1],["b[c]",2]]', '"values":[1]']);
  expect(tablePreviewSamples('"values":[["a",1] "values":[2]')).toEqual([
    '"values":[2]',
  ]);
  expect(tablePreviewSamples('Explain "values":[\n\n"values":[2]}]}')).toEqual([
    '"values":[2]',
  ]);
});
