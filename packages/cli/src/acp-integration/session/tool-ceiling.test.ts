/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  AgentSideConnection,
  ClientSideConnection,
  ndJsonStream,
  type Agent,
} from '@agentclientprotocol/sdk';
import { USER_CANCEL_ABORT_REASON } from '@qwen-code/acp-bridge/bridgeTypes';
import {
  agentMessageChunks,
  createEmptyStream,
  createOpenStream,
  mockChat,
  mockChatRecordingService,
  mockConfig,
  mockGoalRuntime,
  mockLlmClient,
  mockClient,
  mockSettings,
  session,
  setupSessionTests,
} from './__tests__/session-test-fixture.js';
import * as core from '@qwen-code/qwen-code-core';
import { AnthropicContentConverter } from '@qwen-code/qwen-code-core/core/anthropicContentGenerator/converter.js';
import { FinishReason } from '@qwen-code/qwen-code-core/core/genai-compat.js';
import {
  ResponsesStreamState,
  convertResponsesEventToGemini,
} from '@qwen-code/qwen-code-core/core/openaiResponsesContentGenerator/responses-converter.js';
import { mergeStreamResponses } from '@qwen-code/qwen-code-core/core/openaiResponsesContentGenerator/responses-pipeline.js';
import { OpenAIContentConverter } from '@qwen-code/qwen-code-core/core/openaiContentGenerator/converter.js';
import { runRestrictedTurn, validateToolCeiling } from './tool-ceiling.js';

const plain = {
  sessionId: 'test-session-id',
  prompt: [{ type: 'text' as const, text: 'summarize' }],
};
const restricted = {
  ...plain,
  _meta: { 'qwen.toolCeiling': 'deny-all-tools' },
};
const answer = {
  candidates: [
    {
      content: { parts: [{ text: 'done' }] },
      finishReason: FinishReason.STOP,
    },
  ],
};
const call = { name: 'read_file', args: {}, id: 'one' };
const rawResponsesWithFunctionCallMissingDone = () => {
  const state = new ResponsesStreamState();
  const delta = convertResponsesEventToGemini(
    {
      event: 'response.output_text.delta',
      data: { delta: 'resp-text' },
    },
    'fake-model',
    state,
  );
  const final = convertResponsesEventToGemini(
    {
      event: 'response.completed',
      data: {
        response: {
          id: 'resp_1',
          output: [
            {
              type: 'message',
              id: 'msg_1',
              role: 'assistant',
              content: [{ type: 'output_text', text: 'resp-text' }],
            },
            {
              type: 'function_call',
              id: 'fc_1',
              call_id: 'call_1',
              name: 'read_file',
              arguments: '{}',
            },
          ],
        },
      },
    },
    'fake-model',
    state,
  );
  return mergeStreamResponses([delta!, final!]);
};
const rawResponsesIncompleteTimeout = () => {
  const state = new ResponsesStreamState();
  const delta = convertResponsesEventToGemini(
    {
      event: 'response.output_text.delta',
      data: { delta: 'resp-partial' },
    },
    'fake-model',
    state,
  );
  const final = convertResponsesEventToGemini(
    {
      event: 'response.incomplete',
      data: {
        response: {
          id: 'resp_1',
          incomplete_details: { reason: 'timeout' },
        },
      },
    },
    'fake-model',
    state,
  );
  return mergeStreamResponses([delta!, final!]);
};
const rawAnthropicToolUseTextOnly = () =>
  new AnthropicContentConverter('claude-test').convertAnthropicResponseToLlm({
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'claude-test',
    content: [{ type: 'text', text: 'anthropic-partial' }],
    stop_reason: 'tool_use',
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  } as never);
const rawResponsesToolEventOnly =
  (
    event:
      | 'response.function_call_arguments.delta'
      | 'response.function_call_arguments.done'
      | 'response.custom_tool_call_input.delta'
      | 'response.custom_tool_call_input.done',
  ) =>
  () => {
    const state = new ResponsesStreamState();
    const delta = convertResponsesEventToGemini(
      {
        event: 'response.output_text.delta',
        data: { delta: 'resp-event-text' },
      },
      'fake-model',
      state,
    );
    convertResponsesEventToGemini(
      {
        event,
        data: {
          output_index: 0,
          item_id: 'fc_1',
          delta: '{}',
          arguments: '{}',
          input: 'ls',
        },
      },
      'fake-model',
      state,
    );
    const final = convertResponsesEventToGemini(
      {
        event: 'response.completed',
        data: {
          response: {
            id: 'resp_1',
            output: [
              {
                type: 'message',
                id: 'msg_1',
                role: 'assistant',
                content: [{ type: 'output_text', text: 'resp-event-text' }],
              },
            ],
          },
        },
      },
      'fake-model',
      state,
    );
    return mergeStreamResponses([delta!, final!]);
  };
