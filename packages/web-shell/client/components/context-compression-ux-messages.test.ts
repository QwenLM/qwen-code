// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { getTranslator } from '../i18n';
import type { ContextCompressionDisabledReason } from '../hooks/useContextUsageControls';
import * as messages from './context-compression-ux-messages';
import {
  CONTEXT_COMPRESSION_UX_MESSAGES_AR,
  CONTEXT_COMPRESSION_UX_MESSAGES_EN,
  CONTEXT_COMPRESSION_UX_MESSAGES_JA,
  CONTEXT_COMPRESSION_UX_MESSAGES_RU,
  CONTEXT_COMPRESSION_UX_MESSAGES_ZH,
  CONTEXT_COMPRESSION_UX_MESSAGES_ZH_TW,
  contextCompressionDisabledReasonMessageKey,
} from './context-compression-ux-messages';
import * as transcriptStub from './context-compression-ux-messages.transcript-stub';

const CONFIG_PATH = resolve(import.meta.dirname, '../../vite.lib.config.ts');
const MODULE = './client/components/context-compression-ux-messages.ts';
const STUB =
  './client/components/context-compression-ux-messages.transcript-stub.ts';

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

describe('context compression UX messages', () => {
  it('reach the app dictionary in all five languages', () => {
    expect(getTranslator('en')('contextCompressionUx.compressing')).toBe(
      'Compressing context…',
    );
    expect(getTranslator('zh-CN')('contextCompressionUx.compressing')).toBe(
      '正在压缩上下文…',
    );
    expect(getTranslator('zh-TW')('contextCompressionUx.compressing')).toBe(
      '正在壓縮上下文…',
    );
    expect(getTranslator('ru')('contextCompressionUx.compressing')).toBe(
      'Сжатие контекста…',
    );
    expect(getTranslator('ar')('contextCompressionUx.compressing')).toBe(
      'جارٍ ضغط السياق…',
    );
    expect(getTranslator('ja')('contextCompressionUx.compressing')).toBe(
      'コンテキストを圧縮中…',
    );
    expect(
      getTranslator('en')('contextCompressionUx.elapsedSeconds', {
        seconds: 5,
      }),
    ).toBe('5s');
    expect(
      getTranslator('ru')('contextCompressionUx.elapsedSeconds', {
        seconds: 5,
      }),
    ).toBe('5 с');
    expect(
      getTranslator('ar')('contextCompressionUx.elapsedSeconds', {
        seconds: 5,
      }),
    ).toBe('5 ث');
  });

  it('defines the exact same keys across all five catalogs and every disabled reason', () => {
    const reasons: ContextCompressionDisabledReason[] = [
      'disconnected',
      'loading',
      'catching_up',
      'busy',
      'write_blocked',
      'commands_loading',
      'goal_loading',
      'goal_blocked',
      'unsupported',
    ];
    const enKeys = Object.keys(CONTEXT_COMPRESSION_UX_MESSAGES_EN).sort();
    expect(enKeys.length).toBeGreaterThan(0);
    expect(enKeys.every((key) => key.startsWith('contextCompressionUx.'))).toBe(
      true,
    );
    for (const [name, catalog] of [
      ['ZH', CONTEXT_COMPRESSION_UX_MESSAGES_ZH],
      ['ZH_TW', CONTEXT_COMPRESSION_UX_MESSAGES_ZH_TW],
      ['RU', CONTEXT_COMPRESSION_UX_MESSAGES_RU],
      ['AR', CONTEXT_COMPRESSION_UX_MESSAGES_AR],
      ['JA', CONTEXT_COMPRESSION_UX_MESSAGES_JA],
    ] as const) {
      expect(`${name}:${Object.keys(catalog).sort().join(',')}`).toBe(
        `${name}:${enKeys.join(',')}`,
      );
    }
    for (const reason of reasons) {
      const key = contextCompressionDisabledReasonMessageKey(reason);
      expect(enKeys).toContain(key);
    }
  });

  it('resolves every key across all five locales, preserving interpolated values', () => {
    const varsA = {
      seconds: 5,
      from: '84.2%',
      to: '21.5%',
      tokens: '62.7k',
      message: 'timeout',
    };
    const varsB = {
      seconds: 42,
      from: '100.0%',
      to: '0.0%',
      tokens: '1.0M',
      message: 'network down',
    };
    const paramNames = ['seconds', 'from', 'to', 'tokens', 'message'] as const;
    let interpolatedKeyCount = 0;
    for (const key of Object.keys(CONTEXT_COMPRESSION_UX_MESSAGES_EN)) {
      const enA = getTranslator('en')(key, varsA);
      const enB = getTranslator('en')(key, varsB);
      expect(enA, `en:${key}`).not.toBe(key);
      expect(enA, `en:${key}`).not.toContain('{{');
      const activeParams = paramNames.filter(
        (param) =>
          enA.includes(String(varsA[param])) &&
          enB.includes(String(varsB[param])) &&
          enA !== enB,
      );
      if (activeParams.length > 0) interpolatedKeyCount += 1;
      for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const) {
        const translatedA = getTranslator(language)(key, varsA);
        const translatedB = getTranslator(language)(key, varsB);
        expect(translatedA, `${language}:${key}`).not.toBe(key);
        expect(translatedA, `${language}:${key}`).not.toContain('{{');
        if (key !== 'contextCompressionUx.elapsedSeconds') {
          expect(translatedA, `${language}:${key}`).not.toBe(enA);
        }
        for (const param of activeParams) {
          expect(translatedA, `${language}:${key}:${param}`).toContain(
            String(varsA[param]),
          );
          expect(translatedB, `${language}:${key}:${param}`).toContain(
            String(varsB[param]),
          );
        }
      }
    }
    expect(interpolatedKeyCount).toBeGreaterThan(3);
  });

  it('keeps the transcript stub same-shape, empty, helper-capable, and registered', () => {
    expect(Object.keys(transcriptStub).sort()).toEqual(
      Object.keys(messages).sort(),
    );
    const stubRecord = transcriptStub as unknown as Record<string, unknown>;
    for (const exportName of Object.keys(messages)) {
      if (exportName.startsWith('CONTEXT_COMPRESSION_UX_MESSAGES_')) {
        expect(stubRecord[exportName]).toEqual({});
      }
    }
    expect(
      transcriptStub.contextCompressionDisabledReasonMessageKey('busy'),
    ).toBe('contextCompressionUx.disabled.busy');
    expect(Object.keys(transcriptStub)).toContain(
      'contextCompressionDisabledReasonMessageKey',
    );
    const pairs = transcriptStubPairs();
    expect(pairs.filter(([from]) => from === MODULE)).toEqual([[MODULE, STUB]]);
  });
});
