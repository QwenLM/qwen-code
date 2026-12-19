/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Which prompt text an ACP session hands core as what the person typed
 * (#9455), so compaction keeps it. These cases live beside the prompt suites
 * they extend, so those files do not keep growing.
 */

import {
  setupSessionTests,
  agentTelemetry,
  boundGoalHost,
  createEmptyStream,
  firstSentMessage,
  mockChat,
  mockConfig,
  mockGoalRuntime,
  mockLlmClient,
  session,
} from './__tests__/session-test-fixture.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import type { Part } from '@google/genai';

import { runAgentLoop } from '@qwen-code/qwen-code-core/core/agent-loop.js';
import { FinishReason } from '@qwen-code/qwen-code-core/core/genai-compat.js';
import * as core from '@qwen-code/qwen-code-core';

import {
  CHANNEL_PROMPT_META_KEY,
  CHANNEL_WORKFLOW_ORIGIN_META_KEY,
} from '@qwen-code/channel-base';

import * as nonInteractiveCliCommands from '../../nonInteractiveCliCommands.js';

describe('Session', () => {
  setupSessionTests();

  describe('prompt', () => {
    describe('typed-prompt mark (#9455)', () => {
      /** Texts of the sent parts that carry the typed-prompt mark. */
      const markedTexts = () =>
        firstSentMessage()
          .filter((part) => core.isTypedPrompt(part))
          .map((part) => part.text);

      /** Sends `prompt` with `editor.ts` readable as a referenced file. */
      async function promptWithEditorFile(
        prompt: Parameters<typeof session.prompt>[0]['prompt'],
      ) {
        const readManyFilesSpy = vi
          .spyOn(core, 'readManyFiles')
          .mockResolvedValue({
            contentParts:
              '\n--- Content from referenced files ---\nContent from @editor.ts:\nexport const answer = 42;\n--- End of content ---',
            files: [],
          } as Awaited<ReturnType<typeof core.readManyFiles>>);
        const targetDir = await fs.realpath(
          await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-acp-typed-')),
        );
        try {
          await fs.writeFile(
            path.join(targetDir, 'editor.ts'),
            'editor',
            'utf8',
          );
          mockConfig.getTargetDir = vi.fn().mockReturnValue(targetDir);
          await session.prompt({ sessionId: 'test-session-id', prompt });
        } finally {
          readManyFilesSpy.mockRestore();
          await fs.rm(targetDir, { recursive: true, force: true });
        }
      }

      const editorLink = {
        type: 'resource_link' as const,
        name: 'editor.ts',
        uri: 'file://editor.ts',
      };

      beforeEach(() => {
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createEmptyStream());
      });

      it('marks the text of a prompt with nothing attached', async () => {
        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'port the parser' }],
        });
        expect(markedTexts()).toEqual(['port the parser']);
      });

      it('marks the instruction and not the referenced file content', async () => {
        await promptWithEditorFile([
          { type: 'text', text: 'Reverse the string "hello"' },
          editorLink,
        ]);
        const marked = markedTexts();
        expect(marked).toHaveLength(1);
        expect(marked[0]).toContain('Reverse the string "hello"');
        expect(marked[0]).not.toContain('export const answer');
      });

      it('marks nothing for a model-only prompt', async () => {
        await session.prompt(
          {
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'original question' }],
          },
          {
            version: 1,
            sessionId: 'test-session-id',
            promptId: 'daemon-prompt-id',
          },
          undefined,
          '<realtime_delegation>private model context</realtime_delegation>',
        );
        expect(firstSentMessage().length).toBeGreaterThan(0);
        expect(markedTexts()).toEqual([]);
      });

      it('marks nothing for a prompt another session delegated', async () => {
        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'port the parser' }],
          _meta: {
            'qwen.daemon.promptSource': {
              sessionId: 'sender-session',
              workspaceCwd: '/workspace/a',
            },
          },
        });
        expect(firstSentMessage()).toEqual([{ text: 'port the parser' }]);
        expect(markedTexts()).toEqual([]);
      });

      it('marks nothing for a prompt that holds only an attachment', async () => {
        await promptWithEditorFile([editorLink]);
        expect(firstSentMessage().length).toBeGreaterThan(0);
        expect(markedTexts()).toEqual([]);
      });

      describe('text that starts with a slash but names no command', () => {
        const unknownCommand = '/notacommand port the parser';

        beforeEach(() => {
          vi.mocked(
            nonInteractiveCliCommands.handleSlashCommand,
          ).mockResolvedValueOnce({ type: 'no_command' });
        });

        /** The slash path ran on `text`, so the case below is the one under test. */
        const expectSlashPathRanOn = (text: string) =>
          expect(
            vi.mocked(nonInteractiveCliCommands.handleSlashCommand).mock
              .calls[0]?.[0],
          ).toBe(text);

        it('marks it: no command expanded it, so it is what the person typed', async () => {
          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: unknownCommand }],
          });
          expectSlashPathRanOn(unknownCommand);
          expect(markedTexts()).toEqual([unknownCommand]);
        });

        it('marks nothing for a model-only prompt', async () => {
          await session.prompt(
            {
              sessionId: 'test-session-id',
              prompt: [{ type: 'text', text: 'original question' }],
            },
            {
              version: 1,
              sessionId: 'test-session-id',
              promptId: 'daemon-prompt-id',
            },
            undefined,
            unknownCommand,
          );
          expectSlashPathRanOn(unknownCommand);
          expect(firstSentMessage().length).toBeGreaterThan(0);
          expect(markedTexts()).toEqual([]);
        });

        it('marks nothing for a prompt another session delegated', async () => {
          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: unknownCommand }],
            _meta: {
              'qwen.daemon.promptSource': {
                sessionId: 'sender-session',
                workspaceCwd: '/workspace/a',
              },
            },
          });
          expectSlashPathRanOn(unknownCommand);
          expect(firstSentMessage()).toEqual([{ text: unknownCommand }]);
          expect(markedTexts()).toEqual([]);
        });
      });

      // The sender says whether a person submitted the prompt, and the mark
      // reads that, as the UserPromptSubmit gate does: code-assembled text
      // such as a scheduled run's header is not what anyone typed.
      describe('what the sender says about who submitted it', () => {
        const origin = {
          channelName: 'telegram',
          chatId: 'chat-1',
          senderId: 'user-1',
        };
        const sentTexts = () => firstSentMessage().map((part) => part.text);

        it('marks nothing the daemon says no person submitted', async () => {
          const assembled = 'Scheduled task: nightly\n\nRun the checks.';
          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: assembled }],
            _meta: { 'qwen.daemon.userPrompt': false },
          });
          expect(sentTexts()).toContain(assembled);
          expect(markedTexts()).toEqual([]);
        });

        it('marks a channel message a person sent', async () => {
          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'port the parser' }],
            _meta: {
              [CHANNEL_PROMPT_META_KEY]: true,
              [CHANNEL_WORKFLOW_ORIGIN_META_KEY]: {
                ...origin,
                userInitiated: true,
              },
            },
          });
          expect(markedTexts()).toEqual(['port the parser']);
        });

        it('marks nothing a channel sends on its own', async () => {
          // A channel's loop or webhook job: the bridge stamps every channel
          // prompt as a user prompt, so only the origin tells them apart.
          const job = 'Loop job: summarize the open issues.';
          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: job }],
            _meta: {
              'qwen.daemon.userPrompt': true,
              [CHANNEL_PROMPT_META_KEY]: true,
              [CHANNEL_WORKFLOW_ORIGIN_META_KEY]: origin,
            },
          });
          expect(sentTexts()).toContain(job);
          expect(markedTexts()).toEqual([]);
        });
      });
    });

    describe('runtime Goal continuation', () => {
      it('leaves the text of a runtime Goal continuation unmarked (#9455)', async () => {
        // The continuation is written by the Goal runtime, not by the person,
        // so compaction must not keep it as their words.
        const permit: core.GoalTurnPermit = {
          goalId: 'goal-1',
          revision: 1,
          turnId: 'turn-typed',
        };
        mockGoalRuntime.getSnapshot.mockReturnValue({
          v: 2,
          activity: 'running',
          goal: {
            goalId: 'goal-1',
            revision: 1,
            objective: 'check weather',
            status: 'active',
            evidenceCursor: { recordId: 'cursor-1' },
            turnCount: 0,
            activeTimeMs: 0,
            tokensUsed: 0,
            createdAt: 1234,
            updatedAt: 1234,
          },
        });
        mockGoalRuntime.permitForTurn.mockImplementation((turnKey: string) =>
          turnKey === 'goal-runtime:turn-typed' ? permit : undefined,
        );
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createEmptyStream());
        expect(boundGoalHost).toBeDefined();
        await boundGoalHost!.startGoalTurn({
          permit,
          continuationContext: 'check weather',
        });
        await vi.waitFor(() => {
          expect(mockGoalRuntime.finishTurn).toHaveBeenCalledWith(permit);
        });
        expect(firstSentMessage().length).toBeGreaterThan(0);
        expect(
          firstSentMessage().some((part) => core.isTypedPrompt(part)),
        ).toBe(false);
      });
    });
  });

  describe.each([false, true])('shared loop round (kernel=%s)', (kernel) => {
    type RoundEvent = core.ServerLlmStreamEvent;

    beforeEach(() => {
      vi.mocked(runAgentLoop).mockClear();
    });

    afterEach(() => {
      // Each round ran in its own `runAgentLoop` call, on the kernel when on.
      for (const [options] of vi.mocked(runAgentLoop).mock.calls) {
        expect(options).toMatchObject({ maxRounds: 1, useEventBus: kernel });
      }
    });

    /** Streams each round's events from LlmClient, then empty rounds. */
    function useSharedRounds(...rounds: RoundEvent[][]) {
      mockConfig.isUnifiedAgentLoopEnabled = vi.fn().mockReturnValue(true);
      mockConfig.isEventBusAgentLoopEnabled = vi.fn().mockReturnValue(kernel);
      agentTelemetry.getActiveInteractionSpan.mockReturnValue(
        agentTelemetry.span,
      );
      Object.assign(mockLlmClient, {
        admitUserPrompt: vi.fn().mockResolvedValue({ blocked: false }),
      });
      const send = vi.fn();
      for (const events of rounds) {
        send.mockImplementationOnce(() =>
          (async function* () {
            for (const event of events) yield event;
          })(),
        );
      }
      send.mockImplementation(() => createEmptyStream());
      Object.assign(mockLlmClient, { sendMessageStream: send });
      return send;
    }

    const text = (value: string): RoundEvent => ({
      type: core.LlmEventType.Content,
      value,
    });
    const finished = (
      reason = FinishReason.STOP,
      usageMetadata?: object,
    ): RoundEvent => ({
      type: core.LlmEventType.Finished,
      value: { reason, usageMetadata },
    });

    it('hands core an attachment-first prompt with only its instruction marked (#9455)', async () => {
      const send = useSharedRounds([text('ok'), finished()]);

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [
          { type: 'text', text: 'check this log' },
          {
            type: 'resource',
            resource: {
              uri: 'attachment:///app.log',
              mimeType: 'text/plain',
              text: 'line1\nline2',
            },
          },
        ],
        _meta: { 'qwen.daemon.submittedPrompt': 'check this log' },
      });

      expect(send).toHaveBeenCalledOnce();
      const [parts, , , options] = send.mock.calls[0] as [
        Part[],
        unknown,
        unknown,
        Record<string, unknown>,
      ];
      // The shared round passes the person's words on as `humanInput`, which
      // is what makes core mark a request, and the attachment comes first.
      expect(options).toMatchObject({ humanInput: { text: 'check this log' } });
      const marked = (core.markFirstTextPartUnlessMarked(parts) as Part[])
        .filter((part) => core.isTypedPrompt(part))
        .map((part) => part.text ?? '');
      expect(marked).toHaveLength(1);
      expect(marked[0]).toContain('check this log');
      expect(marked[0]).not.toContain('line1');
    });
  });
});
