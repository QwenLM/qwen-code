/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  AgentSideConnection,
  ClientSideConnection,
  ndJsonStream,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
} from '@agentclientprotocol/sdk';
import type { ToolAskUserQuestionConfirmationDetails } from '@qwen-code/qwen-code-core';
import { parseAnswerQuestionIndex } from '@qwen-code/qwen-code-core/permissions/trusted-user-answers.js';
import { ToolConfirmationOutcome } from '@qwen-code/qwen-code-core/tools/tools.js';
import {
  buildAskUserElicitationRequest,
  createElicitationWithAbort,
  hasStructuredQuestionsCapability,
  QWEN_STRUCTURED_QUESTIONS_CAPABILITY_KEY,
  resolveAskUserElicitationResult,
  shouldUseFormElicitationForAskUser,
  supportsFormElicitation,
  tryAskUserQuestionViaElicitation,
} from './ask-user-elicitation.js';
import { SessionPermissionQueue } from './session-permission-queue.js';

function createDetails(
  questions: ToolAskUserQuestionConfirmationDetails['questions'],
  title = 'Please answer the following question(s):',
): ToolAskUserQuestionConfirmationDetails {
  return {
    type: 'ask_user_question',
    title,
    questions,
    onConfirm: vi.fn().mockResolvedValue(undefined),
  };
}

