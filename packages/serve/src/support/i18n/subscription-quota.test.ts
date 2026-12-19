/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatSubscriptionQuotaDisplay } from '@qwen-code/qwen-code-core/utils/subscription-quota.js';
import { initializeI18n, setLanguageAsync, t } from './index.js';

const now = Date.parse('2026-11-04T00:00:00Z');

afterEach(async () => {
  vi.restoreAllMocks();
  await setLanguageAsync('en');
});

describe('subscription quota i18n', () => {
  it.each([
    [
      'en',
      "You've used up your weekly credits. Your credits are expected to reset in 1 day and 2 hours. You can wait or run /upgrade to get more credits.",
    ],
    [
      'zh',
      '周额度已用完，预计将于1天 2小时后恢复。您可以等待额度恢复，或运行 /upgrade 升级套餐以获取更多额度。',
    ],
    [
      'zh-TW',
      '週額度已用完，預計將於1天 2小時後恢復。您可以等待額度恢復，或執行 /upgrade 升級方案以取得更多額度。',
    ],
    [
      'ar',
      'لقد استنفدت رصيدك الأسبوعي ومن المتوقع إعادة تعيين رصيدك خلال يوم واحد وساعتين. يمكنك الانتظار أو تشغيل /upgrade للحصول على رصيد إضافي.',
    ],
    [
      'sv',
      'Du har förbrukat dina veckokrediter. Dina krediter förväntas återställas om 1 dag och 2 timmar. Du kan vänta eller köra /upgrade för att få fler krediter.',
    ],
  ])(
    'uses the %s catalog for the complete notice',
    async (language, expected) => {
      await initializeI18n(language);
      vi.spyOn(Date, 'now').mockReturnValue(now);
      expect(
        formatSubscriptionQuotaDisplay(
          {
            type: 'subscription_quota',
            memberType: 'plus',
            resetAt: now / 1000 + 26 * 3600,
          },
          t,
        ),
      ).toBe(expected);
    },
  );

  it.each([
    [
      'en',
      '1 hour',
      '2 days and 1 hour',
      "You've used up your credits. Please try again after the reset.",
    ],
    ['zh', '1小时', '2天 1小时', '额度已用完，请在额度恢复后重试。'],
    ['zh-TW', '1小時', '2天 1小時', '額度已用完，請在額度恢復後重試。'],
    [
      'ar',
      'ساعة واحدة',
      'يومين وساعة واحدة',
      'لقد استنفدت رصيدك. يُرجى المحاولة مرة أخرى بعد إعادة التعيين.',
    ],
    [
      'sv',
      '1 timme',
      '2 dagar och 1 timme',
      'Du har förbrukat dina krediter. Försök igen efter återställningen.',
    ],
  ])(
    'translates units and the no-upgrade fallback in %s',
    async (language, hour, days, fallback) => {
      await initializeI18n(language);
      vi.spyOn(Date, 'now').mockReturnValue(now);
      const quota = { type: 'subscription_quota', memberType: 'pro' };
      for (const [hours, time] of [
        [1, hour],
        [49, days],
      ] as const) {
        const message = formatSubscriptionQuotaDisplay(
          {
            ...quota,
            resetAt: now / 1000 + hours * 3600,
          },
          t,
        );
        expect(message).toContain(time);
        expect(message).not.toContain('/upgrade');
        expect(message).not.toContain('{{');
      }
      expect(
        formatSubscriptionQuotaDisplay({ type: 'subscription_quota' }, t),
      ).toBe(fallback);
    },
  );

  it('inflects Arabic quota counts through the CLDR plural forms', async () => {
    await initializeI18n('ar');
    expect(t('{{count}} days', { count: '2' })).toBe('يومين');
    expect(t('{{count}} hours', { count: '2' })).toBe('ساعتين');
    expect(t('{{count}} days', { count: '3' })).toBe('3 أيام');
    expect(t('{{count}} hours', { count: '10' })).toBe('10 ساعات');
    expect(t('{{count}} days', { count: '11' })).toBe('11 يوماً');
    expect(t('{{count}} hours', { count: '99' })).toBe('99 ساعة');
    expect(t('{{count}} days', { count: '100' })).toBe('100 يوم');
    expect(t('{{count}} hours', { count: '100' })).toBe('100 ساعة');
  });

  it.each([
    [1, 0, '1 день и 0 часов'],
    [2, 3, '2 дня и 3 часа'],
    [5, 11, '5 дней и 11 часов'],
    [11, 14, '11 дней и 14 часов'],
    [21, 21, '21 день и 21 час'],
    [22, 22, '22 дня и 22 часа'],
  ])(
    'inflects a Russian reset in %i days and %i hours',
    async (days, hours, time) => {
      await initializeI18n('ru');
      vi.spyOn(Date, 'now').mockReturnValue(now);
      expect(
        formatSubscriptionQuotaDisplay(
          {
            type: 'subscription_quota',
            resetAt: now / 1000 + (days * 24 + hours) * 3600,
          },
          t,
        ),
      ).toContain(`через ${time}.`);
    },
  );
});
