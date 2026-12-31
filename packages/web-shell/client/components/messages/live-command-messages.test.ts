// @vitest-environment node
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { resolve } from 'node:path';
import { normalizePath } from 'vite';
import { describe, expect, it } from 'vitest';
import { TRANSCRIPT_STUBS } from '../../../vite.lib.config';
import { getTranslator } from '../../i18n';
import * as liveCommandReal from './live-command-messages';
import * as liveCommandStub from './live-command-messages.transcript-stub';

const MODULE_PATH = normalizePath(
  resolve(import.meta.dirname, './live-command-messages.ts'),
);
const STUB_PATH = normalizePath(
  resolve(import.meta.dirname, './live-command-messages.transcript-stub.ts'),
);

describe('live-command i18n catalog parity & transcript stub', () => {
  it('pins all live keys and the browser phases supplied only by ru and ar', () => {
    const enKeys = Object.keys(liveCommandReal.LIVE_COMMAND_MESSAGES.en).sort();
    expect(enKeys).toEqual([
      'runningCommands.live.remaining',
      'runningCommands.live.running',
      'runningCommands.live.waiting',
      'toolGroup.live.running',
      'toolGroup.live.waiting',
      'toolSummary.browser.click.pending',
      'toolSummary.browser.close.pending',
      'toolSummary.browser.fill.pending',
      'toolSummary.browser.listPages.pending',
      'toolSummary.browser.open.pending',
      'toolSummary.browser.screenshot.pending',
      'toolSummary.browser.script.pending',
      'toolSummary.browser.selectPage.pending',
      'toolSummary.browser.snapshot.pending',
      'toolSummary.browser.wait.pending',
    ]);
    const phases = enKeys
      .filter((key) => key.endsWith('.pending'))
      .flatMap((key) =>
        ['running', 'completed', 'failed', 'cancelled'].map((phase) =>
          key.replace(/pending$/, phase),
        ),
      );
    for (const [language, pack] of Object.entries(
      liveCommandReal.LIVE_COMMAND_MESSAGES,
    )) {
      const extra = language === 'ru' || language === 'ar' ? phases : [];
      expect(Object.keys(pack).sort()).toEqual([...enKeys, ...extra].sort());
    }
    for (const language of ['ru', 'ar'] as const) {
      for (const key of phases) {
        const text = getTranslator(language)(key);
        expect(text).not.toBe(key);
        expect(text).not.toBe(getTranslator('en')(key));
      }
    }
  });

  it('keeps one empty transcript stub per real catalog export and wires TRANSCRIPT_STUBS', () => {
    expect(Object.keys(liveCommandStub).sort()).toEqual(
      Object.keys(liveCommandReal).sort(),
    );
    expect(Object.keys(liveCommandStub.LIVE_COMMAND_MESSAGES).sort()).toEqual([
      'ar',
      'en',
      'ja',
      'ru',
      'zh-CN',
      'zh-TW',
    ]);
    for (const value of Object.values(liveCommandStub.LIVE_COMMAND_MESSAGES)) {
      expect(value).toEqual({});
    }
    expect(TRANSCRIPT_STUBS.get(MODULE_PATH)).toBe(STUB_PATH);
  });

  it('translates every key away from English', () => {
    const vars = { time: '1:47' };
    for (const key of Object.keys(liveCommandReal.LIVE_COMMAND_MESSAGES.en)) {
      const en = getTranslator('en')(key, vars);
      expect(en).not.toBe(key);
      expect(en).not.toContain('undefined');
      for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const) {
        const translated = getTranslator(language)(key, vars);
        expect(translated).not.toBe(key);
        expect(translated).not.toBe(en);
        expect(translated).not.toContain('undefined');
      }
    }
  });
});
