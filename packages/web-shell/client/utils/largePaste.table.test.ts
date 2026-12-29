import { describe, expect, it } from 'vitest';
import { detectTablePaste, shouldFoldPastedText } from './largePaste';

describe('spreadsheet paste detection', () => {
  it('counts logical records, preserving empty fields and literal cell data', () => {
    const text =
      '\uFEFF"id"\tname\t\tnote\r\n001\t" A "\t\t"x\ty\r\nz"\r\n\t\t\t\r\n 02\t=2+2\t"say ""hello"""\t';
    expect(detectTablePaste(text, 'draft', 2)).toEqual({
      text,
      draft: 'draft',
      caret: 2,
      rows: 4,
      columns: 4,
      sample: [
        ['id', 'name', '', 'note'],
        ['001', ' A ', '', 'x\ty\r\nz'],
        ['', '', '', ''],
        [' 02', '=2+2', 'say "hello"', ''],
      ],
    });
  });

  it('bounds the sample, not the content', () => {
    const text = `001\t${'长'.repeat(500)}\t3\t4\t5\n`.repeat(210);
    const table = detectTablePaste(text, '', 0)!;
    expect(table.rows).toBe(210);
    expect(table.columns).toBe(5);
    expect(table.sample).toHaveLength(4);
    expect(table.sample[0]).toEqual(['001', '长'.repeat(48) + '…', '3', '4']);
    expect(table.text).toBe(text);
    expect(shouldFoldPastedText(text)).toBe(true);
  });

  it('never splits a surrogate pair at the preview boundary', () => {
    const prefix = 'x'.repeat(47);
    const text = `id\tnote\n01\t${prefix}🟢`;
    expect(detectTablePaste(text, '', 0)?.sample[1]).toEqual([
      '01',
      `${prefix}…`,
    ]);
  });

  it.each([
    'a,b\n1,2',
    'a\tb\n',
    'a\nb',
    '\t\n\t',
    'a\t\nb\t',
    'a\tb\n\t',
    'a\tb\n1\t2\t3',
    'a\tb\nc\n1\t2',
    'a\tb\nx\t"open',
    'a\tb\n1\t"2"x',
    'a\tb\n1\t2"',
    'a\tb\n1\t2\0',
    '  /help\targ\n2\t3',
    '!ls\tx\n2\ty',
    '\tfoo()\n\tbar()',
    'const x\t= 1\nconst y\t= 2',
    'a =\t1\nb =\t2',
    'a\t=\t1\nb\t=\t2',
    'foo()\t// first\nbar()\t// second',
    'SELECT\tx\nFROM\ty;',
    'SELECT\tid\nFROM\tusers',
    'const\tx = 1\nlet\ty = 2',
    '```js\ta\n```\tb',
    '// name\tvalue\n// test\t1',
  ])('leaves ambiguous or malformed input alone: %j', (text) => {
    expect(detectTablePaste(text, '', 0)).toBeUndefined();
  });

  it('does not report partial dimensions or bypass ordinary folding', () => {
    for (const text of [
      '1\t2\n'.repeat(50001),
      `${'x\t'.repeat(500)}x\n`.repeat(8),
      'a\tb\tc\n'.repeat(33334),
      'a\tb\n1\t' + '中'.repeat(350000),
    ]) {
      expect(detectTablePaste(text, '', 0)).toBeUndefined();
      expect(shouldFoldPastedText(text)).toBe(true);
    }
  });
});