describe('ask-user-elicitation', () => {
  describe('capability hierarchy', () => {
    it('detects Qwen structured questions capability via clientCapabilities._meta', () => {
      expect(hasStructuredQuestionsCapability(undefined)).toBe(false);
      expect(hasStructuredQuestionsCapability({})).toBe(false);
      expect(
        hasStructuredQuestionsCapability({
          _meta: { [QWEN_STRUCTURED_QUESTIONS_CAPABILITY_KEY]: false },
        }),
      ).toBe(false);
      expect(
        hasStructuredQuestionsCapability({
          _meta: { [QWEN_STRUCTURED_QUESTIONS_CAPABILITY_KEY]: true },
        }),
      ).toBe(true);
    });

    it('detects standard ACP form elicitation capability', () => {
      expect(supportsFormElicitation(undefined)).toBe(false);
      expect(supportsFormElicitation({})).toBe(false);
      expect(supportsFormElicitation({ elicitation: null })).toBe(false);
      expect(supportsFormElicitation({ elicitation: { form: null } })).toBe(
        false,
      );
      expect(supportsFormElicitation({ elicitation: { url: {} } })).toBe(false);
      expect(supportsFormElicitation({ elicitation: {} })).toBe(true);
      expect(supportsFormElicitation({ elicitation: { form: {} } })).toBe(true);
      expect(
        supportsFormElicitation({ elicitation: { form: {}, url: {} } }),
      ).toBe(true);
    });

    it('keeps Qwen rich clients on structured questions even when elicitation.form is advertised', () => {
      expect(
        shouldUseFormElicitationForAskUser({
          elicitation: { form: {} },
          _meta: { [QWEN_STRUCTURED_QUESTIONS_CAPABILITY_KEY]: true },
        }),
      ).toBe(false);
      expect(
        shouldUseFormElicitationForAskUser({
          elicitation: { form: {} },
        }),
      ).toBe(true);
      expect(shouldUseFormElicitationForAskUser({})).toBe(false);
    });
  });

  describe('buildAskUserElicitationRequest', () => {
    it('builds a valid ACP form elicitation schema for single-select, multi-select, and multi-question prompts', () => {
      const details = createDetails([
        {
          header: 'Library',
          question: 'Which date library should we use?',
          options: [
            {
              label: 'date-fns (Recommended)',
              description: 'Lightweight modular helpers',
              recommended: true,
            },
            {
              label: 'dayjs',
              description: 'Minimal Moment-compatible API',
            },
          ],
          multiSelect: false,
        },
        {
          header: 'Features',
          question: 'Which features should be enabled?',
          options: [
            { label: 'Dark mode', description: 'Enable dark theme' },
            { label: 'Shortcuts', description: 'Enable keyboard shortcuts' },
            { label: 'Dark mode', description: 'Duplicate label ignored' },
          ],
          multiSelect: true,
        },
      ]);

      const request = buildAskUserElicitationRequest(
        'session-1',
        'call-1',
        details,
      );

      expect(request).toEqual({
        mode: 'form',
        sessionId: 'session-1',
        toolCallId: 'call-1',
        message: 'Please answer the following question(s):',
        requestedSchema: {
          type: 'object',
          title: 'Please answer the following question(s):',
          required: ['q0', 'q1'],
          properties: {
            q0: {
              type: 'string',
              title: 'Library',
              description:
                'Which date library should we use?\ndate-fns (Recommended): Lightweight modular helpers\ndayjs: Minimal Moment-compatible API',
              oneOf: [
                {
                  const: 'date-fns (Recommended)',
                  title: 'date-fns (Recommended)',
                },
                {
                  const: 'dayjs',
                  title: 'dayjs',
                },
              ],
            },
            q1: {
              type: 'array',
              title: 'Features',
              description:
                'Which features should be enabled?\nDark mode: Enable dark theme\nShortcuts: Enable keyboard shortcuts',
              minItems: 1,
              maxItems: 2,
              items: {
                anyOf: [
                  { const: 'Dark mode', title: 'Dark mode' },
                  { const: 'Shortcuts', title: 'Shortcuts' },
                ],
              },
            },
          },
        },
        _meta: {
          toolName: 'ask_user_question',
        },
      });
    });

    it('falls back to a plain string property when a question has no options', () => {
      const details = createDetails([
        {
          header: 'Reason',
          question: 'Why are you making this change?',
          options: [],
        },
      ]);

      const request = buildAskUserElicitationRequest(
        'session-2',
        'call-2',
        details,
      );

      expect(request.mode).toBe('form');
      if (request.mode !== 'form') return;
      expect(request.requestedSchema.properties?.['q0']).toEqual({
        type: 'string',
        title: 'Reason',
        description: 'Why are you making this change?',
      });
    });

    it('passes SDK 0.22.1 wire validation end-to-end across AgentSideConnection and ClientSideConnection', async () => {
      const clientToAgent = new TransformStream<Uint8Array, Uint8Array>();
      const agentToClient = new TransformStream<Uint8Array, Uint8Array>();

      const receivedRequests: CreateElicitationRequest[] = [];
      new ClientSideConnection(
        () => ({
          requestPermission: async () => ({
            outcome: { outcome: 'cancelled' },
          }),
          sessionUpdate: async () => {},
          unstable_createElicitation: async (params) => {
            receivedRequests.push(params);
            return {
              action: 'accept',
              content: {
                q0: 'Vitest',
                q1: ['Linux', 'macOS'],
              },
            };
          },
        }),
        ndJsonStream(clientToAgent.writable, agentToClient.readable),
      );

      const agentConn = new AgentSideConnection(
        () => ({
          initialize: async () => ({ protocolVersion: 1 }),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: 'session-wire' }),
          prompt: async () => ({ stopReason: 'end_turn' }),
          cancel: async () => {},
        }),
        ndJsonStream(agentToClient.writable, clientToAgent.readable),
      );

      const details = createDetails([
        {
          header: 'Runner',
          question: 'Which test runner?',
          options: [
            { label: 'Vitest', description: 'Fast', recommended: true },
            { label: 'Jest', description: 'Legacy' },
          ],
          multiSelect: false,
        },
        {
          header: 'OS',
          question: 'Which platforms?',
          options: [
            { label: 'Linux', description: 'Linux' },
            { label: 'macOS', description: 'macOS' },
          ],
          multiSelect: true,
        },
      ]);

      const result = await tryAskUserQuestionViaElicitation({
        sessionId: 'session-wire',
        toolCallId: 'call-wire',
        details,
        signal: new AbortController().signal,
        requestElicitation: (req, sig) =>
          createElicitationWithAbort(agentConn, req, sig),
      });

      expect(receivedRequests).toHaveLength(1);
      expect(result).toEqual({
        outcome: ToolConfirmationOutcome.ProceedOnce,
        answers: {
          '0': 'Vitest',
          '1': 'Linux, macOS',
        },
      });
    });
  });

  describe('resolveAskUserElicitationResult', () => {
    const questions: ToolAskUserQuestionConfirmationDetails['questions'] = [
      {
        header: 'Library',
        question: 'Which library?',
        options: [
          { label: 'date-fns', description: 'Modular' },
          { label: 'dayjs', description: 'Small' },
        ],
      },
      {
        header: 'Features',
        question: 'Which features?',
        options: [
          { label: 'Dark mode', description: 'Theme' },
          { label: 'Shortcuts', description: 'Keys' },
        ],
        multiSelect: true,
      },
    ];

    it('maps accepted single-select and multi-select responses to parseAnswerQuestionIndex keys', () => {
      const response: CreateElicitationResponse = {
        action: 'accept',
        content: {
          q0: 'date-fns',
          q1: ['Dark mode', 'Shortcuts'],
        },
      };

      const resolved = resolveAskUserElicitationResult(questions, response);
      expect(resolved).toEqual({
        outcome: ToolConfirmationOutcome.ProceedOnce,
        answers: {
          '0': 'date-fns',
          '1': 'Dark mode, Shortcuts',
        },
      });
      for (const key of Object.keys(resolved!.answers!)) {
        expect(parseAnswerQuestionIndex(key, questions.length)).toBeDefined();
      }
    });

    it('maps decline and cancel responses to Cancel without falling back', () => {
      expect(
        resolveAskUserElicitationResult(questions, { action: 'decline' }),
      ).toEqual({
        outcome: ToolConfirmationOutcome.Cancel,
      });
      expect(
        resolveAskUserElicitationResult(questions, { action: 'cancel' }),
      ).toEqual({
        outcome: ToolConfirmationOutcome.Cancel,
      });
    });

    it('returns undefined for malformed responses', () => {
      expect(resolveAskUserElicitationResult(questions, null)).toBeUndefined();
    });

    it('routes an accepted form with a missing or invalid answer to the fallback', () => {
      // No content at all, although every question is required.
      expect(
        resolveAskUserElicitationResult(questions, { action: 'accept' }),
      ).toBeUndefined();
      // One required key absent while the other answer is valid.
      expect(
        resolveAskUserElicitationResult(questions, {
          action: 'accept',
          content: { q1: ['Dark mode'] },
        }),
      ).toBeUndefined();
      // Blank single-select answer and an empty multi-select entry.
      expect(
        resolveAskUserElicitationResult(questions, {
          action: 'accept',
          content: { q0: '   ', q1: ['', 'Dark mode'] },
        }),
      ).toBeUndefined();
      // Values outside the offered choices, one question at a time so the
      // single-select and the multi-select label check are each pinned alone.
      expect(
        resolveAskUserElicitationResult(questions, {
          action: 'accept',
          content: { q0: 'moment', q1: ['Dark mode'] },
        }),
      ).toBeUndefined();
      expect(
        resolveAskUserElicitationResult(questions, {
          action: 'accept',
          content: { q0: 'date-fns', q1: ['Dark mode', 'Notifications'] },
        }),
      ).toBeUndefined();
      // More entries than the generated maxItems allows, even when every entry
      // repeats an offered label.
      expect(
        resolveAskUserElicitationResult(questions, {
          action: 'accept',
          content: {
            q0: 'date-fns',
            q1: ['Dark mode', 'Shortcuts', 'Dark mode'],
          },
        }),
      ).toBeUndefined();
      // Scalars are never coerced into an answer.
      expect(
        resolveAskUserElicitationResult(questions, {
          action: 'accept',
          content: { q0: 1, q1: true },
        }),
      ).toBeUndefined();
    });

    it('accepts a non-blank free-text answer and rejects a blank one', () => {
      const freeText: ToolAskUserQuestionConfirmationDetails['questions'] = [
        { header: 'Reason', question: 'Why?', options: [] },
      ];

      expect(
        resolveAskUserElicitationResult(freeText, {
          action: 'accept',
          content: { q0: 'unblocking the release' },
        }),
      ).toEqual({
        outcome: ToolConfirmationOutcome.ProceedOnce,
        answers: { '0': 'unblocking the release' },
      });
      expect(
        resolveAskUserElicitationResult(freeText, {
          action: 'accept',
          content: { q0: '   ' },
        }),
      ).toBeUndefined();
    });
  });

  describe('tryAskUserQuestionViaElicitation', () => {
    const details = createDetails([
      {
        header: 'Color',
        question: 'Pick a color',
        options: [
          { label: 'Red', description: 'Warm' },
          { label: 'Blue', description: 'Cool' },
        ],
      },
    ]);

    it('returns undefined on non-abort runtime errors so the caller falls back to requestPermission', async () => {
      const logWarn = vi.fn();
      const result = await tryAskUserQuestionViaElicitation({
        sessionId: 'session-1',
        toolCallId: 'call-1',
        details,
        signal: new AbortController().signal,
        requestElicitation: vi
          .fn()
          .mockRejectedValue(new Error('Method not found')),
        logWarn,
      });

      expect(result).toBeUndefined();
      expect(logWarn).toHaveBeenCalledOnce();
    });

    it('rethrows abort errors without falling back', async () => {
      const controller = new AbortController();
      controller.abort(new Error('turn aborted'));

      await expect(
        tryAskUserQuestionViaElicitation({
          sessionId: 'session-1',
          toolCallId: 'call-1',
          details,
          signal: controller.signal,
          requestElicitation: (req, sig) =>
            createElicitationWithAbort(
              { unstable_createElicitation: vi.fn() },
              req,
              sig,
            ),
        }),
      ).rejects.toThrow('turn aborted');
    });

    it('returns undefined when the client does not implement unstable_createElicitation', async () => {
      const result = await tryAskUserQuestionViaElicitation({
        sessionId: 'session-1',
        toolCallId: 'call-1',
        details,
        signal: new AbortController().signal,
        requestElicitation: (req, sig) =>
          createElicitationWithAbort({}, req, sig),
      });

      expect(result).toBeUndefined();
    });
  });

  describe('SessionPermissionQueue.runElicitation', () => {
    it('serializes elicitations with permissions, tracks pending state, and releases on abort', async () => {
      const queue = new SessionPermissionQueue();
      const order: string[] = [];

      let resolveFirst!: (value: CreateElicitationResponse) => void;
      const firstPromise = new Promise<CreateElicitationResponse>((resolve) => {
        resolveFirst = resolve;
      });

      const firstSettled = vi.fn();
      const secondSettled = vi.fn();

      const first = queue.runElicitation(
        {
          unstable_createElicitation: vi.fn().mockImplementation(() => {
            order.push('elicit:start');
            return firstPromise;
          }),
        },
        buildAskUserElicitationRequest(
          'session-1',
          'call-1',
          createDetails([
            {
              header: 'Color',
              question: 'Pick a color',
              options: [{ label: 'Blue', description: 'Cool' }],
            },
          ]),
        ),
        new AbortController().signal,
        firstSettled,
      );

      expect(queue.hasPending()).toBe(true);

      const second = queue.run(
        {
          requestPermission: vi.fn().mockImplementation(async () => {
            order.push('permission:start');
            return {
              outcome: {
                outcome: 'selected' as const,
                optionId: ToolConfirmationOutcome.ProceedOnce,
              },
            };
          }),
        },
        {
          sessionId: 'session-1',
          options: [],
          toolCall: { toolCallId: 'call-2', status: 'pending' },
        },
        new AbortController().signal,
        secondSettled,
      );

      await Promise.resolve();
      expect(order).toEqual(['elicit:start']);

      resolveFirst({ action: 'accept', content: { q0: 'Blue' } });
      await expect(first).resolves.toEqual({
        action: 'accept',
        content: { q0: 'Blue' },
      });
      await second;

      expect(order).toEqual(['elicit:start', 'permission:start']);
      expect(queue.hasPending()).toBe(false);
      expect(firstSettled).toHaveBeenCalledOnce();
      expect(secondSettled).toHaveBeenCalledOnce();
    });

    it('aborts an in-flight elicitation and lets queued prompts proceed', async () => {
      const queue = new SessionPermissionQueue();
      const controller = new AbortController();

      const pending = queue.runElicitation(
        {
          unstable_createElicitation: vi
            .fn()
            .mockReturnValue(new Promise(() => {})),
        },
        buildAskUserElicitationRequest(
          'session-1',
          'call-1',
          createDetails([
            {
              header: 'Color',
              question: 'Pick a color',
              options: [{ label: 'Blue', description: 'Cool' }],
            },
          ]),
        ),
        controller.signal,
        vi.fn(),
      );

      const followUp = queue.run(
        {
          requestPermission: vi.fn().mockResolvedValue({
            outcome: {
              outcome: 'selected',
              optionId: ToolConfirmationOutcome.ProceedOnce,
            },
          }),
        },
        {
          sessionId: 'session-1',
          options: [],
          toolCall: { toolCallId: 'call-2', status: 'pending' },
        },
        new AbortController().signal,
        vi.fn(),
      );

      controller.abort(new Error('cancelled'));
      await expect(pending).rejects.toThrow('cancelled');
      await expect(followUp).resolves.toEqual({
        outcome: {
          outcome: 'selected',
          optionId: ToolConfirmationOutcome.ProceedOnce,
        },
      });
      expect(queue.hasPending()).toBe(false);
    });

    it('keeps a queued abort from letting the next prompt overtake the active one', async () => {
      const queue = new SessionPermissionQueue();
      const order: string[] = [];
      const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
      const elicitationParams = buildAskUserElicitationRequest(
        'session-1',
        'call-1',
        createDetails([
          {
            header: 'Color',
            question: 'Pick a color',
            options: [{ label: 'Blue', description: 'Cool' }],
          },
        ]),
      );
      const accepted = {
        outcome: {
          outcome: 'selected' as const,
          optionId: ToolConfirmationOutcome.ProceedOnce,
        },
      };

      let resolveActive!: (value: CreateElicitationResponse) => void;
      const active = queue.runElicitation(
        {
          unstable_createElicitation: vi.fn().mockImplementation(() => {
            order.push('active:start');
            return new Promise<CreateElicitationResponse>((resolve) => {
              resolveActive = resolve;
            });
          }),
        },
        elicitationParams,
        new AbortController().signal,
        vi.fn(),
      );

      const waitingController = new AbortController();
      const waiting = queue.runElicitation(
        {
          unstable_createElicitation: vi.fn().mockImplementation(() => {
            order.push('waiting:start');
            return Promise.resolve({
              action: 'accept',
              content: { q0: 'Blue' },
            });
          }),
        },
        elicitationParams,
        waitingController.signal,
        vi.fn(),
      );

      const third = queue.run(
        {
          requestPermission: vi.fn().mockImplementation(async () => {
            order.push('third:start');
            return accepted;
          }),
        },
        {
          sessionId: 'session-1',
          options: [],
          toolCall: { toolCallId: 'call-3', status: 'pending' },
        },
        new AbortController().signal,
        vi.fn(),
      );

      await flush();
      expect(order).toEqual(['active:start']);

      // Cancel the queued prompt while the first one is still on screen.
      waitingController.abort(new Error('cancelled'));
      await expect(waiting).rejects.toThrow('cancelled');
      await flush();
      expect(order).toEqual(['active:start']);

      resolveActive({ action: 'accept', content: { q0: 'Blue' } });
      await expect(active).resolves.toEqual({
        action: 'accept',
        content: { q0: 'Blue' },
      });
      await expect(third).resolves.toEqual(accepted);
      // The cancelled prompt never reached the wire, and the third prompt
      // started only after the active one finished.
      expect(order).toEqual(['active:start', 'third:start']);
      expect(queue.hasPending()).toBe(false);
    });

    it('aborts a queued prompt when answering the active one closes the session', async () => {
      const queue = new SessionPermissionQueue();
      const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
      const queuedController = new AbortController();
      const elicitationParams = buildAskUserElicitationRequest(
        'session-1',
        'call-1',
        createDetails([
          {
            header: 'Color',
            question: 'Pick a color',
            options: [{ label: 'Blue', description: 'Cool' }],
          },
        ]),
      );

      let resolveActive!: (value: CreateElicitationResponse) => void;
      const activeResponse = new Promise<CreateElicitationResponse>(
        (resolve) => {
          resolveActive = resolve;
        },
      );
      const active = queue.runElicitation(
        {
          unstable_createElicitation: vi.fn().mockReturnValue(activeResponse),
        },
        elicitationParams,
        new AbortController().signal,
        vi.fn(),
      );

      // A closing session handles the answer in the continuation that awaited
      // it, so that is where the prompts still queued behind it get aborted.
      const closing = active.then(() => {
        queuedController.abort(new Error('session closed'));
      });

      const queuedRequest = vi.fn();
      const queued = queue.runElicitation(
        { unstable_createElicitation: queuedRequest },
        elicitationParams,
        queuedController.signal,
        vi.fn(),
      );

      await flush();
      // The second prompt is still waiting behind the first one.
      expect(queuedRequest).not.toHaveBeenCalled();

      resolveActive({ action: 'accept', content: { q0: 'Blue' } });
      await closing;
      await expect(queued).rejects.toThrow('session closed');
      await flush();
      // The queued prompt is cancelled before it can reach the wire.
      expect(queuedRequest).not.toHaveBeenCalled();
      expect(queue.hasPending()).toBe(false);
    });
  });
});
