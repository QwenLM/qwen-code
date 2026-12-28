import { expect, it } from 'vitest';
import { selectionTag } from '../components/table-selection/selection';
import {
  TABLE_PREVIEW_PREFIX,
  hasPossibleTablePreview,
  hasTablePreview,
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
  expect(hasPossibleTablePreview('@report.csv')).toBe(false);
});
