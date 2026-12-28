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
import * as monitorReal from './monitor-messages';
import * as monitorStub from './monitor-messages.transcript-stub';

const CONFIG_PATH = resolve(import.meta.dirname, '../../../vite.lib.config.ts');
const MODULE = './client/components/monitor/monitor-messages.ts';
const STUB = './client/components/monitor/monitor-messages.transcript-stub.ts';

function transcriptStubPairs(): string[][] {
  const source = readFileSync(CONFIG_PATH, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');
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

describe('monitor and sub-session fleet i18n catalog parity', () => {
  it('defines every key directly in all five locale packs', () => {
    const enKeys = Object.keys(monitorReal.MONITOR_MESSAGES_EN).sort();
    expect(enKeys.length).toBeGreaterThan(20);
    for (const [name, pack] of [
      ['ZH', monitorReal.MONITOR_MESSAGES_ZH],
      ['ZH_TW', monitorReal.MONITOR_MESSAGES_ZH_TW],
      ['RU', monitorReal.MONITOR_MESSAGES_RU],
      ['AR', monitorReal.MONITOR_MESSAGES_AR],
      ['JA', monitorReal.MONITOR_MESSAGES_JA],
    ] as const) {
      expect(`${name}:${Object.keys(pack).sort().join(',')}`).toBe(
        `${name}:${enKeys.join(',')}`,
      );
    }
  });

  it('keeps one empty transcript stub per real catalog export and registers the pair', () => {
    expect(Object.keys(monitorStub).sort()).toEqual(
      Object.keys(monitorReal).sort(),
    );
    for (const value of Object.values(monitorStub)) {
      expect(value).toEqual({});
    }
    const pairs = transcriptStubPairs();
    expect(pairs.filter(([from]) => from === MODULE)).toEqual([[MODULE, STUB]]);
  });

  it('interpolates Japanese monitor and fleet counts from the English keys callers pass', () => {
    const t = getTranslator('ja');
    expect(
      t('monitor.lineage.clusterSummary', {
        active: 3,
        attention: 2,
        total: 5,
      }),
    ).toBe('3 アクティブ · 2 注意 · 5 合計');
    expect(t('subSessionFleet.summary', { completed: 2, total: 5 })).toBe(
      '2/5 完了',
    );
    expect(
      t('subSessionFleet.progressLabel', {
        completed: 2,
        running: 1,
        waiting: 1,
        failed: 1,
        total: 5,
      }),
    ).toBe(
      'サブセッション群の進捗: 2 件完了、 1 件実行中、1 待機中, 1 件失敗 / 全 5',
    );
    expect(t('subSessionFleet.chip.title', { completed: 2, total: 5 })).toBe(
      'サブセッション群 (2/5)',
    );
    expect(
      t('subSessionFleet.chip.running', {
        completed: 2,
        running: 3,
        total: 5,
      }),
    ).toBe('3 サブセッション (2/5)');
  });

  it('singularizes English counts of one for errors and review threads', () => {
    const t = getTranslator('en');
    expect(t('monitor.summary.error', { count: 1 })).toBe('1 error');
    expect(t('monitor.summary.error', { count: 2 })).toBe('2 errors');
    expect(t('monitor.card.prThreads', { count: 1 })).toBe('1 thread');
    expect(t('monitor.card.prThreads', { count: 3 })).toBe('3 threads');
    expect(t('monitor.card.stopAction', { name: 'Slice A' })).toBe(
      'Stop Slice A',
    );
  });

  it('translates every key away from English and keeps zh-TW free of simplified-only glyphs', () => {
    const vars = {
      count: 4,
      max: 6,
      name: 'Slice 4',
      id: 'abcd1234',
      active: 3,
      attention: 2,
      total: 5,
      completed: 2,
      running: 1,
      waiting: 1,
      failed: 1,
    };
    for (const key of Object.keys(monitorReal.MONITOR_MESSAGES_EN)) {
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
});
