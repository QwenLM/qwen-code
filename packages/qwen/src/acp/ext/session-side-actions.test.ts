/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import type { Message } from '@qwen-code/core';
import { describe, expect, it, vi } from 'vitest';
import {
  BTW_MAX_INPUT_LENGTH,
  createSessionSideActionsController,
  extractRecap,
  filterRuntimeMessagesToDialog,
  type BtwGenerationStreamEvent,
  type SessionSideActionsHost,
} from './session-side-actions.js';

function makeUserMessage(text: string, extra: Partial<Message> = {}): Message {
  return {
    type: 'user',
    uuid: `u-${Math.random().toString(16).slice(2, 8)}`,
    timestamp: new Date().toISOString(),
    message: { role: 'user', content: text },
    ...extra,
  } as Message;
}

function makeAssistantMessage(
  text: string,
  extra: Partial<Message> = {},
): Message {
  return {
    type: 'assistant',
    uuid: `a-${Math.random().toString(16).slice(2, 8)}`,
    timestamp: new Date().toISOString(),
    message: {
      id: 'msg-1',
      type: 'message',
      role: 'assistant',
      model: 'qwen3',
      stop_reason: 'end_turn',
      stop_sequence: null,
      content: [{ type: 'text', text }],
      container: null,
      context_management: null,
    },
    ...extra,
  } as Message;
}

function makeHost(
  overrides: Partial<SessionSideActionsHost> = {},
): SessionSideActionsHost {
  return {
    isLive: (sid) => sid === 'sess-1',
    getModel: () => 'qwen3-coder',
    sideQuestion: vi.fn(async () => ({
      response: 'The answer is 42.',
      synthetic: false,
    })),
    emitGenerationEvent: vi.fn(async () => {}),
    getConversationMessages: () => [
      makeUserMessage('Help me debug auth retry.'),
      makeAssistantMessage('I found a race condition in the retry timer.'),
    ],
    runRecapInference: vi.fn(async () => ({
      text: '<recap>Debugging the auth retry race. Next: stabilize the timer test.</recap>',
    })),
    getForkPreconditions: () => ({
      model: 'qwen3-coder',
      agentSessionsEnabled: true,
      hasRenderedSystemPrompt: true,
      messages: [makeUserMessage('Hi'), makeAssistantMessage('Hello')],
      isInForkChild: false,
    }),
    spawnFork: vi.fn(async () => ({
      name: 'review-changes',
      agentId: 'agent-1234',
    })),
    ...overrides,
  };
}

function setup(overrides: Partial<SessionSideActionsHost> = {}) {
  const host = makeHost(overrides);
  const controller = createSessionSideActionsController(host);
  const map = new Map(controller.handlers());
  return {
    host,
    controller,
    btw: map.get(SERVE_CONTROL_EXT_METHODS.sessionBtw)!,
    genStart: map.get(SERVE_CONTROL_EXT_METHODS.sessionGenerationStart)!,
    genCancel: map.get(SERVE_CONTROL_EXT_METHODS.sessionGenerationCancel)!,
    recap: map.get(SERVE_CONTROL_EXT_METHODS.sessionRecap)!,
    forkAgent: map.get(SERVE_CONTROL_EXT_METHODS.sessionForkAgent)!,
  };
}

