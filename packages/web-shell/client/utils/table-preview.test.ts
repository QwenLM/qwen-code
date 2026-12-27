import { expect, it } from 'vitest';
import { TABLE_PREVIEW_PREFIX, hasTablePreview } from './table-preview';

it('recognizes intact and edited table previews without matching quoted prose', () => {
  expect(hasTablePreview(TABLE_PREVIEW_PREFIX + '{}')).toBe(true);
  expect(hasTablePreview('"rowBasis":"worksheet","rows":[]')).toBe(true);
  expect(hasTablePreview('"omitted":{"rows":1}')).toBe(true);
  expect(hasTablePreview('What does "rowBasis": mean?')).toBe(false);
  expect(hasTablePreview('Why does "rowBasis": 1-based matter?')).toBe(false);
});
