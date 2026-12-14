import { describe, expect, it } from 'vitest';
import { getTranslator } from '../i18n';
import {
  BTW_MAX_INPUT_LENGTH,
  formatContextualSelectionQuestion,
} from './contextualSelectionQuestion';

const en = getTranslator('en');

describe('formatContextualSelectionQuestion', () => {
  it('includes the localized overhead and counts escaped JSON and UTF-16 units', () => {
    expect(BTW_MAX_INPUT_LENGTH).toBe(4_096);
    expect(
      formatContextualSelectionQuestion(en, 'x'.repeat(3_885)),
    ).toHaveLength(4_096);
    expect(
      formatContextualSelectionQuestion(en, 'x'.repeat(3_886)),
    ).toHaveLength(4_097);
    expect(
      formatContextualSelectionQuestion(en, `${'x'.repeat(3_884)}\n`),
    ).toHaveLength(4_097);
    expect(
      formatContextualSelectionQuestion(en, `${'🙂'.repeat(1_942)}x`),
    ).toHaveLength(4_096);
    expect(
      formatContextualSelectionQuestion(
        getTranslator('zh-CN'),
        'x'.repeat(3_886),
      ).length,
    ).toBeLessThan(4_096);
  });

  it('leaves the quote unchanged and omits a blank supplement', () => {
    const selection = '  first line\n!say "hello"  ';
    const blank = formatContextualSelectionQuestion(en, selection, ' \n\t ');
    const json = (prompt: string) => JSON.parse(prompt.split('\n').at(-1)!);
    expect(blank).toBe(formatContextualSelectionQuestion(en, selection));
    expect(json(blank)).toEqual({ selection });
    expect(
      json(
        formatContextualSelectionQuestion(en, selection, '  /btw\nexample  '),
      ),
    ).toEqual({ selection, question: '/btw\nexample' });
  });
});