const protocolRawResponses = [
  [
    'Responses completed function_call without done',
    rawResponsesWithFunctionCallMissingDone,
  ],
  ['Responses incomplete unknown reason', rawResponsesIncompleteTimeout],
  ['Anthropic tool_use with text only', rawAnthropicToolUseTextOnly],
  [
    'Responses function_call_arguments.delta only',
    rawResponsesToolEventOnly('response.function_call_arguments.delta'),
  ],
  [
    'Responses function_call_arguments.done only',
    rawResponsesToolEventOnly('response.function_call_arguments.done'),
  ],
  [
    'Responses custom_tool_call_input.delta only',
    rawResponsesToolEventOnly('response.custom_tool_call_input.delta'),
  ],
  [
    'Responses custom_tool_call_input.done only',
    rawResponsesToolEventOnly('response.custom_tool_call_input.done'),
  ],
] as const;
const rawOpenAI = (
  choice: Record<string, unknown> | Array<Record<string, unknown>>,
) =>
  OpenAIContentConverter.convertOpenAIResponseToLlm(
    {
      id: 'chatcmpl',
      object: 'chat.completion',
      created: 1,
      model: 'fake-model',
      choices: (Array.isArray(choice) ? choice : [choice]).map((item, i) => ({
        index: i,
        ...item,
      })),
    } as never,
    {
      model: 'fake-model',
      modalities: { image: false, pdf: false, audio: false, video: false },
      startTime: 0,
    },
  );

