import { describe, expect, it } from 'vitest';
import { titleFromPrompt } from './sessionTitleFromPrompt';

describe('titleFromPrompt', () => {
  it('uses a short single-line prompt as-is', () => {
    expect(titleFromPrompt('修复登录按钮在移动端错位')).toBe(
      '修复登录按钮在移动端错位',
    );
    expect(titleFromPrompt('  fix login button on mobile  ')).toBe(
      'fix login button on mobile',
    );
  });

  it('keeps a slash command that carries arguments', () => {
    expect(titleFromPrompt('/verify-pr 15361')).toBe('/verify-pr 15361');
  });

  it('rejects a bare slash command', () => {
    expect(titleFromPrompt('/review')).toBeUndefined();
  });

  it('rejects multi-line prompts', () => {
    expect(titleFromPrompt('Fix login\non mobile')).toBeUndefined();
    expect(titleFromPrompt('Fix login\r\non mobile')).toBeUndefined();
  });

  it('rejects prompts outside the 4-40 character window', () => {
    expect(titleFromPrompt('abc')).toBeUndefined();
    expect(titleFromPrompt('修复')).toBeUndefined();
    expect(titleFromPrompt('abcd')).toBe('abcd');
    expect(titleFromPrompt('a'.repeat(40))).toBe('a'.repeat(40));
    expect(titleFromPrompt('a'.repeat(41))).toBeUndefined();
  });

  it('strips markdown markers and trailing punctuation', () => {
    expect(titleFromPrompt('## Fix login button')).toBe('Fix login button');
    expect(titleFromPrompt('- 修复登录按钮')).toBe('修复登录按钮');
    expect(titleFromPrompt('Fix login button.')).toBe('Fix login button');
    expect(titleFromPrompt('修复登录按钮。')).toBe('修复登录按钮');
  });

  it('collapses internal whitespace', () => {
    expect(titleFromPrompt('fix   login')).toBe('fix login');
    expect(titleFromPrompt('fix\tlogin')).toBe('fix login');
  });

  it('rejects control characters', () => {
    expect(titleFromPrompt('fix \u001b[31mred')).toBeUndefined();
    expect(titleFromPrompt('fix\u0000login')).toBeUndefined();
  });

  it('rejects blank prompts', () => {
    expect(titleFromPrompt('')).toBeUndefined();
    expect(titleFromPrompt('   ')).toBeUndefined();
    expect(titleFromPrompt('\n')).toBeUndefined();
  });

  it('folds multi-line prompts when allowMultiLine is set', () => {
    expect(
      titleFromPrompt('Fix login\non mobile', { allowMultiLine: true }),
    ).toBe('Fix login on mobile');
    expect(
      titleFromPrompt('Fix login\r\non mobile', { allowMultiLine: true }),
    ).toBe('Fix login on mobile');
    expect(titleFromPrompt('a\n\nb\rc', { allowMultiLine: true })).toBe(
      'a b c',
    );
  });

  it('still rejects multi-line prompts by default', () => {
    expect(titleFromPrompt('Fix login\non mobile')).toBeUndefined();
  });

  it('truncates instead of rejecting when truncate is set', () => {
    expect(titleFromPrompt('a'.repeat(41), { truncate: true })).toBe(
      'a'.repeat(40),
    );
    expect(
      titleFromPrompt('a'.repeat(200) + ' b', {
        maxTitleLength: 200,
        allowMultiLine: true,
        truncate: true,
      }),
    ).toBe('a'.repeat(200));
  });

  it('still rejects prompts beyond the cap without truncate', () => {
    expect(
      titleFromPrompt('Fix login\non mobile', {
        allowMultiLine: true,
        maxTitleLength: 5,
      }),
    ).toBeUndefined();
  });

  it('accepts one-character titles when minTitleLength is lowered', () => {
    expect(titleFromPrompt('a', { minTitleLength: 1 })).toBe('a');
    expect(titleFromPrompt('abc')).toBeUndefined();
  });

  it('strips quote-chip fences from the title when stripQuoteFences is set', () => {
    const sideTaskOptions = {
      minTitleLength: 1,
      maxTitleLength: 200,
      allowMultiLine: true,
      truncate: true,
      stripQuoteFences: true,
    } as const;
    expect(
      titleFromPrompt(
        '<quoted-message>\nFix mobile login\n</quoted-message>\nWhat broke?',
        sideTaskOptions,
      ),
    ).toBe('Fix mobile login What broke');
    expect(
      titleFromPrompt('<quoted-message>\nFix login\n</quoted-message>', {
        ...sideTaskOptions,
      }),
    ).toBe('Fix login');
  });

  it('still rejects a fence-wrapped prompt under the main-session defaults', () => {
    expect(
      titleFromPrompt('<quoted-message>\nFix login\n</quoted-message>'),
    ).toBeUndefined();
  });

  it('folds C1 controls to spaces when foldC1Controls is set', () => {
    const sideTaskOptions = {
      minTitleLength: 1,
      maxTitleLength: 200,
      allowMultiLine: true,
      truncate: true,
      stripQuoteFences: true,
      foldC1Controls: true,
    } as const;
    // NEL (U+0085) and CSI (U+009B): the daemon title route accepts them.
    expect(titleFromPrompt('Fix login\u0085on mobile', sideTaskOptions)).toBe(
      'Fix login on mobile',
    );
    expect(titleFromPrompt('Fix login\u009Bon mobile', sideTaskOptions)).toBe(
      'Fix login on mobile',
    );
    // C0 and DEL stay rejected: the fold must not widen the daemon rule.
    expect(
      titleFromPrompt('Fix login\u001Bon mobile', sideTaskOptions),
    ).toBeUndefined();
    expect(
      titleFromPrompt('Fix login\u007fon mobile', sideTaskOptions),
    ).toBeUndefined();
  });

  it('still rejects C1 controls under the main-session defaults', () => {
    expect(titleFromPrompt('Fix login\u0085on mobile')).toBeUndefined();
    expect(titleFromPrompt('Fix login\u009Bon mobile')).toBeUndefined();
  });

  it('validates the retained prefix when truncate drops the tail', () => {
    expect(
      titleFromPrompt('a'.repeat(200) + '\u001b', {
        maxTitleLength: 200,
        allowMultiLine: true,
        truncate: true,
      }),
    ).toBe('a'.repeat(200));
    expect(
      titleFromPrompt('a'.repeat(199) + '\u001b' + 'b'.repeat(50), {
        maxTitleLength: 200,
        allowMultiLine: true,
        truncate: true,
      }),
    ).toBeUndefined();
  });
});
