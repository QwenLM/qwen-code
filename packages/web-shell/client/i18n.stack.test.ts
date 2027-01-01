/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getTranslator } from './i18n';
import { SIMPLIFIED_ONLY_GLYPHS } from './test/zh-tw-glyphs';
import * as sessionStackStub from './components/sidebar/session-stack-lifecycle-messages.transcript-stub';
import { SESSION_STACK_MESSAGES_EN } from './components/sidebar/session-stack-lifecycle-messages';

describe('session stack sync catalog parity', () => {
  it('carries every stack sync key in all six shipped catalogs, preserves interpolation, and keeps the transcript stub empty', () => {
    const keys = Object.keys(SESSION_STACK_MESSAGES_EN);
    expect(keys.length).toBeGreaterThan(0);
    expect(sessionStackStub.SESSION_STACK_MESSAGES_EN).toEqual({});
    expect(sessionStackStub.SESSION_STACK_MESSAGES_ZH).toEqual({});
    expect(sessionStackStub.SESSION_STACK_MESSAGES_ZH_TW).toEqual({});
    expect(sessionStackStub.SESSION_STACK_MESSAGES_RU).toEqual({});
    expect(sessionStackStub.SESSION_STACK_MESSAGES_AR).toEqual({});
    expect(sessionStackStub.SESSION_STACK_MESSAGES_JA).toEqual({});
    const varsA = {
      name: 'Downstream slice',
      number: 42,
      sha: 'abc1234',
      error: 'boom',
      branch: 'release/1',
      position: 28,
      count: 95,
    };
    const varsB = {
      name: 'Other slice',
      number: 43,
      sha: 'def5678',
      error: 'locked',
      branch: 'release/2',
      position: 39,
      count: 86,
    };
    for (const key of keys) {
      const enA = getTranslator('en')(key, varsA);
      expect(enA).not.toBe(key);
      for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const) {
        const a = getTranslator(language)(key, varsA);
        const b = getTranslator(language)(key, varsB);
        expect(a).not.toBe(key);
        expect(a).not.toBe(enA);
        for (const param of [
          'name',
          'number',
          'sha',
          'error',
          'branch',
          'position',
          'count',
        ] as const) {
          if (!enA.includes(String(varsA[param]))) continue;
          expect(a).toContain(String(varsA[param]));
          expect(b).toContain(String(varsB[param]));
        }
        if (language === 'zh-TW') {
          expect(`${key}: ${a}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
  });
  it('keeps neutral stale and dependency-only summary copy', () => {
    expect(
      getTranslator('en')('sidebar.stackSync.summaryStale', { sha: 'abc' }),
    ).toBe(
      'Upstream head abc differs from the recorded creation base; verify ancestry before rebasing.',
    );
    expect(
      getTranslator('en')('sidebar.stackSync.summaryStale', { sha: 'abc' }),
    ).not.toContain('ahead of');
    expect(
      getTranslator('en')('sidebar.stackSync.summaryDependencyBlocked'),
    ).toBe('The upstream session is blocked. Resolve it before continuing.');
    expect(
      getTranslator('zh-CN')('sidebar.stackSync.summaryDependencyBlocked'),
    ).toContain('上游会话处于阻塞状态');
    expect(
      getTranslator('zh-CN')('sidebar.stackSync.summaryDependencyBlocked'),
    ).not.toContain('同步下游');
    expect(
      getTranslator('zh-CN')('sidebar.stackSync.summaryStale', { sha: 'abc' }),
    ).not.toContain('领先');
    expect(
      getTranslator('zh-TW')('sidebar.stackSync.summaryDependencyBlocked'),
    ).not.toContain('同步下游');
    expect(
      getTranslator('zh-TW')('sidebar.stackSync.summaryStale', { sha: 'abc' }),
    ).not.toContain('領先');
    expect(
      getTranslator('ja')('sidebar.stackSync.summaryStale', { sha: 'abc' }),
    ).not.toContain('進んでいます');
    expect(
      getTranslator('ja')('sidebar.stackSync.summaryDependencyBlocked'),
    ).not.toContain('ダウンストリームを同期');
    expect(
      getTranslator('ru')('sidebar.stackSync.summaryStale', { sha: 'abc' }),
    ).not.toContain('опережает');
    expect(
      getTranslator('ru')('sidebar.stackSync.summaryDependencyBlocked'),
    ).not.toContain('синхронизации нижнего');
    expect(
      getTranslator('ar')('sidebar.stackSync.summaryStale', { sha: 'abc' }),
    ).not.toContain('متقدم');
    expect(
      getTranslator('ar')('sidebar.stackSync.summaryDependencyBlocked'),
    ).not.toContain('مزامنة المصب');
    expect(
      getTranslator('en')('sidebar.stackSync.summaryDependencyBlocked'),
    ).not.toContain('syncing the downstream');
  });
});

describe('stacked session catalog parity', () => {
  it('ships the stack position and header upstream labels in every language', () => {
    const entries: Array<
      [string, Record<string, string | number> | undefined]
    > = [
      // Digits that are not substrings of the surrounding copy, so a template
      // that dropped its interpolation could not pass.
      ['sidebar.sessionStackPosition', { position: 2, count: 7 }],
      ['sidebar.sessionStackCurrent', undefined],
      ['chatHeader.openStackUpstream', { name: '#101' }],
      ['chatHeader.chooseStackUpstream', undefined],
    ];
    for (const [key, vars] of entries) {
      const en = getTranslator('en')(key, vars);
      expect(en).not.toBe(key);
      if (vars?.position !== undefined) {
        expect(en).toContain(`${vars.position}/${vars.count}`);
      }
      if (vars?.name !== undefined) expect(en).toContain(String(vars.name));
      for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const) {
        const translated = getTranslator(language)(key, vars);
        expect(translated).not.toBe(key);
        expect(translated).not.toBe(en);
        if (vars?.position !== undefined) {
          expect(translated).toContain(`${vars.position}/${vars.count}`);
        }
        if (vars?.name !== undefined) {
          expect(translated).toContain(String(vars.name));
        }
        if (language === 'zh-TW') {
          expect(`${key}: ${translated}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
  });
});
