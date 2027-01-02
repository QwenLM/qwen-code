/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getTranslator, type Language } from '../i18n';
import { transcriptBlocksToLocalizedMessages } from './localizedMessages';
import { isRetryableTurnErrorKind } from './transcriptToMessages';
import { managedEventsToMessages } from '../components/managed/managed-session-messages';
import type { DaemonLoopStop } from '@qwen-code/web-shell/daemon-react-sdk';

const SUMMARY =
  'read_file ×759, grep_search ×217, 0 writes, repeated read: autofix-pr.ts ×161';

const ALL_LANGUAGES: readonly Language[] = [
  'en',
  'zh-CN',
  'zh-TW',
  'ja',
  'ru',
  'ar',
];

function localizedLoopMessage(loop: DaemonLoopStop, language: Language) {
  const messages = transcriptBlocksToLocalizedMessages(
    [
      {
        id: 'err-1',
        kind: 'error',
        source: 'turn_error',
        text: 'raw text',
        errorKind: 'loop_detected',
        loop,
      },
    ],
    getTranslator(language),
  );
  return messages[0];
}

describe('turn_tool_call_cap localization across all locales', () => {
  it.each(ALL_LANGUAGES)(
    'distinguishes default_cap from explicit_cap and includes toolCallSummary in %s',
    (language) => {
      const defaultMsg = localizedLoopMessage(
        {
          loopType: 'turn_tool_call_cap',
          loopReason: 'default_cap',
          toolCallCount: 1001,
          toolCallLimit: 1000,
          toolCallSummary: SUMMARY,
        },
        language,
      );
      expect(defaultMsg?.role).toBe('system');
      if (defaultMsg?.role === 'system') {
        expect(defaultMsg.content).toContain('1000');
        expect(defaultMsg.content).not.toContain('model.maxToolCallsPerTurn');
        expect(defaultMsg.content).toContain(SUMMARY);
        expect(defaultMsg.content.split('\n')).toHaveLength(2);
      }

      const explicitMsg = localizedLoopMessage(
        {
          loopType: 'turn_tool_call_cap',
          loopReason: 'explicit_cap',
          toolCallCount: 51,
          toolCallLimit: 50,
          toolCallSummary: SUMMARY,
        },
        language,
      );
      expect(explicitMsg?.role).toBe('system');
      if (explicitMsg?.role === 'system') {
        expect(explicitMsg.content).toContain('50');
        expect(explicitMsg.content).toContain('model.maxToolCallsPerTurn');
        expect(explicitMsg.content).toContain('settings.json');
        expect(explicitMsg.content).toContain(SUMMARY);
      }
    },
  );

  it('preserves loop metadata on DaemonSystemMessage.data while keeping loop_detected non-retryable', () => {
    expect(isRetryableTurnErrorKind('loop_detected')).toBe(false);

    const msg = localizedLoopMessage(
      {
        loopType: 'turn_tool_call_cap',
        loopReason: 'default_cap',
        toolCallCount: 1001,
        toolCallLimit: 1000,
        toolCallSummary: SUMMARY,
      },
      'zh-CN',
    );
    expect(msg?.role).toBe('system');
    if (msg?.role === 'system') {
      expect(msg.retryable).toBe(false);
      expect(msg.content).toContain('默认安全上限（1000 次）');
      expect(msg.content).toContain(`本轮工具调用：${SUMMARY}`);
      expect(msg.data).toEqual({
        errorKind: 'loop_detected',
        loop: {
          loopType: 'turn_tool_call_cap',
          loopReason: 'default_cap',
          toolCallCount: 1001,
          toolCallLimit: 1000,
          toolCallSummary: SUMMARY,
        },
      });
    }
  });

  it('preserves loop metadata on Managed failed events without enabling retry', () => {
    const messages = managedEventsToMessages([
      {
        sequence: 10,
        at: '2027-01-02T00:00:00.000Z',
        type: 'failed',
        turnId: 'turn-1',
        data: {
          code: 'loop_detected',
          message:
            'The turn reached the default per-turn safety limit (1000 tool calls).',
          loopType: 'turn_tool_call_cap',
          loopReason: 'default_cap',
          toolCallCount: 1001,
          toolCallLimit: 1000,
          toolCallSummary: SUMMARY,
        },
      },
    ]);

    expect(messages).toHaveLength(1);
    const msg = messages[0];
    expect(msg?.role).toBe('system');
    if (msg?.role === 'system') {
      expect(msg.source).toBe('turn_error');
      expect(msg.data).toEqual({
        errorKind: 'loop_detected',
        loop: {
          loopType: 'turn_tool_call_cap',
          loopReason: 'default_cap',
          toolCallCount: 1001,
          toolCallLimit: 1000,
          toolCallSummary: SUMMARY,
        },
      });
    }
  });
});
