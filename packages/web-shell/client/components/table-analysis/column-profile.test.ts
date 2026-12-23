import { expect, it } from 'vitest';
import { WEB_SHELL_LANGUAGES } from '../../i18n-language';
import { chartSample } from './chart-data';
import { columnProfile } from './column-profile';
import { profileMessages } from './profile-messages';

function profile(...cells: string[]) {
  const sample = chartSample({
    source: 'CSV',
    columns: [7],
    rowCount: cells.length,
    sourceRow: (i) => i + 2,
    heading: () => 'Amount',
    value: (i) => cells[i]!,
  });
  return columnProfile(sample.columns[0]!);
}

it('separates blank, nonblank and numeric denominators', () => {
  expect(profile('10', '20', '20', '', 'n/a', '  ', '20', '-10')).toEqual({
    blank: 2,
    nonblank: 6,
    distinct: 4,
    repeats: 2,
    numeric: 5,
    stats: { min: -10, max: 20, mean: '12' },
  });
});

it('compares original nonblank strings, not parsed numbers or clipped labels', () => {
  const prefix = 'x'.repeat(100);
  expect(
    profile(
      '1',
      '01',
      '1',
      '1 ',
      'A',
      'a',
      '0',
      '0',
      prefix + 'a',
      prefix + 'b',
      '\t',
    ),
  ).toMatchObject({
    distinct: 8,
    repeats: 2,
    numeric: 5,
    stats: { min: 0, max: 1, mean: '0.6' },
  });
});

it('retains text including rejected decimals without making up a numeric group', () => {
  expect(
    profile(
      '1.0000000000000001',
      '9007199254740993',
      '9'.repeat(400),
      '1e309',
      'NaN',
      '=1+1',
      '12%',
      '0.' + '0'.repeat(400) + '1',
    ),
  ).toMatchObject({
    distinct: 8,
    nonblank: 8,
    numeric: 0,
    stats: undefined,
  });
  expect(profile('', '\u00a0', ' ')).toEqual({
    blank: 3,
    nonblank: 0,
    distinct: 0,
    repeats: 0,
    numeric: 0,
    stats: undefined,
  });
});

it('does not round intermediate sums, integer halves or a nonzero subnormal mean to zero', () => {
  const max = String(Number.MAX_SAFE_INTEGER);
  expect(profile(max, max, max).stats?.mean).toBe(max);
  expect(profile(max, '9007199254740990').stats?.mean).toBe(
    '9007199254740990.5',
  );
  expect(profile(max, '0.3', `-${max}`).stats?.mean).toBe('0.1');
  expect(profile('-.2', '+.1').stats?.mean).toBe('-0.05');
  expect(profile('0.1', '0.2', '-0.3').stats?.mean).toBe('0');
  expect(profile('0', '0', '1').stats?.mean).toBe('≈ 0.33333333333333333');
  expect(profile('-0.000000125').stats?.mean).toBe('-1.25e-7');
  expect(
    profile('0.9999999999999999', ...Array<string>(99).fill('1')).stats?.mean,
  ).toBe('≈ 1');
  expect(
    profile('0.' + '0'.repeat(323) + '5', ...Array<string>(99).fill('0')).stats
      ?.mean,
  ).toBe('5e-326');
});

it('labels every metric in every supported language', () => {
  for (const language of WEB_SHELL_LANGUAGES) {
    expect(Object.keys(profileMessages[language])).toEqual(
      Object.keys(profileMessages.en),
    );
    expect(
      Object.values(profileMessages[language]).every((label) => label.trim()),
    ).toBe(true);
  }
});
