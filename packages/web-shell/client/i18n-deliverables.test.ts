import { describe, expect, it, vi } from 'vitest';
import { WEB_SHELL_LANGUAGES, getTranslator } from './i18n';
import { SIMPLIFIED_ONLY_GLYPHS } from './test/zh-tw-glyphs';
import { MANAGED_DELIVERABLES_MESSAGES_EN } from './components/managed/managed-deliverables-messages';

const MANAGED_DELIVERABLE_KEYS = Object.keys(MANAGED_DELIVERABLES_MESSAGES_EN);

// `ID` is an acronym, so three catalogs legitimately keep the English form;
// the guard asserts their presence instead of demanding a different string.
const MANAGED_DELIVERABLE_INVARIANT_KEYS = new Set<string>([
  'managed.deliverables.field.id',
]);

describe('managed deliverables catalog parity', () => {
  const vars = { count: 2 };

  it.each(WEB_SHELL_LANGUAGES.filter((language) => language !== 'en'))(
    'carries every managed.deliverables key in the %s catalog without simplified-only glyphs in zh-TW',
    async (language) => {
      // getTranslator's `messages[key] ?? EN[key] ?? key` fallback lets the
      // English entry satisfy a presence assertion, so read the production
      // lazy catalog's own keys.
      const { lazyCatalogs } =
        await vi.importActual<typeof import('./i18n-catalogs.js')>(
          './i18n-catalogs.js',
        );
      const catalog = await lazyCatalogs.get(language)?.();
      expect(
        MANAGED_DELIVERABLE_KEYS.filter(
          (key) => !catalog || !Object.hasOwn(catalog, key),
        ),
      ).toEqual([]);

      const en = getTranslator('en');
      const t = getTranslator(language);
      for (const key of MANAGED_DELIVERABLE_KEYS) {
        const value = t(key, vars);
        expect(value).not.toBe(key);
        if (!MANAGED_DELIVERABLE_INVARIANT_KEYS.has(key)) {
          expect(value).not.toBe(en(key, vars));
        }
        if (language === 'zh-TW') {
          expect(`${key}: ${value}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    },
  );

  it.each(['ar', 'ru'] as const)(
    'keeps the %s deliverables heading distinct from the panel title above it',
    (language) => {
      const t = getTranslator(language);
      const heading = t('managed.deliverables.groupDeliverables', vars);
      // ManagedDeliverablePanel renders `${t('environment.artifacts')} (${n})`
      // as its title directly above this heading, so compare the composed
      // strings — a bare-label comparison stays green even when both collapse
      // to the same word and only the counts differ.
      for (const label of ['environment.artifacts', 'managed.result.outputs']) {
        expect(heading).not.toBe(`${t(label)} (${vars.count})`);
      }
      expect(t('managed.deliverables.groupReferences', vars)).not.toBe(heading);
    },
  );

  it('pluralizes the truncation notice noun for the counts the adapter emits', () => {
    // fetchManagedDeliverables stops after 10 pages of 50 and skips ids it has
    // already seen, so the notice renders near 500 — but dedup can drop it
    // below, which is why the noun has to come from the plural helpers.
    const notice = (language: 'ar' | 'ru', count: number) =>
      getTranslator(language)('managed.deliverables.truncatedNotice', {
        count,
      });
    expect(notice('ar', 500)).not.toContain('مخرجات');
    expect(notice('ru', 500)).toContain('артефактов');
    expect(notice('ru', 492)).toContain('артефакта');
  });
});

describe('deliverable artifact detail field catalog parity', () => {
  it('carries Turn, Revision, and Content field labels in every shipped catalog', () => {
    const keys = [
      'artifact.field.turn',
      'artifact.field.revision',
      'artifact.field.content',
    ] as const;
    for (const key of keys) {
      const en = getTranslator('en')(key);
      expect(en).not.toBe(key);
      for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const) {
        const translated = getTranslator(language)(key);
        expect(translated).not.toBe(key);
        expect(translated).not.toBe(en);
        if (language === 'zh-TW') {
          expect(`${key}: ${translated}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
  });
});
