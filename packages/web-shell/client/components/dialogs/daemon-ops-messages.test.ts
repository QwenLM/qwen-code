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
import * as daemonOpsReal from './daemon-ops-messages';
import * as daemonOpsStub from './daemon-ops-messages.transcript-stub';

const CONFIG_PATH = resolve(import.meta.dirname, '../../../vite.lib.config.ts');
const MODULE = './client/components/dialogs/daemon-ops-messages.ts';
const STUB =
  './client/components/dialogs/daemon-ops-messages.transcript-stub.ts';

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

describe('daemon-ops i18n catalog parity & transcript stub', () => {
  it('defines the exact same keys across all five locale packs directly', () => {
    const enKeys = Object.keys(daemonOpsReal.DAEMON_OPS_MESSAGES_EN).sort();
    expect(enKeys.length).toBeGreaterThan(0);
    for (const [name, pack] of [
      ['ZH', daemonOpsReal.DAEMON_OPS_MESSAGES_ZH],
      ['ZH_TW', daemonOpsReal.DAEMON_OPS_MESSAGES_ZH_TW],
      ['RU', daemonOpsReal.DAEMON_OPS_MESSAGES_RU],
      ['AR', daemonOpsReal.DAEMON_OPS_MESSAGES_AR],
      ['JA', daemonOpsReal.DAEMON_OPS_MESSAGES_JA],
    ] as const) {
      expect(`${name}:${Object.keys(pack).sort().join(',')}`).toBe(
        `${name}:${enKeys.join(',')}`,
      );
    }
  });

  it('keeps one empty transcript stub per real catalog export and wires TRANSCRIPT_STUBS', () => {
    expect(Object.keys(daemonOpsStub).sort()).toEqual(
      Object.keys(daemonOpsReal).sort(),
    );
    for (const value of Object.values(daemonOpsStub)) {
      expect(value).toEqual({});
    }
    const pairs = transcriptStubPairs();
    expect(pairs.filter(([from]) => from === MODULE)).toEqual([[MODULE, STUB]]);
  });

  it('translates every key away from English and keeps zh-TW free of Simplified-only glyphs', () => {
    const vars = {
      count: 3,
      selected: 2,
      safe: 5,
      completed: 1,
      total: 4,
      name: 'swift-fox',
      error: 'timeout',
      channels: 'github',
      ok: 1,
      failed: 'dingtalk',
    };
    for (const key of Object.keys(daemonOpsReal.DAEMON_OPS_MESSAGES_EN)) {
      const en = getTranslator('en')(key, vars);
      expect(en).not.toBe(key);
      for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const) {
        const translated = getTranslator(language)(key, vars);
        expect(translated).not.toBe(key);
        expect(`${language}:${key}`).not.toBe(`${language}:${translated}`);
        expect(translated).not.toBe(en);
        if (language === 'zh-TW') {
          expect(`${key}: ${translated}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
  });

  it('uses CLDR Arabic and Russian plural forms for protected worktree summary', () => {
    const ar = getTranslator('ar');
    expect(ar('worktreeOps.wizard.protectedSummary', { count: 1 })).toContain(
      'واحدة',
    );
    expect(ar('worktreeOps.wizard.protectedSummary', { count: 2 })).toContain(
      'شجرتي',
    );
    expect(ar('worktreeOps.wizard.protectedSummary', { count: 3 })).toContain(
      '3 أشجار',
    );
    expect(ar('worktreeOps.wizard.protectedSummary', { count: 15 })).toContain(
      '15 شجرة',
    );

    const ru = getTranslator('ru');
    expect(ru('worktreeOps.wizard.protectedSummary', { count: 1 })).toContain(
      '1 защищённое дерево',
    );
    expect(ru('worktreeOps.wizard.protectedSummary', { count: 2 })).toContain(
      '2 защищённых дерева',
    );
    expect(ru('worktreeOps.wizard.protectedSummary', { count: 5 })).toContain(
      '5 защищённых деревьев',
    );
    expect(ru('worktreeOps.wizard.protectedSummary', { count: 11 })).toContain(
      '11 защищённых деревьев',
    );
  });
});
