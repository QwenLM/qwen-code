/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Which sends LlmClient marks as what the person typed (#9455). These cases
 * live beside client.test.ts on a real Config and chat with only Turn
 * mocked, so that file does not keep growing.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Part, PartListUnion } from '@google/genai';
import { ApprovalMode, Config } from '../config/config.js';
import { ideContextStore } from '../ide/ideContext.js';
import { uiTelemetryService } from '../telemetry/uiTelemetry.js';
import { streamOf } from '../test-utils/model-fixtures.js';
import {
  isTypedPrompt,
  markTypedPrompt,
  typedPromptPrefix,
} from '../utils/typed-prompt.js';
import {
  LlmClient,
  SendMessageType,
  type SendMessageOptions,
} from './client.js';
import { LlmChat } from './llm-chat.js';
import { LlmEventType } from './turn.js';

const mockTurnRunFn = vi.hoisted(() => vi.fn());

vi.mock('./turn.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./turn.js')>();
  // A Turn whose run() records the request it would send.
  class MockTurn {
    pendingToolCalls = [];
    run = mockTurnRunFn;
  }
  return { ...actual, Turn: MockTurn };
});

describe('typed-prompt mark (#9455)', () => {
  let tempDir: string;
  let config: Config;
  let client: LlmClient;
  let chat: LlmChat;

  beforeEach(() => {
    tempDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'client-typed-prompt-')),
    );
    config = new Config({
      sessionId: 'session-typed-prompt',
      cwd: tempDir,
      targetDir: tempDir,
      model: 'test-model',
      approvalMode: ApprovalMode.YOLO,
      debugMode: false,
      chatRecording: false,
      usageStatisticsEnabled: false,
      fileCheckpointingEnabled: false,
      overrideExtensions: [],
    });
    vi.spyOn(config, 'getContentGeneratorConfig').mockReturnValue({
      model: 'test-model',
      contextWindowSize: 200_000,
    });
    client = new LlmClient(config);
    chat = new LlmChat(config, {}, [], undefined, uiTelemetryService);
    client['chat'] = chat;
    mockTurnRunFn.mockReset();
    mockTurnRunFn.mockImplementation(() =>
      streamOf({ type: LlmEventType.Content, value: 'ok' }),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  /** Drives one sendMessageStream turn to completion. */
  const run = async (
    request: PartListUnion,
    promptId: string,
    options?: SendMessageOptions,
  ) => {
    const stream = client.sendMessageStream(
      request,
      new AbortController().signal,
      promptId,
      options,
    );
    while (!(await stream.next()).done) {
      // drain
    }
  };

  /** The parts of the request the turn sent. */
  const sentParts = () =>
    (mockTurnRunFn.mock.lastCall?.[1] ?? []) as Array<string | Part>;

  /** Texts of the sent parts that carry the typed-prompt mark. */
  const markedTexts = () =>
    sentParts()
      .filter((part) => typeof part !== 'string' && isTypedPrompt(part))
      .map((part) => (part as Part).text);

  it.each<[string, PartListUnion, string]>([
    ['a string', 'port the parser', 'port the parser'],
    [
      'a text part ahead of what it attached',
      [
        { text: 'port @a.ts' },
        { text: '\n--- Content from referenced files ---' },
        { text: 'Content from @a.ts:\nbody' },
      ],
      'port @a.ts',
    ],
  ])(
    "marks only the first text part of a person's prompt sent as %s",
    async (_label, request, typed) => {
      await run(request, 'typed-prompt', {
        type: SendMessageType.UserQuery,
        humanInput: { text: typed },
      });
      expect(markedTexts()).toEqual([typed]);
    },
  );

  it('leaves a prompt its front end already marked as it is', async () => {
    // ACP sends what the person attached first and marks the instruction
    // it ends with, and passes `humanInput` on the shared agent loop.
    await run(
      [
        { text: '<reference content>' },
        markTypedPrompt({ text: 'port the parser' }),
      ],
      'typed-prompt-premarked',
      {
        type: SendMessageType.UserQuery,
        humanInput: { text: 'port the parser' },
      },
    );
    expect(markedTexts()).toEqual(['port the parser']);
  });

  it.each<[string, Part, string[]]>([
    [
      'marks a retry of the prompt the failed send marked',
      markTypedPrompt({ text: 'port the parser' }),
      ['port the parser'],
    ],
    [
      'leaves a retry unmarked when the failed send did not mark it',
      { text: 'port the parser' },
      [],
    ],
  ])('%s', async (_label, failedPart, expected) => {
    // The CLI retries with the prompt as it first sent it; the entry the
    // failed send left in history carries that send's mark.
    vi.spyOn(chat, 'stripOrphanedUserEntriesFromHistory').mockReturnValue([
      { role: 'user', parts: [failedPart] },
    ]);
    await run([{ text: 'port the parser' }], 'typed-prompt-retry', {
      type: SendMessageType.Retry,
    });
    expect(markedTexts()).toEqual(expected);
  });

  it.each<[string, SendMessageOptions]>([
    ['a prompt with no humanInput', { type: SendMessageType.UserQuery }],
    ...[
      SendMessageType.Retry,
      SendMessageType.Cron,
      SendMessageType.Notification,
      SendMessageType.Steer,
      SendMessageType.Hook,
    ].map((type): [string, SendMessageOptions] => [
      `an internal ${type} send`,
      { type, humanInput: { text: 'port the parser' } },
    ]),
    [
      "a Mod's prompt",
      {
        type: SendMessageType.UserQuery,
        humanInput: { text: 'port the parser' },
        submittedByMod: 'mod',
      },
    ],
    [
      'a concurrent side query',
      {
        type: SendMessageType.UserQuery,
        humanInput: { text: 'port the parser' },
        isConcurrentSideQuery: true,
      },
    ],
  ])('marks nothing for %s', async (_label, options) => {
    await run('port the parser', 'typed-prompt-none', options);
    expect(mockTurnRunFn).toHaveBeenCalled();
    expect(markedTexts()).toEqual([]);
  });

  it('marks nothing when the first text part is empty, not a later one', async () => {
    await run(
      [{ text: '' }, { text: '\n--- Content from referenced files ---' }],
      'typed-prompt-empty',
      { type: SendMessageType.UserQuery, humanInput: { text: '' } },
    );
    expect(mockTurnRunFn).toHaveBeenCalled();
    expect(markedTexts()).toEqual([]);
  });

  it("keeps the mark on the person's prompt the editor context is merged into, and records the prompt without it", async () => {
    const recordUserMessage = vi.fn();
    vi.spyOn(config, 'getChatRecordingService').mockReturnValue({
      recordUserMessage,
      recordCronPrompt: vi.fn(),
      recordAttributionSnapshot: vi.fn(),
    } as unknown as ReturnType<Config['getChatRecordingService']>);
    vi.spyOn(ideContextStore, 'get').mockReturnValue({
      workspaceState: {
        openFiles: [
          {
            path: '/path/to/active/file.ts',
            timestamp: Date.now(),
            isActive: true,
            selectedText: 'hello',
            cursor: { line: 5, character: 10 },
          },
        ],
      },
    });
    vi.spyOn(config, 'getIdeMode').mockReturnValue(true);

    await run([{ text: 'port the parser' }], 'prompt-id-ide-typed', {
      type: SendMessageType.UserQuery,
      humanInput: { text: 'port the parser' },
    });

    const marked = sentParts().filter(
      (part): part is Part => typeof part !== 'string' && isTypedPrompt(part),
    );
    expect(marked).toHaveLength(1);
    expect(marked[0]!.text).toContain("Here is the user's current editor");
    expect(marked[0]!.text).toContain('Path: /path/to/active/file.ts');
    expect(marked[0]!.text!.slice(typedPromptPrefix(marked[0]!))).toBe(
      'port the parser',
    );
    // The session file keeps the prompt as the person sent it, before the
    // context is merged in, so a resumed session has no prefix to set apart.
    const [recorded] = recordUserMessage.mock.calls[0]![0] as Part[];
    expect(recorded!.text).toBe('port the parser');
    expect(isTypedPrompt(recorded!)).toBe(true);
    expect(typedPromptPrefix(recorded!)).toBeUndefined();
  });
});
