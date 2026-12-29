/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { ContentGenerator } from './contentGenerator.js';
import { LlmChat } from './llm-chat.js';
import { makeFakeConfig } from '../test-utils/config.js';
import {
  drain,
  modelChunk,
  modelText,
  streamOf,
  userText,
} from '../test-utils/model-fixtures.js';
import type { ChatRecordingService } from '../services/chatRecordingService.js';
import {
  markApiHistoryDeliveredNotificationTurn,
  SHELL_NOTIFICATION_ID_METADATA,
} from '../utils/api-history-metadata.js';

const code = 'data_inspection_failed';
const message = 'Input text data may contain inappropriate content.';
const accepted = [userText('previous'), modelText('answer')];
const shellNotice = {
  text: 'Shell result',
  partMetadata: { [SHELL_NOTIFICATION_ID_METADATA]: 'bg_1234abcd' },
};

function setup(error: unknown, recording = true) {
  const config = makeFakeConfig({ usageStatisticsEnabled: false });
  vi.spyOn(config, 'getContentGeneratorConfig').mockReturnValue({
    model: 'test-model',
  });
  const generateContentStream = vi
    .fn()
    .mockRejectedValueOnce(error)
    .mockResolvedValueOnce(streamOf(modelChunk([{ text: '2' }], 'STOP')));
  vi.spyOn(config, 'getContentGenerator').mockReturnValue({
    generateContentStream,
  } as unknown as ContentGenerator);
  const recordInputRejection = vi.fn();
  const recorder = {
    recordInputRejection,
    recordAssistantTurn: vi.fn(),
  } as unknown as ChatRecordingService;
  const chat = new LlmChat(
    config,
    {},
    [...accepted],
    recording ? recorder : undefined,
  );
  const send = async (text: string, promptId: string) =>
    drain(
      await chat.sendMessageStream(
        'test-model',
        { message: text },
        promptId,
        undefined,
        { isSessionTurn: true, promptId },
      ),
    );
  return { chat, send, generateContentStream, recordInputRejection };
}