describe('session-side-actions ext handlers', () => {
  describe('qwen/control/session/btw', () => {
    it('forwards question to sideQuestion and stores per-session Q&A history', async () => {
      const sideQuestion = vi
        .fn()
        .mockResolvedValueOnce({ response: 'Answer 1', synthetic: false })
        .mockResolvedValueOnce({ response: 'Answer 2', synthetic: false });
      const { btw, controller } = setup({ sideQuestion });

      const first = await btw({ sessionId: 'sess-1', question: '  Q1?  ' });
      expect(first).toEqual({ sessionId: 'sess-1', answer: 'Answer 1' });
      expect(sideQuestion).toHaveBeenNthCalledWith(1, 'sess-1', {
        question: 'Q1?',
      });

      const second = await btw({ sessionId: 'sess-1', question: 'Q2?' });
      expect(second).toEqual({ sessionId: 'sess-1', answer: 'Answer 2' });
      expect(sideQuestion).toHaveBeenNthCalledWith(2, 'sess-1', {
        question: 'Q2?',
        history: [{ question: 'Q1?', response: 'Answer 1' }],
      });

      controller.cleanupSession('sess-1');
      sideQuestion.mockResolvedValueOnce({
        response: 'Fresh',
        synthetic: false,
      });
      await btw({ sessionId: 'sess-1', question: 'Q3?' });
      expect(sideQuestion).toHaveBeenNthCalledWith(3, 'sess-1', {
        question: 'Q3?',
      });
    });

    it('does not persist synthetic responses into btw history', async () => {
      const sideQuestion = vi
        .fn()
        .mockResolvedValueOnce({
          response: '(API error: rate limited)',
          synthetic: true,
        })
        .mockResolvedValueOnce({ response: 'Real answer', synthetic: false });
      const { btw } = setup({ sideQuestion });

      await btw({ sessionId: 'sess-1', question: 'First?' });
      await btw({ sessionId: 'sess-1', question: 'Second?' });
      expect(sideQuestion).toHaveBeenNthCalledWith(2, 'sess-1', {
        question: 'Second?',
      });
    });

    it('validates question length and rejects oversized input', async () => {
      const { btw } = setup();
      await expect(
        btw({ sessionId: 'sess-1', question: '   ' }),
      ).rejects.toMatchObject({ code: -32602 });
      await expect(
        btw({
          sessionId: 'sess-1',
          question: 'a'.repeat(BTW_MAX_INPUT_LENGTH + 1),
        }),
      ).rejects.toMatchObject({ code: -32602 });
    });
  });

  describe('qwen/control/session/generation/start (purpose: btw) & cancel', () => {
    it('streams started/delta events and updates shared btw history', async () => {
      const events: BtwGenerationStreamEvent[] = [];
      const sideQuestion = vi.fn(async () => ({
        response: 'Follow-up answer',
        synthetic: false,
      }));
      const { genStart, btw } = setup({
        sideQuestion,
        emitGenerationEvent: async (_sid, _reqId, event) => {
          events.push(event);
        },
        runBtwStream: async (_sid, req) => {
          req.onThinking();
          req.onDelta('Hello ');
          req.onDelta('world');
          return {
            textContent: 'Hello world',
            synthetic: false,
            model: 'qwen3-coder',
            inputTokens: 120,
            outputTokens: 8,
          };
        },
      });

      const res = await genStart({
        sessionId: 'sess-1',
        requestId: 'req-1',
        prompt: 'Explain this',
        purpose: 'btw',
      });

      expect(res).toEqual({
        sessionId: 'sess-1',
        requestId: 'req-1',
        model: 'qwen3-coder',
        modelSource: 'main',
        inputTokens: 120,
        outputTokens: 8,
      });
      expect(events).toEqual([
        { type: 'started', model: 'qwen3-coder', modelSource: 'main' },
        { type: 'thinking' },
        { type: 'delta', seq: 0, text: 'Hello ' },
        { type: 'delta', seq: 1, text: 'world' },
      ]);

      // Subsequent /btw call sees streamed exchange in shared history
      await btw({ sessionId: 'sess-1', question: 'Follow-up?' });
      expect(sideQuestion).toHaveBeenCalledWith('sess-1', {
        question: 'Follow-up?',
        history: [{ question: 'Explain this', response: 'Hello world' }],
      });
    });

    it('resets partial streamed text and emits synthetic notice on mid-stream API failure', async () => {
      const events: BtwGenerationStreamEvent[] = [];
      const { genStart } = setup({
        emitGenerationEvent: async (_sid, _reqId, event) => {
          events.push(event);
        },
        runBtwStream: async (_sid, req) => {
          req.onDelta('Partial answer');
          return {
            textContent: '(API error: connection reset)',
            synthetic: true,
            model: 'qwen3-coder',
          };
        },
      });

      await genStart({
        sessionId: 'sess-1',
        requestId: 'req-err',
        prompt: 'Explain this',
        purpose: 'btw',
      });

      expect(events).toEqual([
        { type: 'started', model: 'qwen3-coder', modelSource: 'main' },
        { type: 'delta', seq: 0, text: 'Partial answer' },
        { type: 'reset' },
        { type: 'delta', seq: 1, text: '(API error: connection reset)' },
      ]);
    });

    it('cancels an in-flight btw stream cleanly via generation/cancel', async () => {
      let aborted = false;
      let markStarted!: () => void;
      const startedStream = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      let releaseStream!: () => void;
      const done = new Promise<void>((resolve) => {
        releaseStream = resolve;
      });
      const { genStart, genCancel } = setup({
        runBtwStream: async (_sid, req) =>
          new Promise((_resolve, reject) => {
            markStarted();
            req.signal.addEventListener('abort', () => {
              aborted = true;
              reject(new DOMException('Aborted', 'AbortError'));
              releaseStream();
            });
          }),
      });

      const startPromise = genStart({
        sessionId: 'sess-1',
        requestId: 'req-cancel',
        prompt: 'Slow question',
        purpose: 'btw',
      });
      await startedStream;
      const cancelRes = await genCancel({
        sessionId: 'sess-1',
        requestId: 'req-cancel',
      });
      await done;

      expect(aborted).toBe(true);
      expect(cancelRes).toEqual({
        sessionId: 'sess-1',
        requestId: 'req-cancel',
        cancelled: true,
      });
      await expect(startPromise).resolves.toEqual({
        sessionId: 'sess-1',
        requestId: 'req-cancel',
        cancelled: true,
      });
    });

    it('returns -32601 for non-btw generation purposes', async () => {
      const { genStart } = setup();
      await expect(
        genStart({
          sessionId: 'sess-1',
          requestId: 'req-1',
          prompt: 'Write a poem',
        }),
      ).rejects.toMatchObject({ code: -32601 });
    });
  });

  describe('qwen/control/session/recap', () => {
    it('runs summary inference, extracts <recap> tag, and caches automatic triggers', async () => {
      const runRecapInference = vi.fn(async () => ({
        text: 'Thinking...\n<recap>Fixed the retry bug. Next: run integration tests.</recap>',
      }));
      const { recap } = setup({ runRecapInference });

      const first = await recap({ sessionId: 'sess-1', trigger: 'automatic' });
      expect(first).toMatchObject({
        sessionId: 'sess-1',
        recap: 'Fixed the retry bug. Next: run integration tests.',
        outcome: 'success',
      });
      expect(typeof first['contentVersion']).toBe('string');

      const second = await recap({ sessionId: 'sess-1', trigger: 'automatic' });
      expect(second).toEqual(first);
      expect(runRecapInference).toHaveBeenCalledTimes(1);

      // Manual trigger re-runs inference instead of reusing automatic cache
      await recap({ sessionId: 'sess-1' });
      expect(runRecapInference).toHaveBeenCalledTimes(2);
    });

    it('returns insufficient_context when fewer than 2 visible dialog messages exist', async () => {
      const { recap } = setup({
        getConversationMessages: () => [makeUserMessage('Only one message')],
      });
      expect(await recap({ sessionId: 'sess-1' })).toEqual({
        sessionId: 'sess-1',
        recap: null,
        outcome: 'insufficient_context',
      });
    });

    it('returns model_unavailable when no model is configured', async () => {
      const { recap } = setup({ getModel: () => undefined });
      expect(await recap({ sessionId: 'sess-1' })).toEqual({
        sessionId: 'sess-1',
        recap: null,
        outcome: 'model_unavailable',
      });
    });

    it('filters tool results, thinking blocks, meta messages, and system reminders', () => {
      const messages: Message[] = [
        makeUserMessage('Ignored meta', { isMeta: true }),
        makeUserMessage(
          '<system-reminder>hidden</system-reminder>Real user prompt',
        ),
        {
          type: 'assistant',
          uuid: 'a-1',
          timestamp: new Date().toISOString(),
          message: {
            id: 'm1',
            type: 'message',
            role: 'assistant',
            model: 'qwen3',
            stop_reason: 'tool_use',
            stop_sequence: null,
            content: [
              {
                type: 'thinking',
                thinking: 'secret thought',
                signature: 'sig',
              },
              { type: 'tool_use', id: 'tu-1', name: 'read_file', input: {} },
              { type: 'text', text: 'Visible reply' },
            ],
            container: null,
            context_management: null,
          },
        } as Message,
      ];
      expect(filterRuntimeMessagesToDialog(messages)).toEqual([
        { role: 'user', content: 'Real user prompt' },
        { role: 'assistant', content: 'Visible reply' },
      ]);
      expect(extractRecap('preamble <recap>Unclosed recap text')).toBe(
        'Unclosed recap text',
      );
      expect(extractRecap('No tags at all')).toBe('');
    });
  });

  describe('qwen/control/session/fork_agent', () => {
    it('enforces /subtask preconditions and invokes spawnFork', async () => {
      const spawnFork = vi.fn(async () => ({
        name: 'audit-tests',
        agentId: 'agent-99',
      }));
      const { forkAgent } = setup({ spawnFork });

      const result = await forkAgent({
        sessionId: 'sess-1',
        directive: '  Audit the auth tests  ',
      });
      expect(spawnFork).toHaveBeenCalledWith('sess-1', 'Audit the auth tests');
      expect(result).toEqual({
        sessionId: 'sess-1',
        description: 'Audit the auth tests',
        launched: true,
      });
    });

    it('rejects when model, agent sessions, system prompt, history, or fork depth fail', async () => {
      const cases: Array<{
        label: string;
        patch: Partial<
          ReturnType<SessionSideActionsHost['getForkPreconditions']>
        >;
        expected: RegExp;
      }> = [
        {
          label: 'no model',
          patch: { model: undefined },
          expected: /No model configured/,
        },
        {
          label: 'agent sessions disabled',
          patch: { agentSessionsEnabled: false },
          expected: /agent sessions, which are disabled/,
        },
        {
          label: 'no rendered system prompt',
          patch: { hasRenderedSystemPrompt: false },
          expected: /first conversation turn/,
        },
        {
          label: 'empty history',
          patch: { messages: [] },
          expected: /first conversation turn/,
        },
        {
          label: 'inside forked worker',
          patch: { isInForkChild: true },
          expected: /inside a forked worker/,
        },
      ];

      for (const c of cases) {
        const { forkAgent } = setup({
          getForkPreconditions: () => ({
            model: 'qwen3-coder',
            agentSessionsEnabled: true,
            hasRenderedSystemPrompt: true,
            messages: [makeUserMessage('hi')],
            isInForkChild: false,
            ...c.patch,
          }),
        });
        await expect(
          forkAgent({ sessionId: 'sess-1', directive: 'do work' }),
        ).rejects.toMatchObject({
          code: -32602,
          message: expect.stringMatching(c.expected),
        });
      }
    });
  });
});
