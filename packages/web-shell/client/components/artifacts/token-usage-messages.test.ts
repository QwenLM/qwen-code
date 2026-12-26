/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getTranslator } from '../../i18n';

describe('token-usage composer messages', () => {
  it.each([
    ['en', 'Input 5 (cache 3) · Output 4'],
    ['zh-CN', '输入 5（缓存 3） · 输出 4'],
    ['zh-TW', '輸入 5（快取 3） · 輸出 4'],
    ['ja', '入力 5 (キャッシュ 3) · 出力 4'],
    ['ru', 'Ввод 5 (кэш 3) · Вывод 4'],
    ['ar', 'الإدخال 5 (الذاكرة المؤقتة 3) · الإخراج 4'],
  ] as const)(
    'localizes the composer breakdown in %s',
    (language, expected) => {
      expect(
        getTranslator(language)('tokenUsage.bar.detailBreakdown', {
          input: 5,
          cached: 3,
          output: 4,
        }),
      ).toBe(expected);
    },
  );

  it.each([
    ['en', 'Session avg (generation only) 9 tok/s'],
    ['zh-CN', '会话均值（纯生成） 9 tok/s'],
    ['zh-TW', '會話均值（純生成） 9 tok/s'],
    ['ja', 'セッション平均（生成のみ） 9 tok/s'],
    ['ru', 'Среднее за сессию (только генерация) 9 tok/s'],
    ['ar', 'متوسط الجلسة (التوليد فقط) 9 tok/s'],
  ] as const)(
    'localizes generation-only session speed in %s',
    (language, expected) => {
      expect(
        getTranslator(language)('tokenUsage.bar.speedSessionAvgGeneration', {
          speed: '9 tok/s',
        }),
      ).toBe(expected);
    },
  );

  it.each([
    [0, '0 جولات'],
    [1, 'جولة واحدة'],
    [2, 'جولتان'],
    [3, '3 جولات'],
    [11, '11 جولة'],
    [100, '100 جولة'],
  ] as const)('pluralizes Arabic turns for count %i', (count, expected) => {
    expect(getTranslator('ar')('tokenUsage.bar.turns', { count })).toBe(
      expected,
    );
  });
});
