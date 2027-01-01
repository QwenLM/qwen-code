import { expect, it } from 'vitest';
import { WEB_SHELL_LANGUAGES } from '../../i18n-language';
import { chartNumber, chartSample } from './chart-data';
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
    nulls: 0,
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
    nulls: 0,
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
  expect(profile('-1', '-1', '-2').stats?.mean).toBe('≈ -1.3333333333333333');
  expect(profile('-2', '-3').stats?.mean).toBe('-2.5');
  expect(profile('-0.000000125').stats?.mean).toBe('-1.25e-7');
  expect(
    profile('0.9999999999999999', ...Array<string>(99).fill('1')).stats?.mean,
  ).toBe('≈ 1');
  expect(
    profile('0.' + '0'.repeat(323) + '5', ...Array<string>(99).fill('0')).stats
      ?.mean,
  ).toBe('5e-326');
});

it('keeps the BigInt exponent nonnegative beyond the UI row cap', () => {
  const cells = [
    '0.' + '0'.repeat(323) + '5',
    ...Array<string>(5000).fill('0'),
  ];
  const numbers = cells.map(chartNumber);
  expect(
    columnProfile({
      index: 0,
      letter: 'A',
      name: '',
      label: 'A',
      cells,
      values: cells,
      numbers,
      count: numbers.filter((value) => value !== null).length,
    }).stats?.mean,
  ).toBe('≈ 9.998000399920016e-328');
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
  expect(profileMessages).toMatchInlineSnapshot(`
    {
      "ar": {
        "blank": "نسبة الخلايا الفارغة",
        "column": "العمود",
        "distinct": "القيم المختلفة غير الفارغة",
        "notApplicable": "لا توجد قيم غير فارغة",
        "numeric": "أرقام قابلة للرسم من غير الفارغة",
        "repeats": "التكرارات بعد المرة الأولى",
        "sample": "العينة",
        "title": "إحصاءات العمود وجودة البيانات",
      },
      "en": {
        "blank": "Blank",
        "column": "Column",
        "distinct": "Distinct (nonblank)",
        "notApplicable": "No nonblank values",
        "numeric": "Plottable numbers (of nonblank)",
        "repeats": "Repeats after first",
        "sample": "Sample",
        "title": "Column statistics & quality",
      },
      "ja": {
        "blank": "空白率",
        "column": "対象列",
        "distinct": "異なる値の数（空白を除く）",
        "notApplicable": "空白以外の値がありません",
        "numeric": "描画できる数値の割合（空白を除く）",
        "repeats": "重複回数（初回を除く）",
        "sample": "サンプル",
        "title": "列の統計とデータ品質",
      },
      "ru": {
        "blank": "Пустые",
        "column": "Столбец",
        "distinct": "Различные непустые",
        "notApplicable": "Нет непустых значений",
        "numeric": "Числа для графика среди непустых",
        "repeats": "Повторы после первого",
        "sample": "Выборка",
        "title": "Статистика и качество столбца",
      },
      "zh-CN": {
        "blank": "空白率",
        "column": "统计列",
        "distinct": "不同值数（非空）",
        "notApplicable": "无非空值",
        "numeric": "可绘图数值占非空比例",
        "repeats": "重复次数（不含首次）",
        "sample": "样本",
        "title": "列统计与数据质量",
      },
      "zh-TW": {
        "blank": "空白率",
        "column": "統計欄",
        "distinct": "相異值數（非空白）",
        "notApplicable": "無非空白值",
        "numeric": "可繪圖數值占非空白比例",
        "repeats": "重複次數（不含首次）",
        "sample": "樣本",
        "title": "欄統計與資料品質",
      },
    }
  `);
});
