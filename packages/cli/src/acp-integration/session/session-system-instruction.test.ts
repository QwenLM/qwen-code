/**
 * @license
 * Copyright 2025 Dmitry Mottl
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Tests for system instruction recording in the chat transcript.
 *
 * These tests verify that the system instruction (model-facing system prompt)
 * is recorded in the chat transcript before the first user message, regardless
 * of whether auto-memory is enabled.
 *
 * The real ChatRecordingService.recordUserMessage /
 * recordSystemInstruction prototype methods run against the fixture's mock
 * service, with the record plumbing (createBaseRecord / appendRecord) stubbed
 * so the deduplication logic (turnParentUuids, systemInstructionRecorded)
 * executes for real and appended records are observable.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { ChatRecordingService } from '@qwen-code/qwen-code-core';

import {
  setupSessionTests,
  chatRecord,
  createEmptyStream,
  mockChat,
  mockConfig,
  mockChatRecordingService,
  mockFileHistoryService,
  mockLlmClient,
  session,
} from './__tests__/session-test-fixture.js';

interface AppendedRecord {
  type: string;
  subtype?: string;
  systemPayload?: { prompt?: string };
}

describe('Session system instruction recording', () => {
  setupSessionTests();

  let uuidCounter = 0;

  beforeEach(() => {
    uuidCounter = 0;
    // Enable the opt-in recording gate for this suite.
    mockConfig.isSystemInstructionRecordingEnabled = vi
      .fn()
      .mockReturnValue(true);
    vi.mocked(mockChat.sendMessageStream).mockImplementation(async () =>
      createEmptyStream(),
    );
    vi.mocked(mockFileHistoryService.makeSnapshot).mockResolvedValue(undefined);
    vi.mocked(mockFileHistoryService.getSnapshots).mockReturnValue([]);
    mockConfig.getChatRecordingService = vi
      .fn()
      .mockReturnValue(mockChatRecordingService);
    mockConfig.getFileHistoryService = vi
      .fn()
      .mockReturnValue(mockFileHistoryService);
    // Point mockLlmClient.getChat() at mockChat so the real
    // recordUserMessage can read generationConfig.systemInstruction.
    mockLlmClient.getChat = vi.fn().mockReturnValue(mockChat);
    mockChat.getGenerationConfig = vi.fn().mockReturnValue({
      systemInstruction: 'You are a helpful assistant.',
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  /**
   * Replaces the mock service's recording methods with the real
   * ChatRecordingService prototype implementations and stubs the record
   * plumbing. Returns the array that captures every appended record.
   */
  function enableRealRecording(): AppendedRecord[] {
    const realRecordUserMessage =
      ChatRecordingService.prototype.recordUserMessage;
    const realRecordSystemInstruction =
      ChatRecordingService.prototype.recordSystemInstruction;
    const appendedRecords: AppendedRecord[] = [];

    const define = (name: string, value: unknown) => {
      Object.defineProperty(mockChatRecordingService, name, {
        value,
        writable: true,
        configurable: true,
      });
    };

    define('config', mockConfig);
    define('turnParentUuids', []);
    define('turnPromptIds', []);
    define('turnDaemonPromptIds', []);
    define('pendingHookTurnParents', new Set<string>());
    define('systemInstructionRecorded', false);
    define('getExecutionContext', vi.fn().mockReturnValue(undefined));
    define('trackTitleText', vi.fn());
    define(
      'createBaseRecord',
      vi.fn((type: string) => ({
        uuid: `uuid-${uuidCounter++}`,
        parentUuid: null,
        type,
      })),
    );
    define(
      'appendRecord',
      vi.fn((record: AppendedRecord) => {
        appendedRecords.push(record);
      }),
    );

    const service = mockChatRecordingService as unknown as Record<
      string,
      unknown
    >;
    service['recordUserMessage'] = function (
      ...args: Parameters<typeof realRecordUserMessage>
    ) {
      return realRecordUserMessage.call(this, ...args);
    };
    service['recordSystemInstruction'] = function (prompt: string) {
      return realRecordSystemInstruction.call(this, prompt);
    };

    return appendedRecords;
  }

  function instructionRecords(
    appendedRecords: AppendedRecord[],
  ): AppendedRecord[] {
    return appendedRecords.filter(
      (record) => record.type === 'system' && record.subtype === 'instruction',
    );
  }

  describe('interactive mode (Session.prompt)', () => {
    it('records the system instruction before the first user message', async () => {
      const appendedRecords = enableRealRecording();

      await expect(
        session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'hello' }],
        }),
      ).resolves.toBeDefined();

      const instructions = instructionRecords(appendedRecords);
      expect(instructions).toHaveLength(1);
      expect(instructions[0]?.systemPayload?.prompt).toBe(
        'You are a helpful assistant.',
      );

      // The instruction must precede the user record in the transcript.
      const instructionIndex = appendedRecords.findIndex(
        (record) => record.subtype === 'instruction',
      );
      const userIndex = appendedRecords.findIndex(
        (record) => record.type === 'user',
      );
      expect(instructionIndex).toBeGreaterThanOrEqual(0);
      expect(userIndex).toBeGreaterThan(instructionIndex);
    });

    it('records the instruction exactly once across multiple turns', async () => {
      const appendedRecords = enableRealRecording();

      for (const text of ['first', 'second']) {
        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text }],
        });
      }

      expect(instructionRecords(appendedRecords)).toHaveLength(1);
    });

    it('does not record when the recording service is unavailable', async () => {
      const appendedRecords = enableRealRecording();
      mockConfig.getChatRecordingService = vi.fn().mockReturnValue(undefined);

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'hello' }],
      });

      expect(appendedRecords).toHaveLength(0);
    });

    it('does not record when the system prompt is unavailable', async () => {
      const appendedRecords = enableRealRecording();
      mockChat.getGenerationConfig = vi.fn().mockReturnValue({});

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'hello' }],
      });

      expect(instructionRecords(appendedRecords)).toHaveLength(0);
      // The user message itself is still recorded.
      expect(appendedRecords.some((record) => record.type === 'user')).toBe(
        true,
      );
    });

    it('does not record on a retry turn (existing history)', async () => {
      const appendedRecords = enableRealRecording();
      // Simulate a retry by having a prior user turn in the transcript,
      // which makes turnParentUuids non-empty.
      vi.mocked(
        mockChatRecordingService.readActiveTranscriptChain,
      ).mockResolvedValue([
        chatRecord({
          uuid: 'user-1',
          promptId: 'test-session-id########1',
          message: { parts: [{ text: 'prior' }] },
        }),
      ]);
      Object.defineProperty(mockChatRecordingService, 'turnParentUuids', {
        value: ['user-1'],
        writable: true,
        configurable: true,
      });

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'retry' }],
      });

      expect(instructionRecords(appendedRecords)).toHaveLength(0);
    });

    it('does not record on a continue turn (tool call in flight)', async () => {
      const appendedRecords = enableRealRecording();
      // Simulate a continue turn with a prior user turn and an assistant
      // tool call still pending.
      vi.mocked(
        mockChatRecordingService.readActiveTranscriptChain,
      ).mockResolvedValue([
        chatRecord({
          uuid: 'user-1',
          promptId: 'test-session-id########1',
          message: { parts: [{ text: 'prior' }] },
        }),
        chatRecord({
          uuid: 'assistant-1',
          type: 'assistant',
          message: {
            parts: [
              {
                functionCall: {
                  id: 'call-1',
                  name: 'run_shell_command',
                  args: { command: 'echo hi' },
                },
              },
            ],
          },
        }),
      ]);
      Object.defineProperty(mockChatRecordingService, 'turnParentUuids', {
        value: ['user-1', 'assistant-1'],
        writable: true,
        configurable: true,
      });

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'continue' }],
      });

      expect(instructionRecords(appendedRecords)).toHaveLength(0);
    });
  });
});
