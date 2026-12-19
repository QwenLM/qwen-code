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
  it('defines the exact same keys across all five locale packs directly', () => {
    const enKeys = Object.keys(liveCommandReal.LIVE_COMMAND_MESSAGES.en).sort();
    expect(enKeys).toEqual([
      'runningCommands.live.more',
      'runningCommands.live.remaining',
      'runningCommands.live.running',
      'runningCommands.live.waiting',
    ]);
    for (const [name, pack] of [
      ['zh-CN', liveCommandReal.LIVE_COMMAND_MESSAGES['zh-CN']],
      ['zh-TW', liveCommandReal.LIVE_COMMAND_MESSAGES['zh-TW']],
      ['ru', liveCommandReal.LIVE_COMMAND_MESSAGES.ru],
      ['ar', liveCommandReal.LIVE_COMMAND_MESSAGES.ar],
    ] as const) {
      expect(`${name}:${Object.keys(pack).sort().join(',')}`).toBe(
        `${name}:${enKeys.join(',')}`,
      );
    }
  });

  it('keeps one empty transcript stub per real catalog export and wires TRANSCRIPT_STUBS', () => {
    expect(Object.keys(liveCommandStub).sort()).toEqual(
      Object.keys(liveCommandReal).sort(),
    );
    expect(Object.keys(liveCommandStub.LIVE_COMMAND_MESSAGES).sort()).toEqual([
      'ar',
      'en',
      'ru',
      'zh-CN',
      'zh-TW',
    ]);
    for (const value of Object.values(liveCommandStub.LIVE_COMMAND_MESSAGES)) {
      expect(value).toEqual({});
    }
    expect(TRANSCRIPT_STUBS.get(MODULE_PATH)).toBe(STUB_PATH);
  });

  it('formats the folded-command count in every locale with a real count', () => {
    const expected = {
      en: { 1: '+1 more', 3: '+3 more' },
      'zh-CN': { 1: '还有 1 条', 3: '还有 3 条' },
      'zh-TW': { 1: '還有 1 條', 3: '還有 3 條' },
      ru: { 1: 'Ещё 1', 3: 'Ещё 3' },
      ar: { 1: '+1 أخرى', 3: '+3 أخرى' },
    } as const;
    for (const [language, counts] of Object.entries(expected)) {
      for (const [count, text] of Object.entries(counts)) {
        expect(
          getTranslator(language as 'en')('runningCommands.live.more', {
            count: Number(count),
          }),
        ).toBe(text);
      }
    }
    expect(getTranslator('en')('runningCommands.live.more', {})).toBe(
      '+0 more',
    );
  });

  it('translates every key away from English', () => {
    const vars = { time: '1:47' };
    for (const key of Object.keys(liveCommandReal.LIVE_COMMAND_MESSAGES.en)) {
      const en = getTranslator('en')(key, vars);
      expect(en).not.toBe(key);
      expect(en).not.toContain('undefined');
      for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar'] as const) {
        const translated = getTranslator(language)(key, vars);
        expect(translated).not.toBe(key);
        expect(translated).not.toBe(en);
        expect(translated).not.toContain('undefined');
      }
    }
  });
});
