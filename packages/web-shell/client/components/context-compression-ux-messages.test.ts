// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { getTranslator } from '../i18n';
import type { ContextCompressionDisabledReason } from '../hooks/useContextUsageControls';
import {
  CONTEXT_COMPRESSION_UX_MESSAGES_AR,
  CONTEXT_COMPRESSION_UX_MESSAGES_EN,
  CONTEXT_COMPRESSION_UX_MESSAGES_RU,
  CONTEXT_COMPRESSION_UX_MESSAGES_ZH,
  CONTEXT_COMPRESSION_UX_MESSAGES_ZH_TW,
  contextCompressionDisabledReasonMessageKey,
} from './context-compression-ux-messages';
import * as transcriptStub from './context-compression-ux-messages.transcript-stub';

describe('context compression UX messages', () => {
  it('reach the app dictionary in all five languages', () => {
    expect(
      getTranslator('en')('contextCompressionUx.compressingElapsed', {
        seconds: 5,
      }),
    ).toBe('Compressing context… 5s');
    expect(
      getTranslator('zh-CN')('contextCompressionUx.compressingElapsed', {
        seconds: 5,
      }),
    ).toBe('正在压缩上下文… 5s');
    expect(
      getTranslator('zh-TW')('contextCompressionUx.compressingElapsed', {
        seconds: 5,
      }),
    ).toBe('正在壓縮上下文… 5s');
    expect(
      getTranslator('ru')('contextCompressionUx.compressingElapsed', {
        seconds: 5,
      }),
    ).toBe('Сжатие контекста… 5 с');
    expect(
      getTranslator('ar')('contextCompressionUx.compressingElapsed', {
        seconds: 5,
      }),
    ).toBe('جارٍ ضغط السياق… 5 ث');
  });

  it('translate every disabled reason one for one across all five catalogs', () => {
    const reasons: ContextCompressionDisabledReason[] = [
      'disconnected',
      'loading',
      'catching_up',
      'busy',
      'write_blocked',
      'goal_blocked',
      'unsupported',
    ];
    const enKeys = Object.keys(CONTEXT_COMPRESSION_UX_MESSAGES_EN);
    expect(enKeys.length).toBeGreaterThan(0);
    expect(enKeys.every((key) => key.startsWith('contextCompressionUx.'))).toBe(
      true,
    );
    for (const catalog of [
      CONTEXT_COMPRESSION_UX_MESSAGES_ZH,
      CONTEXT_COMPRESSION_UX_MESSAGES_ZH_TW,
      CONTEXT_COMPRESSION_UX_MESSAGES_RU,
      CONTEXT_COMPRESSION_UX_MESSAGES_AR,
    ]) {
      expect(Object.keys(catalog).sort()).toEqual([...enKeys].sort());
    }
    for (const reason of reasons) {
      const key = contextCompressionDisabledReasonMessageKey(reason);
      expect(enKeys).toContain(key);
      for (const language of ['en', 'zh-CN', 'zh-TW', 'ru', 'ar'] as const) {
        const translated = getTranslator(language)(key);
        expect(translated).not.toBe(key);
        expect(translated.length).toBeGreaterThan(0);
        expect(translated).not.toContain('{{');
      }
    }
  });

  it('fills every parameterized template with values', () => {
    for (const language of ['en', 'zh-CN', 'zh-TW', 'ru', 'ar'] as const) {
      const t = getTranslator(language);
      expect(
        t('contextCompressionUx.completedComparison', {
          from: '84.2%',
          to: '21.5%',
          tokens: '62.7k',
        }),
      ).toContain('84.2%');
      expect(
        t('contextCompressionUx.completedComparison', {
          from: '84.2%',
          to: '21.5%',
          tokens: '62.7k',
        }),
      ).toContain('62.7k');
      expect(
        t('contextCompressionUx.completedComparison', {
          from: '84.2%',
          to: '21.5%',
          tokens: '62.7k',
        }),
      ).not.toContain('{{');
      expect(
        t('contextCompressionUx.failedWithMessage', { message: 'boom' }),
      ).toContain('boom');
      expect(
        t('contextCompressionUx.failedWithMessage', { message: 'boom' }),
      ).not.toContain('{{');
    }
  });

  it('is replaced by an empty same-shape stub in the transcript build', () => {
    expect(Object.keys(transcriptStub).sort()).toEqual([
      'CONTEXT_COMPRESSION_UX_MESSAGES_AR',
      'CONTEXT_COMPRESSION_UX_MESSAGES_EN',
      'CONTEXT_COMPRESSION_UX_MESSAGES_RU',
      'CONTEXT_COMPRESSION_UX_MESSAGES_ZH',
      'CONTEXT_COMPRESSION_UX_MESSAGES_ZH_TW',
    ]);
    expect(transcriptStub.CONTEXT_COMPRESSION_UX_MESSAGES_EN).toEqual({});
    expect(transcriptStub.CONTEXT_COMPRESSION_UX_MESSAGES_ZH).toEqual({});
    expect(transcriptStub.CONTEXT_COMPRESSION_UX_MESSAGES_ZH_TW).toEqual({});
    expect(transcriptStub.CONTEXT_COMPRESSION_UX_MESSAGES_RU).toEqual({});
    expect(transcriptStub.CONTEXT_COMPRESSION_UX_MESSAGES_AR).toEqual({});
  });
});
