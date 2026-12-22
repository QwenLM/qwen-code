import { beforeEach, describe, expect, it, vi } from 'vitest';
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

  it.each([undefined, null, true, 'allow', {}, []])(
    'rejects malformed ceiling %j',
    async (value) => {
      await expect(
        session.prompt({ ...plain, _meta: { 'qwen.toolCeiling': value } }),
      ).rejects.toMatchObject({ code: -32602 });
      expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
      expect(generateContent).not.toHaveBeenCalled();
    },
  );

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