describe('native ACP per-prompt tool ceiling', () => {
  setupSessionTests();
  const generateContent = vi.fn();
  const recordAssistantTurn = vi.fn();
  beforeEach(() => {
    generateContent.mockReset().mockResolvedValue(answer);
    recordAssistantTurn.mockReset();
    mockConfig.getSessionExecutionEngine = vi.fn().mockReturnValue('legacy');
    Object.assign(mockLlmClient, { generateContent });
    Object.assign(mockChatRecordingService, { recordAssistantTurn });
    mockChat.sendMessageStream = vi
      .fn()
      .mockImplementation(async () => createEmptyStream());
  });

  it('sends only text without declarations, commits both sides and leaves the next prompt ordinary', async () => {
    const history = [{ role: 'model', parts: [{ text: 'prior' }] }];
    vi.mocked(mockChat.getHistory).mockReturnValue(history);
    await expect(session.prompt(restricted)).resolves.toMatchObject({
      stopReason: 'end_turn',
    });
    expect(generateContent).toHaveBeenCalledWith(
      [
        ...history,
        expect.objectContaining({
          role: 'user',
          parts: [{ text: 'summarize' }],
        }),
      ],
      { tools: [] },
      expect.any(AbortSignal),
      expect.any(String),
      expect.any(String),
      false,
    );
    expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
    expect(mockChat.addHistory).toHaveBeenCalledTimes(2);
    expect(recordAssistantTurn).toHaveBeenCalledWith(
      expect.objectContaining({ message: [{ text: 'done' }] }),
    );
    expect(agentMessageChunks()).toContain('done');
    await session.prompt(plain);
    expect(mockChat.sendMessageStream).toHaveBeenCalledOnce();
    expect(generateContent).toHaveBeenCalledOnce();
  });

  it.each([
    ['MAX_TOKENS', 'partial'],
    ['SAFETY', 'filtered'],
    [undefined, 'missing-finish'],
  ])(
    'rejects an abnormal finish reason %s before committing or emitting',
    async (finishReason, text) => {
      generateContent.mockResolvedValueOnce({
        candidates: [
          {
            content: { parts: [{ text }] },
            ...(finishReason ? { finishReason } : {}),
          },
        ],
      });
      await expect(session.prompt(restricted)).rejects.toMatchObject({
        code: -32000,
      });
      expect(mockChat.addHistory).not.toHaveBeenCalled();
      expect(mockChatRecordingService.recordUserMessage).not.toHaveBeenCalled();
      expect(recordAssistantTurn).not.toHaveBeenCalled();
      expect(agentMessageChunks().join('')).toBe('');
      await session.prompt(plain);
      expect(mockChat.sendMessageStream).toHaveBeenCalledOnce();
    },
  );

  it.each([
    [
      'empty text',
      {
        candidates: [
          {
            content: { parts: [{ text: '' }] },
            finishReason: FinishReason.STOP,
          },
        ],
      },
    ],
    [
      'whitespace-only text',
      {
        candidates: [
          {
            content: { parts: [{ text: ' \n\t' }] },
            finishReason: FinishReason.STOP,
          },
        ],
      },
    ],
    [
      'thought-only text',
      {
        candidates: [
          {
            content: { parts: [{ text: 'hidden', thought: true }] },
            finishReason: FinishReason.STOP,
          },
        ],
      },
    ],
    [
      'missing parts',
      {
        candidates: [{ finishReason: FinishReason.STOP }],
      },
    ],
  ])(
    'rejects an answerless response (%s) before committing or emitting',
    async (_label, response) => {
      generateContent.mockResolvedValueOnce(response);
      await expect(session.prompt(restricted)).rejects.toMatchObject({
        code: -32000,
      });
      expect(mockChat.addHistory).not.toHaveBeenCalled();
      expect(mockChatRecordingService.recordUserMessage).not.toHaveBeenCalled();
      expect(recordAssistantTurn).not.toHaveBeenCalled();
      expect(agentMessageChunks().join('')).toBe('');
      await session.prompt(plain);
      expect(mockChat.sendMessageStream).toHaveBeenCalledOnce();
    },
  );

  it('rejects a ceiling prompt while a goal is active and allows once idle', async () => {
    vi.mocked(mockGoalRuntime.getSnapshot).mockReturnValueOnce({
      v: 2,
      activity: 'active',
      goal: { status: 'active' },
    } as never);
    await expect(session.prompt(restricted)).rejects.toMatchObject({
      code: -32602,
    });
    expect(generateContent).not.toHaveBeenCalled();
    expect(mockChat.addHistory).not.toHaveBeenCalled();
    await expect(session.prompt(restricted)).resolves.toMatchObject({
      stopReason: 'end_turn',
    });
    expect(generateContent).toHaveBeenCalledOnce();
  });

  it.each([
    [
      'missing finish_reason',
      { message: { role: 'assistant', content: 'raw-missing' } },
    ],
    [
      'null finish_reason',
      {
        message: { role: 'assistant', content: 'raw-null' },
        finish_reason: null,
      },
    ],
    [
      'legacy function_call',
      {
        message: {
          role: 'assistant',
          content: 'raw-legacy',
          function_call: { name: 'read_file', arguments: '{}' },
        },
        finish_reason: 'function_call',
      },
    ],
    [
      'multi-candidate second tool_calls',
      [
        {
          message: { role: 'assistant', content: 'first-text' },
          finish_reason: 'stop',
        },
        {
          message: {
            role: 'assistant',
            content: 'second-tool',
            tool_calls: [
              {
                id: 'call_second',
                type: 'function',
                function: { name: 'read_file', arguments: '{}' },
              },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
    ],
    [
      'multi-candidate first tool_calls',
      [
        {
          message: {
            role: 'assistant',
            content: 'first-tool',
            tool_calls: [
              {
                id: 'call_first',
                type: 'function',
                function: { name: 'read_file', arguments: '{}' },
              },
            ],
          },
          finish_reason: 'tool_calls',
        },
        {
          message: { role: 'assistant', content: 'second-text' },
          finish_reason: 'stop',
        },
      ],
    ],
    [
      'multi-candidate second legacy function_call',
      [
        {
          message: { role: 'assistant', content: 'first-text' },
          finish_reason: 'stop',
        },
        {
          message: {
            role: 'assistant',
            content: 'second-legacy',
            function_call: { name: 'read_file', arguments: '{}' },
          },
          finish_reason: 'function_call',
        },
      ],
    ],
    [
      'multi-candidate second length',
      [
        {
          message: { role: 'assistant', content: 'first-text' },
          finish_reason: 'stop',
        },
        {
          message: { role: 'assistant', content: 'second-length' },
          finish_reason: 'length',
        },
      ],
    ],
  ])(
    'rejects raw OpenAI response with %s before committing or emitting',
    async (_label, choice) => {
      generateContent.mockResolvedValueOnce(rawOpenAI(choice));
      await expect(session.prompt(restricted)).rejects.toMatchObject({
        code: -32000,
      });
      expect(mockChat.addHistory).not.toHaveBeenCalled();
      expect(mockChatRecordingService.recordUserMessage).not.toHaveBeenCalled();
      expect(recordAssistantTurn).not.toHaveBeenCalled();
      expect(agentMessageChunks().join('')).toBe('');
      await session.prompt(plain);
      expect(mockChat.sendMessageStream).toHaveBeenCalledOnce();
    },
  );

  it.each(protocolRawResponses)(
    'rejects raw %s response before committing or emitting',
    async (_label, buildResponse) => {
      generateContent.mockResolvedValueOnce(buildResponse());
      await expect(session.prompt(restricted)).rejects.toMatchObject({
        code: -32000,
      });
      expect(mockChat.addHistory).not.toHaveBeenCalled();
      expect(mockChatRecordingService.recordUserMessage).not.toHaveBeenCalled();
      expect(recordAssistantTurn).not.toHaveBeenCalled();
      expect(agentMessageChunks().join('')).toBe('');
      await session.prompt(plain);
      expect(mockChat.sendMessageStream).toHaveBeenCalledOnce();
    },
  );

  it('accepts a raw OpenAI explicit stop response as the control', async () => {
    generateContent.mockResolvedValueOnce(
      rawOpenAI({
        message: { role: 'assistant', content: 'raw-stop' },
        finish_reason: 'stop',
      }),
    );
    await expect(session.prompt(restricted)).resolves.toMatchObject({
      stopReason: 'end_turn',
    });
    expect(agentMessageChunks().join('')).toBe('raw-stop');
    expect(mockChat.addHistory).toHaveBeenCalledTimes(2);
  });

  it.each([
    [
      'null finish reason',
      {
        message: { role: 'assistant', content: 'raw-private' },
        finish_reason: null,
      },
    ],
    [
      'multi-candidate second tool_calls',
      [
        {
          message: { role: 'assistant', content: 'raw-private-first' },
          finish_reason: 'stop',
        },
        {
          message: {
            role: 'assistant',
            content: 'raw-private-tool',
            tool_calls: [
              {
                id: 'call_private',
                type: 'function',
                function: { name: 'read_file', arguments: '{}' },
              },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
    ],
  ])(
    'keeps a private restricted turn incomplete for raw %s responses',
    async (_label, choice) => {
      generateContent.mockResolvedValueOnce(rawOpenAI(choice));
      const flush = vi.fn();
      Object.assign(mockChatRecordingService, { flush });
      const result = await runRestrictedTurn(
        {
          sessionId: 'test-session-id',
          promptId: randomUUID(),
          cwd: process.cwd(),
          runtimeBaseDir: Storage.getRuntimeBaseDir(),
          text: 'raw private',
        },
        {
          getSessionId: () => 'test-session-id',
          getTargetDir: () => process.cwd(),
          getChatRecordingService: () => mockChatRecordingService,
        } as never,
        () => true,
        (request, capture) =>
          session.prompt(
            request,
            undefined,
            undefined,
            undefined,
            undefined,
            capture,
          ),
      );
      expect(result.terminal).toBe('error');
      expect(mockChatRecordingService.recordUserMessage).not.toHaveBeenCalled();
      expect(recordAssistantTurn).not.toHaveBeenCalled();
      expect(flush).not.toHaveBeenCalled();
    },
  );

  it.each(protocolRawResponses)(
    'keeps a private restricted turn incomplete for raw %s response',
    async (_label, buildResponse) => {
      generateContent.mockResolvedValueOnce(buildResponse());
      const flush = vi.fn();
      Object.assign(mockChatRecordingService, { flush });
      const result = await runRestrictedTurn(
        {
          sessionId: 'test-session-id',
          promptId: randomUUID(),
          cwd: process.cwd(),
          runtimeBaseDir: Storage.getRuntimeBaseDir(),
          text: 'protocol private',
        },
        {
          getSessionId: () => 'test-session-id',
          getTargetDir: () => process.cwd(),
          getChatRecordingService: () => mockChatRecordingService,
        } as never,
        () => true,
        (request, capture) =>
          session.prompt(
            request,
            undefined,
            undefined,
            undefined,
            undefined,
            capture,
          ),
      );
      expect(result.terminal).toBe('error');
      expect(mockChatRecordingService.recordUserMessage).not.toHaveBeenCalled();
      expect(recordAssistantTurn).not.toHaveBeenCalled();
      expect(flush).not.toHaveBeenCalled();
    },
  );

  it('suppresses follow-up suggestions for a direct ceiling prompt', async () => {
    (mockSettings as unknown as { merged: { ui?: unknown } }).merged.ui = {
      enableFollowupSuggestions: true,
    };
    vi.mocked(core.generatePromptSuggestion)
      .mockReset()
      .mockResolvedValue({ suggestion: 'Next step' });
    vi.mocked(mockChat.getHistory).mockReturnValue([
      { role: 'user', parts: [{ text: 'hello' }] },
      { role: 'model', parts: [{ text: 'hi back' }] },
    ]);
    await expect(session.prompt(restricted)).resolves.toMatchObject({
      stopReason: 'end_turn',
    });
    await Promise.resolve();
    expect(core.generatePromptSuggestion).not.toHaveBeenCalled();
    expect(mockClient.extNotification).not.toHaveBeenCalledWith(
      'qwen/notify/session/prompt-suggestion',
      expect.anything(),
    );
    await expect(session.prompt(plain)).resolves.toMatchObject({
      stopReason: 'end_turn',
    });
    await vi.waitFor(() =>
      expect(core.generatePromptSuggestion).toHaveBeenCalledOnce(),
    );
    await vi.waitFor(() =>
      expect(mockClient.extNotification).toHaveBeenCalledWith(
        'qwen/notify/session/prompt-suggestion',
        expect.objectContaining({ suggestion: 'Next step' }),
      ),
    );
  });

  it.each([
    { functionCalls: [call] },
    {
      candidates: [
        ...answer.candidates,
        { content: { parts: [{ functionCall: call }] } },
      ],
    },
  ])('never dispatches or records unsolicited calls: %o', async (response) => {
    generateContent.mockResolvedValueOnce(response);
    await expect(session.prompt(restricted)).rejects.toMatchObject({
      code: -32000,
    });
    expect(mockChat.addHistory).not.toHaveBeenCalled();
    expect(mockChatRecordingService.recordUserMessage).not.toHaveBeenCalled();
    expect(recordAssistantTurn).not.toHaveBeenCalled();
    expect(mockClient.requestPermission).not.toHaveBeenCalled();
    expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
    await session.prompt(plain);
    expect(mockChat.sendMessageStream).toHaveBeenCalledOnce();
  });

  it('binds a private prompt to the exact native generation and transcript', async () => {
    const capture = { promptId: 'daemon-request' };
    await session.prompt(
      restricted,
      undefined,
      undefined,
      undefined,
      undefined,
      capture,
    );
    const turnId = generateContent.mock.calls[0]![4];
    expect(turnId).toEqual(expect.any(String));
    expect(turnId).not.toBe(capture.promptId);
    expect(capture).toMatchObject({ turnId, generated: true });
    expect(mockChatRecordingService.recordTurnResult).toHaveBeenCalledWith(
      expect.objectContaining({
        promptId: capture.promptId,
        state: 'completed',
      }),
      turnId,
    );
    expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
    await session.prompt(plain);
    expect(mockChat.sendMessageStream).toHaveBeenCalledOnce();
  });

  it('does not record a private cancellation before the first response', async () => {
    const controller = new AbortController();
    generateContent.mockImplementationOnce(async () => {
      controller.abort(USER_CANCEL_ABORT_REASON);
      throw new Error('Request was aborted.');
    });
    const capture = { promptId: randomUUID() };
    await expect(
      session.prompt(
        restricted,
        undefined,
        controller.signal,
        undefined,
        undefined,
        capture,
      ),
    ).resolves.toMatchObject({ stopReason: 'cancelled' });
    expect(capture).not.toHaveProperty('turnId');
    expect(mockChatRecordingService.recordTurnResult).not.toHaveBeenCalled();
    await session.prompt(
      restricted,
      undefined,
      undefined,
      undefined,
      undefined,
      { promptId: randomUUID() },
    );
    expect(generateContent.mock.calls[1]![4]).toBe(
      generateContent.mock.calls[0]![4],
    );
  });

  it('discards a late result after cancellation', async () => {
    const controller = new AbortController();
    generateContent.mockImplementationOnce(async () => {
      controller.abort();
      return answer;
    });
    await expect(
      session.prompt(restricted, undefined, controller.signal),
    ).resolves.toMatchObject({ stopReason: 'cancelled' });
    expect(mockChat.addHistory).not.toHaveBeenCalled();
    expect(recordAssistantTurn).not.toHaveBeenCalled();
    await session.prompt(plain);
    expect(mockChat.sendMessageStream).toHaveBeenCalledOnce();
  });

  it('settles cancellation when the aborted request rejects', async () => {
    const controller = new AbortController();
    generateContent.mockImplementationOnce(
      (_contents: unknown, _config: unknown, signal: AbortSignal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => reject(new Error('Request was aborted.')),
            { once: true },
          );
        }),
    );
    const pending = session.prompt(restricted, undefined, controller.signal);
    await vi.waitFor(() => expect(generateContent).toHaveBeenCalled());
    controller.abort(USER_CANCEL_ABORT_REASON);
    await expect(pending).resolves.toMatchObject({ stopReason: 'cancelled' });
    expect(mockChat.addHistory).not.toHaveBeenCalled();
    expect(recordAssistantTurn).not.toHaveBeenCalled();
    await session.prompt(plain);
    expect(mockChat.sendMessageStream).toHaveBeenCalledOnce();
  });

  it('settles a superseded request as cancelled when the abort rejects', async () => {
    class APIUserAbortError extends Error {}
    generateContent.mockImplementationOnce(
      (_contents: unknown, _config: unknown, signal: AbortSignal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => reject(new APIUserAbortError('Request was aborted.')),
            { once: true },
          );
        }),
    );
    const superseded = session.prompt(restricted);
    await vi.waitFor(() => expect(generateContent).toHaveBeenCalled());
    const successor = session.prompt(plain);
    await expect(superseded).resolves.toMatchObject({
      stopReason: 'cancelled',
    });
    await expect(successor).resolves.toMatchObject({ stopReason: 'end_turn' });
    expect(mockChat.addHistory).not.toHaveBeenCalled();
    expect(recordAssistantTurn).not.toHaveBeenCalled();
    expect(mockChat.sendMessageStream).toHaveBeenCalledOnce();
  });

  it.each([undefined, null, true, 'allow', 'read-only-workspace', {}, []])(
    'rejects malformed or private-only ceiling %j on public session/prompt',
    async (value) => {
      await expect(
        session.prompt({ ...plain, _meta: { 'qwen.toolCeiling': value } }),
      ).rejects.toMatchObject({ code: -32602 });
      expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
      expect(generateContent).not.toHaveBeenCalled();
    },
  );

  it('rejects an invalid private ceiling on a restricted request before dispatch', async () => {
    const capture = {
      promptId: randomUUID(),
      ceiling: 'allow-all' as never,
    };
    await expect(
      session.prompt(
        restricted,
        undefined,
        undefined,
        undefined,
        undefined,
        capture,
      ),
    ).rejects.toMatchObject({ code: -32602 });
    expect(mockChat.addHistory).not.toHaveBeenCalled();
    expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
    expect(generateContent).not.toHaveBeenCalled();
  });

  it('validates optional ceiling on private runRestrictedTurn and executes read-only-workspace via capture', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'tc-ro-'));
    onTestFinished(() => rmSync(ws, { recursive: true, force: true }));
    writeFileSync(join(ws, 'note.txt'), 'secret-free-fact=42\n');
    mockConfig.getTargetDir = vi.fn().mockReturnValue(ws);
    mockConfig.getSessionId = vi.fn().mockReturnValue('test-session-id');

    const baseParams = {
      sessionId: 'test-session-id',
      promptId: randomUUID(),
      cwd: ws,
      runtimeBaseDir: Storage.getRuntimeBaseDir(),
      text: 'Read note.txt',
    };

    for (const badParams of [
      { ...baseParams, ceiling: 'allow' },
      { ...baseParams, ceiling: null },
      { ...baseParams, ceiling: undefined },
      { ...baseParams, ceiling: 'read-only-workspace', extra: true },
      { ...baseParams, extra: true },
    ]) {
      await expect(
        runRestrictedTurn(
          badParams as Record<string, unknown>,
          mockConfig,
          () => true,
          async () => ({ stopReason: 'end_turn' }),
        ),
      ).rejects.toMatchObject({ code: -32602 });
    }

    // Omitted ceiling defaults to deny-all-tools.
    const defaultResult = await runRestrictedTurn(
      baseParams,
      mockConfig,
      () => true,
      (req, capture) =>
        session.prompt(
          req,
          undefined,
          undefined,
          undefined,
          undefined,
          capture,
        ),
    );
    expect(defaultResult.terminal).toBe('completed');
    expect(generateContent).toHaveBeenLastCalledWith(
      expect.any(Array),
      { tools: [] },
      expect.any(AbortSignal),
      expect.any(String),
      expect.any(String),
      false,
    );

    // Explicit deny-all-tools ceiling also keeps tools empty.
    const explicitDeny = await runRestrictedTurn(
      { ...baseParams, promptId: randomUUID(), ceiling: 'deny-all-tools' },
      mockConfig,
      () => true,
      (req, capture) =>
        session.prompt(
          req,
          undefined,
          undefined,
          undefined,
          undefined,
          capture,
        ),
    );
    expect(explicitDeny.terminal).toBe('completed');
    expect(generateContent).toHaveBeenLastCalledWith(
      expect.any(Array),
      { tools: [] },
      expect.any(AbortSignal),
      expect.any(String),
      expect.any(String),
      false,
    );

    // A per-turn model override forces singleAttempt=true for the tool-free request.
    const overridden = await runRestrictedTurn(
      {
        ...baseParams,
        promptId: randomUUID(),
        modelOverride: { modelServiceId: 'qwen-flash(openai)' },
      },
      mockConfig,
      () => true,
      (req, capture) =>
        session.prompt(
          req,
          undefined,
          undefined,
          undefined,
          undefined,
          capture,
        ),
    );
    expect(overridden.terminal).toBe('completed');
    expect(generateContent).toHaveBeenLastCalledWith(
      expect.any(Array),
      { tools: [] },
      expect.any(AbortSignal),
      expect.any(String),
      expect.any(String),
      true,
    );

    // Explicit read-only-workspace ceiling executes in-process read_file and commits plain text.
    generateContent
      .mockResolvedValueOnce({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'ro-1',
                    name: 'read_file',
                    args: { path: 'note.txt' },
                  },
                },
              ],
            },
            finishReason: FinishReason.STOP,
          },
        ],
      })
      .mockResolvedValueOnce({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [{ text: 'note.txt says secret-free-fact=42' }],
            },
            finishReason: FinishReason.STOP,
          },
        ],
      });

    const roPromptId = randomUUID();
    const roResult = await runRestrictedTurn(
      {
        ...baseParams,
        promptId: roPromptId,
        ceiling: 'read-only-workspace',
        modelOverride: { modelServiceId: 'qwen-flash(openai)' },
      },
      mockConfig,
      () => true,
      (req, capture) =>
        session.prompt(
          req,
          undefined,
          undefined,
          undefined,
          undefined,
          capture,
        ),
    );
    expect(roResult.terminal).toBe('completed');
    expect(roResult.turnId).toEqual(expect.any(String));
    expect(roResult.turnId).not.toBe(roPromptId);
    expect(generateContent.mock.calls.slice(-2).map((call) => call[5])).toEqual(
      [true, true],
    );
    expect(recordAssistantTurn).toHaveBeenLastCalledWith(
      expect.objectContaining({
        message: [{ text: 'note.txt says secret-free-fact=42' }],
      }),
    );

    // Cancellation during read-only-workspace leaves chat history untouched.
    const historyCallsBeforeCancel = vi.mocked(mockChat.addHistory).mock.calls
      .length;
    const controller = new AbortController();
    generateContent.mockImplementationOnce(async () => {
      controller.abort();
      return {
        candidates: [
          {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'ro-cancel',
                    name: 'read_file',
                    args: { path: 'note.txt' },
                  },
                },
              ],
            },
          },
        ],
      };
    });
    const cancelledResult = await runRestrictedTurn(
      {
        ...baseParams,
        promptId: randomUUID(),
        ceiling: 'read-only-workspace',
      },
      mockConfig,
      () => true,
      (req, capture) =>
        session.prompt(
          req,
          undefined,
          controller.signal,
          undefined,
          undefined,
          capture,
        ),
    );
    expect(cancelledResult.terminal).toBe('cancelled');
    expect(cancelledResult.turnId).toBeTruthy();
    expect(cancelledResult.sideEffectFree).toBeUndefined();
    expect(vi.mocked(mockChat.addHistory).mock.calls.length).toBe(
      historyCallsBeforeCancel,
    );
    expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
  });

  describe('mid-turn ceiling drain filters', () => {
    const textChunk = {
      type: core.StreamEventType.CHUNK,
      value: {
        candidates: [{ content: { parts: [{ text: 'plan A' }] } }],
      },
    };
    const finishChunk = {
      type: core.StreamEventType.CHUNK,
      value: { candidates: [{ finishReason: FinishReason.STOP }] },
    };
    const startSteeredPrompt = () =>
      session.prompt(
        {
          sessionId: 'test-session-id',
          prompt: [{ type: 'text' as const, text: 'do it' }],
        },
        {
          version: 1,
          sessionId: 'test-session-id',
          promptId: 'rpc-steer',
        },
      );

    it('drops a mid-turn drain response carrying ceiling metadata', async () => {
      mockClient.extMethod = vi.fn().mockResolvedValue({
        _meta: { 'qwen.toolCeiling': 'deny-all-tools' },
        messages: ['forbidden mid-turn input'],
      });
      let markStreaming!: () => void;
      const streaming = new Promise<void>((resolve) => {
        markStreaming = resolve;
      });
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      mockChat.sendMessageStream = vi
        .fn()
        .mockImplementationOnce(
          async (
            _model: string,
            request: { config: { abortSignal: AbortSignal } },
          ) => {
            const open = createOpenStream(
              [textChunk],
              request.config.abortSignal,
              released,
              markStreaming,
            );
            return (async function* () {
              yield* open;
              yield finishChunk;
            })();
          },
        );

      const pending = startSteeredPrompt();
      await streaming;
      session.sendMidTurnInputNow();
      await vi.waitFor(() =>
        expect(mockClient.extMethod).toHaveBeenCalledWith(
          'craft/drainMidTurnQueue',
          {
            sessionId: 'test-session-id',
            promptId: 'rpc-steer',
            userInputOnly: true,
          },
        ),
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
      release();
      await expect(pending).resolves.toEqual({ stopReason: 'end_turn' });
      expect(mockChat.sendMessageStream).toHaveBeenCalledOnce();
      expect(
        mockChatRecordingService.recordMidTurnUserMessage,
      ).not.toHaveBeenCalled();
      expect(
        JSON.stringify(vi.mocked(mockChat.sendMessageStream).mock.calls),
      ).not.toContain('forbidden mid-turn input');
    });

    it('drops only ceiling-tagged items from a mixed drain response', async () => {
      mockClient.extMethod = vi
        .fn()
        .mockResolvedValueOnce({
          items: [
            {
              messageId: 'm-forbidden',
              displayText: 'forbidden item',
              content: [{ type: 'text', text: 'forbidden item' }],
              _meta: { 'qwen.toolCeiling': 'deny-all-tools' },
            },
            {
              messageId: 'm-allowed',
              displayText: 'allowed item',
              content: [{ type: 'text', text: 'allowed item' }],
            },
          ],
        })
        .mockResolvedValue({ messages: [] });
      let markStreaming!: () => void;
      const streaming = new Promise<void>((resolve) => {
        markStreaming = resolve;
      });
      let sends = 0;
      mockChat.sendMessageStream = vi
        .fn()
        .mockImplementation(
          async (
            _model: string,
            request: { config: { abortSignal: AbortSignal } },
          ) => {
            if (sends++ > 0) return createEmptyStream();
            const signal = request.config.abortSignal;
            return (async function* () {
              yield textChunk;
              markStreaming();
              await new Promise<void>((resolve) =>
                signal.addEventListener('abort', () => resolve(), {
                  once: true,
                }),
              );
              signal.throwIfAborted();
            })();
          },
        );

      const pending = startSteeredPrompt();
      await streaming;
      session.sendMidTurnInputNow();
      await expect(pending).resolves.toEqual({ stopReason: 'end_turn' });
      const sendCalls = vi.mocked(mockChat.sendMessageStream).mock.calls;
      expect(sendCalls).toHaveLength(2);
      expect(JSON.stringify(sendCalls[1])).toContain('allowed item');
      expect(JSON.stringify(sendCalls)).not.toContain('forbidden item');
      expect(
        mockChatRecordingService.recordMidTurnUserMessage,
      ).toHaveBeenCalledOnce();
      const recorded = JSON.stringify(
        mockChatRecordingService.recordMidTurnUserMessage.mock.calls,
      );
      expect(recorded).toContain('allowed item');
      expect(recorded).not.toContain('forbidden item');
    });
  });

  it('rejects special entry points and managed engines before dispatch', async () => {
    for (const request of [
      { ...restricted, retry: true },
      {
        ...restricted,
        _meta: { ...restricted._meta, 'qwen.daemon.continue': true },
      },
      { ...restricted, prompt: [{ type: 'text' as const, text: ' /clear' }] },
    ]) {
      await expect(session.prompt(request)).rejects.toMatchObject({
        code: -32602,
      });
    }
    mockConfig.getSessionExecutionEngine = () => 'managed';
    await expect(session.prompt(restricted)).rejects.toMatchObject({
      code: -32602,
    });
    expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
    expect(generateContent).not.toHaveBeenCalled();
  });
});

