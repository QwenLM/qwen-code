// @vitest-environment node
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { resolve } from 'node:path';
import { normalizePath } from 'vite';
import { describe, expect, it } from 'vitest';
import { TRANSCRIPT_STUBS } from '../../vite.lib.config';
import { getTranslator } from '../i18n';
import * as realMessages from './reply-quote-messages';
import * as stubMessages from './reply-quote-messages.transcript-stub';

const MODULE_PATH = normalizePath(
  resolve(import.meta.dirname, './reply-quote-messages.ts'),
);
const STUB_PATH = normalizePath(
  resolve(import.meta.dirname, './reply-quote-messages.transcript-stub.ts'),
);

describe('reply-quote i18n catalog parity & transcript stub', () => {
  it('defines the exact same keys across all six locale packs', () => {
    const enKeys = Object.keys(realMessages.REPLY_QUOTE_MESSAGES_EN).sort();
    expect(enKeys).toEqual([
      'replyQuote.action',
      'replyQuote.jumpToSource',
      'replyQuote.limitReached',
      'replyQuote.promptTooLong',
      'replyQuote.remove',
      'replyQuote.sourceUnavailable',
    ]);
    for (const [name, pack] of [
      ['zh-CN', realMessages.REPLY_QUOTE_MESSAGES_ZH],
      ['zh-TW', realMessages.REPLY_QUOTE_MESSAGES_ZH_TW],
      ['ru', realMessages.REPLY_QUOTE_MESSAGES_RU],
      ['ar', realMessages.REPLY_QUOTE_MESSAGES_AR],
      ['ja', realMessages.REPLY_QUOTE_MESSAGES_JA],
    ] as const) {
      expect(`${name}:${Object.keys(pack).sort().join(',')}`).toBe(
        `${name}:${enKeys.join(',')}`,
      );
    }
  });

  it('keeps one empty transcript stub per export and wires TRANSCRIPT_STUBS', () => {
    expect(Object.keys(stubMessages).sort()).toEqual(
      Object.keys(realMessages).sort(),
    );
    for (const value of Object.values(stubMessages)) {
      expect(value).toEqual({});
    }
    expect(TRANSCRIPT_STUBS.get(MODULE_PATH)).toBe(STUB_PATH);
  });

  it('resolves interactive strings through getTranslator for en, zh-CN, and ja', () => {
    const en = getTranslator('en');
    const zh = getTranslator('zh-CN');
    const ja = getTranslator('ja');
    expect(en('replyQuote.action')).toBe('Quote');
    expect(zh('replyQuote.action')).toBe('引用');
    expect(ja('replyQuote.action')).toBe('引用');
    expect(
      en('replyQuote.promptTooLong', { current: 70000, max: 60000 }),
    ).toContain('70000/60000');
    expect(zh('replyQuote.jumpToSource', { preview: '示例' })).toContain(
      '示例',
    );
    expect(ja('replyQuote.jumpToSource', { preview: '例' })).toContain('例');
  });
});
