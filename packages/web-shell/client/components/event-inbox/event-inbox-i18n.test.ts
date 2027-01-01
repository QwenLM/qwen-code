/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { getTranslator } from '../../i18n';
import { SIMPLIFIED_ONLY_GLYPHS } from '../../test/zh-tw-glyphs';
import * as inboxMessages from './event-inbox-messages';
import * as inboxStub from './event-inbox-messages.transcript-stub';

const INBOX_KEYS = Object.keys(inboxMessages.EVENT_INBOX_MESSAGES_EN).sort();

describe('event-inbox-messages catalog & transcript stub parity', () => {
  it('defines matching key sets across EN, ZH, ZH_TW, RU, and AR', () => {
    expect(INBOX_KEYS.length).toBeGreaterThan(30);
    for (const [, catalog] of [
      ['ZH', inboxMessages.EVENT_INBOX_MESSAGES_ZH],
      ['ZH_TW', inboxMessages.EVENT_INBOX_MESSAGES_ZH_TW],
      ['RU', inboxMessages.EVENT_INBOX_MESSAGES_RU],
      ['AR', inboxMessages.EVENT_INBOX_MESSAGES_AR],
      ['JA', inboxMessages.EVENT_INBOX_MESSAGES_JA],
    ] as const) {
      expect(Object.keys(catalog).sort()).toEqual(INBOX_KEYS);
    }
  });

  it('keeps the transcript stub empty and registered in vite.lib.config.ts', () => {
    expect(inboxStub.EVENT_INBOX_MESSAGES_EN).toEqual({});
    expect(inboxStub.EVENT_INBOX_MESSAGES_ZH).toEqual({});
    expect(inboxStub.EVENT_INBOX_MESSAGES_ZH_TW).toEqual({});
    expect(inboxStub.EVENT_INBOX_MESSAGES_RU).toEqual({});
    expect(inboxStub.EVENT_INBOX_MESSAGES_AR).toEqual({});
    expect(inboxStub.EVENT_INBOX_MESSAGES_JA).toEqual({});

    const viteLibConfig = readFileSync(
      resolve(__dirname, '../../../vite.lib.config.ts'),
      'utf8',
    );
    expect(viteLibConfig).toContain(
      "'./client/components/event-inbox/event-inbox-messages.ts'",
    );
    expect(viteLibConfig).toContain(
      "'./client/components/event-inbox/event-inbox-messages.transcript-stub.ts'",
    );
  });

  it('resolves every key across all five locales, preserves placeholders, and avoids simplified glyphs in zh-TW', () => {
    const varsA = {
      count: 3,
      seconds: 12,
      minutes: 4,
      name: 'Alpha',
      pr: 20433,
      from: 'CI running',
      to: 'CI failing',
      current: 2,
      total: 9,
      error: '409',
      code: 'channel_restore_failed',
      index: 6,
      repo: 'github.com/owner/repo',
    };
    const varsB = {
      count: 8,
      seconds: 47,
      minutes: 11,
      name: 'Omega',
      pr: 20512,
      from: 'Branch behind',
      to: 'Ready to merge',
      current: 5,
      total: 14,
      error: '503',
      code: 'disk_low',
      index: 17,
      repo: 'github.com/example/project',
    };
    const paramNames = Object.keys(varsA) as Array<keyof typeof varsA>;

    let interpolatedKeyCount = 0;

    for (const key of INBOX_KEYS) {
      const enA = getTranslator('en')(key, varsA);
      const enB = getTranslator('en')(key, varsB);
      expect(enA).not.toBe(key);

      const activeParams = paramNames.filter(
        (param) =>
          enA.includes(String(varsA[param])) &&
          enB.includes(String(varsB[param])) &&
          enA !== enB,
      );
      if (activeParams.length > 0) {
        interpolatedKeyCount += 1;
      }

      for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const) {
        const translatedA = getTranslator(language)(key, varsA);
        const translatedB = getTranslator(language)(key, varsB);
        expect(translatedA, `${language}:${key}`).not.toBe(key);
        expect(translatedA, `${language}:${key}`).not.toBe(enA);
        for (const param of activeParams) {
          expect(translatedA, `${language}:${key}:${param}`).toContain(
            String(varsA[param]),
          );
          expect(translatedB, `${language}:${key}:${param}`).toContain(
            String(varsB[param]),
          );
        }
        if (language === 'zh-TW') {
          expect(`${key}: ${translatedA}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }

    expect(interpolatedKeyCount).toBeGreaterThan(10);
  });

  it('uses plural verb forms for Russian and Arabic attention labels', () => {
    expect(getTranslator('ru')('eventInbox.navAttention', { count: 1 })).toBe(
      'Входящие события · 1 требует внимания',
    );
    expect(getTranslator('ru')('eventInbox.navAttention', { count: 2 })).toBe(
      'Входящие события · 2 требуют внимания',
    );
    expect(getTranslator('ar')('eventInbox.navAttention', { count: 2 })).toBe(
      'صندوق الأحداث · 2 يتطلبان الانتباه',
    );
    expect(getTranslator('ar')('eventInbox.navAttention', { count: 3 })).toBe(
      'صندوق الأحداث · 3 تتطلب الانتباه',
    );
  });
});
