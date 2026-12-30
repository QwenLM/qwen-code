import { describe, expect, it } from 'vitest';
import { getTranslator } from './i18n';
import type { WebShellLanguage } from './i18n';

describe('streaming token unit compact parity', () => {
  it.each([
    ['en', '20 tok'],
    ['zh-CN', '20 tok'],
    ['zh-TW', '20 tok'],
    ['ru', '20 ток'],
    ['ar', '20 رمز'],
    ['ja', '20tok'],
  ] as Array<[WebShellLanguage, string]>)(
    'pins stream.tokens to the compact unit in %s so pluralization or long-unit drift cannot silently regress',
    (language, expected) => {
      const text = getTranslator(language)('stream.tokens', { count: 20 });
      expect(text).toBe(expected);
      expect(text).not.toContain('tokens');
      expect(text).not.toContain('токен');
    },
  );

  it.each([1, 2, 5, 21, 100])(
    'keeps the Russian streaming token unit invariant across count %i without plural suffixes',
    (count) => {
      const text = getTranslator('ru')('stream.tokens', { count });
      expect(text).toBe(`${count} ток`);
      expect(text).not.toContain('токен');
    },
  );
});

describe('peer background sender prefix catalog parity', () => {
  it.each([
    ['en', 'From another session (bot)', 'Controller (ci)', 'Process (w1)'],
    ['zh-CN', '来自另一个会话（bot）', '控制器（ci）', '进程（w1）'],
    ['zh-TW', '來自另一個會話（bot）', '控制器（ci）', '進程（w1）'],
    ['ru', 'Из другой сессии (bot)', 'Контроллер (ci)', 'Процесс (w1)'],
    ['ar', 'من جلسة أخرى (bot)', 'وحدة تحكم (ci)', 'عملية (w1)'],
    ['ja', '別のセッションから (bot)', 'コントローラー (ci)', 'プロセス (w1)'],
  ] as Array<[WebShellLanguage, string, string, string]>)(
    'pins localized peer sender prefixes in %s so hardcoded English cannot silently regress',
    (language, from, controller, process_) => {
      const t = getTranslator(language);
      expect(t('background.peerFrom', { who: 'bot' })).toBe(from);
      expect(t('background.peerController', { who: 'ci' })).toBe(controller);
      expect(t('background.peerProcess', { who: 'w1' })).toBe(process_);
    },
  );
});

it.each([
  ['en', 'Teammate message'],
  ['zh-CN', '队友消息'],
  ['zh-TW', '隊友訊息'],
  ['ru', 'Сообщение от участника команды'],
  ['ar', 'رسالة من زميل في الفريق'],
  ['ja', 'チームメイトからのメッセージ'],
] as const)('localizes teammate reports in %s', (language, expected) => {
  expect(getTranslator(language)('background.teammate')).toBe(expected);
});
