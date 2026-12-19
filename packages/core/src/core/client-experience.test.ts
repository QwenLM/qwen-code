/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import type { Part } from '@google/genai';
import { makeFakeConfig } from '../test-utils/config.js';
import {
  content,
  drain,
  fnCall,
  fnResponse,
  modelChunk,
  streamOf,
  userText,
} from '../test-utils/model-fixtures.js';
import { ToolRegistry } from '../tools/tool-registry.js';
import { ToolErrorType } from '../tools/tool-error.js';
import type { CompletedToolOutcome } from '../memory/experience-signals.js';
import { LlmClient, SendMessageType } from './client.js';
import type { ContentGenerator } from './contentGenerator.js';
import { LlmChat, userContentPushAcceptedKey } from './llm-chat.js';

function setup() {
  const config = makeFakeConfig({
    usageStatisticsEnabled: false,
    targetDir: '/project',
  });
  vi.spyOn(config, 'getToolRegistry').mockReturnValue(new ToolRegistry(config));
  vi.spyOn(config, 'getContentGeneratorConfig').mockReturnValue({
    model: 'test-model',
  });
  const generateContentStream = vi
    .fn()
    .mockImplementation(async () =>
      streamOf(modelChunk([{ text: 'done' }], 'STOP')),
    );
  vi.spyOn(config, 'getContentGenerator').mockReturnValue({
    generateContentStream,
  } as unknown as ContentGenerator);
  const client = new LlmClient(config);
  const chat = new LlmChat(
    config,
    {},
    [],
    undefined,
    undefined,
    client['recordedExperienceCallIds'],
  );
  client['chat'] = chat;
  function record(
    id: string,
    overrides: Partial<CompletedToolOutcome> = {},
    path = '/project/a',
  ) {
    client.recordCompletedToolCall(
      'edit',
      { path },
      {
        callId: id,
        executionStatus: 'success',
        error: undefined,
        errorType: undefined,
        resultDisplay: undefined,
        ...overrides,
      },
    );
    return fnResponse('edit', {}, id);
  }
  return { config, chat, client, record, generateContentStream };
}

const failure = {
  executionStatus: 'error' as const,
  error: new Error('failed'),
};

it('retains pending results across compaction and consumes the accepted window on Retry', () => {
  const { client, chat, record, config } = setup();
  const schedule = vi
    .spyOn(config.getMemoryManager(), 'scheduleSkillReview')
    .mockReturnValue({ status: 'scheduled', taskId: 'review' });
  vi.spyOn(config, 'getAutoSkillEnabled').mockReturnValue(true);
  client.acceptCompletedToolResults([record('a', failure), record('b')]);
  expect(client['experienceSignals'].retryArc).toBe(false);
  const next = [record('c'), record('d'), record('e')];
  chat.setHistory([userText('summary')]);
  client.acceptCompletedToolResults(next);
  client.acceptCompletedToolResults([record('c')]);
  const pending = record('later');
  client.runManagedAutoMemoryBackgroundTasks(SendMessageType.Retry);
  expect(schedule).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      toolCallCount: 5,
      experienceSignals: {
        retryArc: true,
        hasSubstantiveWork: true,
        userSteer: false,
      },
    }),
  );
  client.acceptCompletedToolResults([pending]);
  expect(client['toolCallCount']).toBe(1);
  expect(client['experienceSignals'].retryArc).toBe(false);
});

it.each(['success', 'error', 'cancelled', 'not_started'] as const)(
  'protects local writes once without crediting cancelled or denied results (%s)',
  (executionStatus) => {
    const { client, record } = setup();
    const path = '/project/.qwen/skills/test/SKILL.md';
    for (const outcome of [
      { modelFacing: false },
      { status: 'cancelled' as const },
      { errorType: ToolErrorType.EXECUTION_DENIED },
    ]) {
      const write = () =>
        record(JSON.stringify(outcome), { executionStatus, ...outcome }, path);
      client.acceptCompletedToolResults([write()]);
      expect(client['skillsModifiedInSession']).toBe(
        executionStatus !== 'not_started',
      );
      client['skillsModifiedInSession'] = false;
      write();
      expect(client['skillsModifiedInSession']).toBe(false);
    }
    expect(client['pendingExperienceOutcomes'].size).toBe(0);
    expect(client['toolCallCount']).toBe(0);
  },
);

it('credits only the surviving result after inline repair and clears stale receipts on rollback', async () => {
  const { chat, client, record } = setup();
  chat.setHistory([
    userText('edit both'),
    content('model', fnCall('edit', {}, 'late'), fnCall('edit', {}, 'fresh')),
    content('user', fnResponse('edit', { error: 'synthetic' }, 'late')),
  ]);
  const message: Part[] & { [userContentPushAcceptedKey]?: Part[] } = [
    record('late', failure),
    record('fresh'),
  ];
  const send = () =>
    chat.sendMessageStream('test-model', { message }, 'prompt');
  await drain(await send());
  const accepted = message[userContentPushAcceptedKey]!;
  expect(accepted.map((part) => part.functionResponse?.id)).toEqual(['fresh']);
  client.acceptCompletedToolResults(accepted);
  expect([...client['pendingExperienceOutcomes'].keys()]).toEqual(['late']);
  vi.spyOn(
    chat as unknown as { getRequestHistory: () => void },
    'getRequestHistory',
  ).mockImplementationOnce(() => {
    throw new Error('setup failed');
  });
  await expect(send()).rejects.toThrow('setup failed');
  expect(message[userContentPushAcceptedKey]).toBeUndefined();
});

it.each(['tool_0', undefined])(
  'reserves completed IDs after history removal (provider ID=%s)',
  async (id) => {
    const { chat, record, generateContentStream } = setup();
    const invoke = async () => {
      generateContentStream.mockResolvedValueOnce(
        streamOf(modelChunk([fnCall('edit', {}, id)])),
      );
      await drain(
        await chat.sendMessageStream(
          'test-model',
          { message: 'edit' },
          'prompt',
        ),
      );
      return chat.getHistoryShallow().at(-1)?.parts?.[0]?.functionCall?.id;
    };
    const previous = await invoke();
    expect(previous).toBeTruthy();
    record(previous!);
    chat.setHistory([]);
    const next = await invoke();
    expect(next).toBeTruthy();
    expect(next).not.toBe(previous);
  },
);
