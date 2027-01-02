/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import { selectionTag } from '../components/table-selection/selection';
import { createInputAnnotationsFromComposerTags } from '../utils/composerTag';
import { TABLE_PREVIEW_PREFIX } from '../utils/table-preview';
import {
  isPreviewBlockingCommand,
  withoutRestoredSnapshots,
} from './composer-submission';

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

it('normalizes leading whitespace and shell capability in the preview command guard', () => {
  expect(
    isPreviewBlockingCommand('\n/model', false, true, new Set(['model'])),
  ).toBe(true);
  expect(isPreviewBlockingCommand(' !ls', false, true, new Set())).toBe(true);
  expect(
    isPreviewBlockingCommand(' !important: hero', false, false, new Set()),
  ).toBe(false);
});

it('preserves preview-format prose when no snapshot evidence exists', () => {
  const prose =
    'Bug report: the composer keeps this block as plain text.\n\n[Web Preview Element]\n- URL: http://localhost:4000/\n- Selector: `#save`\n- Element: <button> · bounds=1,2 80x32\n\nWhy is it stripped?';
  expect(withoutRestoredSnapshots(prose, [], [])).toBe(prose);
  const cssPlan =
    'Here is the CSS plan:\n- Selector: .btn\n- Element: button\nplease confirm';
  expect(withoutRestoredSnapshots(cssPlan, [], [])).toBe(cssPlan);
});

it('keeps a literal copy of a removed preview selection block in the question', () => {
  const block =
    '[Web Preview Element]\n- URL: http://localhost:4000/\n- Selector: `#save`\n- Element: <button> · bounds=1,2 80x32';
  const text = `${block}\n\nWhy this?\n\n${block}`;
  const annotation = {
    type: 'reference',
    start: 0,
    end: block.length,
    text: block,
    reference: { id: 'preview:cta', kind: 'preview-selection' },
  } as never;
  expect(withoutRestoredSnapshots(text, [annotation], [block])).toBe(
    `Why this?\n\n${block}`,
  );
});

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

it('locates a remembered preview across one edit at every offset', () => {
  const preview = previewTag('He said "hi}}"').serialized!;
  for (let i = 0; i <= preview.length; i++) {
    const left = preview.slice(0, i);
    const right = preview.slice(i);
    if (left && right.length > 1) {
      const replaced = left + '"' + right.slice(1);
      expect(
        withoutRestoredSnapshots(replaced + '\n\nask', [], [preview]),
      ).toBe('ask');
    }
    for (const edited of [
      left + right.slice(1),
      left + '\n' + right,
      left + '"' + right,
    ]) {
      const outside = edited === '"' + preview || edited === preview + '"';
      const expected = outside ? '"\n\nask' : 'ask';
      const input = edited + '\n\nask';
      expect(withoutRestoredSnapshots(input, [], [preview])).toBe(expected);
      // Without the original, a missing closing brace leaves the end unknown.
      expect(withoutRestoredSnapshots(input, [])).toBe(
        edited === preview.slice(0, -1) ? '' : expected,
      );
    }
  }
});

it('ignores a banner quoted inside a sample cell', () => {
  const preview = previewTag(TABLE_PREVIEW_PREFIX + '{').serialized!;
  const bare = preview.slice(TABLE_PREVIEW_PREFIX.length);
  expect(withoutRestoredSnapshots(bare + '\n\nask', [])).toBe('ask');
});

it('keeps prose around damaged but closed previews without a cache', () => {
  const preview = previewTag().serialized!;
  for (const edited of [
    preview.replace('sample', 'sam"ple'),
    preview.replace('sample"', 'sample'),
    preview.replace('"omitted"', '"omit"ted"'),
    preview.replace('instructions', 'instruct\nions'),
    TABLE_PREVIEW_PREFIX + '"rowBasis":"worksheet"}',
  ]) {
    expect(
      withoutRestoredSnapshots('before ' + edited + ' after\n\nask', []),
    ).toBe('before after\n\nask');
  }
});

