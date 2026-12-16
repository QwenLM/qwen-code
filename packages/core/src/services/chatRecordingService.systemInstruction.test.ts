/**
 * @license
 * Copyright 2025 Dmitry Mottl
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Unit tests for system-instruction recording in the chat transcript.
 *
 * These cover the service-level mechanism in isolation (record shape,
 * deduplication, the first-turn auto-record trigger, and robustness), which
 * the session-level integration test in packages/cli does not exercise
 * directly. The auto-record reads the rendered prompt from
 * `getLlmClient().getChat().getGenerationConfig().systemInstruction`, so the
 * mock config wires a controllable LLM client.
 */

import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/approval-mode.js';
import {
  ChatRecordingService,
  type ChatRecord,
} from './chatRecordingService.js';
import * as jsonl from '../utils/jsonl-utils.js';
import type { SessionWriterLease } from './session-writer-lease.js';

vi.mock('node:path');
vi.mock('node:child_process');
vi.mock('node:crypto', () => ({
  randomUUID: vi.fn(),
  createHash: vi.fn(() => ({
    update: vi.fn(() => ({
      digest: vi.fn(() => 'mocked-hash'),
    })),
  })),
}));
vi.mock('../utils/jsonl-utils.js');

/** Every record appended through the (mocked) jsonl writer. */
function writtenRecords(): ChatRecord[] {
  return vi.mocked(jsonl.writeLine).mock.calls.map((c) => c[1] as ChatRecord);
}

const isInstructionRecord = (r: ChatRecord) =>
  r.type === 'system' && r.subtype === 'instruction';

