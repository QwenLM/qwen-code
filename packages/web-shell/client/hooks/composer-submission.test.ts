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

it('keeps the question when a cell value containing braces is split across lines', () => {
  const tag = selectionTag(
    {
      source: 'CSV',
      columns: [0],
      rowCount: 2,
      sourceRow: (index) => index + 2,
      heading: () => 'heading',
      value: (index) => (index === 0 ? 'code}}}block' : 'plain'),
    },
    'en',
  );
  const preview = tag.serialized!;
  const annotations = createInputAnnotationsFromComposerTags(
    `${preview}\n\nask`,
    [tag],
  );
  const edited = preview.replace('code}}}block', 'code}}}\nblock') + '\n\nask';
  expect(withoutRestoredSnapshots(edited, annotations)).toBe('ask');
});

it('keeps a question containing braces after a closed preview', () => {
  const preview = previewTag().serialized!;
  const question = 'why does it print }} here?';
  expect(withoutRestoredSnapshots(`${preview} ${question}`, [])).toBe(question);
});

it('keeps a question quoting the rowBasis key and value', () => {
  const text = 'Why does "rowBasis":"worksheet" 1-based matter?';
  expect(withoutRestoredSnapshots(text, [])).toBe(text);
});