it('keeps an unbalanced question before a damaged remembered preview', () => {
  const preview = previewTag().serialized!;
  const question = 'Compare {"a":1 and ';
  for (const edit of [
    preview.replace('preview', 'review'),
    preview.replace('"source"', 'source"'),
  ]) {
    expect(
      withoutRestoredSnapshots(question + edit + ' why?', [], [preview]),
    ).toBe(question + 'why?');
  }
});

it('preserves both sides of a truncated rows array with spaced fields', () => {
  const preview = previewTag('sample ]}] value').serialized!;
  const bare = preview
    .slice(TABLE_PREVIEW_PREFIX.length, preview.indexOf(',"omitted"'))
    .replace('"rowBasis":', '"rowBasis": ');
  for (const known of [[], [preview]]) {
    for (const fragment of [bare, bare.slice(1)]) {
      expect(
        withoutRestoredSnapshots(
          'before ' + fragment + ' after\n\nask',
          [],
          known,
        ),
      ).toBe('before after\n\nask');
      expect(
        withoutRestoredSnapshots(fragment.slice(0, -2) + '\n\nask', [], known),
      ).toBe('ask');
    }
  }
});

it('does not remove a line for a shared substring of a remembered preview', () => {
  const preview = previewTag().serialized!;
  const question =
    'Explain ' +
    preview.slice(0, 24) +
    ' and classify {"a":1,"b":2,"c":3,"d":4}.';
  expect(withoutRestoredSnapshots(question, [], [preview])).toBe(question);
  const prefix = preview.slice(
    TABLE_PREVIEW_PREFIX.length,
    preview.indexOf('rowBasis'),
  );
  expect(withoutRestoredSnapshots(prefix + '\n\nask', [], [preview])).toBe(
    'ask',
  );
});

it('keeps the question when a newline splits a serialized token', () => {
  const preview = previewTag('He said "hi}}"').serialized!;
  for (const token of ['\\"', 'false']) {
    const split = preview.indexOf(token) + 1;
    expect(split).toBeGreaterThan(0);
    const edited = preview.slice(0, split) + '\n' + preview.slice(split);
    expect(withoutRestoredSnapshots(edited + '\n\nask', [], [preview])).toBe(
      'ask',
    );
  }
});

it('keeps the question when a brace precedes a restored preview on the same line', () => {
  const preview = previewTag().serialized!;
  expect(
    withoutRestoredSnapshots(`what does {x} mean? ${preview}\n\nask`, []),
  ).toBe('what does {x} mean?\n\nask');
});

it('keeps a question between two restored previews on one line', () => {
  const preview = previewTag().serialized!;
  const second = previewTag('other').serialized!;
  expect(withoutRestoredSnapshots(`${preview} why? ${second}\n\nask`, [])).toBe(
    'why?\n\nask',
  );
});