describe('tool ceiling ACP wire contract', () => {
  it('strips unknown top-level retry and rejects daemon retry metadata', async () => {
    const seen: Array<Record<string, unknown>> = [];
    const agent = {
      prompt: async (request: Record<string, unknown>) => {
        validateToolCeiling(request as never);
        seen.push(request);
        return { stopReason: 'end_turn' as const };
      },
    } as unknown as Agent;
    const clientToAgent = new TransformStream<Uint8Array, Uint8Array>();
    const agentToClient = new TransformStream<Uint8Array, Uint8Array>();
    new AgentSideConnection(
      () => agent,
      ndJsonStream(agentToClient.writable, clientToAgent.readable),
    );
    const client = new ClientSideConnection(
      () => ({
        sessionUpdate: async () => {},
        requestPermission: async () => ({
          outcome: { outcome: 'cancelled' as const },
        }),
      }),
      ndJsonStream(clientToAgent.writable, agentToClient.readable),
    );
    const request = {
      sessionId: 'wire-session',
      prompt: [{ type: 'text' as const, text: 'hello' }],
      _meta: { 'qwen.toolCeiling': 'deny-all-tools' },
    };
    await expect(
      client.prompt({ ...request, retry: true } as never),
    ).resolves.toMatchObject({ stopReason: 'end_turn' });
    expect(seen).toHaveLength(1);
    expect('retry' in seen[0]!).toBe(false);
    await expect(
      client.prompt({
        ...request,
        _meta: { ...request._meta, 'qwen.daemon.retry': true },
      }),
    ).rejects.toMatchObject({ code: -32602 });
    expect(seen).toHaveLength(1);
  });
});

