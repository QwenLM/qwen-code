/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  chunk,
  makeFakeBridge,
  type FakeEvent,
} from './__tests__/create-sub-session-fakes.js';
import { SessionArchiveCoordinator } from './server/session-archive.js';

vi.mock('./support/utils/stdioHelpers.js', () => ({
  writeStderrLine: vi.fn(),
}));
vi.mock('./session-organization-helpers.js', () => ({
  createSessionOrganizationService: () => ({
    updateSessionOrganization: vi.fn().mockResolvedValue(undefined),
  }),
}));

import {
  appendStructuredTurnError,
  formatSubSessionRejectedTurnError,
  formatSubSessionTurnErrorData,
} from './create-sub-session-turn-error.js';

const { createSubSessionLauncher } = await import('./create-sub-session.js');

const WS = '/tmp/ws-turn-cap';
const SUMMARY =
  'read_file ×759, grep_search ×217, 0 writes, repeated read: autofix-pr.ts ×161';

describe('formatSubSessionTurnErrorData & formatSubSessionRejectedTurnError', () => {
  it('formats default_cap stops with toolCallSummary and follow-up guidance', () => {
    const formatted = formatSubSessionTurnErrorData(
      {
        errorKind: 'loop_detected',
        loopType: 'turn_tool_call_cap',
        loopReason: 'default_cap',
        toolCallCount: 1001,
        toolCallLimit: 1000,
        toolCallSummary: SUMMARY,
      },
      'Tool-call loop protection stopped this turn.',
    );
    expect(formatted).toEqual({
      isStructuredTurnStop: true,
      message: `Sub-session paused at the default per-turn safety limit (1000 tool calls). Tool calls: ${SUMMARY}. The sub-session is still open; send a follow-up instruction to continue or summarize progress.`,
    });
  });

  it('formats explicit_cap stops with configured model.maxToolCallsPerTurn', () => {
    const formatted = formatSubSessionTurnErrorData({
      errorKind: 'loop_detected',
      loopType: 'turn_tool_call_cap',
      loopReason: 'explicit_cap',
      toolCallCount: 51,
      toolCallLimit: 50,
      toolCallSummary: 'read_file ×51, 0 writes',
    });
    expect(formatted.isStructuredTurnStop).toBe(true);
    expect(formatted.message).toContain('`model.maxToolCallsPerTurn` = 50');
    expect(formatted.message).toContain('Tool calls: read_file ×51, 0 writes.');
  });

  it('extracts structured loop stop data from rejected JSON-RPC errors and keeps non-loop failures plain', () => {
    const rpcErr = Object.assign(
      new Error('Tool-call loop protection stopped this turn.'),
      {
        data: {
          code: 'LOOP_DETECTED',
          errorKind: 'loop_detected',
          loopType: 'turn_tool_call_cap',
          loopReason: 'default_cap',
          toolCallCount: 1001,
          toolCallLimit: 1000,
          toolCallSummary: SUMMARY,
        },
      },
    );
    const structured = formatSubSessionRejectedTurnError(rpcErr);
    expect(structured.isStructuredTurnStop).toBe(true);
    expect(structured.message).toContain('default per-turn safety limit (1000');
    expect(structured.message).toContain(SUMMARY);

    const generic = formatSubSessionRejectedTurnError(
      new Error('429 Too Many Requests'),
    );
    expect(generic).toEqual({
      isStructuredTurnStop: false,
      message: '429 Too Many Requests',
    });
  });
});

