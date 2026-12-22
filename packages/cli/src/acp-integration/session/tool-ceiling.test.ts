import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  agentMessageChunks,
  createEmptyStream,
  mockChat,
  mockChatRecordingService,
  mockConfig,
  mockLlmClient,
  mockClient,
  session,
  setupSessionTests,
} from './__tests__/session-test-fixture.js';
import { runRestrictedTurn } from './tool-ceiling.js';

const plain = {
  sessionId: 'test-session-id',
  prompt: [{ type: 'text' as const, text: 'summarize' }],
};
const restricted = {
  ...plain,
  _meta: { 'qwen.toolCeiling': 'deny-all-tools' },
};
const answer = { candidates: [{ content: { parts: [{ text: 'done' }] } }] };
const call = { name: 'read_file', args: {}, id: 'one' };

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
          },
        ],
      });

    const roPromptId = randomUUID();
    const roResult = await runRestrictedTurn(
      { ...baseParams, promptId: roPromptId, ceiling: 'read-only-workspace' },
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
    expect(vi.mocked(mockChat.addHistory).mock.calls.length).toBe(
      historyCallsBeforeCancel,
    );
    expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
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
