/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { WEB_SHELL_LANGUAGES, getTranslator } from './i18n';

describe('PR-link card catalog parity', () => {
  it.each(WEB_SHELL_LANGUAGES)(
    'keeps every PR-link card translation in %s',
    async (language) => {
      // The PR-link card renders inside the already-localized watch page in
      // every shipped locale, so a catalog missing these keys would show
      // English copy mid-surface. Read the production lazy catalog's own keys:
      // the harness loads catalogs eagerly and the translator falls back to EN
      // per key, so a raw-key comparison alone would pass on a deleted entry.
      const keys = [
        'autofixPrWatches.description',
        'autofixPrWatches.rowKind',
        'prLinks.bound',
        'prLinks.verify',
        'prLinks.unknown',
        'prLinks.partial',
        'prLinks.threads',
        'prLinks.conflicts',
        'prLinks.history',
        'prLinks.mergeable.mergeable',
        'prLinks.mergeable.conflicting',
        'prLinks.lifecycle.link',
        'prLinks.lifecycle.pause',
        'prLinks.lifecycle.resume',
        'prLinks.lifecycle.stop',
        'prLinks.lifecycle.stale',
        'prLinks.lifecycle.unlinked',
        'prLinks.role.fix',
        'prLinks.role.review',
        'prLinks.role.verify',
        'prLinks.state.active',
        'prLinks.state.paused',
        'prLinks.state.closed',
        'prLinks.state.merged',
        'prLinks.state.disabled',
        'channels.editor.field.github.trustedCiBotLogin',
        'channels.editor.field.github.trustedCiBotLogin.description',
      ] as const;
      if (language !== 'en') {
        const { lazyCatalogs } =
          await vi.importActual<typeof import('./i18n-catalogs.js')>(
            './i18n-catalogs.js',
          );
        const catalog = await lazyCatalogs.get(language)?.();
        expect(
          keys.filter((key) => !catalog || !Object.hasOwn(catalog, key)),
        ).toEqual([]);
      }
      const t = getTranslator(language);
      const en = getTranslator('en');
      for (const key of keys) {
        const value = t(key);
        expect(value).not.toBe(key);
        if (language !== 'en') expect(value).not.toBe(en(key));
      }
    },
  );
});
