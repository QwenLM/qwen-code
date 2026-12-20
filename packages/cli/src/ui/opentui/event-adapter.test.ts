/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, it, expect } from 'vitest';
import { emptyGoalSnapshot } from '@qwen-code/qwen-code-core/goals/goal-protocol.js';
import {
  foldLiveEvent,
  snapshotCanonicalHistory,
} from './live-session-model.js';
import {
  createEventMapper,
  renderResultDisplay,
  toolResultEvent,
} from './event-adapter.js';

type AnyEv = Parameters<ReturnType<typeof createEventMapper>>[0];

describe('event-adapter (ServerGeminiStreamEvent -> neutral)', () => {
  it('formats marked quota results without touching ordinary text', async () => {
    const { initializeI18n, setLanguageAsync } = await import(
      '../../i18n/index.js'
    );
    await initializeI18n('zh-TW');
    try {
      expect(
        renderResultDisplay({ type: 'subscription_quota', memberType: 'pro' }),
      ).toBe('週額度已用完，請在額度恢復後重試。');
      const text =
        "You've used up your weekly credits. Please try again after the reset.";
      expect(renderResultDisplay(text)).toBe(text);
    } finally {
      await setLanguageAsync('en');
    }
  });
  it('formats native Advisor advice and historical structured reviews', () => {
    expect(
      toolResultEvent('consult', {
        type: 'advisor_advice',
        model: 'reviewer',
        text: 'Inspect the failing boundary.',
      }),
    ).toEqual({
      type: 'tool-result',
      id: 'consult',
      display: 'Inspect the failing boundary.',
    });
    expect(
      renderResultDisplay({
        type: 'advisor_review',
        verdict: 'Sound.',
        risks: 'None.',
        missingEvidence: 'Tests.',
        recommendation: 'Verify.',
      }),
    ).toContain('## Verdict\n\nSound.');
  });

  it('maps content to text delta', () => {
    const map = createEventMapper();
    expect(
      map({ type: 'content', value: 'hello' } as unknown as AnyEv),
    ).toEqual([{ type: 'text', delta: 'hello' }]);
  });

  it('maps content inlineData parts to image events', () => {
    const map = createEventMapper();
    expect(
      map({
        type: 'content',
        value: '',
        parts: [
          { text: 'look:' },
          { inlineData: { mimeType: 'image/png', data: 'aW1hZ2U=' } },
        ],
      } as unknown as AnyEv),
    ).toEqual([
      { type: 'text', delta: 'look:' },
      { type: 'image', mimeType: 'image/png', data: 'aW1hZ2U=' },
    ]);
  });

  it('closes thought before first content', () => {
    const map = createEventMapper();
    expect(
      map({
        type: 'thought',
        value: { description: 'planning' },
      } as unknown as AnyEv),
    ).toEqual([{ type: 'thinking', delta: 'planning' }]);
    expect(
      map({ type: 'content', value: 'answer' } as unknown as AnyEv),
    ).toEqual([{ type: 'thinking-end' }, { type: 'text', delta: 'answer' }]);
  });

  it('maps tool request/response', () => {
    const map = createEventMapper();
    const s = map({
      type: 'tool_call_request',
      value: { callId: 'c1', name: 'shell' },
    } as unknown as AnyEv);
    expect(s).toEqual([
      { type: 'tool-start', id: 'c1', tool: 'shell', title: 'shell' },
    ]);
    // ink's `ui.showToolCallArgs` row reads the call's raw arguments, so they
    // ride the stream right behind the card that opens.
    expect(
      map({
        type: 'tool_call_request',
        value: { callId: 'c2', name: 'shell', args: { command: 'ls -la' } },
      } as unknown as AnyEv),
    ).toEqual([
      { type: 'tool-start', id: 'c2', tool: 'shell', title: 'shell' },
      { type: 'tool-args', id: 'c2', args: '{"command":"ls -la"}' },
    ]);
    expect(
      map({
        type: 'tool_call_response',
        value: { callId: 'c1', error: undefined },
      } as unknown as AnyEv),
    ).toEqual([{ type: 'tool-end', id: 'c1', success: true, summary: 'ok' }]);
  });

  it('maps tool_call_confirmation with confirmType when present', () => {
    const map = createEventMapper();
    expect(
      map({
        type: 'tool_call_confirmation',
        value: {
          request: { callId: 'c3', name: 'mcp__fs__write_file' },
          details: { title: 'Confirm MCP', type: 'mcp' },
        },
      } as unknown as AnyEv),
    ).toEqual([
      {
        type: 'confirm',
        id: 'c3',
        tool: 'mcp__fs__write_file',
        title: 'Confirm MCP',
        confirmType: 'mcp',
      },
    ]);
  });

  it('carries FileDiff resultDisplay as a structured diff payload', () => {
    const map = createEventMapper();
    const fileDiff = '@@ -1,1 +1,1 @@\n-old\n+new';
    const out = map({
      type: 'tool_call_response',
      value: {
        callId: 'c1',
        resultDisplay: { fileDiff, fileName: 'a.txt' },
      },
    } as unknown as AnyEv);
    expect(out).toEqual([
      {
        type: 'tool-result',
        id: 'c1',
        display: '',
        diff: { fileDiff, fileName: 'a.txt' },
      },
      { type: 'tool-end', id: 'c1', success: true, summary: 'ok' },
    ]);
  });

  it('carries TodoWrite resultDisplay as a structured todos payload', () => {
    const map = createEventMapper();
    const out = map({
      type: 'tool_call_response',
      value: {
        callId: 'c1',
        resultDisplay: {
          type: 'todo_list',
          todos: [
            { id: 'a', content: 'A', status: 'in_progress' },
            { id: 'b', content: 'B', status: 'pending' },
            { id: 'c', content: 'C', status: 'completed' },
          ],
        },
      },
    } as unknown as AnyEv);
    expect(out[0]).toEqual({
      type: 'tool-result',
      id: 'c1',
      display: '',
      todos: [
        { id: 'a', content: 'A', status: 'in_progress' },
        { id: 'b', content: 'B', status: 'pending' },
        { id: 'c', content: 'C', status: 'completed' },
      ],
    });
  });

  it('drops malformed todo entries but keeps valid ones', () => {
    const map = createEventMapper();
    const out = map({
      type: 'tool_call_response',
      value: {
        callId: 'c1',
        resultDisplay: {
          type: 'todo_list',
          todos: [
            { id: 'a', content: 'A', status: 'pending' },
            { content: 'no id' },
            'garbage',
          ],
        },
      },
    } as unknown as AnyEv);
    expect(out[0]).toEqual({
      type: 'tool-result',
      id: 'c1',
      display: '',
      todos: [{ id: 'a', content: 'A', status: 'pending' }],
    });
  });

  it('carries AnsiOutputDisplay as a structured token grid', () => {
    const map = createEventMapper();
    const grid = [
      [
        {
          text: 'ok',
          bold: true,
          italic: false,
          underline: false,
          dim: false,
          inverse: false,
          fg: '#00FF00',
          bg: '',
        },
      ],
      [],
    ];
    const out = map({
      type: 'tool_call_response',
      value: {
        callId: 'c1',
        resultDisplay: {
          ansiOutput: [...grid, ['nope' as unknown as object]],
          totalLines: 30,
          totalBytes: 4096,
        },
      },
    } as unknown as AnyEv);
    expect(out[0]).toEqual({
      type: 'tool-result',
      id: 'c1',
      display: '',
      ansi: {
        grid: [grid[0], grid[1], []],
        totalLines: 30,
        totalBytes: 4096,
      },
    });
  });

  describe('finished (premature-done fix)', () => {
    it('maps finished(STOP) to a segment marker, not done', () => {
      const map = createEventMapper();
      expect(
        map({
          type: 'finished',
          value: { reason: 'STOP' },
        } as unknown as AnyEv),
      ).toEqual([{ type: 'retry-countdown-clear' }, { type: 'segment-end' }]);
    });

    it('maps finished without reason to a bare segment marker', () => {
      const map = createEventMapper();
      expect(map({ type: 'finished', value: {} } as unknown as AnyEv)).toEqual([
        { type: 'retry-countdown-clear' },
        { type: 'segment-end' },
      ]);
    });

    it('warns on non-STOP finish reasons (ink truncation copy)', () => {
      const map = createEventMapper();
      const out = map({
        type: 'finished',
        value: { reason: 'MAX_TOKENS' },
      } as unknown as AnyEv);
      expect(out).toContainEqual({ type: 'segment-end' });
      expect(out).toContainEqual({
        type: 'info',
        text: '⚠  Response truncated due to token limits.',
      });
    });

    it('warns on safety finish reasons', () => {
      const map = createEventMapper();
      const out = map({
        type: 'finished',
        value: { reason: 'IMAGE_SAFETY' },
      } as unknown as AnyEv);
      expect(out).toContainEqual({
        type: 'info',
        text: '⚠  Response stopped due to image safety violations.',
      });
    });

    it('prefers the provider refusal message', () => {
      const map = createEventMapper();
      const out = map({
        type: 'finished',
        value: {
          reason: 'SAFETY',
          finishMessage: 'Response refused due to cyber-related safety policy.',
        },
      } as unknown as AnyEv);
      expect(out).toContainEqual({
        type: 'info',
        text: '⚠  Response refused due to cyber-related safety policy.',
      });
    });

    it('keeps the curated notice when a non-safety reason carries provider text', () => {
      const map = createEventMapper();
      const out = map({
        type: 'finished',
        value: {
          reason: 'MAX_TOKENS',
          finishMessage: 'Provider-authored stop detail.',
        },
      } as unknown as AnyEv);
      expect(out).toContainEqual({
        type: 'info',
        text: '⚠  Response truncated due to token limits.',
      });
      expect(
        out.some(
          (item) =>
            item.type === 'info' && item.text.includes('Provider-authored'),
        ),
      ).toBe(false);
    });
  });

  describe('error events', () => {
    it('falls back to the raw message without a formatter', () => {
      const map = createEventMapper();
      const out = map({
        type: 'error',
        value: { error: { message: 'boom' } },
      } as unknown as AnyEv);
      expect(out).toEqual([
        { type: 'retry-countdown-clear' },
        {
          type: 'error',
          text: 'boom',
          hint: 'Press Ctrl+Y to retry',
        },
      ]);
    });

    it('uses the context formatError (parseAndFormatApiError seam)', () => {
      const map = createEventMapper({
        formatError: () => '[API Error: 429]',
      });
      const out = map({
        type: 'error',
        value: { error: { message: 'quota', status: 429 } },
      } as unknown as AnyEv);
      expect(out).toEqual([
        { type: 'retry-countdown-clear' },
        {
          type: 'error',
          text: '[API Error: 429]',
          hint: 'Press Ctrl+Y to retry',
        },
      ]);
    });
  });

  describe('previously dropped core events', () => {
    // ink parity: useGeminiStream's handleChatCompressionEvent adds a
    // `type: 'info'` history item (InfoMessage row) for auto-compact.
    it('maps chat_compressed to an info notice with token counts', () => {
      const map = createEventMapper({ getModelName: () => 'qwen3-max' });
      const out = map({
        type: 'chat_compressed',
        value: { originalTokenCount: 1200, newTokenCount: 300 },
      } as unknown as AnyEv);
      expect(out).toEqual([
        { type: 'retry-countdown-clear' },
        {
          type: 'info',
          text:
            'IMPORTANT: This conversation approached the input token limit for qwen3-max. ' +
            'A compressed context will be sent for future messages (compressed from: ' +
            '1200 to 300 tokens).',
        },
      ]);
    });

    it('renders unknown counts when the compaction payload is null', () => {
      const map = createEventMapper({ getModelName: () => 'm' });
      const out = map({
        type: 'chat_compressed',
        value: null,
      } as unknown as AnyEv);
      expect(out).toEqual([
        { type: 'retry-countdown-clear' },
        {
          type: 'info',
          text: expect.stringContaining(
            'compressed from: unknown to unknown tokens',
          ),
        },
      ]);
    });

    it('labels image-overflow compaction triggers', () => {
      const map = createEventMapper({ getModelName: () => 'm' });
      const out = map({
        type: 'chat_compressed',
        value: {
          originalTokenCount: 10,
          newTokenCount: 5,
          triggerReason: 'image_overflow',
          warning: 'screenshots dropped',
        },
      } as unknown as AnyEv);
      expect(out).toEqual([
        { type: 'retry-countdown-clear' },
        {
          type: 'info',
          text: expect.stringContaining(
            'accumulated enough tool screenshots to trigger compaction for m',
          ),
        },
      ]);
      expect((out[1] as { text: string }).text).toContain(
        '\n⚠️ screenshots dropped',
      );
    });

    it('labels repetitive-tool-calls recovery compaction triggers (#20673)', () => {
      const map = createEventMapper({ getModelName: () => 'm' });
      const out = map({
        type: 'chat_compressed',
        value: {
          originalTokenCount: 300,
          newTokenCount: 120,
          originalTokenCountIsEstimated: true,
          newTokenCountIsEstimated: true,
          triggerReason: 'repetitive_tool_calls',
        },
      } as unknown as AnyEv);
      expect(out).toEqual([
        { type: 'retry-countdown-clear' },
        {
          type: 'info',
          text: expect.stringContaining(
            'was rejected for repetitive tool calls by m and was automatically compacted to recover',
          ),
        },
      ]);
    });

    it('maps retry with retryInfo to a structured countdown event', () => {
      const map = createEventMapper();
      const skipDelay = () => {};
      const out = map({
        type: 'retry',
        retryInfo: {
          attempt: 2,
          maxRetries: 3,
          delayMs: 4200,
          message: 'rate limited',
          skipDelay,
        },
      } as unknown as AnyEv);
      expect(out).toEqual([
        {
          type: 'retry-countdown',
          attempt: 2,
          maxRetries: 3,
          delayMs: 4200,
          message: 'rate limited',
          skipDelay,
          isContinuation: undefined,
        },
      ]);
    });

    it('maps a continuation retry, passing isContinuation through', () => {
      const map = createEventMapper();
      const out = map({
        type: 'retry',
        retryInfo: { attempt: 1, maxRetries: 3, delayMs: 5000 },
        isContinuation: true,
      } as unknown as AnyEv);
      expect(out).toEqual([
        {
          type: 'retry-countdown',
          attempt: 1,
          maxRetries: 3,
          delayMs: 5000,
          message: undefined,
          skipDelay: undefined,
          isContinuation: true,
        },
      ]);
    });

    it('maps retry without retryInfo to a countdown clear (ink parity)', () => {
      const map = createEventMapper();
      expect(map({ type: 'retry' } as unknown as AnyEv)).toEqual([
        { type: 'retry-countdown-clear' },
      ]);
    });

    it('forwards isContinuation on the countdown clear (R2-50)', () => {
      // Core's continuation/recovery retries carry isContinuation without
      // retryInfo; the backend keys keep-vs-discard on it like ink does.
      const map = createEventMapper();
      expect(
        map({ type: 'retry', isContinuation: true } as unknown as AnyEv),
      ).toEqual([{ type: 'retry-countdown-clear', isContinuation: true }]);
    });

    it('marks estimated token counts with ~ (R2-3, ink formatCount parity)', () => {
      const map = createEventMapper({ getModelName: () => 'm' });
      const out = map({
        type: 'chat_compressed',
        value: {
          originalTokenCount: 1200,
          newTokenCount: 300,
          newTokenCountIsEstimated: true,
        },
      } as unknown as AnyEv);
      expect((out[1] as { text: string }).text).toContain('~300');
      expect((out[1] as { text: string }).text).not.toContain('~1200');
    });

    it('marks only the original count when only that count is estimated', () => {
      const map = createEventMapper({ getModelName: () => 'm' });
      const out = map({
        type: 'chat_compressed',
        value: {
          originalTokenCount: 1200,
          originalTokenCountIsEstimated: true,
          newTokenCount: 300,
          newTokenCountIsEstimated: false,
        },
      } as unknown as AnyEv);
      expect(out[1]).toEqual({
        type: 'info',
        text: expect.stringContaining('compressed from: ~1200 to 300 tokens'),
      });
    });

    it('maps model_fallback to a retry clear + info notice', () => {
      const map = createEventMapper();
      const out = map({
        type: 'model_fallback',
        fromModel: 'qwen3-coder',
        toModel: 'qwen3-max',
      } as unknown as AnyEv);
      expect(out).toEqual([
        { type: 'retry-countdown-clear' },
        {
          type: 'info',
          text: 'Model qwen3-coder unavailable, falling back to qwen3-max',
        },
      ]);
    });

    it('maps session_token_limit_exceeded to error + solutions', () => {
      const map = createEventMapper();
      const out = map({
        type: 'session_token_limit_exceeded',
        value: { currentTokens: 130000, limit: 128000, message: '' },
      } as unknown as AnyEv);
      expect(out).toHaveLength(1);
      const item = out[0] as { type: string; text: string };
      expect(item.type).toBe('error');
      expect(item.text).toContain('✗ Session token limit exceeded:');
      expect(item.text).toContain('Use /clear command');
      expect(item.text).toContain('"sessionTokenLimit"');
      expect(item.text).toContain('Use /compress command');
    });

    it('maps max_session_turns with the configured limit', () => {
      const map = createEventMapper({ getMaxSessionTurns: () => 42 });
      const out = map({ type: 'max_session_turns' } as unknown as AnyEv);
      expect(out).toEqual([
        {
          type: 'info',
          text:
            'The session has reached the maximum number of turns: 42. ' +
            'Please update this limit in your setting.json file.',
        },
      ]);
    });

    it('maps loop_detected to the halt warning text', () => {
      const map = createEventMapper();
      const out = map({ type: 'loop_detected' } as unknown as AnyEv);
      expect(out).toEqual([
        {
          type: 'info',
          text:
            'A potential loop was detected. This can happen due to repetitive ' +
            'tool calls or other model behavior. The request has been halted.',
        },
      ]);
    });

    it('maps a loop_detected with a known cause to the headless explanation', () => {
      const map = createEventMapper();
      const out = map({
        type: 'loop_detected',
        value: {
          loopType: 'turn_tool_call_cap',
          loopReason: 'explicit_cap',
          toolCallCount: 4,
          toolCallLimit: 3,
        },
      } as unknown as AnyEv);
      expect(out).toEqual([
        {
          type: 'info',
          text: expect.stringContaining(
            'the per-turn tool-call limit set by `model.maxToolCallsPerTurn` (3)',
          ),
        },
      ]);
    });

    it('maps user_cancelled to a retry clear + info notice', () => {
      const map = createEventMapper();
      const out = map({ type: 'user_cancelled' } as unknown as AnyEv);
      expect(out).toEqual([
        { type: 'retry-countdown-clear' },
        { type: 'info', text: 'User cancelled the request.' },
      ]);
    });

    it('maps citation to an info text (no citation surface yet)', () => {
      const map = createEventMapper();
      const out = map({
        type: 'citation',
        value: 'Sources: [1] https://example.com',
      } as unknown as AnyEv);
      expect(out).toEqual([
        { type: 'info', text: 'Sources: [1] https://example.com' },
      ]);
    });

    it('maps hook_system_message to a stop-hook markdown message', () => {
      const map = createEventMapper();
      const out = map({
        type: 'hook_system_message',
        value: 'run the tests',
      } as unknown as AnyEv);
      expect(out).toEqual([
        { type: 'stop-hook-message', message: 'run the tests' },
      ]);
    });

    it('maps goal_settlement_failed to a warning', () => {
      const map = createEventMapper();
      const out = map({
        type: 'goal_settlement_failed',
        value: 'The approved Goal could not be started.',
      } as unknown as AnyEv);
      expect(out).toEqual([
        {
          type: 'warning',
          text: 'The approved Goal could not be started.',
        },
      ]);
    });

    it('maps user_prompt_submit_blocked to reason + original prompt', () => {
      const map = createEventMapper();
      const out = map({
        type: 'user_prompt_submit_blocked',
        value: { reason: 'blocked by policy', originalPrompt: 'do it' },
      } as unknown as AnyEv);
      expect(out).toEqual([
        {
          type: 'warning',
          text:
            '✕ UserPromptSubmit operation blocked by hook:\nblocked by policy\n\n' +
            'Original prompt: do it',
          canonicalHistoryItem: {
            id: expect.any(Number),
            type: 'user_prompt_submit_blocked',
            reason: 'blocked by policy',
            originalPrompt: 'do it',
          },
        },
      ]);
    });

    it('redacts the echoed prompt through sanitizeSensitiveText (R1-79)', () => {
      const map = createEventMapper();
      const out = map({
        type: 'user_prompt_submit_blocked',
        value: {
          reason: 'blocked by policy',
          originalPrompt: 'sk-abcdefghijklmnopqrstuvw run the deploy',
        },
      } as unknown as AnyEv);
      expect(out[0]).toMatchObject({ type: 'warning' });
      const text = (out[0] as { text: string }).text;
      expect(text).not.toContain('sk-abcdefghijklmnopqrstuvw');
    });

    it('truncates the echoed prompt at 200 chars (R1-79)', () => {
      const map = createEventMapper();
      const long = 'x'.repeat(300);
      const out = map({
        type: 'user_prompt_submit_blocked',
        value: { reason: 'blocked', originalPrompt: long },
      } as unknown as AnyEv);
      const text = (out[0] as { text: string }).text;
      const echoed = text.slice(
        text.lastIndexOf('Original prompt: ') + 'Original prompt: '.length,
      );
      expect(echoed.length).toBe(200);
      expect(echoed.endsWith('...')).toBe(true);
    });

    it('maps stop_hook_loop to the hook error text', () => {
      const map = createEventMapper();
      const out = map({
        type: 'stop_hook_loop',
        value: {
          iterationCount: 3,
          reasons: ['first', 'last failure'],
          stopHookCount: 2,
        },
      } as unknown as AnyEv);
      expect(out).toEqual([
        {
          type: 'info',
          text: 'Ran 2 stop hooks\n  ⎿  Stop hook error: last failure',
          canonicalHistoryItem: {
            id: expect.any(Number),
            type: 'stop_hook_loop',
            iterationCount: 3,
            reasons: ['first', 'last failure'],
            stopHookCount: 2,
          },
        },
      ]);
    });
  });

  describe('goal events', () => {
    // ink parity: addItem({type: 'goal_state', snapshot, cause}) renders via
    // GoalStatusMessage (GoalStateCard) — the adapter passes the snapshot
    // through untouched.
    it('maps goal_state with a displayable cause to a goal event', () => {
      const map = createEventMapper();
      const snapshot = {
        goal: {
          objective: 'ship it',
          status: 'active',
          turnCount: 2,
        },
        activity: 'running',
      };
      const out = map({
        type: 'goal_state',
        value: snapshot,
        cause: 'create',
      } as unknown as AnyEv);
      expect(out).toEqual([
        {
          type: 'goal',
          snapshot,
          cause: 'create',
          canonicalHistoryItem: {
            id: expect.any(Number),
            type: 'goal_state',
            snapshot,
            cause: 'create',
          },
        },
      ]);
      const canonical = out[0].canonicalHistoryItem;
      expect(canonical && 'snapshot' in canonical && canonical.snapshot).toBe(
        snapshot,
      );
    });

    it('stays silent for non-displayable causes', () => {
      const map = createEventMapper();
      expect(
        map({
          type: 'goal_state',
          value: {
            goal: { objective: 'ship it', status: 'active', turnCount: 3 },
            activity: 'running',
          },
          cause: 'turn_finished',
        } as unknown as AnyEv),
      ).toEqual([]);
    });

    it('stays silent when cause is missing (ink parity)', () => {
      const map = createEventMapper();
      expect(
        map({
          type: 'goal_state',
          value: { goal: { objective: 'ship it', status: 'active' } },
        } as unknown as AnyEv),
      ).toEqual([]);
    });

    it('does not dedupe consecutive displayable snapshots (ink parity)', () => {
      const map = createEventMapper();
      const value = { goal: { objective: 'ship it', status: 'active' } };
      const first = map({
        type: 'goal_state',
        value,
        cause: 'create',
      } as unknown as AnyEv);
      const again = map({
        type: 'goal_state',
        value,
        cause: 'resume',
      } as unknown as AnyEv);
      expect(first).toHaveLength(1);
      expect(again).toHaveLength(1);
    });

    it('maps goal cleared (null goal + clear cause)', () => {
      const map = createEventMapper();
      const out = map({
        type: 'goal_state',
        value: { goal: null },
        cause: 'clear',
      } as unknown as AnyEv);
      expect(out).toEqual([
        {
          type: 'goal',
          snapshot: { goal: null },
          cause: 'clear',
          canonicalHistoryItem: {
            id: expect.any(Number),
            type: 'goal_state',
            snapshot: { goal: null },
            cause: 'clear',
          },
        },
      ]);
    });

    it('ignores an event type it does not know', () => {
      const map = createEventMapper();
      expect(
        map({
          type: 'active_goal',
          value: { condition: 'all tests green', iterations: 1 },
        } as unknown as AnyEv),
      ).toEqual([]);
    });
  });

  it('stringifies AnsiOutputDisplay live shell output', () => {
    expect(
      renderResultDisplay({
        ansiOutput: [
          [{ text: 'hello ' }, { text: 'world' }],
          [{ text: 'line2' }],
        ],
      }),
    ).toBe('hello world\nline2');
  });

  describe('citation visibility gate (R1-20)', () => {
    it('suppresses citations when showCitations() is false', () => {
      const map = createEventMapper({ showCitations: () => false });
      expect(
        map({
          type: 'citation',
          value: 'Sources: [1] https://example.com',
        } as unknown as AnyEv),
      ).toEqual([]);
    });

    it('still shows citations when showCitations() is true', () => {
      const map = createEventMapper({ showCitations: () => true });
      expect(
        map({
          type: 'citation',
          value: 'Sources: [1] https://example.com',
        } as unknown as AnyEv),
      ).toEqual([{ type: 'info', text: 'Sources: [1] https://example.com' }]);
    });
  });

  describe('renderResultDisplay structured displays (R1-66/68)', () => {
    it('renders plan_summary as message + plan', () => {
      expect(
        renderResultDisplay({
          type: 'plan_summary',
          message: 'User approved.',
          plan: 'step 1',
        }),
      ).toBe('User approved.\nstep 1');
    });

    it('renders nothing for team_result and task_list', () => {
      expect(renderResultDisplay({ type: 'team_result', summary: 'x' })).toBe(
        '',
      );
      expect(renderResultDisplay({ type: 'task_list', message: 'y' })).toBe('');
    });

    it('renders vision_bridge_notice as summary + notice (R2-39)', () => {
      expect(
        renderResultDisplay({
          type: 'vision_bridge_notice',
          summary: 'S',
          notice: 'N',
        }),
      ).toBe('S\nN');
    });

    it('renders task_execution as ink one-line summary (R1-68)', () => {
      expect(
        renderResultDisplay({
          type: 'task_execution',
          subagentName: 'reviewer',
          taskDescription: 'check imports',
          status: 'completed',
          terminateReason: 'done',
          result: 'all good',
          executionSummary: {
            totalToolCalls: 5,
            totalDurationMs: 12_000,
            outputTokens: 2400,
            toolUsage: [
              { name: 'read-file', success: 5, failure: 0 },
              { name: 'task', success: 2, failure: 1 },
            ],
          },
          toolCalls: [
            {
              callId: 'c1',
              name: 'read-file',
              status: 'success',
              responseParts: [{ inlineData: { data: 'a'.repeat(100) } }],
            },
          ],
        }),
      ).toBe(
        ' ✔ reviewer: check imports · 5 tools · 2 sub-agents · 12s · 2.4k tokens',
      );
    });

    it('renders nothing for a task_execution that is still running', () => {
      expect(
        renderResultDisplay({
          type: 'task_execution',
          subagentName: 'reviewer',
          taskDescription: 'check imports',
          status: 'running',
          result: 'partial answer',
        }),
      ).toBe('');
    });

    it('appends the terminate reason only when the subagent did not complete', () => {
      expect(
        renderResultDisplay({
          type: 'task_execution',
          subagentName: 'reviewer',
          taskDescription: 'check imports',
          status: 'failed',
          terminateReason: 'model error',
          executionSummary: { totalToolCalls: 1, totalDurationMs: 900 },
        }),
      ).toBe(' ✖ reviewer: check imports · 1 tool · 900ms · model error');
    });

    it('renders findings_list as a count summary (R1-68)', () => {
      expect(
        renderResultDisplay({
          type: 'findings_list',
          level: 'high',
          findings: [{}, {}, {}],
        }),
      ).toBe('3 finding(s) (high)');
      expect(
        renderResultDisplay({
          type: 'findings_list',
          findings: [{}],
          omittedFindings: 2,
        }),
      ).toBe('1 finding(s)\n2 additional finding(s) were omitted.');
    });

    it('renders terminal_image as a file-path note (R1-68)', () => {
      expect(
        renderResultDisplay({
          type: 'terminal_image',
          filePath: '/tmp/chart.png',
          mimeType: 'image/png',
        }),
      ).toBe('[terminal image] /tmp/chart.png');
    });

    it('renders mcp_tool_progress with the ink spinner line', () => {
      expect(
        renderResultDisplay({
          type: 'mcp_tool_progress',
          progress: 5,
          total: 10,
        }),
      ).toBe('◌ [5/10] Progress: 5');
      expect(
        renderResultDisplay({
          type: 'mcp_tool_progress',
          progress: 2,
          message: 'working',
        }),
      ).toBe('◌ [2] working');
    });

    it('renders structured shell results as their display text', () => {
      expect(
        renderResultDisplay({
          type: 'shell_result',
          version: 1,
          text: 'Health check complete',
          output: 'raw stdout must not replace display text',
          directory: '/workspace',
          exitCode: 0,
          signal: null,
          pid: 42,
          error: null,
          outcome: 'completed',
          notices: [],
          truncated: false,
          outputFiles: [],
        }),
      ).toBe('Health check complete');
    });

    it('renders structured question answers as their display text', () => {
      expect(
        renderResultDisplay({
          type: 'ask_user_question_answers',
          text: 'Deploy where?\nStaging',
          answers: [{ question: 'Deploy where?', answer: 'Staging' }],
        }),
      ).toBe('Deploy where?\nStaging');
    });

    it('renders mcp_app with its fallbackText only', () => {
      expect(
        renderResultDisplay({
          type: 'mcp_app',
          html: '<b>must not leak</b>',
          fallbackText: 'app fallback',
        }),
      ).toBe('app fallback');
    });
  });

  describe('toolResultEvent payload precedence', () => {
    it('keeps a todo list structured instead of flattening it to JSON', () => {
      const todos = [
        { id: '1', content: 'write the design', status: 'completed' },
        { id: '2', content: 'run the matrix', status: 'in_progress' },
      ];
      expect(toolResultEvent('c1', { type: 'todo_list', todos })).toEqual({
        type: 'tool-result',
        id: 'c1',
        display: '',
        todos,
      });
    });

    it('keeps a terminal subagent summary structured for its coloured runs', () => {
      expect(
        toolResultEvent('c1', {
          type: 'task_execution',
          subagentName: 'reviewer',
          taskDescription: 'check imports',
          status: 'cancelled',
          terminateReason: 'interrupted',
          executionSummary: { totalToolCalls: 2 },
        }),
      ).toEqual({
        type: 'tool-result',
        id: 'c1',
        display: '',
        subagentSummary: {
          glyph: '✖',
          tone: 'warning',
          prefix: 'reviewer: ',
          rest: 'check imports · 2 tools · interrupted',
        },
      });
    });

    it('leaves a running subagent to the roster, structured or not', () => {
      expect(
        toolResultEvent('c1', { type: 'task_execution', status: 'running' }),
      ).toBe(null);
    });

    it('falls back to the flattened text, and to no event at all', () => {
      expect(toolResultEvent('c1', 'plain')).toEqual({
        type: 'tool-result',
        id: 'c1',
        display: 'plain',
      });
      expect(toolResultEvent('c1', { type: 'task_list', message: 'y' })).toBe(
        null,
      );
    });

    it('rides the vision-bridge notice on whichever payload wins', () => {
      expect(
        toolResultEvent('c1', { type: 'todo_list', todos: [] }, 'bridged 2'),
      ).toEqual({
        type: 'tool-result',
        id: 'c1',
        display: '',
        todos: [],
        visionBridgeNotice: 'bridged 2',
      });
    });
  });
});

