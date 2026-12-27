import { expect, it } from 'vitest';
import { selectionTag } from '../components/table-selection/selection';
import { createInputAnnotationsFromComposerTags } from '../utils/composerTag';
import { withoutRestoredSnapshots } from './composer-submission';

function previewTag() {
  return selectionTag(
    {
      source: 'CSV',
      columns: [0],
      rowCount: 1,
      sourceRow: () => 2,
      heading: () => 'heading',
      value: () => 'sample',
    },
    'en',
  );
}

it('keeps the question after a restored preview', () => {
  const tag = previewTag();
  const preview = tag.serialized!;
  const text = `${preview}\n\nask`;
  expect(
    withoutRestoredSnapshots(
      text,
      createInputAnnotationsFromComposerTags(text, [tag]),
    ),
  ).toBe('ask');
});

it('keeps a trailing question on the preview line after an edit invalidates the annotation', () => {
  const tag = previewTag();
  const preview = tag.serialized!;
  const annotations = createInputAnnotationsFromComposerTags(
    `${preview}\n\nask`,
    [tag],
  );
  const edited = preview.replace('"rowCount":1', '"rowCount":9') + ' ask';
  expect(withoutRestoredSnapshots(edited, annotations)).toBe('ask');
});