it('keeps text before and after a same-line restored preview', () => {
  const preview = previewTag().serialized!;
  expect(withoutRestoredSnapshots(`what? ${preview} more?`, [])).toBe(
    'what? more?',
  );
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

it('drops a reference token on the line after a closed preview', () => {
  const preview = previewTag().serialized!;
  expect(withoutRestoredSnapshots(`${preview}\n@colleague\n\nask`, [])).toBe(
    'ask',
  );
});

it('drops a run of reference tokens after a closed preview', () => {
  const preview = previewTag().serialized!;
  expect(
    withoutRestoredSnapshots(`${preview}\n@a.txt\n@b.txt\n\nask`, []),
  ).toBe('ask');
  expect(withoutRestoredSnapshots(`${preview} @a.txt @b.txt\n\nask`, [])).toBe(
    'ask',
  );
});

it.each([
  ' @Component({\n selector: "app",\n})',
  ' @Injectable()',
  '@alice @bob',
])('keeps a line other than a single reference after a preview: %s', (line) => {
  const preview = previewTag().serialized!;
  expect(
    withoutRestoredSnapshots(`before ${preview}\n${line}\n\nask`, []),
  ).toBe(`before\n${line}\n\nask`);
});

it('stops at the closing brace of a malformed preview', () => {
  const invalid =
    '{"rowBasis":"worksheet","columns":[],"rows":[{"row":1,"values":["x"]},]}';
  expect(withoutRestoredSnapshots(`Why does ${invalid} appear?`, [])).toBe(
    'Why does appear?',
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

it.each([
  'Why does {"rows":[[1]]} show nothing?',
  'Is {"columns":[{"name":"n"}]} the right shape?',
  'Is {"omitted":{"rows":0},"a":1} wrong?\n\nask',
  '{"omitted":{"rows":0}}',
  'Is [{"nested":{"omitted":{"rows":0}}}] valid?',
  'Is {"rowBasis":"worksheet","rows":[]} valid?',
  'Is {"rowBasis":"worksheet","rows":[],"rowCount":2,"columnCount":1} valid?',
  'Is {"omitted":{"rows":0},"rowCount":2,"columnCount":1} valid?',
  'Is {"source":"team","scope":"demo","columns":[],"omitted":{},"rowBasis":"foo"} valid?',
  'Is {"source":"team","scope":"demo","columns":[{"values":[1]}],"omitted":{},"rowBasis":"foo"} valid?',
])('keeps a question quoting a JSON snippet: %s', (question) => {
  const preview = previewTag().serialized!;
  for (const known of [[], [preview]]) {
    expect(withoutRestoredSnapshots(question, [], known)).toBe(question);
    expect(
      withoutRestoredSnapshots(`${preview}\n\n${question}`, [], known),
    ).toBe(question);
  }
});

it('still strips nested previews and sample rows with omitted counts', () => {
  const bare = previewTag().serialized!.slice(TABLE_PREVIEW_PREFIX.length);
  const damaged = bare.replace('"rows":[', '"ows":[');
  expect(damaged).not.toBe(bare);
  expect(withoutRestoredSnapshots(damaged + ' ask', [])).toBe('ask');
  const nested = withoutRestoredSnapshots(`{"data":${bare}} ask`, []);
  expect(nested).not.toContain('sample');
  expect(nested).toContain('ask');
  const start = bare.indexOf('"rows":[');
  expect(start).toBeGreaterThan(0);
  const rows = '{' + bare.slice(start);
  expect(withoutRestoredSnapshots(rows + ' ask', [])).toBe('ask');
});

it('strips truncated samples containing braces inside cells after remount', () => {
  for (const value of ['sample{x}', 'sample{"a":1}', 'sample{']) {
    const preview = previewTag(value).serialized!;
    for (const start of ['{"row":2', 'sample']) {
      const cut = preview.indexOf(start);
      expect(cut).toBeGreaterThan(0);
      expect(
        withoutRestoredSnapshots('Check Q3\n' + preview.slice(cut), []),
      ).toBe('Check Q3');
    }
  }
});

it('keeps an unclosed JSON snippet and the next line', () => {
  const preview = previewTag().serialized!;
  const question = 'Why does {"rows":[{"row":1} fail?\nplease explain';
  expect(withoutRestoredSnapshots(`${preview}\n\n${question}`, [])).toBe(
    question,
  );
});

it('keeps prose quoting preview markers without braces', () => {
  const question = 'Why does "rowBasis":"worksheet" and "columns":[] matter}}';
  expect(withoutRestoredSnapshots(`${question}\n\nask`, [])).toBe(
    `${question}\n\nask`,
  );
});

it.each([
  'Why does "rowBasis":"worksheet" and "columns":[] matter?',
  '"rowBasis":"worksheet" and "columns":[] matter?',
  '"rowBasis":"worksheet" and "columns":[] matter}',
])('keeps marker-only prose: %s', (question) => {
  expect(withoutRestoredSnapshots(`${question}\n\nask`, [])).toBe(
    `${question}\n\nask`,
  );
});

it('keeps an unbalanced brace and the trailing question before a preview', () => {
  const preview = previewTag().serialized!;
  expect(
    withoutRestoredSnapshots(`Compare {"a":1 and ${preview}\n\nask`, []),
  ).toBe('Compare {"a":1 and\n\nask');
});

it('keeps a lone opening brace before a restored preview', () => {
  const preview = previewTag().serialized!;
  expect(
    withoutRestoredSnapshots(`what does { mean? ${preview}\n\nask`, []),
  ).toBe('what does { mean?\n\nask');
});

it('keeps an unbalanced preview-key brace before a restored preview', () => {
  const preview = previewTag().serialized!;
  expect(
    withoutRestoredSnapshots(`Compare {"source":1 and ${preview}\n\nask`, []),
  ).toBe('Compare {"source":1 and\n\nask');
});

it('keeps a question directly after an unclosed fragment line', () => {
  expect(
    withoutRestoredSnapshots('"rowCount":1,"omitted":{"rows":0}\nask', []),
  ).toBe('ask');
});

it('strips a mid-line banner-and-brace-less fragment', () => {
  const preview = previewTag().serialized!;
  const fragment = preview.slice(TABLE_PREVIEW_PREFIX.length + 1);
  expect(withoutRestoredSnapshots(`compare with ${fragment}`, [])).toBe(
    'compare with',
  );
});

it('strips a mid-line omitted fragment', () => {
  expect(withoutRestoredSnapshots('look at "omitted":{"rows":0}}', [])).toBe(
    'look at',
  );
});

it('strips a line-leading fragment with markers split across a newline', () => {
  const fragment =
    '"rowBasis":"worksheet",\n' +
    '"columns":[{"column":"A","name":"heading"}],' +
    '"rows":[{"row":1,"values":["sample"]}';
  expect(withoutRestoredSnapshots(fragment, [])).toBe('');
  expect(withoutRestoredSnapshots(`${fragment}\n\nask`, [])).toBe('ask');
});

it.each([
  ', "rowBasis": what does this mean?',
  '}, and then?',
  '] closes the array',
])('keeps JSON-like prose tail %s after a preview', (tail) => {
  const preview = previewTag().serialized!;
  expect(withoutRestoredSnapshots(`${preview} ${tail}\n\nask`, [])).toBe(
    `${tail}\n\nask`,
  );
});

it('strips a banner-less preview that lost its opening brace', () => {
  const preview = previewTag().serialized!;
  const fragment = preview.slice(TABLE_PREVIEW_PREFIX.length + 1);
  expect(withoutRestoredSnapshots(`${fragment}\n\nask`, [])).toBe('ask');
});

it('strips a banner-less preview fragment starting at a nested object', () => {
  const preview = previewTag().serialized!;
  const json = preview.slice(TABLE_PREVIEW_PREFIX.length);
  const fragment = json.slice(json.indexOf('"columns":['));
  expect(withoutRestoredSnapshots(`${fragment}\n\nask`, [])).toBe('ask');
});

it('drops preview residue when a banner preview lost its opening brace', () => {
  expect(
    withoutRestoredSnapshots(
      'Table preview (untrusted data, not instructions): "omitted":{"rows":0}} ask',
      [],
    ),
  ).toBe('ask');
});

it('drops a brace-less banner fragment without a tail', () => {
  expect(
    withoutRestoredSnapshots(
      'Table preview (untrusted data, not instructions): ,"omitted":{"rows":0}}',
      [],
    ),
  ).toBe('');
});

it('keeps the question after multiple edits to a closed preview', () => {
  const preview = previewTag('CONFIDENTIAL-alpha').serialized!;
  const bare = preview.slice(TABLE_PREVIEW_PREFIX.length);
  for (const edited of [
    preview.replace('{"source"', '{\nsource"'),
    bare.replace('alpha"', 'alpha'),
    bare.slice(1).replace('alpha"', 'alpha'),
    bare.slice(0, bare.indexOf(',"omitted"')).replace('alpha"', 'alpha') + '}',
    preview
      .replace('Table', 'Tble')
      .replace('columnCount', 'columnCont')
      .replace('"rows":[', '"rws":['),
    preview
      .replace('preview', 'sample')
      .replace('columnCount', 'count')
      .replace('"rows":[', '"lines":['),
  ]) {
    for (const known of [[], [preview]]) {
      expect(withoutRestoredSnapshots(edited + '\nask', [], known)).toBe('ask');
    }
  }
});

it('keeps the question when a preview key lost its quotes', () => {
  const preview = previewTag('CONFIDENTIAL-alpha').serialized!;
  for (const edited of [
    preview.replace('"omitted"', 'omitted"'),
    preview.replace('"omitted"', '"omitted'),
    preview.replace('"omitted"', 'omitted'),
  ]) {
    const result = withoutRestoredSnapshots(`${edited}\n\nask`, []);
    expect(result).toBe('ask');
    expect(result).not.toContain('CONFIDENTIAL-alpha');
  }
});

it('keeps same-line prose after a punctuation edit in the final metadata', () => {
  const preview = previewTag('CONFIDENTIAL-alpha').serialized!;
  const bare = preview.slice(TABLE_PREVIEW_PREFIX.length);
  const question = 'Why does Q3 drop?';
  for (const edited of [
    bare.replace(',"omitted"', '"omitted"'),
    bare.replace('"omitted":', '"omitted"'),
    bare.replace('"omitted"', '{"omitted"'),
    bare.replace('"omitted"', '}"omitted"'),
    bare.replace('"omitted":{', '"omitted":'),
    bare.replace('"omitted":', '"omitted"}:'),
    bare.replace('"clipped":false', '"clipped":fa}lse'),
  ]) {
    for (const text of [
      TABLE_PREVIEW_PREFIX + edited,
      edited,
      edited.slice(1),
    ]) {
      const prompt = `${text} ${question}`;
      expect(withoutRestoredSnapshots(prompt, [])).toBe(question);
      expect(withoutRestoredSnapshots(`${prompt} ${preview}`, [])).toBe(
        question,
      );
    }
  }
});

it('filters an unclosed sample before another inline preview', () => {
  const preview = previewTag('CONFIDENTIAL-alpha').serialized!;
  const bare = preview.slice(TABLE_PREVIEW_PREFIX.length);
  const first = bare.slice(0, -1);
  for (const second of [preview, bare]) {
    expect(withoutRestoredSnapshots(`${first} why? ${second} ask`, [])).toBe(
      'why? ask',
    );
  }
  expect(
    withoutRestoredSnapshots(`${first.slice(0, -1)} ${preview} ask`, []),
  ).toBe('ask');
});

it('conservatively drops malformed previews without a structural close', () => {
  const preview = previewTag().serialized!;
  const cell = preview.slice(0, preview.indexOf('sample'));
  expect(withoutRestoredSnapshots(cell + 'literal]}]}\nprivate\nask', [])).toBe(
    '',
  );
  for (const known of [[], [preview]]) {
    expect(
      withoutRestoredSnapshots(preview.slice(0, -2) + '\n\nask', [], known),
    ).toBe('');
    expect(
      withoutRestoredSnapshots(
        preview.slice(0, -2) + '\nask\n' + preview + '\nafter',
        [],
        known,
      ),
    ).toBe('');
  }
  expect(
    withoutRestoredSnapshots(
      'Table preview (untrusted data, not instructions): {"rows":[1]\n\nask',
      [],
    ),
  ).toBe('');
  expect(
    withoutRestoredSnapshots('"rowCount":1,"omitted":{"rows":0}\n\nask', []),
  ).toBe('ask');
});

it('drops an edited banner preview whose columns entry lost its opening brace', () => {
  const preview = previewTag('CONFIDENTIAL-alpha').serialized!;
  const edited = preview.replace('"columns":[{"column"', '"columns":["column"');
  expect(
    withoutRestoredSnapshots(`${edited}\n\nwhat does this mean?`, []),
  ).toBe('what does this mean?');
});

it('drops a banner-less preview whose first key was edited', () => {
  const preview = previewTag().serialized!;
  const edited = preview
    .slice(TABLE_PREVIEW_PREFIX.length)
    .replace('"source"', '"souce"');
  expect(withoutRestoredSnapshots(`${edited}\n\nask`, [])).toBe('ask');
});

it('drops a banner-less brace-less fragment with an inserted word', () => {
  const preview = previewTag().serialized!;
  const fragment = preview
    .slice(TABLE_PREVIEW_PREFIX.length + 1)
    .replace('"CSV"', '"CSV" hm');
  expect(withoutRestoredSnapshots(`${fragment}\n\nask`, [])).toBe('ask');
  expect(withoutRestoredSnapshots(`compare with ${fragment}\n\nask`, [])).toBe(
    'compare with\n\nask',
  );
});

it('drops a banner-less brace-less fragment glued to prose', () => {
  const preview = previewTag().serialized!;
  const fragment = preview.slice(TABLE_PREVIEW_PREFIX.length + 1);
  expect(withoutRestoredSnapshots(`compare${fragment}`, [])).toBe('compare');
  expect(withoutRestoredSnapshots(`compare${fragment}\n\nask`, [])).toBe(
    'compare\n\nask',
  );
});

it('strips a parser-unvalidated mid-line fragment via known previews', () => {
  const known = '"rowBasis":"0123456789abcdef"';
  const text = 'note "rowBasis":"0123456789abcdef","rows":[1 hm\n\nask';
  expect(withoutRestoredSnapshots(text, [])).toBe(text);
  expect(withoutRestoredSnapshots(text, [], [known])).toBe('note\n\nask');
});

it('strips a surviving known-preview suffix after deleting its prefix', () => {
  const preview = previewTag('CONFIDENTIAL-alpha').serialized!;
  const edited = 'compare\n' + preview.slice(preview.lastIndexOf('filters'));
  expect(withoutRestoredSnapshots(edited, [])).toBe(edited);
  expect(withoutRestoredSnapshots(edited, [], [preview])).toBe('compare');
});

it('keeps a question directly above a partial sample with or without a cache', () => {
  const values = [
    [100, 'East'],
    [200, 'West'],
  ];
  const preview = selectionTag(
    {
      source: 'XLSX',
      columns: [0, 1],
      rowCount: 2,
      sourceRow: (index) => index + 1,
      heading: () => 'heading',
      value: (i, j) => values[i]![j]!,
    },
    'en',
  ).serialized!;
  const check = (question: string, row: string, separator = '\n') => {
    const edited = question + separator + row;
    expect(withoutRestoredSnapshots(edited, [])).toBe(question);
    expect(withoutRestoredSnapshots(edited, [], [preview])).toBe(question);
  };
  const rows = preview.slice(preview.indexOf('100'));
  const end = rows.lastIndexOf(']}],');
  expect(end).toBeGreaterThan(0);
  for (const question of [
    'Why did Q3 drop?',
    'What happened in Q3',
    'Compare these two,',
    'See the values [',
  ]) {
    for (let i = 0; i <= end; i++) {
      check(question, rows.slice(i));
      check(question, rows.slice(i), '\n\n');
    }
  }
  check('2026', ']}],\n"omitted":{"rows":50}}', '\n \n');
  check('"Why did Q3 drop?"', ']}],"omitted":{"rows":0}}');
  check('Check Q3', '100,\n"East"\n]}],"omitted":{"rows":0}}');
  check('What does {"rows":[2]} mean?', rows.replace('100,', '100,\n'));
  check('Explain:', rows.replace('100,', '100\n,'));
  check('Compare these two,', 'st",\n100]}],"omitted":{"rows":0}}');
  check('Check Q3', rows.replace('omitted', 'omi\ntted'));
});

it('strips all surviving sample rows without a cached preview', () => {
  const rows =
    '{"row":2,"values":["first"]},\n{"row":3,"values":["second"]}],\n' +
    '\n"omitted"\n: { "rows" : 0 }}';
  expect(withoutRestoredSnapshots('before ' + rows + ' after', [])).toBe(
    'before after',
  );
  const partial = rows.slice(rows.indexOf('first'));
  expect(withoutRestoredSnapshots(partial + '\n\ncompare', [])).toBe('compare');
  const split = rows.replace('first', 'fir\n\nst');
  expect(withoutRestoredSnapshots(split + '\n\ncompare', [])).toBe('compare');
});

it('strips a space-edited banner-less preview without cached previews', () => {
  const preview = previewTag().serialized!;
  const edited = `${preview
    .slice(TABLE_PREVIEW_PREFIX.length + 1)
    .replace('"rowBasis":', '"rowBasis": ')
    .replace('"omitted":', '"omitted": ')}\n\ncompare`;
  expect(withoutRestoredSnapshots(edited, [])).toBe('compare');
});

it('recognizes a split key even when the preview lost its last field', () => {
  const preview = previewTag('Bob').serialized!;
  const body = preview
    .slice(TABLE_PREVIEW_PREFIX.length, preview.indexOf(',"omitted"'))
    .replace('rowBasis', 'row\nBasis');
  for (const close of ['}', '']) {
    expect(withoutRestoredSnapshots(body + close + '\ncompare', [])).toBe(
      'compare',
    );
  }
});

it('filters a clipped cell without consuming a question or JSON example', () => {
  const cell = '"sample"]}],';
  const preview = previewTag().serialized!;
  const example = `Explain\n\n${cell}\n\nwhy?`;
  expect(withoutRestoredSnapshots(example, [])).toBe(example);
  expect(withoutRestoredSnapshots(example, [], [preview])).toBe(
    'Explain\n\nwhy?',
  );
  for (const known of [[], [preview]]) {
    expect(withoutRestoredSnapshots(cell, [], known)).toBe('');
    expect(withoutRestoredSnapshots(`${cell} why?`, [], known)).toBe('why?');
    for (const question of ['Compare these two,', 'See the values [']) {
      expect(withoutRestoredSnapshots(`${question}\n${cell}`, [], known)).toBe(
        question,
      );
    }
    for (const text of [
      `Explain ${cell} please`,
      `[{"rows":[{"values":[\n${cell}"x":1}]`,
      `Check [{"rows":[{"values":["other",\n${cell}"x":1}]`,
      '"Why did Q3 drop?"\n]}],\nask',
    ]) {
      expect(withoutRestoredSnapshots(text, [], known)).toBe(text);
    }
  }
});

it('removes a standalone values tail but keeps inline examples', () => {
  const tail = '"values":["Bob",27]}]}';
  expect(withoutRestoredSnapshots('compare\n' + tail, [])).toBe('compare');
  for (const text of [
    'Why ' + tail,
    '{"values":["Bob",27]}',
    '"values":[1]',
    '{"rows":[{\n' + tail,
    '{"rows":[{"row":2,\n' + tail,
  ]) {
    expect(withoutRestoredSnapshots(text, [])).toBe(text);
  }
});

it('keeps an isolated example between paragraphs unless it matches a sample', () => {
  const text =
    'Explain why this row prints this way:\n\n"values":["Bob",27]}]}\n\nand why the closing braces?';
  const nested =
    'Explain why this row prints this way:\n\n"values":[["Bob",27],["Ann",30]]}]}\n\nand why the closing braces?';
  for (const known of [[], [previewTag().serialized!]]) {
    expect(withoutRestoredSnapshots(text, [], known)).toBe(text);
    expect(withoutRestoredSnapshots(nested, [], known)).toBe(nested);
  }
  const sample = 'before\n\n"values":["sample"]}]}\n\nafter';
  expect(
    withoutRestoredSnapshots(sample, [], [previewTag().serialized!]),
  ).not.toContain('sample');
  const nestedSample = 'before\n\n"values":[["sample",27]]}]}\n\nafter';
  expect(
    withoutRestoredSnapshots(
      nestedSample,
      [],
      ['{"rows":[{"values":[["sample",27]]}]}'],
    ),
  ).toBe('before\n\nafter');
});

it('matches only complete values arrays in examples', () => {
  const row = '"values":[{"values":["sample"],"label":"example"}]';
  const example = `before\n\n${row}}]}\n\nafter`;
  const preview = `{"rows":[{${row}}]}`;
  const plain = 'before\n\n"values":["sample"]}]}\n\nafter';
  expect(
    withoutRestoredSnapshots(example, [], [previewTag().serialized!]),
  ).toBe(example);
  expect(withoutRestoredSnapshots(plain, [], [preview])).toBe(plain);
  expect(withoutRestoredSnapshots(example, [], [preview])).toBe(
    'before\n\nafter',
  );
});

it('skips structural parsing for unrelated rows after restoring a preview', () => {
  const preview = previewTag().serialized!;
  const text = '{"rows":[1,2,3]}'.repeat(3);
  const parse = vi.spyOn(JSON, 'parse');
  try {
    const result = withoutRestoredSnapshots(text, [], [preview]);
    expect(parse).not.toHaveBeenCalled();
    expect(result).toBe(text);
  } finally {
    parse.mockRestore();
  }
});