describe('private restricted-turn handler', () => {
  const SID = '11111111-1111-4111-8111-111111111111';
  const cwd = '/tmp/workspace';
  const config = (overrides: Record<string, unknown> = {}) =>
    ({
      getSessionId: () => SID,
      getTargetDir: () => cwd,
      getChatRecordingService: () => undefined,
      ...overrides,
    }) as never;
  const params = () => ({
    sessionId: SID,
    promptId: randomUUID(),
    cwd,
    runtimeBaseDir: Storage.getRuntimeBaseDir(),
    text: 'hello',
  });

  it('rejects untrusted, stale, busy or malformed requests before prompt', async () => {
    const prompt = vi.fn();
    const base = params();
    for (const [request, cfg, canStart] of [
      [base, undefined, () => true],
      [base, config({ getSessionId: () => 'other' }), () => true],
      [{ ...base, cwd: '/other' }, config(), () => true],
      [{ ...base, runtimeBaseDir: '/other' }, config(), () => true],
      [base, config(), () => false],
      [{ ...base, promptId: 'not-a-uuid' }, config(), () => true],
      [{ ...base, text: 1 }, config(), () => true],
      [{ ...base, extra: true }, config(), () => true],
    ] as const) {
      await expect(
        runRestrictedTurn(request, cfg, canStart, prompt),
      ).rejects.toMatchObject({ code: -32602 });
    }
    expect(prompt).not.toHaveBeenCalled();
  });

  it('returns completed only after a generated, flushed native turn', async () => {
    const flush = vi.fn().mockResolvedValue(undefined);
    const prompt = vi.fn(async (request, capture) => {
      expect(request._meta).toEqual({ 'qwen.toolCeiling': 'deny-all-tools' });
      expect(request.prompt).toEqual([{ type: 'text', text: 'hello' }]);
      capture.generated = true;
      capture.turnId = 'native-turn';
      return { stopReason: 'end_turn' as const };
    });
    const request = params();
    await expect(
      runRestrictedTurn(
        request,
        config({ getChatRecordingService: () => ({ flush }) }),
        () => true,
        prompt,
      ),
    ).resolves.toEqual({
      sessionId: SID,
      promptId: request.promptId,
      turnId: 'native-turn',
      terminal: 'completed',
    });
    expect(flush).toHaveBeenCalledOnce();
  });

  it('returns error for thrown, incomplete or unflushed turns', async () => {
    const request = params();
    const incomplete = vi.fn(async (_req, capture) => {
      capture.generated = true;
      return { stopReason: 'end_turn' as const };
    });
    await expect(
      runRestrictedTurn(
        request,
        config({ getChatRecordingService: () => ({ flush: vi.fn() }) }),
        () => true,
        incomplete,
      ),
    ).resolves.toMatchObject({ terminal: 'error', turnId: undefined });
    const throws = vi.fn().mockRejectedValue(new Error('boom'));
    await expect(
      runRestrictedTurn(request, config(), () => true, throws),
    ).resolves.toMatchObject({ terminal: 'error' });
    const flush = vi.fn().mockRejectedValue(new Error('flush'));
    const generated = vi.fn(async (_req, capture) => {
      capture.generated = true;
      capture.turnId = 'native-turn';
      return { stopReason: 'end_turn' as const };
    });
    await expect(
      runRestrictedTurn(
        request,
        config({ getChatRecordingService: () => ({ flush }) }),
        () => true,
        generated,
      ),
    ).resolves.toMatchObject({ terminal: 'error' });
  });

  it('marks a cancellation before the first response as undelivered', async () => {
    const flush = vi.fn();
    const prompt = vi.fn(async () => ({ stopReason: 'cancelled' as const }));
    await expect(
      runRestrictedTurn(
        params(),
        config({ getChatRecordingService: () => ({ flush }) }),
        () => true,
        prompt,
      ),
    ).resolves.toMatchObject({ terminal: 'cancelled', sideEffectFree: true });
    expect(flush).not.toHaveBeenCalled();
  });
});
