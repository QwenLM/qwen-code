import { expect, it } from 'vitest';
import { selectionTag } from '../components/table-selection/selection';
import { createInputAnnotationsFromComposerTags } from '../utils/composerTag';
import { TABLE_PREVIEW_PREFIX } from '../utils/table-preview';
import { withoutRestoredSnapshots } from './composer-submission';

function previewTag(value = 'sample') {
  return selectionTag(
    {
      source: 'CSV',
      columns: [0],
      rowCount: 1,
      sourceRow: () => 2,
      heading: () => 'heading',
      value: () => value,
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
  const edited = preview.replace('code}}}block', 'code}}}\nblock') + ' ask';
  expect(withoutRestoredSnapshots(edited, annotations)).toBe('ask');
});

it('keeps the question after a quote inside a sample value', () => {
  const preview = previewTag('He said "hi}}').serialized!;
  expect(withoutRestoredSnapshots(`${preview} ask`, [])).toBe('ask');
});

it('keeps the question when a brace precedes a restored preview on the same line', () => {
  const preview = previewTag().serialized!;
  expect(
    withoutRestoredSnapshots(`what does {x} mean? ${preview}\n\nask`, []),
  ).toBe('ask');
});

it('strips multiple restored previews on one line but keeps the question', () => {
  const first = previewTag().serialized!;
  const second = previewTag('second value').serialized!;
  const result = withoutRestoredSnapshots(`${first} ${second}\n\nask`, []);
  expect(result).toBe('ask');
  expect(result).not.toContain('second value');
});

it('drops a reference token after a closed preview on the same line', () => {
  const preview = previewTag().serialized!;
  expect(withoutRestoredSnapshots(`${preview} @notes.txt\n\nask`, [])).toBe(
    'ask',
  );
});

it('keeps the question when the banner is removed and columns are on a new line', () => {
  const preview = previewTag().serialized!;
  const split = preview
    .slice(TABLE_PREVIEW_PREFIX.length)
    .replace(',"columns":[', ',\n"columns":[');
  expect(withoutRestoredSnapshots(`${split}\n\nask`, [])).toBe('ask');
});

it.each(['"why?"', '{a:1} why?', ': why?'])(
  'keeps a question starting with %s after a closed preview',
  (question) => {
    const preview = previewTag().serialized!;
    expect(withoutRestoredSnapshots(`${preview} ${question}`, [])).toBe(
      question,
    );
  },
);

it('keeps a question containing braces after a closed preview', () => {
  const preview = previewTag().serialized!;
  const question = 'why does it print }} here?';
  expect(withoutRestoredSnapshots(`${preview} ${question}`, [])).toBe(question);
});

it('keeps a question quoting the rowBasis key and value', () => {
  const text = 'Why does "rowBasis":"worksheet" 1-based matter?';
  expect(withoutRestoredSnapshots(text, [])).toBe(text);
});

it('keeps a question quoting rowBasis after stripping a restored preview', () => {
  const preview = previewTag().serialized!;
  const question = 'Why does "rowBasis":"worksheet" 1-based matter?';
  expect(withoutRestoredSnapshots(`${preview}\n\n${question}`, [])).toBe(
    question,
  );
});
