// @vitest-environment jsdom

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getTranslator } from './i18n';
import { SIMPLIFIED_ONLY_GLYPHS } from './test/zh-tw-glyphs';
import * as splitViewStub from './components/split-view-messages.transcript-stub';
import * as splitViewReal from './components/split-view-messages';
import { SPLIT_VIEW_MESSAGES_EN } from './components/split-view-messages';

describe('split view slice 2 catalog parity', () => {
  const SPLIT_SLICE2_KEYS: ReadonlyArray<{
    key: string;
    vars?: Record<string, string | number>;
  }> = [
    { key: 'splitView.layoutGroup' },
    { key: 'splitView.layoutColumns' },
    { key: 'splitView.layoutGrid' },
    { key: 'splitView.resizePanes', vars: { left: 'One', right: 'Two' } },
    { key: 'splitView.resizeHint' },
    { key: 'splitView.dragPaneToReorder', vars: { title: 'One' } },
    { key: 'splitView.reorderHint' },
    { key: 'splitView.movePaneEarlier' },
    { key: 'splitView.movePaneLater' },
    { key: 'splitView.newSession' },
    { key: 'splitView.newSessionCreating' },
    { key: 'splitView.newSessionSelectWorkspace' },
    { key: 'splitView.newSessionFailed' },
    { key: 'splitView.newSessionControlledReadonly' },
    { key: 'splitView.newSessionNotAdopted' },
    { key: 'splitView.newSessionUnsupportedHost' },
    { key: 'splitView.newSessionOverloadPaused' },
    { key: 'splitView.newSessionUntrustedWorkspace' },
    { key: 'splitView.copyLink' },
    { key: 'splitView.linkCopied' },
    { key: 'splitView.copyLinkFailed' },
    { key: 'splitView.openInNewTab' },
    { key: 'sidebar.splitPaneBadge', vars: { index: 2 } },
    { key: 'sidebar.focusSplitPane', vars: { index: 2 } },
  ];

  it('localizes all split layout, reorder, new session, share, and sidebar badge keys across every shipped language', () => {
    expect(Object.keys(SPLIT_VIEW_MESSAGES_EN).sort()).toEqual(
      SPLIT_SLICE2_KEYS.map((entry) => entry.key).sort(),
    );
    // toMatchObject({ name: {} }) only proves the export exists, so a stub that
    // re-exported the real catalogs would pass while the transcript entry
    // swallowed 24 keys x 5 locales. Derive both export sets from the modules.
    expect(Object.keys(splitViewStub).sort()).toEqual(
      Object.keys(splitViewReal).sort(),
    );
    for (const value of Object.values(splitViewStub)) {
      expect(value).toEqual({});
    }
    for (const { key, vars } of SPLIT_SLICE2_KEYS) {
      const en = getTranslator('en')(key, vars);
      expect(en).not.toBe(key);
      for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar'] as const) {
        const translated = getTranslator(language)(key, vars);
        expect(translated).not.toBe(key);
        expect(translated).not.toBe(en);
        for (const value of Object.values(vars ?? {})) {
          expect(translated).toContain(String(value));
        }
        if (vars?.left !== undefined && vars?.right !== undefined) {
          expect(translated.indexOf(String(vars.left))).toBeLessThan(
            translated.indexOf(String(vars.right)),
          );
        }
        if (language === 'zh-TW') {
          expect(`${key}: ${translated}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
  });
});