describe('input inspection recovery', () => {
  it('retains the exact live rewind boundary even without recording', async () => {
    const failure = Object.assign(new Error(message), { status: 400, code });
    const { chat, send } = setup(failure, false);
    await expect(send('blocked', 'p1')).rejects.toBe(failure);
    await send('later', 'p2');
    expect(chat.getRejectedPromptCutPoint('p1')).toBe(2);
    expect(chat.getRejectedPromptCutPoint('p2')).toBeUndefined();
    chat.truncateHistory(1);
    expect(chat.getRejectedPromptCutPoint('p1')).toBeUndefined();
  });

  it.each([
    { error: { code, stage: 'input' } },
    { error: { code, message } },
    { message: '400 data: ' + JSON.stringify({ error: { code, message } }) },
  ])(
    'reports the refusal once and excludes only that input on the next request (%j)',
    async (body) => {
      const failure = Object.assign(new Error('rejected'), {
        status: 400,
        ...body,
      });
      const { chat, send, generateContentStream, recordInputRejection } =
        setup(failure);
      await expect(send('blocked', 'p1')).rejects.toBe(failure);
      expect(recordInputRejection).toHaveBeenCalledExactlyOnceWith('p1', []);
      expect(chat.getHistory()).toEqual(accepted);
      await send('1+1', 'p2');
      expect(generateContentStream).toHaveBeenCalledTimes(2);
      expect(
        structuredClone(generateContentStream.mock.calls[1]![0].contents),
      ).toEqual([...accepted, userText('1+1')]);
    },
  );

  it.each([
    { status: 400, error: { code, stage: 'output', message } },
    { status: 400, error: { code: 'ResponseDataInspectionFailed', message } },
    { status: 400, error: { code } },
    { status: 400, error: { message: 'Diagnostic: ' + message } },
    { status: 403, error: { code, stage: 'input' } },
  ])('preserves recoverable history for other failures (%j)', async (body) => {
    const failure = Object.assign(new Error('failed'), body);
    const { chat, send, recordInputRejection } = setup(failure);
    await expect(send('keep', 'p1')).rejects.toBe(failure);
    expect(chat.getHistory().at(-1)?.parts).toEqual([{ text: 'keep' }]);
    expect(recordInputRejection).not.toHaveBeenCalled();
  });

  it('leaves an approved prompt and its tool result together', async () => {
    const failure = Object.assign(new Error(message), { status: 400, code });
    const { chat, recordInputRejection } = setup(failure);
    const call = { id: 'call', name: 'read_file' };
    chat.addHistory({
      role: 'model',
      parts: [{ functionCall: { ...call, args: {} } }],
    });
    const part = {
      functionResponse: { ...call, response: { output: 'result' } },
    };
    const stream = await chat.sendMessageStream(
      'test-model',
      { message: [part] },
      'p1',
      undefined,
      {
        isSessionTurn: true,
        promptId: 'p1',
      },
    );
    await expect(drain(stream)).rejects.toBe(failure);
    expect(chat.getHistory().at(-1)?.parts).toContainEqual(part);
    expect(recordInputRejection).not.toHaveBeenCalled();
  });

  it('records one rejection for a user prompt and its Shell notice', async () => {
    const failure = Object.assign(new Error(message), { status: 400, code });
    const { chat, recordInputRejection } = setup(failure);
    const stream = await chat.sendMessageStream(
      'test-model',
      { message: 'question' },
      'p1',
      undefined,
      {
        isSessionTurn: true,
        promptId: 'p1',
        takePendingNotifications: () => [shellNotice],
      },
    );
    await expect(drain(stream)).rejects.toBe(failure);
    expect(chat.getHistory()).toEqual(accepted);
    expect(recordInputRejection).toHaveBeenCalledExactlyOnceWith('p1', [
      'bg_1234abcd',
    ]);
  });

  it('removes a rejected Shell notice from a tool continuation', async () => {
    const failure = Object.assign(new Error(message), { status: 400, code });
    const { chat, send, generateContentStream, recordInputRejection } =
      setup(failure);
    const call = { id: 'call', name: 'read_file' };
    chat.addHistory({
      role: 'model',
      parts: [{ functionCall: { ...call, args: {} } }],
    });
    const result = {
      functionResponse: { ...call, response: { output: 'result' } },
    };
    const stream = await chat.sendMessageStream(
      'test-model',
      { message: [result] },
      'p1',
      undefined,
      {
        isSessionTurn: true,
        takePendingNotifications: () => [shellNotice],
      },
    );
    await expect(drain(stream)).rejects.toBe(failure);
    expect(chat.getHistory().at(-1)?.parts).toEqual([result]);
    expect(recordInputRejection).toHaveBeenCalledExactlyOnceWith(undefined, [
      'bg_1234abcd',
    ]);
    await send('next question', 'p2');
    const contents = generateContentStream.mock.calls[1]![0].contents;
    expect(JSON.stringify(contents)).toContain('"output":"result"');
    expect(JSON.stringify(contents)).not.toContain(shellNotice.text);
  });

  it.each(['Shell only', 'mixed'])(
    'removes rejected Shell output from a %s notification turn',
    async (kind) => {
      const failure = Object.assign(new Error(message), { status: 400, code });
      const { chat, recordInputRejection } = setup(failure);
      const other = kind === 'mixed' ? [{ text: 'Unrelated task update' }] : [];
      const stream = await chat.sendMessageStream(
        'test-model',
        { message: [shellNotice, ...other] },
        'notification-turn',
        undefined,
        { deliveredNotificationTurn: true },
      );
      await expect(drain(stream)).rejects.toBe(failure);
      expect(chat.getHistory()).toEqual(
        other.length
          ? [
              ...accepted,
              markApiHistoryDeliveredNotificationTurn({
                role: 'user',
                parts: other,
              }),
            ]
          : accepted,
      );
      expect(recordInputRejection).toHaveBeenCalledExactlyOnceWith(undefined, [
        'bg_1234abcd',
      ]);
    },
  );

  it('keeps a Shell notification after an unrelated provider failure', async () => {
    const failure = Object.assign(new Error('failed'), {
      status: 400,
      error: { code, stage: 'output' },
    });
    const { chat, recordInputRejection } = setup(failure);
    const stream = await chat.sendMessageStream(
      'test-model',
      { message: [shellNotice] },
      'notification-turn',
      undefined,
      { deliveredNotificationTurn: true },
    );
    await expect(drain(stream)).rejects.toBe(failure);
    expect(chat.getHistory().at(-1)?.parts).toEqual([shellNotice]);
    expect(recordInputRejection).not.toHaveBeenCalled();
  });
});