describe('createSubSessionLauncher turn_tool_call_cap parent reporting', () => {
  it('surfaces default_cap reason and toolCallSummary on turn_error in wait_first_turn mode', async () => {
    const fake = makeFakeBridge({
      events: (promptId): FakeEvent[] => [
        chunk('Partial finding before cap.'),
        {
          v: 1,
          type: 'turn_error',
          data: {
            promptId,
            message: 'Tool-call loop protection stopped this turn.',
            code: 'LOOP_DETECTED',
            errorKind: 'loop_detected',
            loopType: 'turn_tool_call_cap',
            loopReason: 'default_cap',
            toolCallCount: 1001,
            toolCallLimit: 1000,
            toolCallSummary: SUMMARY,
          },
        },
      ],
    });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      getArchiveCoordinator: () => new SessionArchiveCoordinator(),
      boundWorkspace: WS,
    });

    const res = await launcher.launch({
      prompt: 'audit PR',
      completion: 'first-turn',
      callerSessionId: 'parent-1',
    });
    await launcher.stop();
    expect(res.stopReason).toBe('error');
    expect(res.result).toContain('Partial finding before cap.');
    expect(res.result).toContain(
      'Sub-session paused at the default per-turn safety limit (1000 tool calls).',
    );
    expect(res.result).toContain(SUMMARY);
    expect(res.result).not.toContain('sub-session dispatch failed:');
  });

  it('notifies parent with structured cap reason instead of sub-session dispatch failed when sendPrompt rejects', async () => {
    const rpcErr = Object.assign(
      new Error('Tool-call loop protection stopped this turn.'),
      {
        data: {
          code: 'LOOP_DETECTED',
          errorKind: 'loop_detected',
          loopType: 'turn_tool_call_cap',
          loopReason: 'default_cap',
          toolCallCount: 1001,
          toolCallLimit: 1000,
          toolCallSummary: SUMMARY,
        },
      },
    );
    const fake = makeFakeBridge({
      events: () => [],
      blockAfterEvents: true,
    });
    fake.bridge.sendPrompt = vi.fn().mockRejectedValue(rpcErr);
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      getArchiveCoordinator: () => new SessionArchiveCoordinator(),
      boundWorkspace: WS,
    });

    await launcher.launch({
      prompt: 'audit PR',
      completion: 'sent',
      notifyOnCompletion: true,
      callerSessionId: 'parent-1',
    });

    await vi.waitFor(() => expect(fake.notifications).toHaveLength(1));
    await launcher.stop();

    const notification = fake.notifications[0]?.notification;
    expect(notification?.status).toBe('failed');
    expect(notification?.modelText).toContain(
      'Sub-session paused at the default per-turn safety limit (1000 tool calls).',
    );
    expect(notification?.modelText).toContain(SUMMARY);
    expect(notification?.modelText).not.toContain(
      'sub-session dispatch failed:',
    );
  });

  it('preserves structured cap reason and summary even when partial output exceeded the 32KB result cap', async () => {
    const hugePartial = 'x'.repeat(35_000);
    const fake = makeFakeBridge({
      events: (promptId): FakeEvent[] => [
        chunk(hugePartial),
        {
          v: 1,
          type: 'turn_error',
          data: {
            promptId,
            message: 'Tool-call loop protection stopped this turn.',
            code: 'LOOP_DETECTED',
            errorKind: 'loop_detected',
            loopType: 'turn_tool_call_cap',
            loopReason: 'default_cap',
            toolCallCount: 1001,
            toolCallLimit: 1000,
            toolCallSummary: SUMMARY,
          },
        },
      ],
    });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      getArchiveCoordinator: () => new SessionArchiveCoordinator(),
      boundWorkspace: WS,
    });

    const res = await launcher.launch({
      prompt: 'verbose audit PR',
      completion: 'first-turn',
      callerSessionId: 'parent-1',
    });
    await launcher.stop();
    expect(res.stopReason).toBe('error');
    expect(res.result).toContain('[…output truncated]');
    expect(res.result).toContain(
      'Sub-session paused at the default per-turn safety limit (1000 tool calls).',
    );
    expect(res.result).toContain(SUMMARY);
  });

  it('truncates cleanly on UTF-16 surrogate boundaries, handles error.cause.data, and sanitizes summary punctuation', () => {
    const emojiPrefix = '😀'.repeat(20);
    const truncated = appendStructuredTurnError(
      emojiPrefix,
      'cap stopped',
      true,
      50,
    );
    expect(truncated.length).toBeLessThanOrEqual(50);
    expect(truncated).toContain('[turn error] cap stopped');
    // No lone UTF-16 high/low surrogates should remain after truncation.
    expect(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
        truncated,
      ),
    ).toBe(false);

    const wrapped = new Error('wrapper', {
      cause: {
        data: {
          errorKind: 'loop_detected',
          loopType: 'turn_tool_call_cap',
          loopReason: 'default_cap',
          toolCallLimit: 1000,
          toolCallSummary: 'read_file ×10,\n 0 writes...',
        },
      },
    });
    const formatted = formatSubSessionRejectedTurnError(wrapped);
    expect(formatted.isStructuredTurnStop).toBe(true);
    expect(formatted.message).toContain('Tool calls: read_file ×10, 0 writes.');
    expect(formatted.message).not.toContain('..');

    const dup = formatSubSessionTurnErrorData(
      {
        errorKind: 'loop_detected',
        loopType: 'global_tool_call_duplicate',
        loopReason: 'provider_duplicate_id',
      },
      'Provider replayed an answered id.',
    );
    expect(dup).toEqual({
      isStructuredTurnStop: true,
      message:
        'Provider replayed an answered id. (global_tool_call_duplicate: provider_duplicate_id)',
    });
  });
});
