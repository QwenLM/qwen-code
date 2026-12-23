// @vitest-environment jsdom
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
import * as watchFleetReal from './watch-fleet-messages';
import * as watchFleetStub from './watch-fleet-messages.transcript-stub';

const CONFIG_PATH = resolve(import.meta.dirname, '../../../vite.lib.config.ts');
const MODULE = './client/components/autofixPr/watch-fleet-messages.ts';
const STUB =
  './client/components/autofixPr/watch-fleet-messages.transcript-stub.ts';

function transcriptStubPairs(): string[][] {
  const source = readFileSync(CONFIG_PATH, 'utf8').replace(/^\s*\/\/.*$/gm, '');
  const start = source.indexOf('const TRANSCRIPT_STUBS = new Map(');
  if (start < 0) throw new Error('TRANSCRIPT_STUBS map not found');
  const end = source.indexOf('\n);', start);
  if (end < 0) throw new Error('TRANSCRIPT_STUBS map is not closed');
  const body = source.slice(start, end);
  const pairs: string[][] = [];
  for (const match of body.matchAll(/\[\s*'([^']+)',\s*'([^']+)',\s*\]/g)) {
    pairs.push([match[1]!, match[2]!]);
  }
  return pairs;
}

describe('watch-fleet i18n catalog parity & transcript stub', () => {
  it('defines the exact same keys across all five locale packs directly', () => {
    const enKeys = Object.keys(watchFleetReal.WATCH_FLEET_MESSAGES_EN).sort();
    expect(enKeys.length).toBeGreaterThan(0);
    for (const [name, pack] of [
      ['ZH', watchFleetReal.WATCH_FLEET_MESSAGES_ZH],
      ['ZH_TW', watchFleetReal.WATCH_FLEET_MESSAGES_ZH_TW],
      ['RU', watchFleetReal.WATCH_FLEET_MESSAGES_RU],
      ['AR', watchFleetReal.WATCH_FLEET_MESSAGES_AR],
      ['JA', watchFleetReal.WATCH_FLEET_MESSAGES_JA],
    ] as const) {
      expect(`${name}:${Object.keys(pack).sort().join(',')}`).toBe(
        `${name}:${enKeys.join(',')}`,
      );
    }
  });

  it('keeps one empty transcript stub per real catalog export and wires TRANSCRIPT_STUBS', () => {
    expect(Object.keys(watchFleetStub).sort()).toEqual(
      Object.keys(watchFleetReal).sort(),
    );
    for (const value of Object.values(watchFleetStub)) {
      expect(value).toEqual({});
    }
    const pairs = transcriptStubPairs();
    expect(pairs.filter(([from]) => from === MODULE)).toEqual([[MODULE, STUB]]);
  });

  it('translates every key away from English and keeps zh-TW free of Simplified-only glyphs', () => {
    const vars = {
      count: 3,
      running: 2,
      max: 4,
      queued: 5,
      completed: 1,
      required: 2,
      total: 4,
      position: 2,
      started: 3,
      merged: 2,
      autoMerged: 1,
      failed: 1,
      files: 3,
      prs: 2,
      pr: 42,
      number: 42,
      error: 'timeout',
      current: 1,
      verdict: 'clean',
    };
    for (const key of Object.keys(watchFleetReal.WATCH_FLEET_MESSAGES_EN)) {
      const en = getTranslator('en')(key, vars);
      expect(en).not.toBe(key);
      for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const) {
        const translated = getTranslator(language)(key, vars);
        expect(translated).not.toBe(key);
        expect(translated).not.toBe(en);
        if (language === 'zh-TW') {
          expect(`${key}: ${translated}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
  });

  it.each(['en', 'zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const)(
    'renders PR selection labels and counts in %s',
    (language) => {
      const t = getTranslator(language);
      for (const key of ['actionsLabel', 'clear']) {
        const label = `watchFleet.selection.${key}`;
        expect(t(label)).not.toBe(label);
      }
      expect(t('watchFleet.selection.selectPr', { pr: 42 })).toContain('#42');
      expect(
        t('watchFleet.selection.selectPr', {
          pr: 42,
          repo: 'github.com/acme/widgets',
        }),
      ).toContain('github.com/acme/widgets');
      expect(
        t('watchFleet.selection.selectedCount', { selected: 2, total: 7 }),
      ).toContain('2/7');
      for (const key of ['selectAll', 'startSelected', 'retryFailed']) {
        expect(t(`watchFleet.selection.${key}`, { count: 3 })).toContain('3');
      }
    },
  );

  it('uses CLDR Arabic and Russian plural forms for batch started notice', () => {
    const ar = getTranslator('ar');
    expect(ar('watchFleet.notice.batchStarted', { started: 1 })).toContain(
      'واحد',
    );
    expect(ar('watchFleet.notice.batchStarted', { started: 2 })).toContain(
      'طلبي',
    );
    expect(ar('watchFleet.notice.batchStarted', { started: 4 })).toContain(
      '4 طلبات',
    );
    expect(ar('watchFleet.notice.batchStarted', { started: 12 })).toContain(
      '12 طلب',
    );

    const ru = getTranslator('ru');
    expect(ru('watchFleet.notice.batchStarted', { started: 1 })).toContain(
      '1 открытым PR',
    );
    expect(ru('watchFleet.notice.batchStarted', { started: 3 })).toContain(
      '3 открытыми PR',
    );
  });

  it('keeps Arabic plural grammar consistent between batchStarted and batchStartedWithQueue', () => {
    const ar = getTranslator('ar');
    const withoutQueue = (started: number) =>
      ar('watchFleet.notice.batchStarted', { started });
    const withQueue = (started: number) =>
      ar('watchFleet.notice.batchStartedWithQueue', { started, queued: 2 });
    expect(withQueue(1)).toContain('طلب PR مفتوح واحد');
    expect(withoutQueue(1)).toContain('طلب PR مفتوح واحد');
    expect(withQueue(2)).toContain('طلبي PR مفتوحين');
    expect(withoutQueue(2)).toContain('طلبي PR مفتوحين');
    expect(withQueue(3)).toContain('3 طلبات PR مفتوحة');
    expect(withoutQueue(3)).toContain('3 طلبات PR مفتوحة');
    expect(withQueue(12)).toContain('12 طلب PR مفتوح');
    expect(withoutQueue(12)).toContain('12 طلب PR مفتوح');
  });
});
