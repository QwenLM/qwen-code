// @vitest-environment node
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { normalizePath } from 'vite';
import { describe, expect, it } from 'vitest';
import { TRANSCRIPT_STUBS } from '../../vite.lib.config';
import { getTranslator } from '../i18n';
import * as bookmarkMessagesReal from './turn-bookmarks-messages';
import * as bookmarkMessagesStub from './turn-bookmarks-messages.transcript-stub';
import * as bookmarkButtonStub from './MessageBookmarkButton.transcript-stub';

const MODULE_PATH = normalizePath(
  resolve(import.meta.dirname, './turn-bookmarks-messages.ts'),
);
const STUB_PATH = normalizePath(
  resolve(import.meta.dirname, './turn-bookmarks-messages.transcript-stub.ts'),
);
const COMPONENT_MODULE_PATH = normalizePath(
  resolve(import.meta.dirname, './MessageBookmarkButton.tsx'),
);
const COMPONENT_STUB_PATH = normalizePath(
  resolve(import.meta.dirname, './MessageBookmarkButton.transcript-stub.tsx'),
);

describe('turn-bookmarks i18n catalog parity & transcript stubs', () => {
  it('defines the exact same keys across all five locale packs directly', () => {
    const enKeys = Object.keys(
      bookmarkMessagesReal.TURN_BOOKMARKS_MESSAGES_EN,
    ).sort();
    expect(enKeys).toEqual([
      'timeline.addBookmark',
      'timeline.bookmarkAdded',
      'timeline.bookmarkRemoved',
      'timeline.bookmarkToggle',
      'timeline.bookmarkUpdateFailed',
      'timeline.bookmarked',
      'timeline.bookmarksCount',
      'timeline.filterBookmarks',
      'timeline.removeBookmark',
      'timeline.showAllTurns',
    ]);
    for (const [name, pack] of [
      ['zh-CN', bookmarkMessagesReal.TURN_BOOKMARKS_MESSAGES_ZH],
      ['zh-TW', bookmarkMessagesReal.TURN_BOOKMARKS_MESSAGES_ZH_TW],
      ['ru', bookmarkMessagesReal.TURN_BOOKMARKS_MESSAGES_RU],
      ['ar', bookmarkMessagesReal.TURN_BOOKMARKS_MESSAGES_AR],
      ['ja', bookmarkMessagesReal.TURN_BOOKMARKS_MESSAGES_JA],
    ] as const) {
      expect(`${name}:${Object.keys(pack).sort().join(',')}`).toBe(
        `${name}:${enKeys.join(',')}`,
      );
    }
  });

  it('keeps one empty transcript stub per real catalog export and wires TRANSCRIPT_STUBS', () => {
    expect(Object.keys(bookmarkMessagesStub).sort()).toEqual(
      Object.keys(bookmarkMessagesReal).sort(),
    );
    for (const value of Object.values(bookmarkMessagesStub)) {
      expect(value).toEqual({});
    }
    expect(TRANSCRIPT_STUBS.get(MODULE_PATH)).toBe(STUB_PATH);
    expect(TRANSCRIPT_STUBS.get(COMPONENT_MODULE_PATH)).toBe(
      COMPONENT_STUB_PATH,
    );
  });

  it('exports every component symbol used by transcript-reachable modules from the component stub', () => {
    const messageItem = readFileSync(
      resolve(import.meta.dirname, './MessageItem.tsx'),
      'utf8',
    );
    const imported = [
      ...messageItem.matchAll(
        /import\s*\{([^}]+)\}\s*from\s*['"]\.\/MessageBookmarkButton['"]/g,
      ),
    ].flatMap((match) =>
      match[1]!
        .split(',')
        .map((name) =>
          name
            .trim()
            .split(/\s+as\s+/)[0]!
            .trim(),
        )
        .filter(Boolean),
    );
    expect(imported.length).toBeGreaterThan(0);
    for (const name of imported) {
      expect(bookmarkButtonStub).toHaveProperty(name);
    }
    expect(Object.keys(bookmarkButtonStub)).toEqual([
      'useMessageBookmarkAction',
    ]);
  });

  it('translates every key away from English', () => {
    const vars = { count: 2 };
    for (const key of Object.keys(
      bookmarkMessagesReal.TURN_BOOKMARKS_MESSAGES_EN,
    )) {
      const en = getTranslator('en')(key, vars);
      expect(en).not.toBe(key);
      for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const) {
        const translated = getTranslator(language)(key, vars);
        expect(translated).not.toBe(key);
        expect(translated).not.toBe(en);
      }
    }
  });
});
