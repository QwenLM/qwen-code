import { describe, expect, it } from 'vitest';
import { getTranslator, type WebShellLanguage } from './i18n';
import { ZH } from './i18n-zh-cn';
import { ZH_TW } from './i18n-zh-tw';
import { RU } from './i18n-ru';
import { AR_INTERACTIVE_MESSAGES } from './i18n/ar-interactive';

const SHELL_MODE_KEYS = [
  'composerAdd.shell.label',
  'composerAdd.shell.exitLabel',
  'composerAdd.shell.description',
  'composerAdd.shell.chipLabel',
  'composerAdd.shell.exitHint',
  'composerAdd.shell.cwd',
  'composerShell.attachmentsUnsupported',
  'composerShell.busy',
];

describe('shell mode i18n catalogs', () => {
  it('defines every shell-mode string with cwd interpolation in each non-English catalog', () => {
    const en = getTranslator('en');
    const catalogs: Array<[WebShellLanguage, object]> = [
      ['zh-CN', ZH],
      ['zh-TW', ZH_TW],
      ['ru', RU],
      ['ar', AR_INTERACTIVE_MESSAGES],
    ];
    for (const [language, catalog] of catalogs) {
      const t = getTranslator(language);
      for (const key of SHELL_MODE_KEYS) {
        expect(Object.prototype.hasOwnProperty.call(catalog, key)).toBe(true);
        const value = t(key, { cwd: '/repo-check' });
        expect(value).not.toBe(key);
        if (key !== 'composerAdd.shell.chipLabel') {
          expect(value).not.toBe(en(key, { cwd: '/repo-check' }));
        }
      }
      expect(t('composerAdd.shell.cwd', { cwd: '/repo-check' })).toContain(
        '/repo-check',
      );
    }
  });
});