it('keeps unformatted blocked, stop-loop and full goal payloads for checkpoints', () => {
  const mapper = createEventMapper();
  const blocked = {
    reason: 'denied',
    originalPrompt: 'sensitive-original-'.repeat(30),
  };
  const loop = {
    iterationCount: 3,
    reasons: ['first', 'last'],
    stopHookCount: 2,
  };
  const snapshot = emptyGoalSnapshot();
  snapshot.clearedGoal = {
    goalId: 'previous-goal',
    revision: 4,
    updatedAt: 123,
  };
  const blockedEvent = mapper({
    type: 'user_prompt_submit_blocked',
    value: blocked,
  } as unknown as AnyEv).at(-1)!;
  const loopEvent = mapper({
    type: 'stop_hook_loop',
    value: loop,
  } as unknown as AnyEv).at(-1)!;
  const goalEvent = mapper({
    type: 'goal_state',
    value: snapshot,
    cause: 'create',
  } as unknown as AnyEv).at(-1)!;
  expect(blockedEvent.canonicalHistoryItem).toEqual({
    id: expect.any(Number),
    type: 'user_prompt_submit_blocked',
    ...blocked,
  });
  expect(loopEvent.canonicalHistoryItem).toEqual({
    id: expect.any(Number),
    type: 'stop_hook_loop',
    ...loop,
  });
  expect(goalEvent.canonicalHistoryItem).toEqual({
    id: expect.any(Number),
    type: 'goal_state',
    snapshot,
    cause: 'create',
  });
  expect(
    goalEvent.canonicalHistoryItem &&
      'snapshot' in goalEvent.canonicalHistoryItem &&
      goalEvent.canonicalHistoryItem.snapshot,
  ).toBe(snapshot);
});

it('allocates a distinct source for the first model event after replaying native history', () => {
  const original = { id: -1000000, type: 'info' as const, text: 'restored' };
  const restored = foldLiveEvent([], {
    type: 'info',
    text: original.text,
    historyId: original.id,
    canonicalHistoryItem: original,
  });
  const mapper = createEventMapper();
  const event = mapper({
    type: 'goal_state',
    value: emptyGoalSnapshot(),
    cause: 'create',
  } as unknown as AnyEv).at(-1)!;
  expect(event.canonicalHistoryItem!.id).toBeLessThan(original.id);
  expect(
    snapshotCanonicalHistory(foldLiveEvent(restored, event)).map(
      (item) => item.id,
    ),
  ).toEqual([original.id, event.canonicalHistoryItem!.id]);
});