describe('ChatRecordingService - system instruction recording', () => {
  let svc: ChatRecordingService;
  let mockConfig: Config;
  let mockLease: SessionWriterLease;
  let mockChat: { getGenerationConfig: ReturnType<typeof vi.fn> };
  let mockLlmClient: { getChat: ReturnType<typeof vi.fn> };
  let uuidCounter = 0;

  beforeEach(() => {
    uuidCounter = 0;

    mockChat = { getGenerationConfig: vi.fn() };
    mockLlmClient = { getChat: vi.fn(() => mockChat) };

    const returns = (value: unknown) => vi.fn().mockReturnValue(value);
    mockConfig = {
      getSessionId: returns('test-session-id'),
      getProjectRoot: returns('/test/project/root'),
      getCliVersion: returns('1.0.0'),
      storage: {
        getProjectTempDir: returns('/test/project/root/.qwen/tmp/hash'),
        getProjectDir: returns(
          '/test/project/root/.qwen/projects/test-project',
        ),
      },
      getModel: returns('gemini-pro'),
      getAuthType: returns(undefined),
      getApprovalMode: returns(ApprovalMode.DEFAULT),
      getFastModel: returns(undefined),
      isInteractive: returns(false),
      getDebugMode: returns(false),
      getToolRegistry: returns({
        getTool: returns({
          displayName: 'Test Tool',
          description: 'A test tool',
          isOutputMarkdown: false,
        }),
      }),
      getResumedSessionData: returns(undefined),
      getSessionService: vi.fn(),
      // The auto-record reads the prompt through this chain, NOT getSystemPrompt.
      getLlmClient: vi.fn(() => mockLlmClient),
      // A distinguishable value that must NOT end up in the record.
      getSystemPrompt: returns('WRONG-system-prompt'),
      // The opt-in gate; enabled by default for this suite, overridden per test.
      isSystemInstructionRecordingEnabled: vi.fn().mockReturnValue(true),
    } as unknown as Config;

    vi.mocked(randomUUID).mockImplementation(
      () =>
        `00000000-0000-0000-0000-00000000000${++uuidCounter}` as `${string}-${string}-${string}-${string}-${string}`,
    );
    vi.mocked(path.join).mockImplementation((...args) => args.join('/'));
    vi.mocked(path.dirname).mockImplementation((p) => {
      const parts = p.split('/');
      parts.pop();
      return parts.join('/');
    });
    vi.mocked(execFileSync).mockReturnValue('main\n');
    vi.spyOn(fs, 'mkdirSync').mockImplementation(() => undefined);
    vi.spyOn(fs, 'writeFileSync').mockImplementation(() => undefined);
    vi.spyOn(fs, 'existsSync').mockReturnValue(false);

    vi.mocked(jsonl.writeLine).mockResolvedValue(undefined);
    mockLease = {
      sessionId: 'test-session-id',
      ownerId: 'test-owner-id',
      appendJsonLine: vi.fn((record: unknown) =>
        jsonl.writeLine('/test/session.jsonl', record),
      ),
      assertOwnedAndUnchanged: vi.fn().mockResolvedValue(undefined),
      release: vi.fn().mockResolvedValue(undefined),
    } as unknown as SessionWriterLease;

    svc = new ChatRecordingService(mockConfig, undefined, true);
    svc.activate(mockLease, undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Make the rendered system prompt available to the auto-record path. */
  function withSystemPrompt(prompt: string): void {
    mockChat.getGenerationConfig.mockReturnValue({ systemInstruction: prompt });
  }

  describe('recordSystemInstruction', () => {
    it('appends a system/instruction record carrying the prompt', async () => {
      svc.recordSystemInstruction('You are a helpful assistant.');
      await svc.flush();

      const records = writtenRecords();
      expect(records).toHaveLength(1);
      expect(records[0]!.type).toBe('system');
      expect(records[0]!.subtype).toBe('instruction');
      expect((records[0]!.systemPayload as { prompt: string }).prompt).toBe(
        'You are a helpful assistant.',
      );
    });

    it('records only once (deduplicates repeat calls)', async () => {
      svc.recordSystemInstruction('first');
      svc.recordSystemInstruction('second');
      await svc.flush();

      const instructions = writtenRecords().filter(isInstructionRecord);
      expect(instructions).toHaveLength(1);
      expect(
        (instructions[0]!.systemPayload as { prompt: string }).prompt,
      ).toBe('first');
    });
  });

  describe('auto-record from recordUserMessage', () => {
    it('records the instruction before the first user message', async () => {
      withSystemPrompt('Rendered system prompt.');

      svc.recordUserMessage([{ text: 'hello' }], undefined, undefined, 'p1');
      await svc.flush();

      const records = writtenRecords();
      const instructionIndex = records.findIndex(isInstructionRecord);
      const userIndex = records.findIndex((r) => r.type === 'user');
      expect(instructionIndex).toBeGreaterThanOrEqual(0);
      expect(userIndex).toBeGreaterThan(instructionIndex);
      expect(
        (records[instructionIndex]!.systemPayload as { prompt: string }).prompt,
      ).toBe('Rendered system prompt.');
    });

    it('reads the prompt from getLlmClient, not getSystemPrompt', async () => {
      withSystemPrompt('From generation config.');

      svc.recordUserMessage([{ text: 'hello' }]);
      await svc.flush();

      const instruction = writtenRecords().find(isInstructionRecord);
      expect((instruction!.systemPayload as { prompt: string }).prompt).toBe(
        'From generation config.',
      );
    });

    it('does not re-record on a later turn', async () => {
      withSystemPrompt('Rendered system prompt.');

      svc.recordUserMessage([{ text: 'first' }], undefined, undefined, 'p1');
      svc.recordUserMessage([{ text: 'second' }], undefined, undefined, 'p2');
      await svc.flush();

      expect(writtenRecords().filter(isInstructionRecord)).toHaveLength(1);
    });

    it('does not record when no LLM client is available', async () => {
      mockConfig.getLlmClient = vi.fn().mockReturnValue(undefined);

      svc.recordUserMessage([{ text: 'hello' }]);
      await svc.flush();

      expect(writtenRecords().filter(isInstructionRecord)).toHaveLength(0);
      // The user message itself is still recorded.
      expect(writtenRecords().some((r) => r.type === 'user')).toBe(true);
    });

    it('does not record when the generation config has no system instruction', async () => {
      mockChat.getGenerationConfig.mockReturnValue({});

      svc.recordUserMessage([{ text: 'hello' }]);
      await svc.flush();

      expect(writtenRecords().filter(isInstructionRecord)).toHaveLength(0);
      expect(writtenRecords().some((r) => r.type === 'user')).toBe(true);
    });

    it('still records the user message when reading the prompt throws', async () => {
      // Regression guard: a failure in the best-effort instruction read must
      // never break the user record.
      mockLlmClient.getChat.mockImplementation(() => {
        throw new Error('chat unavailable');
      });

      svc.recordUserMessage([{ text: 'hello' }]);
      await svc.flush();

      expect(writtenRecords().filter(isInstructionRecord)).toHaveLength(0);
      expect(writtenRecords().some((r) => r.type === 'user')).toBe(true);
    });

    it('is off unless the general.systemInstructionRecording setting is enabled', async () => {
      vi.mocked(mockConfig.isSystemInstructionRecordingEnabled).mockReturnValue(
        false,
      );
      withSystemPrompt('Rendered system prompt.');

      svc.recordUserMessage([{ text: 'hello' }]);
      await svc.flush();

      expect(writtenRecords().filter(isInstructionRecord)).toHaveLength(0);
      expect(writtenRecords().some((r) => r.type === 'user')).toBe(true);
    });
  });
});
