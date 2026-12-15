// @vitest-environment jsdom
import {
  mockConnection,
  mockSessionActions,
  mockWorkspace,
  mockWorkspaceActions,
  mockStore,
  testState,
  editorRestoreImages,
  settingsReload,
  settingsSetValue,
  sessionCatalogController,
  renderApp,
  flush,
  clickSubmit,
  deferred,
  openComposerSkills,
  skillCommandFixture,
  worktreeDefaultSetting,
} from './test/app-fixture';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createRef } from 'react';

import {
  DaemonHttpError,
  type DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import type { WebShellApi } from './App';

describe('App session callbacks', () => {
  describe('standalone assistant feedback telemetry wiring', () => {
    beforeEach(() => {
      mockConnection.capabilities.features = ['session_turn_feedback'];
    });

    // MessageList is mocked in this harness, so the wiring is asserted on
    // the customization it receives; the rendered marks and the click →
    // onRate leg live in the MessageList/AssistantMessage tests and the
    // assistant-feedback Playwright spec.
    function rate(rating: 'up' | 'down' | null): void {
      const onRate = testState.capturedAssistantFeedback?.onRate;
      expect(onRate).toBeDefined();
      onRate!({
        rating,
        sessionId: 'session-1',
        promptId: 'prompt-1',
        userMessage: { text: 'hello' },
      });
    }

    it('offers the marks and reports a satisfied mark', async () => {
      renderApp({}, undefined, true);
      await flush();

      expect(testState.capturedAssistantFeedback).toBeDefined();
      rate('up');

      expect(mockSessionActions.rateAssistantTurn).toHaveBeenCalledWith(
        'prompt-1',
        'up',
      );
    });

    it('reports a dissatisfied mark', async () => {
      renderApp({}, undefined, true);
      await flush();

      rate('down');

      expect(mockSessionActions.rateAssistantTurn).toHaveBeenCalledWith(
        'prompt-1',
        'down',
      );
    });

    it('does not report clearing a lit mark', async () => {
      renderApp({}, undefined, true);
      await flush();

      rate(null);

      expect(mockSessionActions.rateAssistantTurn).not.toHaveBeenCalled();
    });

    it('does not record a mark owned by another session (split pane)', async () => {
      renderApp({}, undefined, true);
      await flush();

      const onRate = testState.capturedAssistantFeedback?.onRate;
      expect(onRate).toBeDefined();
      onRate!({
        rating: 'up',
        sessionId: 'other-session',
        promptId: 'prompt-1',
        userMessage: { text: 'hello' },
      });

      expect(mockSessionActions.rateAssistantTurn).not.toHaveBeenCalled();
    });

    it('still dispatches when the payload carries no session id', async () => {
      renderApp({}, undefined, true);
      await flush();

      const onRate = testState.capturedAssistantFeedback?.onRate;
      expect(onRate).toBeDefined();
      onRate!({
        rating: 'down',
        promptId: 'prompt-1',
        userMessage: { text: 'hello' },
      });

      expect(mockSessionActions.rateAssistantTurn).toHaveBeenCalledWith(
        'prompt-1',
        'down',
      );
    });

    it('keeps the marks hidden without the capability', async () => {
      mockConnection.capabilities.features = [];
      renderApp({}, undefined, true);
      await flush();

      expect(testState.capturedAssistantFeedback).toBeUndefined();
    });

    it('does not wire telemetry for embedded hosts', async () => {
      renderApp({}, undefined, false);
      await flush();

      expect(testState.capturedAssistantFeedback).toBeUndefined();
    });

    it('lets a host-provided option win over the standalone wiring', async () => {
      const onRate = vi.fn();
      renderApp({ assistantFeedback: { onRate } }, undefined, true);
      await flush();

      expect(testState.capturedAssistantFeedback?.onRate).toBe(onRate);
      rate('up');

      expect(onRate).toHaveBeenCalledWith(
        expect.objectContaining({ promptId: 'prompt-1', rating: 'up' }),
      );
      expect(mockSessionActions.rateAssistantTurn).not.toHaveBeenCalled();
    });

    it('honors a host disabling the marks even standalone', async () => {
      renderApp({ assistantFeedback: { enabled: false } }, undefined, true);
      await flush();

      expect(testState.capturedAssistantFeedback?.enabled).toBe(false);
      expect(testState.capturedAssistantFeedback?.onRate).toBeUndefined();
    });
  });

  describe('cancelling a prompt before it produced anything', () => {
    const snapshot = (turnIndex: number) => ({
      promptId: `prompt-${turnIndex}`,
      daemonPromptId: turnIndex === 1 ? PROMPT_ID : 'daemon-first',
      turnIndex,
      timestamp: '2026-01-01T00:00:00.000Z',
      diffStats: { filesChanged: 0, insertions: 0, deletions: 0 },
    });
    const PROMPT_ID = 'http-prompt-1';

    let settleSend: (result: { stopReason: string }) => void;

    beforeEach(() => {
      testState.blocks = [
        { id: 'u0', kind: 'user', text: 'first' },
        { id: 'a0', kind: 'assistant', text: 'answer' },
      ];
      settleSend = () => {};
      mockSessionActions.sendPrompt.mockImplementation((text, options) => {
        testState.blocks = [
          ...testState.blocks,
          { id: 'u1', kind: 'user', text, promptId: PROMPT_ID },
        ];
        options?.onAdmissionStarted?.();
        options?.onAdmitted?.({ promptId: PROMPT_ID });
        return new Promise((resolve) => {
          settleSend = resolve;
        });
      });
      // The real cancel aborts the in-flight send before the daemon answers.
      mockSessionActions.cancel.mockImplementation(async () => {
        settleSend({ stopReason: 'cancelled' });
        await Promise.resolve();
        testState.blocks = [
          ...testState.blocks,
          { id: 'c1', kind: 'prompt_cancelled' },
        ];
      });
      mockSessionActions.getRewindSnapshots.mockResolvedValue({
        snapshots: [snapshot(0), snapshot(1)],
      });
      mockSessionActions.rewindSession.mockResolvedValue(undefined);
    });

    // The daemon's terminal event for the turn, published after every block
    // it produced has been applied.
    async function settleTurn(
      outcome: 'cancelled' | 'completed' | 'failed' = 'cancelled',
      promptId = PROMPT_ID,
      // `null`: a frame without an originator, as a scripted peer produces.
      originatorClientId: string | null = mockConnection.clientId,
    ) {
      await act(async () => {
        for (const listener of testState.promptSettledListeners) {
          listener({
            sessionId: 'session-1',
            promptId,
            outcome,
            ...(originatorClientId ? { originatorClientId } : {}),
          });
        }
      });
      await flush();
    }

    async function submitAndCancel(
      beforeCancel?: () => void,
      images?: Array<{ data: string; media_type: string }>,
      text = 'oops typo',
    ) {
      await act(async () => {
        testState.latestChatEditorProps?.onSubmit(text, images);
      });
      await vi.waitFor(() =>
        expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce(),
      );
      testState.prompt = '';
      beforeCancel?.();
      await flush();
      await act(async () => {
        testState.latestChatEditorProps?.onCancel?.();
      });
      await vi.waitFor(() =>
        expect(mockSessionActions.cancel).toHaveBeenCalledOnce(),
      );
      await flush();
    }

    function expectPlainStop(composer = '') {
      expect(testState.prompt).toBe(composer);
      expect(mockSessionActions.getRewindSnapshots).not.toHaveBeenCalled();
      expect(mockSessionActions.rewindSession).not.toHaveBeenCalled();
    }

    it.each(['checkpoint', 'user'] as const)(
      'restores cancelled text without rewinding a duplicated %s identity',
      async (kind) => {
        if (kind === 'checkpoint') {
          mockSessionActions.getRewindSnapshots.mockResolvedValue({
            snapshots: [
              snapshot(1),
              { ...snapshot(2), daemonPromptId: PROMPT_ID },
            ],
          });
        }
        renderApp({ language: 'en' });
        await flush();
        await submitAndCancel(() => {
          if (kind === 'user') {
            testState.blocks = [
              {
                id: 'duplicate-user',
                kind: 'user',
                text: 'older duplicate',
                promptId: PROMPT_ID,
              },
              ...testState.blocks,
            ];
          }
        });
        await settleTurn();
        expect(testState.prompt).toBe('oops typo');
        expect(mockSessionActions.getRewindSnapshots).toHaveBeenCalledOnce();
        expect(mockSessionActions.rewindSession).not.toHaveBeenCalled();
        expect(testState.queuedPromptWriteBlocked).toBe(false);
      },
    );

    it('hands the prompt back to the composer and rewinds the turn once it settles', async () => {
      const images = [{ data: 'aGVsbG8=', media_type: 'image/png' }];
      renderApp({ language: 'en' });
      await flush();
      await submitAndCancel(() => {
        testState.blocks = [
          ...testState.blocks,
          { id: 't1', kind: 'thought', text: 'thinking' },
        ];
      }, images);

      // Nothing moves until the daemon reports the turn as ended.
      expectPlainStop();
      await settleTurn();

      expect(testState.prompt).toBe('oops typo');
      expect(editorRestoreImages).toHaveBeenCalledWith(images);
      await vi.waitFor(() =>
        expect(mockSessionActions.rewindSession).toHaveBeenCalledWith(
          'prompt-1',
          { rewindFiles: false, silent: true },
        ),
      );
      expect(mockSessionActions.getRewindSnapshots).toHaveBeenCalledWith({
        silent: true,
      });
    });

    it('keeps the answer when it only arrives after the cancel returned', async () => {
      renderApp({ language: 'en' });
      await flush();
      await submitAndCancel();
      // The daemon had already produced the answer; its event was still on
      // the way when the cancel and the transcript check could have run.
      testState.blocks = [
        ...testState.blocks.slice(0, -1),
        { id: 'a1', kind: 'assistant', text: 'late answer' },
        { id: 'c1', kind: 'prompt_cancelled' },
      ];
      await settleTurn();

      expectPlainStop();
    });

    it('takes back a prompt whose block only lands once it is admitted', async () => {
      mockSessionActions.sendPrompt.mockImplementation(
        async (text, options) => {
          // Attachments upload first; the transcript block follows admission.
          await Promise.resolve();
          testState.blocks = [
            ...testState.blocks,
            { id: 'u1', kind: 'user', text, promptId: PROMPT_ID },
          ];
          options?.onAdmissionStarted?.();
          options?.onAdmitted?.({ promptId: PROMPT_ID });
          return new Promise((resolve) => {
            settleSend = resolve;
          });
        },
      );
      renderApp({ language: 'en' });
      await flush();
      await submitAndCancel();
      await settleTurn();

      expect(testState.prompt).toBe('oops typo');
      await vi.waitFor(() =>
        expect(mockSessionActions.rewindSession).toHaveBeenCalledOnce(),
      );
    });

    describe('a prompt cancelled before its admission returned', () => {
      beforeEach(() => {
        mockSessionActions.sendPrompt.mockImplementation((text) => {
          testState.blocks = [
            ...testState.blocks,
            { id: 'u1', kind: 'user', text },
          ];
          return new Promise((resolve) => {
            settleSend = resolve;
          });
        });
      });

      it('returns an unassociated prompt to the composer without rewinding another turn', async () => {
        renderApp({ language: 'en' });
        await flush();
        await submitAndCancel();
        // The daemon took the prompt anyway; its terminal frame names this
        // client as the originator.
        await settleTurn('cancelled', 'http-prompt-unseen');

        expect(testState.prompt).toBe('oops typo');
        expect(mockSessionActions.rewindSession).not.toHaveBeenCalled();
      });

      it("is only stopped when another client's turn settles", async () => {
        renderApp({ language: 'en' });
        await flush();
        await submitAndCancel();
        await settleTurn('cancelled', 'http-prompt-unseen', 'client-other');
        await settleTurn('cancelled', 'http-prompt-unseen-2', null);

        expectPlainStop();
      });

      it('is only stopped when the daemon never took it', async () => {
        mockSessionActions.getRewindSnapshots.mockResolvedValue({
          snapshots: [snapshot(0)],
        });
        renderApp({ language: 'en' });
        await flush();
        await submitAndCancel();

        // No terminal event ever comes for it.
        expectPlainStop();
      });
    });

    it.each([
      [
        'the answer had started',
        () => {
          testState.blocks = [
            ...testState.blocks,
            { id: 'a1', kind: 'assistant', text: 'partial' },
          ];
        },
        '',
      ],
      [
        'a new draft is in the composer',
        () => {
          testState.prompt = 'new draft';
        },
        'new draft',
      ],
    ])('only stops the turn when %s', async (_name, arrange, composer) => {
      renderApp({ language: 'en' });
      await flush();
      await submitAndCancel(arrange);
      await settleTurn();

      expectPlainStop(composer);
    });

    it.each([
      ['finished on its own', 'completed'],
      ['failed on its own', 'failed'],
    ] as const)('keeps a turn that %s', async (_name, outcome) => {
      renderApp({ language: 'en' });
      await flush();
      await submitAndCancel();
      await settleTurn(outcome);

      expectPlainStop();
    });

    it('ignores the settlement of another prompt', async () => {
      renderApp({ language: 'en' });
      await flush();
      await submitAndCancel();
      await settleTurn('cancelled', 'http-prompt-other');

      expectPlainStop();
      await settleTurn();
      expect(testState.prompt).toBe('oops typo');
    });

    it('lets a take-back lapse when the turn takes too long to settle', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        renderApp({ language: 'en' });
        await flush();
        await submitAndCancel();
        vi.advanceTimersByTime(10_001);
        await settleTurn();

        expectPlainStop();
      } finally {
        vi.useRealTimers();
      }
    });

    it('only stops the turn while session writes are blocked', async () => {
      const { rerender } = renderApp({ language: 'en' });
      await flush();
      try {
        await submitAndCancel(() => {
          mockConnection.loadingTranscript = true;
          rerender({ language: 'en' });
        });
        await settleTurn();

        expectPlainStop();
      } finally {
        mockConnection.loadingTranscript = false;
      }
    });

    it('only stops the turn when a follow-up is queued', async () => {
      const { rerender } = renderApp({ language: 'en' });
      await flush();
      await submitAndCancel(() => {
        testState.queuedPrompts = [{ id: 1, text: 'follow up' }];
        rerender({ language: 'en' });
      });
      await settleTurn();

      expectPlainStop();
    });

    it('only stops a turn this client did not send', async () => {
      testState.blocks = [
        ...testState.blocks,
        { id: 'u1', kind: 'user', text: 'from another client' },
      ];
      testState.prompt = '';
      renderApp({ language: 'en' });
      await flush();
      await act(async () => {
        testState.latestChatEditorProps?.onCancel?.();
      });
      await flush();
      await settleTurn();

      expect(mockSessionActions.cancel).toHaveBeenCalledOnce();
      expectPlainStop();
    });

    it('only stops the turn when another prompt already followed it', async () => {
      mockSessionActions.cancel.mockImplementation(async () => {
        settleSend({ stopReason: 'cancelled' });
        testState.blocks = [
          ...testState.blocks,
          { id: 'c1', kind: 'prompt_cancelled' },
          { id: 'u2', kind: 'user', text: 'from another client' },
        ];
      });
      renderApp({ language: 'en' });
      await flush();
      await submitAndCancel();
      await settleTurn();

      expectPlainStop();
    });

    it('only stops a slash command turn', async () => {
      renderApp({ language: 'en' });
      await flush();
      await submitAndCancel(undefined, undefined, '/deploy staging');
      await settleTurn();

      expectPlainStop();
    });

    it('only stops the turn when a prompt from elsewhere landed before admission', async () => {
      let admit: () => void = () => {};
      mockSessionActions.sendPrompt.mockImplementation((text, options) => {
        testState.blocks = [
          ...testState.blocks,
          { id: 'u1', kind: 'user', text },
        ];
        admit = () => options?.onAdmitted?.({ promptId: PROMPT_ID });
        return new Promise((resolve) => {
          settleSend = resolve;
        });
      });
      renderApp({ language: 'en' });
      await flush();
      await submitAndCancel(() => {
        testState.blocks = [
          ...testState.blocks,
          { id: 'u2', kind: 'user', text: 'from another client' },
        ];
        admit();
      });
      await settleTurn();

      expectPlainStop();
    });

    it('keeps the turn in history when older history is not loaded', async () => {
      testState.transcriptHasMore = true;
      renderApp({ language: 'en' });
      await flush();
      await submitAndCancel();
      await settleTurn();

      expect(testState.prompt).toBe('oops typo');
      expect(mockSessionActions.getRewindSnapshots).not.toHaveBeenCalled();
      expect(mockSessionActions.rewindSession).not.toHaveBeenCalled();
    });

    it('keeps the turn in history when the newest snapshot is an earlier turn', async () => {
      mockSessionActions.getRewindSnapshots.mockResolvedValue({
        snapshots: [snapshot(0)],
      });
      renderApp({ language: 'en' });
      await flush();
      await submitAndCancel();
      await settleTurn();

      expect(testState.prompt).toBe('oops typo');
      await vi.waitFor(() =>
        expect(mockSessionActions.getRewindSnapshots).toHaveBeenCalledOnce(),
      );
      await flush();
      expect(mockSessionActions.rewindSession).not.toHaveBeenCalled();
    });

    it('leaves everything alone when the cancel itself fails', async () => {
      mockSessionActions.cancel.mockRejectedValue(new Error('not generating'));
      renderApp({ language: 'en' });
      await flush();
      await submitAndCancel();

      expectPlainStop();
    });

    describe('holding prompts back while the turn is taken back', () => {
      const corrected = async () => {
        await act(async () => {
          testState.latestChatEditorProps?.onSubmit('corrected prompt');
        });
        await flush();
      };

      it('does not send a correction before the snapshots are read', async () => {
        let readSnapshots: () => void = () => {};
        mockSessionActions.getRewindSnapshots.mockImplementation(
          () =>
            new Promise((resolve) => {
              readSnapshots = () =>
                resolve({ snapshots: [snapshot(0), snapshot(1)] });
            }),
        );
        const { rerender } = renderApp({ language: 'en' });
        await flush();
        await submitAndCancel();
        await settleTurn();
        expect(testState.prompt).toBe('oops typo');

        // Refused, the draft stays: the turn it would follow is going away.
        await corrected();
        expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce();
        expect(testState.queuedPromptWriteBlocked).toBe(true);

        await act(async () => {
          readSnapshots();
        });
        await flush();
        expect(mockSessionActions.rewindSession).toHaveBeenCalledOnce();
        // The `session_rewound` event drops the turn.
        testState.blocks = testState.blocks.slice(0, 2);
        rerender({ language: 'en' });
        await flush();
        expect(testState.queuedPromptWriteBlocked).toBe(false);
        await corrected();
        expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);
      });

      it('does not send a correction before the rewind reached the transcript', async () => {
        const { rerender } = renderApp({ language: 'en' });
        await flush();
        await submitAndCancel();
        await settleTurn();
        await vi.waitFor(() =>
          expect(mockSessionActions.rewindSession).toHaveBeenCalledOnce(),
        );
        await flush();

        // The rewind call returned, its `session_rewound` has not arrived.
        await corrected();
        expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce();
        expect(testState.queuedPromptWriteBlocked).toBe(true);

        testState.blocks = testState.blocks.slice(0, 2);
        rerender({ language: 'en' });
        await flush();
        expect(testState.queuedPromptWriteBlocked).toBe(false);
        await corrected();
        expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);
      });

      it('releases prompts when the daemon refuses the rewind', async () => {
        mockSessionActions.rewindSession.mockRejectedValue(
          new DaemonHttpError(400, {}, 'unavailable for SSH workspaces'),
        );
        renderApp({ language: 'en' });
        await flush();
        await submitAndCancel();
        await settleTurn();
        await vi.waitFor(() =>
          expect(mockSessionActions.rewindSession).toHaveBeenCalledOnce(),
        );
        await flush();

        expect(testState.prompt).toBe('oops typo');
        expect(testState.queuedPromptWriteBlocked).toBe(false);
        await corrected();
        expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);
      });

      describe('when the rewind fails for an unknown reason', () => {
        // The daemon's listing before and after it applied the rewind.
        const listedBefore = { snapshots: [snapshot(0), snapshot(1)] };
        const listedAfter = { snapshots: [snapshot(0)] };

        const failRewind = async () => {
          mockSessionActions.rewindSession.mockRejectedValue(
            new TypeError('fetch failed'),
          );
          const rendered = renderApp({ language: 'en' });
          await flush();
          await submitAndCancel();
          await settleTurn();
          await vi.waitFor(() =>
            expect(mockSessionActions.rewindSession).toHaveBeenCalledOnce(),
          );
          await flush();
          return rendered;
        };

        it('holds prompts until the event arrives when the daemon no longer lists the turn', async () => {
          mockSessionActions.getRewindSnapshots
            .mockResolvedValueOnce(listedBefore)
            .mockResolvedValue(listedAfter);
          vi.useFakeTimers({ toFake: ['Date'] });
          try {
            const { rerender } = await failRewind();
            await vi.waitFor(() =>
              expect(
                mockSessionActions.getRewindSnapshots,
              ).toHaveBeenCalledTimes(2),
            );
            await flush();

            // The daemon did rewind; no amount of waiting makes the correction
            // safe to send before its event has dropped the turn.
            expect(testState.queuedPromptWriteBlocked).toBe(true);
            vi.setSystemTime(Date.now() + 2_100);
            await corrected();
            expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce();
            expect(testState.queuedPromptWriteBlocked).toBe(true);
            expect(mockSessionActions.getRewindSnapshots).toHaveBeenCalledTimes(
              2,
            );

            testState.blocks = testState.blocks.slice(0, 2);
            rerender({ language: 'en' });
            await flush();
            expect(testState.queuedPromptWriteBlocked).toBe(false);
            await corrected();
            expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);
          } finally {
            vi.useRealTimers();
          }
        });

        it('releases prompts once the daemon has twice listed the turn as still there', async () => {
          mockSessionActions.getRewindSnapshots.mockResolvedValue(listedBefore);
          await failRewind();

          // One reading can predate a rewind still queued at the daemon.
          await vi.waitFor(() =>
            expect(mockSessionActions.getRewindSnapshots).toHaveBeenCalledTimes(
              2,
            ),
          );
          await flush();
          expect(testState.queuedPromptWriteBlocked).toBe(true);
          await corrected();
          expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce();

          await act(async () => {
            await vi.waitFor(
              () =>
                expect(
                  mockSessionActions.getRewindSnapshots,
                ).toHaveBeenCalledTimes(3),
              { timeout: 2_000 },
            );
            await flush();
          });
          expect(testState.queuedPromptWriteBlocked).toBe(false);
          expect(testState.prompt).toBe('oops typo');
          await corrected();
          expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);
          expect(mockSessionActions.getRewindSnapshots).toHaveBeenCalledTimes(
            3,
          );
        });

        it('keeps asking while the daemon cannot be reached', async () => {
          mockSessionActions.getRewindSnapshots
            .mockResolvedValueOnce(listedBefore)
            .mockRejectedValueOnce(new TypeError('fetch failed'))
            .mockResolvedValue(listedAfter);
          const { rerender } = await failRewind();

          await vi.waitFor(
            () =>
              expect(
                mockSessionActions.getRewindSnapshots,
              ).toHaveBeenCalledTimes(3),
            { timeout: 2_000 },
          );
          await flush();
          expect(testState.queuedPromptWriteBlocked).toBe(true);
          await corrected();
          expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce();

          testState.blocks = testState.blocks.slice(0, 2);
          rerender({ language: 'en' });
          await flush();
          expect(testState.queuedPromptWriteBlocked).toBe(false);
          await corrected();
          expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);
        });

        it('stops asking once the transcript shows the rewind', async () => {
          let answerSnapshots: () => void = () => {};
          mockSessionActions.getRewindSnapshots
            .mockResolvedValueOnce(listedBefore)
            .mockImplementation(
              () =>
                new Promise((resolve) => {
                  answerSnapshots = () => resolve(listedBefore);
                }),
            );
          const { rerender } = await failRewind();
          await vi.waitFor(() =>
            expect(mockSessionActions.getRewindSnapshots).toHaveBeenCalledTimes(
              2,
            ),
          );

          // The event lands while the daemon is still being asked.
          testState.blocks = testState.blocks.slice(0, 2);
          rerender({ language: 'en' });
          await flush();
          expect(testState.queuedPromptWriteBlocked).toBe(false);
          await act(async () => {
            answerSnapshots();
          });
          await flush();
          await corrected();
          expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);
          // Long enough for a recheck to have been due.
          await new Promise((resolve) => setTimeout(resolve, 700));
          expect(mockSessionActions.getRewindSnapshots).toHaveBeenCalledTimes(
            2,
          );
        });
      });

      it('releases prompts when the snapshots cannot be read', async () => {
        mockSessionActions.getRewindSnapshots.mockRejectedValue(
          new TypeError('fetch failed'),
        );
        renderApp({ language: 'en' });
        await flush();
        await submitAndCancel();
        await settleTurn();
        await vi.waitFor(() =>
          expect(mockSessionActions.getRewindSnapshots).toHaveBeenCalledOnce(),
        );
        await flush();

        // No rewind was issued, so none can land.
        expect(testState.prompt).toBe('oops typo');
        expect(mockSessionActions.rewindSession).not.toHaveBeenCalled();
        expect(testState.queuedPromptWriteBlocked).toBe(false);
        await corrected();
        expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);
        expect(mockSessionActions.getRewindSnapshots).toHaveBeenCalledOnce();
      });

      it('releases prompts when no rewind is issued', async () => {
        mockSessionActions.getRewindSnapshots.mockResolvedValue({
          snapshots: [snapshot(0)],
        });
        renderApp({ language: 'en' });
        await flush();
        await submitAndCancel();
        await settleTurn();
        await vi.waitFor(() =>
          expect(mockSessionActions.getRewindSnapshots).toHaveBeenCalledOnce(),
        );
        await flush();

        expect(testState.queuedPromptWriteBlocked).toBe(false);
        await corrected();
        expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);
      });
    });
  });

  describe('inline user message edits', () => {
    beforeEach(() => {
      testState.blocks = [
        {
          id: 'u0',
          kind: 'user',
          text: 'original',
          promptId: 'daemon-original',
        },
      ];
      mockStore.appendLocalUserMessage.mockImplementation(
        (text, images, meta, files) => {
          testState.blocks = [
            ...testState.blocks,
            {
              id: 'local-recovered-edit',
              kind: 'user',
              text,
              images,
              meta,
              files,
            },
          ];
        },
      );
      mockSessionActions.getRewindSnapshots.mockResolvedValue({
        snapshots: [
          {
            promptId: 'prompt-1',
            daemonPromptId: 'daemon-original',
            turnIndex: 2,
            timestamp: '2026-01-01T00:00:00.000Z',
            diffStats: { filesChanged: 0, insertions: 0, deletions: 0 },
          },
        ],
      });
      mockSessionActions.rewindSession.mockImplementation(async () => {
        testState.blocks = [];
      });
      mockSessionActions.sendPrompt.mockImplementation(
        async (_text, options) => {
          options?.onAdmissionStarted?.();
          options?.onAdmitted?.();
        },
      );
    });

    function submit(content = 'edited text') {
      return testState.latestMessageListProps!.onSubmitUserMessageEdit!(
        0,
        content,
      );
    }

    it.each(['missing block identity', 'duplicate checkpoint identity'])(
      'refuses an inline edit with %s without changing the transcript',
      async (kind) => {
        if (kind === 'missing block identity') {
          testState.blocks = [{ id: 'u0', kind: 'user', text: 'original' }];
        }
        const checkpoint = {
          promptId: 'prompt-1',
          daemonPromptId: 'daemon-original',
          turnIndex: 0,
          timestamp: '2026-01-01T00:00:00.000Z',
          diffStats: { filesChanged: 0, insertions: 0, deletions: 0 },
        };
        mockSessionActions.getRewindSnapshots.mockResolvedValue({
          snapshots:
            kind === 'duplicate checkpoint identity'
              ? [
                  checkpoint,
                  {
                    ...checkpoint,
                    promptId: 'another-checkpoint',
                    turnIndex: 7,
                  },
                ]
              : [checkpoint],
        });
        const before = [...testState.blocks];
        renderApp({ language: 'en' });
        await flush();
        let accepted;
        await act(async () => {
          accepted = await submit();
        });
        expect(accepted).toBe(false);
        expect(mockSessionActions.getRewindSnapshots).toHaveBeenCalledOnce();
        expect(mockSessionActions.rewindSession).not.toHaveBeenCalled();
        expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
        expect(testState.blocks).toEqual(before);
      },
    );

    it('opens without rewinding and sends only after preflight and rewind', async () => {
      const prepareSubmit = vi.fn().mockResolvedValue(undefined);
      const onSubmitBefore = vi.fn().mockResolvedValue(undefined);
      renderApp({ language: 'en', prepareSubmit, onSubmitBefore });
      await flush();
      act(() => {
        testState.latestMessageListProps?.onEditUserMessage?.(0, 'original');
      });
      expect(mockSessionActions.rewindSession).not.toHaveBeenCalled();
      let accepted;
      await act(async () => {
        accepted = await submit();
      });
      expect(accepted).toBe(true);
      expect(prepareSubmit).toHaveBeenCalledOnce();
      expect(onSubmitBefore).toHaveBeenCalledOnce();
      expect(onSubmitBefore.mock.invocationCallOrder[0]).toBeLessThan(
        mockSessionActions.rewindSession.mock.invocationCallOrder[0],
      );
      expect(
        mockSessionActions.rewindSession.mock.invocationCallOrder[0],
      ).toBeLessThan(mockSessionActions.sendPrompt.mock.invocationCallOrder[0]);
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
        'edited text',
        expect.objectContaining({ images: undefined, files: undefined }),
      );
      expect(testState.prompt).toBe('hello');
    });

    it.each(['prepareSubmit', 'onSubmitBefore'] as const)(
      'does not rewind when %s rejects',
      async (hook) => {
        const reject = vi.fn().mockRejectedValue(new Error('host says no'));
        renderApp({ language: 'en', [hook]: reject });
        await flush();
        let accepted;
        await act(async () => {
          accepted = await submit();
        });
        expect(reject).toHaveBeenCalledOnce();
        expect(accepted).toBe(false);
        expect(mockSessionActions.rewindSession).not.toHaveBeenCalled();
        expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
        expect(testState.blocks).toEqual([
          {
            id: 'u0',
            kind: 'user',
            text: 'original',
            promptId: 'daemon-original',
          },
        ]);
        expect(testState.prompt).toBe('hello');
      },
    );

    it.each(['/auth', '/login', '/connect', '/ auth'])(
      'refuses a host-disabled model setup edit (%s) before rewinding',
      async (text) => {
        const onToast = vi.fn();
        renderApp({
          language: 'en',
          modelManagement: { allowAdd: false, allowDelete: false },
          onToast,
        });
        await flush();
        let accepted;
        await act(async () => {
          accepted = await submit(text);
        });
        expect(accepted).toBe(false);
        expect(onToast).toHaveBeenCalledWith(
          'info',
          'Adding models is disabled by the host.',
        );
        expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
        expect(mockSessionActions.rewindSession).not.toHaveBeenCalled();
        expect(
          testState.latestMessageListProps?.failedPromptMessageId,
        ).toBeUndefined();
      },
    );

    it('allows an ordinary inline edit while model setup is disabled', async () => {
      const prepareSubmit = vi.fn().mockResolvedValue(undefined);
      renderApp({ modelManagement: { allowAdd: false }, prepareSubmit });
      await flush();
      await act(async () => {
        expect(await submit('ordinary edited question')).toBe(true);
      });
      expect(prepareSubmit).toHaveBeenCalledOnce();
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
        'ordinary edited question',
        expect.anything(),
      );
    });

    it('refuses a failed model setup edit retry after the host tightens policy', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      mockSessionActions.sendPrompt.mockRejectedValueOnce(
        new DaemonHttpError(413, {}, 'Prompt too large'),
      );
      const onToast = vi.fn();
      const { rerender } = renderApp({ onToast });
      await flush();
      await act(async () => {
        expect(await submit('/auth')).toBe(false);
      });
      rerender({ onToast });
      await flush();
      expect(testState.latestMessageListProps?.failedPromptMessageId).toBe(
        'local-recovered-edit',
      );
      const retry = testState.latestMessageListProps?.onRetryFailedPrompt;
      expect(retry).toBeTypeOf('function');
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(1);
      rerender({ modelManagement: { allowAdd: false }, onToast });
      await flush();
      await act(async () => {
        retry?.();
      });
      await flush();
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(1);
      expect(onToast).toHaveBeenCalledWith(
        'info',
        'Adding models is disabled by the host.',
      );
    });

    it.each(['snapshots', 'rewind'] as const)(
      'cancels an old edit after switching sessions during %s',
      async (stage) => {
        const gate = deferred<void>();
        if (stage === 'snapshots') {
          mockSessionActions.getRewindSnapshots.mockImplementationOnce(
            async () => {
              await gate.promise;
              return {
                snapshots: [
                  {
                    promptId: 'prompt-1',
                    daemonPromptId: 'daemon-original',
                    turnIndex: 2,
                  },
                ],
              };
            },
          );
        } else {
          mockSessionActions.rewindSession.mockImplementationOnce(
            () => gate.promise,
          );
        }
        const { rerender } = renderApp({ language: 'en' });
        await flush();
        let operation: ReturnType<typeof submit>;
        act(() => {
          operation = submit('private edit');
        });
        await flush();
        expect(mockSessionActions.getRewindSnapshots).toHaveBeenCalledOnce();
        if (stage === 'rewind')
          expect(mockSessionActions.rewindSession).toHaveBeenCalledOnce();
        act(() => {
          mockConnection.sessionId = 'session-2';
          mockConnection.workspaceCwd = '/tmp/project-2';
          testState.ownerVersion += 1;
          rerender();
        });
        let accepted;
        await act(async () => {
          gate.resolve();
          accepted = await operation;
        });
        expect(accepted).toBe(false);
        expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
        if (stage === 'snapshots')
          expect(mockSessionActions.rewindSession).not.toHaveBeenCalled();
        expect(testState.prompt).not.toContain('private edit');
      },
    );

    it('waits for the rewind event before sending', async () => {
      mockSessionActions.rewindSession.mockResolvedValue(undefined);
      renderApp({ language: 'en' });
      await flush();
      vi.useFakeTimers();
      try {
        let operation: ReturnType<typeof submit>;
        act(() => {
          operation = submit();
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(32);
        });
        expect(mockSessionActions.rewindSession).toHaveBeenCalledOnce();
        expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
        testState.blocks = [];
        let accepted;
        await act(async () => {
          await vi.advanceTimersByTimeAsync(32);
          accepted = await operation;
        });
        expect(accepted).toBe(true);
        expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    });

    it('stops on rewind timeout and preserves the draft until late synchronization', async () => {
      mockSessionActions.rewindSession.mockResolvedValue(undefined);
      const { rerender } = renderApp({ language: 'en' });
      await flush();
      vi.useFakeTimers();
      try {
        let operation: ReturnType<typeof submit>;
        act(() => {
          operation = submit();
        });
        let accepted;
        await act(async () => {
          await vi.advanceTimersByTimeAsync(2100);
          accepted = await operation;
        });
        expect(accepted).toBe(false);
        expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
        expect(testState.prompt).toBe('hello');
        await act(async () => {
          await submit('must stay blocked');
        });
        expect(mockSessionActions.rewindSession).toHaveBeenCalledOnce();
        act(() => {
          testState.blocks = [];
          rerender();
        });
        expect(testState.prompt).toBe('hello');
        expect(testState.latestMessageListProps?.failedPromptMessageId).toBe(
          'local-recovered-edit',
        );
        expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it('blocks further rewinds when the rewind response is lost', async () => {
      mockSessionActions.rewindSession.mockRejectedValueOnce(
        new TypeError('Failed to fetch'),
      );
      const { rerender } = renderApp({ language: 'en' });
      await flush();
      await act(async () => {
        expect(await submit()).toBe(false);
      });
      expect(testState.prompt).toBe('hello');
      await act(async () => {
        expect(await submit()).toBe(false);
      });
      expect(mockSessionActions.rewindSession).toHaveBeenCalledOnce();
      expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
      act(() => {
        testState.blocks = [];
        rerender();
      });
      expect(testState.prompt).toBe('hello');
      expect(testState.latestMessageListProps?.failedPromptMessageId).toBe(
        'local-recovered-edit',
      );
    });

    it.each(['admission', 'attachment upload'] as const)(
      'retries the same edited message after %s fails without touching the composer',
      async (stage) => {
        if (stage === 'attachment upload') {
          testState.blocks = [
            {
              id: 'u0',
              kind: 'user',
              text: 'original',
              promptId: 'daemon-original',
              images: [{ data: 'AQID', mimeType: 'image/png' }],
            },
          ];
        }
        mockSessionActions.sendPrompt.mockImplementationOnce(
          async (text, options) => {
            expect(testState.blocks).toEqual([]);
            await Promise.resolve();
            testState.blocks = [
              { id: 'local-failed-user', kind: 'user', text },
            ];
            if (stage === 'admission') {
              options?.onAdmissionStarted?.();
              throw new DaemonHttpError(413, {}, 'Prompt too large');
            }
            throw new Error('attachment upload failed');
          },
        );
        renderApp({ language: 'en' });
        await flush();
        await act(async () => {
          expect(await submit()).toBe(false);
        });
        expect(mockSessionActions.rewindSession).toHaveBeenCalledOnce();
        expect(testState.prompt).toBe('hello');
        expect(testState.latestChatEditorProps?.disabled).toBe(false);
        expect(testState.latestMessageListProps?.failedPromptMessageId).toBe(
          'local-failed-user',
        );
        await act(async () => {
          testState.latestMessageListProps?.onRetryFailedPrompt?.();
        });
        expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);
        expect(mockSessionActions.sendPrompt).toHaveBeenLastCalledWith(
          'edited text',
          expect.objectContaining({ optimisticUserMessage: false }),
        );
        expect(mockSessionActions.rewindSession).toHaveBeenCalledOnce();
      },
    );

    it('keeps one user through edit failure, retry, and another edit', async () => {
      const { createDaemonTranscriptStore } = await import(
        '@qwen-code/sdk/daemon'
      );
      const transcript = createDaemonTranscriptStore();
      transcript.dispatch({
        type: 'user.text.delta',
        text: 'original',
        promptId: 'daemon-original',
      });
      testState.blocks = transcript.getSnapshot().blocks;
      const snapshots = [
        {
          promptId: 'original',
          daemonPromptId: 'daemon-original',
          turnIndex: 2,
        },
      ];
      mockSessionActions.getRewindSnapshots.mockImplementation(async () => ({
        snapshots: [...snapshots],
      }));
      mockSessionActions.rewindSession.mockImplementation(async (promptId) => {
        transcript.dispatch({
          type: 'session.rewound',
          targetTurnIndex: snapshots[0].turnIndex,
          daemonPromptId: snapshots[0].daemonPromptId,
          replay: [],
          promptId,
        });
        testState.blocks = transcript.getSnapshot().blocks;
        snapshots.length = 0;
      });
      mockSessionActions.sendPrompt.mockImplementationOnce(
        async (text, options) => {
          transcript.appendLocalUserMessage(text);
          testState.blocks = transcript.getSnapshot().blocks;
          options?.onAdmissionStarted?.();
          throw new DaemonHttpError(413, {}, 'Prompt too large');
        },
      );
      mockSessionActions.sendPrompt.mockImplementation(
        async (text, options) => {
          if (options?.optimisticUserMessage !== false)
            transcript.appendLocalUserMessage(text);
          const blockId = transcript.getSnapshot().blocks.at(-1)!.id;
          const current = transcript.getSnapshot();
          transcript.reset({
            ...current,
            retainedBytes: undefined,
            blocks: current.blocks.map((block) =>
              block.id === blockId
                ? { ...block, promptId: 'daemon-accepted' }
                : block,
            ),
          });
          testState.blocks = transcript.getSnapshot().blocks;
          snapshots.push({
            promptId: 'accepted',
            daemonPromptId: 'daemon-accepted',
            turnIndex: 6,
          });
          options?.onAdmissionStarted?.();
          options?.onAdmitted?.();
        },
      );
      const { rerender } = renderApp({ language: 'en' });
      await flush();
      await act(async () => {
        expect(await submit()).toBe(false);
      });
      const failedUsers = transcript
        .getSnapshot()
        .blocks.filter((block) => block.kind === 'user');
      expect(failedUsers).toHaveLength(1);
      expect(testState.latestMessageListProps?.failedPromptMessageId).toBe(
        failedUsers[0].id,
      );
      await act(async () => {
        testState.latestMessageListProps?.onRetryFailedPrompt?.();
      });
      act(() => {
        rerender();
      });
      // The retry reuses the block the failed attempt appended.
      expect(
        mockSessionActions.sendPrompt.mock.calls.at(-1)?.[1],
      ).toMatchObject({
        optimisticUserMessage: false,
        bindBlockId: failedUsers[0].id,
      });
      const users = transcript
        .getSnapshot()
        .blocks.filter((block) => block.kind === 'user');
      expect(users).toHaveLength(1);
      expect(users[0].id).toBe(failedUsers[0].id);
      await act(async () => {
        expect(
          await testState.latestMessageListProps!.onSubmitUserMessageEdit!(
            users.length - 1,
            'next edit',
          ),
        ).toBe(true);
      });
      expect(
        transcript
          .getSnapshot()
          .blocks.filter((block) => block.kind === 'user')
          .map((block) => block.text),
      ).toEqual(['next edit']);
      expect(mockSessionActions.rewindSession).toHaveBeenCalledTimes(2);
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(3);
      expect(testState.prompt).toBe('hello');
    });

    it('recovers an unknown edit admission onto the edited message with the same idempotencyKey', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const prepareSubmit = vi
        .fn()
        .mockResolvedValue({ prompt: 'prepared edit', inputAnnotations: [] });
      mockSessionActions.sendPrompt.mockImplementationOnce(
        async (_text, options) => {
          testState.blocks = [
            { id: 'optimistic-new', kind: 'user', text: 'prepared edit' },
          ];
          options?.onAdmissionStarted?.();
          throw new TypeError('Failed to fetch');
        },
      );
      const { container } = renderApp({ language: 'en', prepareSubmit });
      await flush();
      await act(async () => {
        expect(await submit()).toBe(false);
      });
      expect(mockSessionActions.rewindSession).toHaveBeenCalledOnce();
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce();
      expect(testState.prompt).toBe('hello');
      expect(testState.latestChatEditorProps?.disabled).toBe(false);
      expect(
        container.querySelector('[data-testid="prompt-admission-unknown"]'),
      ).toBeNull();
      const firstIdempotencyKey =
        mockSessionActions.sendPrompt.mock.calls[0]?.[1]?.idempotencyKey;
      expect(typeof firstIdempotencyKey).toBe('string');

      const retryButton = container.querySelector<HTMLButtonElement>(
        '[data-testid="failed-prompt-retry"]',
      );
      expect(retryButton?.textContent).toBe('optimistic-new');
      expect(retryButton?.getAttribute('data-failed-status')).toBe('uncertain');

      await act(async () => {
        retryButton!.click();
      });
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);
      expect(mockSessionActions.sendPrompt).toHaveBeenLastCalledWith(
        'prepared edit',
        expect.objectContaining({
          optimisticUserMessage: false,
          bindBlockId: 'optimistic-new',
          idempotencyKey: firstIdempotencyKey,
        }),
      );
      expect(testState.prompt).toBe('hello');
      warn.mockRestore();
    });

    it('preserves inline and referenced attachments when resending', async () => {
      testState.blocks = [
        {
          id: 'u0',
          kind: 'user',
          text: 'original',
          promptId: 'daemon-original',
          images: [
            { data: 'aW5saW5l', mimeType: 'image/png' },
            { data: '', mimeType: 'image/png', attachmentId: 'image-ref' },
          ],
          files: [
            { name: 'local.txt', mimeType: 'text/plain', text: 'local file' },
            {
              name: 'saved.bin',
              mimeType: 'application/octet-stream',
              attachmentId: 'file-ref',
            },
          ],
        },
      ];
      mockSessionActions.readAttachment.mockImplementation(async (id) => ({
        data: id === 'image-ref' ? 'aW1hZ2U=' : 'ZmlsZQ==',
        mimeType: id === 'image-ref' ? 'image/png' : 'application/octet-stream',
      }));
      renderApp({ language: 'en' });
      await flush();
      await act(async () => {
        await submit();
      });
      expect(
        mockSessionActions.readAttachment.mock.calls.map(([id]) => id),
      ).toEqual(['image-ref', 'file-ref']);
      expect(
        mockSessionActions.readAttachment.mock.invocationCallOrder.at(-1),
      ).toBeLessThan(
        mockSessionActions.rewindSession.mock.invocationCallOrder[0],
      );
      const options = mockSessionActions.sendPrompt.mock.calls[0][1];
      expect(options.images).toEqual([
        { data: 'aW5saW5l', media_type: 'image/png' },
        { data: 'aW1hZ2U=', media_type: 'image/png' },
      ]);
      expect(options.files[0]).toMatchObject({
        text: 'local file',
        media_type: 'text/plain',
      });
      expect(options.files[1].data.size).toBe(4);
    });

    it('does not rewind when an attachment cannot be read', async () => {
      testState.blocks = [
        {
          id: 'u0',
          kind: 'user',
          text: 'original',
          files: [
            { name: 'file', mimeType: 'text/plain', attachmentId: 'missing' },
          ],
        },
      ];
      mockSessionActions.readAttachment.mockRejectedValueOnce(
        new Error('missing attachment'),
      );
      renderApp({ language: 'en' });
      await flush();
      let accepted;
      await act(async () => {
        accepted = await submit();
      });
      expect(accepted).toBe(false);
      expect(mockSessionActions.rewindSession).not.toHaveBeenCalled();
      expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    });

    it('refuses an edit resend while a turn is running', async () => {
      testState.streamingState = 'responding';
      renderApp({ language: 'en' });
      await flush();
      let accepted;
      await act(async () => {
        accepted = await submit();
      });
      expect(accepted).toBe(false);
      expect(mockSessionActions.getRewindSnapshots).not.toHaveBeenCalled();
    });

    it('leaves the edit lifecycle to a host that claims it', async () => {
      const onUserMessageEditRequest = vi.fn(() => true);
      renderApp({ language: 'en', onUserMessageEditRequest });
      await flush();
      let claimed;
      act(() => {
        claimed = testState.latestMessageListProps?.onEditUserMessage?.(
          0,
          'original',
        );
      });
      expect(claimed).toBe(true);
      expect(onUserMessageEditRequest).toHaveBeenCalledWith(0, 'original');
      expect(mockSessionActions.getRewindSnapshots).not.toHaveBeenCalled();
    });
  });

  it('reports the current workspace id and path', async () => {
    mockConnection.workspaceCwd = '/work/secondary';
    mockWorkspace.capabilities = {
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true },
        { id: 'secondary', cwd: '/work/secondary', primary: false },
      ],
    };
    const onSessionIdChange = vi.fn();

    renderApp({ onSessionIdChange });
    await flush();

    expect(onSessionIdChange).toHaveBeenCalledWith(
      'session-1',
      'secondary',
      '/work/secondary',
    );
  });

  it('reports explicit non-workspace contexts to the host', async () => {
    mockConnection.workspaceCwd = '';
    mockConnection.sessionContext = { kind: 'live' };
    const onSessionIdChange = vi.fn();

    const { rerender } = renderApp({ onSessionIdChange });
    await flush();

    expect(onSessionIdChange).toHaveBeenLastCalledWith(
      'session-1',
      undefined,
      undefined,
      { kind: 'live' },
    );

    act(() => {
      mockConnection.sessionContext = { kind: 'standalone' };
      rerender({ onSessionIdChange });
    });
    await flush();

    expect(onSessionIdChange).toHaveBeenLastCalledWith(
      'session-1',
      undefined,
      undefined,
      { kind: 'standalone' },
    );
  });

  it('reports a pending standalone context after the current session clears', async () => {
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/tmp/project' };
    mockConnection.capabilities.features = ['standalone_sessions_v1'];
    mockWorkspace.capabilities = {
      features: ['standalone_sessions_v1'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
      ],
    };
    const shellRef = createRef<WebShellApi>();
    const onSessionIdChange = vi.fn();
    const { rerender } = renderApp({ onSessionIdChange, shellRef });
    await flush();

    await act(async () => {
      await shellRef.current?.createNewSession();
    });
    expect(mockSessionActions.clearSession).toHaveBeenCalledOnce();

    act(() => {
      mockConnection.sessionId = undefined;
      rerender({ onSessionIdChange, shellRef });
    });
    await flush();

    expect(onSessionIdChange).toHaveBeenLastCalledWith(
      undefined,
      undefined,
      undefined,
      { kind: 'standalone' },
    );
  });

  it('hides the empty model picker until standalone options are available', async () => {
    mockConnection.sessionId = undefined;
    mockConnection.sessionContext = { kind: 'standalone' };
    mockConnection.models = undefined;
    const { rerender } = renderApp();
    await flush();

    expect(
      testState.latestChatEditorProps?.visibleToolbarActions,
    ).not.toContain('model');

    act(() => {
      mockConnection.models = [
        { id: 'qwen3.8-max(USE_OPENAI)', label: 'Qwen 3.8 Max' },
      ];
      rerender();
    });
    await flush();

    expect(testState.latestChatEditorProps?.visibleToolbarActions).toContain(
      'model',
    );
  });

  it('toasts instead of opening the model dialog via /model when standalone models are unavailable', async () => {
    const onToast = vi.fn();
    mockConnection.sessionId = undefined;
    mockConnection.sessionContext = { kind: 'standalone' };
    mockConnection.models = undefined;
    renderApp({ onToast });
    await flush();

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('/model');
      await Promise.resolve();
    });

    expect(onToast).toHaveBeenCalledWith(
      'info',
      'Models are unavailable; the daemon default will be used.',
    );
  });

  it('keeps a newer standalone draft when an older session load fails', async () => {
    const load = deferred<void>();
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/tmp/project' };
    mockWorkspace.capabilities = {
      features: ['standalone_sessions_v1'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    mockSessionActions.loadSession.mockReturnValueOnce(load.promise);
    const shellRef = createRef<WebShellApi>();
    const { rerender } = renderApp({ shellRef });
    await flush();

    act(() => {
      window.dispatchEvent(
        new CustomEvent('qwen:open-session', {
          detail: { sessionId: 'stale-session', workspaceCwd: '/tmp/project' },
        }),
      );
    });
    await vi.waitFor(() =>
      expect(mockSessionActions.loadSession).toHaveBeenCalled(),
    );
    await act(async () => {
      expect(await shellRef.current?.createNewSession()).toBe(true);
    });
    act(() => {
      mockConnection.sessionId = undefined;
      rerender({ shellRef });
    });
    await act(async () => {
      load.reject(new Error('stale load failed'));
      await Promise.resolve();
    });
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('standalone prompt');
      await vi.waitFor(() =>
        expect(mockSessionActions.createSession).toHaveBeenCalled(),
      );
    });

    expect(mockSessionActions.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ sessionContext: { kind: 'standalone' } }),
    );
  });

  it('keeps a primary workspace row New Task workspace-scoped on a capable daemon', async () => {
    mockConnection.sessionId = undefined;
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/workspace' };
    mockConnection.capabilities.features = ['standalone_sessions_v1'];
    mockWorkspace.capabilities = {
      features: ['standalone_sessions_v1'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/workspace',
          primary: true,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    const { container } = renderApp();
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="new-session-primary-workspace"]',
        )!
        .click();
      await Promise.resolve();
    });
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('workspace prompt');
      await vi.waitFor(() => {
        expect(mockSessionActions.createSession).toHaveBeenCalled();
      });
    });

    expect(mockSessionActions.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceCwd: '/workspace',
        sessionContext: { kind: 'workspace', cwd: '/workspace' },
      }),
    );
    expect(mockSessionActions.createSession).not.toHaveBeenCalledWith(
      expect.objectContaining({ sessionContext: { kind: 'standalone' } }),
    );
  });

  it('keeps the sidebar New task on the primary workspace on a capable daemon', async () => {
    mockConnection.sessionId = undefined;
    mockConnection.workspaceCwd = '';
    mockConnection.capabilities.features = ['standalone_sessions_v1'];
    mockWorkspace.capabilities = {
      features: ['standalone_sessions_v1'],
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true, trusted: true },
      ],
    } as typeof mockWorkspace.capabilities;
    const { container } = renderApp();
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLElement>('[data-testid="new-session"]')
        ?.click();
      await Promise.resolve();
    });
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('workspace prompt');
      await vi.waitFor(() => {
        expect(mockSessionActions.createSession).toHaveBeenCalled();
      });
    });

    expect(mockSessionActions.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceCwd: '/workspace',
        sessionContext: { kind: 'workspace', cwd: '/workspace' },
      }),
    );
    expect(mockSessionActions.createSession).not.toHaveBeenCalledWith(
      expect.objectContaining({ sessionContext: { kind: 'standalone' } }),
    );
  });

  it('creates a standalone session from the composer no-workspace target', async () => {
    mockConnection.sessionId = undefined;
    mockConnection.workspaceCwd = '';
    mockConnection.capabilities.features = [
      'standalone_sessions_v1',
      'dynamic_workspace_registration',
      'scratch_workspace_registration',
    ];
    mockWorkspace.capabilities = {
      features: [
        'standalone_sessions_v1',
        'dynamic_workspace_registration',
        'scratch_workspace_registration',
      ],
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true, trusted: true },
      ],
    } as typeof mockWorkspace.capabilities;
    const { container } = renderApp();
    await flush();

    expect(testState.latestChatEditorProps?.standaloneTargetSupported).toBe(
      true,
    );
    expect(
      container
        .querySelector('[data-testid="sidebar"]')
        ?.getAttribute('data-project-features-enabled'),
    ).toBe('true');
    await act(async () => {
      testState.latestChatEditorProps?.onSelectStandaloneTarget?.();
      await Promise.resolve();
    });
    expect(testState.latestChatEditorProps?.selectedStandaloneTarget).toBe(
      true,
    );
    const sidebar = container.querySelector('[data-testid="sidebar"]');
    expect(sidebar?.getAttribute('data-has-git-diff')).toBe('true');
    expect(sidebar?.getAttribute('data-has-commit')).toBe('true');
    expect(sidebar?.getAttribute('data-can-open-sessions-overview')).toBe(
      'true',
    );
    expect(sidebar?.getAttribute('data-can-open-split-view')).toBe('true');
    expect(mockSessionActions.clearSession).not.toHaveBeenCalled();
    expect(testState.latestChatEditorProps?.scratchWorkspaceSupported).toBe(
      true,
    );
    expect(
      testState.latestChatEditorProps?.existingFolderWorkspaceSupported,
    ).toBe(true);
    expect(
      testState.latestChatEditorProps?.onCreateScratchWorkspace,
    ).toBeTypeOf('function');
    expect(testState.latestChatEditorProps?.onOpenExistingWorkspace).toBeTypeOf(
      'function',
    );
    act(() => {
      testState.latestChatEditorProps?.onOpenExistingWorkspace?.();
    });
    expect(
      container.querySelectorAll('[data-testid="add-workspace-dialog"]'),
    ).toHaveLength(1);
    act(() => {
      testState.latestAddWorkspaceDialogProps?.onClose();
    });
    expect(
      container
        .querySelector('[data-testid="sidebar"]')
        ?.getAttribute('data-project-features-enabled'),
    ).toBe('true');
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('standalone prompt');
      await vi.waitFor(() => {
        expect(mockSessionActions.createSession).toHaveBeenCalled();
      });
    });

    expect(mockSessionActions.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ sessionContext: { kind: 'standalone' } }),
    );
  });

  it('hides the composer no-workspace target without the capability', async () => {
    mockConnection.sessionId = undefined;
    mockWorkspace.capabilities = {
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true, trusted: true },
      ],
    } as typeof mockWorkspace.capabilities;
    renderApp();
    await flush();

    expect(
      testState.latestChatEditorProps?.standaloneTargetSupported,
    ).toBeFalsy();
  });

  it('does not re-ask the brand when the connection is healthy', async () => {
    // The recovery branch is the only refreshBrand caller: on a healthy
    // connection nothing must re-ask, or a resolved brand would churn on
    // every session creation.
    mockWorkspace.status = 'connected';
    mockWorkspace.capabilities = {
      features: ['standalone_sessions_v1'],
      workspaces: [
        { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
      ],
    } as unknown as typeof mockWorkspace.capabilities;
    const shellRef = createRef<WebShellApi>();
    renderApp({ shellRef });
    await flush();

    let created: boolean | undefined;
    await act(async () => {
      created = await shellRef.current?.createNewSession();
    });

    expect(created).toBe(true);
    expect(mockWorkspace.refreshBrand).not.toHaveBeenCalled();
  });

  it('retries failed capabilities before routing a global new session', async () => {
    mockWorkspace.status = 'error';
    mockWorkspace.capabilities =
      undefined as unknown as typeof mockWorkspace.capabilities;
    mockWorkspace.baseUrl = 'https://remote.example';
    mockWorkspace.refreshCapabilities.mockResolvedValue({
      features: ['standalone_sessions_v1'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
      ],
    });
    const shellRef = createRef<WebShellApi>();
    const onSessionIdChange = vi.fn();
    const { rerender } = renderApp({ onSessionIdChange, shellRef });
    await flush();

    let created: boolean | undefined;
    await act(async () => {
      created = await shellRef.current?.createNewSession();
    });

    expect(created).toBe(true);
    expect(mockWorkspace.refreshCapabilities).toHaveBeenCalledOnce();
    // The recovery path also re-asks the brand — a retryable brand failure
    // never retries on its own, and this is the one caller that can heal it.
    expect(mockWorkspace.refreshBrand).toHaveBeenCalledOnce();
    expect(mockSessionActions.clearSession).toHaveBeenCalledOnce();

    act(() => {
      mockConnection.sessionId = undefined;
      rerender({ onSessionIdChange, shellRef });
    });
    await flush();

    expect(onSessionIdChange).toHaveBeenLastCalledWith(
      undefined,
      undefined,
      undefined,
      { kind: 'standalone' },
    );
  });

  it('does not expose stale workspace session commands in a pending standalone draft', async () => {
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/tmp/project' };
    mockConnection.commands = [
      skillCommandFixture('workspace-review', 'Review this workspace'),
      {
        name: 'workspace-deploy',
        description: 'Deploy this workspace',
        source: 'project-command',
      },
    ];
    mockConnection.skills = ['workspace-review'];
    mockWorkspace.capabilities = {
      features: ['standalone_sessions_v1'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
      ],
    };
    const shellRef = createRef<WebShellApi>();
    renderApp({ shellRef });
    await flush();

    await act(async () => {
      await shellRef.current?.createNewSession();
    });

    expect(testState.latestChatEditorProps?.skills).toEqual([]);
    expect(testState.latestChatEditorProps?.commands).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'workspace-review' }),
        expect.objectContaining({ name: 'workspace-deploy' }),
      ]),
    );
    expect(testState.latestChatEditorProps?.commands).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'status' })]),
    );
  });

  it('does not report a session with the previous workspace while loading', async () => {
    mockConnection.sessionId = 'session-2';
    mockConnection.workspaceCwd = '/workspace';
    mockConnection.loadingTranscript = true;
    mockWorkspace.capabilities = {
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true },
        { id: 'secondary', cwd: '/work/secondary', primary: false },
      ],
    };
    const onSessionIdChange = vi.fn();
    const { rerender } = renderApp({ onSessionIdChange });
    await flush();

    expect(onSessionIdChange).not.toHaveBeenCalled();

    mockConnection.workspaceCwd = '/work/secondary';
    mockConnection.loadingTranscript = false;
    mockConnection.error = 'target load failed';
    rerender({ onSessionIdChange });
    await flush();

    expect(onSessionIdChange).toHaveBeenCalledOnce();
    expect(onSessionIdChange).toHaveBeenCalledWith(
      'session-2',
      'secondary',
      '/work/secondary',
    );
  });

  it('reports the selected workspace, not the stale connection workspace, when no session is active', async () => {
    // A cleared session leaves connection.workspaceCwd pointing at the old
    // workspace (here: a secondary with a running task). Starting a new chat
    // in the primary must report the primary, not route the host back to the
    // stale workspace.
    mockConnection.sessionId = undefined;
    mockConnection.workspaceCwd = '/work/secondary';
    mockWorkspace.capabilities = {
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true, trusted: true },
        {
          id: 'secondary',
          cwd: '/work/secondary',
          primary: false,
          trusted: true,
        },
      ],
    };
    const onSessionIdChange = vi.fn();

    renderApp({
      onSessionIdChange,
      initialSelectedWorkspaceCwd: '/workspace',
    });
    await flush();

    expect(onSessionIdChange).toHaveBeenCalledWith(
      undefined,
      undefined,
      '/workspace',
    );
    expect(onSessionIdChange).not.toHaveBeenCalledWith(
      undefined,
      'secondary',
      '/work/secondary',
    );
  });

  it('reports the primary workspace, not the stale connection workspace, when the selection is unset', async () => {
    // A new chat with no explicit context (a cold draft, or a global new
    // session on a daemon without the standalone capability) leaves
    // selectedWorkspaceCwd undefined — that is how "primary" is spelled. The
    // report must fall back to the primary workspace, not the stale
    // connection.workspaceCwd left over from the previous session.
    mockConnection.sessionId = undefined;
    mockConnection.workspaceCwd = '/work/secondary';
    mockWorkspace.capabilities = {
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true, trusted: true },
        {
          id: 'secondary',
          cwd: '/work/secondary',
          primary: false,
          trusted: true,
        },
      ],
    };
    const onSessionIdChange = vi.fn();

    renderApp({ onSessionIdChange });
    await flush();

    expect(onSessionIdChange).toHaveBeenCalledWith(
      undefined,
      undefined,
      '/workspace',
    );
    expect(onSessionIdChange).not.toHaveBeenCalledWith(
      undefined,
      'secondary',
      '/work/secondary',
    );
  });

  it('keeps reporting the active session workspace despite a conflicting next-session selection', async () => {
    // A selection for the next session must not leak into an active session's
    // report: while a session is live the host is routed by that session's own
    // workspace.
    mockConnection.workspaceCwd = '/work/secondary';
    mockWorkspace.capabilities = {
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true, trusted: true },
        {
          id: 'secondary',
          cwd: '/work/secondary',
          primary: false,
          trusted: true,
        },
      ],
    };
    const onSessionIdChange = vi.fn();

    renderApp({
      onSessionIdChange,
      initialSelectedWorkspaceCwd: '/workspace',
    });
    await flush();

    expect(onSessionIdChange).toHaveBeenCalledWith(
      'session-1',
      'secondary',
      '/work/secondary',
    );
    expect(onSessionIdChange).not.toHaveBeenCalledWith(
      'session-1',
      undefined,
      '/workspace',
    );
  });

  it('notifies the host on each deferred workspace switch while no session is active', async () => {
    // With no active session the report must re-run when the next-session
    // workspace selection changes, so a routing host follows each switch
    // rather than reacting to session-id changes alone.
    mockConnection.sessionId = undefined;
    mockConnection.workspaceCwd = '/work/secondary';
    mockWorkspace.capabilities = {
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true, trusted: true },
        {
          id: 'secondary',
          cwd: '/work/secondary',
          primary: false,
          trusted: true,
        },
        {
          id: 'tertiary',
          cwd: '/work/tertiary',
          primary: false,
          trusted: true,
        },
      ],
    };
    const onSessionIdChange = vi.fn();

    renderApp({ onSessionIdChange });
    await flush();

    expect(onSessionIdChange).toHaveBeenLastCalledWith(
      undefined,
      undefined,
      '/workspace',
    );

    act(() => {
      testState.latestChatEditorProps?.onSelectWorkspace?.('/work/tertiary');
    });
    await flush();

    expect(onSessionIdChange).toHaveBeenLastCalledWith(
      undefined,
      'tertiary',
      '/work/tertiary',
    );
  });

  it('creates scratch once, accepts refreshed capabilities, and opens a fresh chat', async () => {
    mockWorkspace.capabilities = {
      features: [
        'dynamic_workspace_registration',
        'scratch_workspace_registration',
      ],
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    let resolveScratch!: (value: {
      id: string;
      cwd: string;
      primary: boolean;
      trusted: boolean;
      persisted: false;
    }) => void;
    mockWorkspaceActions.addScratchWorkspace.mockReturnValue(
      new Promise((resolve) => {
        resolveScratch = resolve;
      }),
    );
    const accepted = {
      features: ['scratch_workspace_registration'],
      workspaces: [
        ...mockWorkspace.capabilities.workspaces,
        {
          id: 'scratch',
          cwd: '/managed/scratch-Ab3',
          primary: false,
          trusted: true,
        },
      ],
    };
    mockWorkspace.refreshCapabilities.mockResolvedValue(accepted);
    renderApp({ composerToolbarActions: ['gitBranch'] });
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onCreateScratchWorkspace?.();
      testState.latestChatEditorProps?.onCreateScratchWorkspace?.();
    });
    expect(mockWorkspaceActions.addScratchWorkspace).toHaveBeenCalledOnce();
    await act(async () => {
      resolveScratch({
        id: 'scratch',
        cwd: '/managed/scratch-Ab3',
        primary: false,
        trusted: true,
        persisted: false,
      });
      await vi.waitFor(() => {
        expect(mockSessionActions.clearSession).toHaveBeenCalled();
      });
    });

    expect(mockWorkspace.refreshCapabilities).toHaveBeenCalledOnce();
    expect(mockWorkspace.client.workspaceByCwd).toHaveBeenCalledWith(
      '/managed/scratch-Ab3',
    );
  });

  it('opens one App-owned Add workspace dialog from both entry points', async () => {
    mockWorkspace.capabilities = {
      features: [
        'dynamic_workspace_registration',
        'persistent_workspace_registration',
        'workspace_display_name',
        'native_directory_picker',
      ],
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    const { container, rerender } = renderApp();
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onOpenExistingWorkspace?.();
    });
    expect(
      container.querySelectorAll('[data-testid="add-workspace-dialog"]'),
    ).toHaveLength(1);
    expect(testState.latestAddWorkspaceDialogProps).toMatchObject({
      displayNameEnabled: true,
      persistenceSupported: true,
    });
    // The dialog's fetch effect re-runs on every onSuggest identity
    // change, so App must pass the memoized workspace action itself,
    // not a per-render closure; pin the reference across a re-render.
    expect(testState.latestAddWorkspaceDialogProps?.onSuggest).toBe(
      mockWorkspaceActions.suggestWorkspacePaths,
    );
    rerender();
    expect(testState.latestAddWorkspaceDialogProps?.onSuggest).toBe(
      mockWorkspaceActions.suggestWorkspacePaths,
    );
    mockWorkspaceActions.pickWorkspaceDirectory.mockResolvedValue({
      kind: 'workspace-directory-picker',
      selected: true,
      path: '/tmp/selected',
    });
    await expect(
      testState.latestAddWorkspaceDialogProps?.onPick?.(),
    ).resolves.toBe('/tmp/selected');

    act(() => {
      testState.latestAddWorkspaceDialogProps?.onClose();
    });
    expect(
      container.querySelector('[data-testid="add-workspace-dialog"]'),
    ).toBeNull();

    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-add-workspace"]')
        ?.click();
    });
    expect(
      container.querySelectorAll('[data-testid="add-workspace-dialog"]'),
    ).toHaveLength(1);
  });

  it('selects connected computers inside the standalone folder browser', async () => {
    mockWorkspace.capabilities = {
      features: [
        'dynamic_workspace_registration',
        'persistent_workspace_registration',
        'workspace_display_name',
      ],
      workspaces: [
        {
          id: 'primary',
          cwd: '/workspace',
          primary: true,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    window.localStorage.setItem(
      'qwen-remote-connections',
      JSON.stringify(['https://remote.example']),
    );
    const connectorView = renderApp({}, undefined, true);
    await flush();

    act(() => {
      connectorView.container
        .querySelector<HTMLButtonElement>('[data-testid="open-add-workspace"]')
        ?.click();
    });
    expect(
      connectorView.container.querySelector(
        '[data-testid="add-workspace-dialog"]',
      ),
    ).not.toBeNull();
    expect(testState.latestAddWorkspaceDialogProps).toMatchObject({
      browseDirectories: true,
      selectedLocation: window.location.origin,
    });
    expect(testState.latestAddWorkspaceDialogProps?.locations).toEqual([
      {
        origin: window.location.origin,
        label: 'This computer',
        remote: false,
      },
      {
        origin: 'https://remote.example',
        label: 'remote.example',
        remote: true,
      },
    ]);
    expect(
      testState.latestAddWorkspaceDialogProps?.onLocationChange,
    ).toBeTypeOf('function');
    expect(
      new URLSearchParams(window.location.search).has('addRemoteWorkspace'),
    ).toBe(false);
    connectorView.unmount();

    mockWorkspace.capabilities =
      undefined as unknown as typeof mockWorkspace.capabilities;
    mockWorkspace.baseUrl = 'https://remote.example';
    window.history.replaceState(
      null,
      '',
      '/?daemon=https%3A%2F%2Fremote.example&addRemoteWorkspace=browse',
    );

    const browserView = renderApp({}, undefined, true);
    await flush();

    // The resumed shell stands in while the daemon's capabilities are unknown;
    // its title is neutral because a Local add reaches it too.
    expect(
      browserView.container.querySelector(
        '[data-testid="add-workspace-dialog"]',
      ),
    ).toBeNull();
    expect(
      browserView.container.querySelector(
        '[data-dialog-title="Add workspace"]',
      ),
    ).not.toBeNull();

    mockWorkspace.capabilities = {
      features: [
        'dynamic_workspace_registration',
        'persistent_workspace_registration',
        'workspace_display_name',
      ],
      workspaces: [
        {
          id: 'primary',
          cwd: '/remote/project',
          primary: true,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    browserView.rerender();
    await flush();

    expect(
      browserView.container.querySelector(
        '[data-testid="add-workspace-dialog"]',
      ),
    ).not.toBeNull();
    expect(testState.latestAddWorkspaceDialogProps).toMatchObject({
      browseDirectories: true,
      selectedLocation: 'https://remote.example',
      persistenceSupported: true,
      displayNameEnabled: true,
    });
    expect(
      new URLSearchParams(window.location.search).has('addRemoteWorkspace'),
    ).toBe(false);
    window.localStorage.removeItem('qwen-remote-connections');
  });

  it('withholds the connected daemon affordances while browsing another location', async () => {
    mockWorkspace.capabilities = {
      features: [
        'dynamic_workspace_registration',
        'persistent_workspace_registration',
        'workspace_display_name',
        'native_directory_picker',
      ],
      workspaceCwd: '/srv/local/project',
      workspaces: [
        {
          id: 'primary',
          cwd: '/srv/local/project',
          primary: true,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    window.localStorage.setItem(
      'qwen-remote-connections',
      JSON.stringify(['https://remote.example']),
    );
    const view = renderApp({}, undefined, true);
    await flush();

    act(() => {
      view.container
        .querySelector<HTMLButtonElement>('[data-testid="open-add-workspace"]')
        ?.click();
    });

    // The connected location: every affordance describes this daemon, so all
    // of them are offered and the browse seeds from this filesystem.
    expect(testState.latestAddWorkspaceDialogProps).toMatchObject({
      browseDirectories: true,
      selectedLocation: window.location.origin,
      initialPath: '/srv/local/',
      persistenceSupported: true,
      displayNameEnabled: true,
    });
    expect(testState.latestAddWorkspaceDialogProps?.onPick).toBeTypeOf(
      'function',
    );

    act(() => {
      testState.latestAddWorkspaceDialogProps?.onLocationChange?.(
        'https://remote.example',
      );
    });
    await flush();

    // Browsing another computer in place: its capabilities are unknowable
    // without querying it, so the affordances are withheld rather than assumed
    // from the connected daemon — a native picker would open on the wrong
    // machine, a Persist switch would draw the target's raw 501 or silently
    // register a workspace that dies on its next restart, and a cwd from this
    // filesystem seeds a browse the target answers with an empty list.
    expect(testState.latestAddWorkspaceDialogProps).toMatchObject({
      selectedLocation: 'https://remote.example',
      initialPath: '/',
      persistenceSupported: false,
      displayNameEnabled: false,
    });
    expect(testState.latestAddWorkspaceDialogProps?.onPick).toBeUndefined();

    view.unmount();
    window.localStorage.removeItem('qwen-remote-connections');
  });

  it('discards a return location an abandoned hand-over left behind', async () => {
    // The reload that abandoned the flow stripped the marker but not the key,
    // so a standalone boot with no marker must not carry it into the next
    // Add-workspace Cancel.
    const returnUrl = `${window.location.origin}/session/original`;
    window.history.replaceState(null, '', '/session/original');
    window.sessionStorage.setItem('qwen-remote-workspace-return', returnUrl);

    const view = renderApp({}, undefined, true);
    await flush();

    expect(window.sessionStorage.getItem('qwen-remote-workspace-return')).toBe(
      null,
    );
    view.unmount();
    window.history.replaceState(null, '', '/');
  });

  it('keeps the return location of a standalone boot that resumes the hand-over', async () => {
    const returnUrl = `${window.location.origin}/session/original`;
    window.history.replaceState(null, '', '/?addRemoteWorkspace=browse');
    window.sessionStorage.setItem('qwen-remote-workspace-return', returnUrl);

    const view = renderApp({}, undefined, true);
    await flush();

    expect(window.sessionStorage.getItem('qwen-remote-workspace-return')).toBe(
      returnUrl,
    );
    expect(
      new URLSearchParams(window.location.search).has('addRemoteWorkspace'),
    ).toBe(false);
    view.unmount();
    window.history.replaceState(null, '', '/');
  });

  it('keeps the add workspace entry out of an embedded shell without the capability', async () => {
    mockWorkspace.capabilities = {
      features: [],
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    const { container } = renderApp();
    await flush();

    // The standalone location flow is the only reason this widens the entry's
    // visibility; an embedded shell must still hide it.
    expect(
      container
        .querySelector('[data-testid="open-add-workspace"]')
        ?.getAttribute('data-has-add-workspace'),
    ).toBe('false');
  });

  it('closes the Add workspace dialog when navigation enters a standalone chat', async () => {
    mockWorkspace.capabilities = {
      features: ['dynamic_workspace_registration', 'standalone_sessions_v1'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    const { container, rerender } = renderApp();
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onOpenExistingWorkspace?.();
    });
    expect(
      container.querySelector('[data-testid="add-workspace-dialog"]'),
    ).not.toBeNull();

    act(() => {
      mockConnection.sessionContext = { kind: 'standalone' };
      mockConnection.workspaceCwd = '';
      rerender();
    });

    expect(
      container.querySelector('[data-testid="add-workspace-dialog"]'),
    ).toBeNull();
  });

  it.each([
    ['fastModel', 'workspace', 'open-fast-model', 'model-select'],
    ['fastModel', 'user', 'open-fast-model-user', 'model-select'],
    ['visionModel', 'workspace', 'open-visionModel-workspace', 'model-select'],
    ['visionModel', 'user', 'open-visionModel-user', 'model-select'],
    [
      'modelFallbacks',
      'workspace',
      'open-modelFallbacks-workspace',
      'fallbacks-confirm',
    ],
    ['modelFallbacks', 'user', 'open-modelFallbacks-user', 'fallbacks-confirm'],
  ])(
    'saves %s at %s scope from standalone sidebar Settings without a session command',
    async (settingKey, scope, openAction, saveAction) => {
      mockConnection.sessionContext = { kind: 'standalone' };
      mockConnection.workspaceCwd = '';
      // The unscoped vision picker selects from the session's ACP models;
      // fast/fallbacks keep the fixture's fixed id.
      const expectedValue =
        settingKey === 'visionModel' ? 'qwen' : 'fast-model-x';
      const { container } = renderApp();
      await flush();

      for (const action of ['open-sidebar-settings', openAction, saveAction]) {
        if (action === saveAction) settingsReload.mockClear();
        const button = container.querySelector<HTMLButtonElement>(
          `[data-testid="${action}"]`,
        );
        expect(button).not.toBeNull();
        await act(async () => {
          button!.click();
          await Promise.resolve();
        });
        await flush();
      }

      expect(settingsSetValue).toHaveBeenCalledWith(
        scope,
        settingKey,
        expectedValue,
      );
      expect(settingsReload).toHaveBeenCalledOnce();
      expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    },
  );

  it('closes workspace model settings when navigation enters a standalone chat', async () => {
    const { container, rerender } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();

    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-fast-model"]')
        ?.click();
    });
    expect(
      container.querySelector('[data-testid="model-select"]'),
    ).not.toBeNull();

    act(() => {
      mockConnection.sessionContext = { kind: 'standalone' };
      mockConnection.workspaceCwd = '';
      rerender();
    });

    expect(container.querySelector('[data-testid="model-select"]')).toBeNull();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalledWith(
      expect.stringContaining('/model --fast'),
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
  });

  it('omits the directory picker on headless daemon hosts', async () => {
    mockWorkspace.capabilities = {
      features: ['dynamic_workspace_registration'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    const { container } = renderApp();
    await flush();

    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-add-workspace"]')
        ?.click();
    });
    expect(
      container.querySelectorAll('[data-testid="add-workspace-dialog"]'),
    ).toHaveLength(1);
    expect(testState.latestAddWorkspaceDialogProps?.onPick).toBeUndefined();
  });

  it('forwards a supported workspace display name through the shared mutation lane', async () => {
    const added = {
      id: 'payments',
      cwd: '/tmp/payments',
      displayName: 'Payments API',
      primary: false,
      trusted: true,
      persisted: true,
    };
    mockWorkspace.capabilities = {
      features: [
        'dynamic_workspace_registration',
        'persistent_workspace_registration',
        'workspace_display_name',
      ],
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    mockWorkspaceActions.addWorkspace.mockResolvedValue(added);
    mockWorkspace.refreshCapabilities.mockResolvedValue({
      ...mockWorkspace.capabilities,
      workspaces: [...mockWorkspace.capabilities.workspaces, added],
    });
    renderApp();
    await flush();
    act(() => {
      testState.latestChatEditorProps?.onOpenExistingWorkspace?.();
    });

    await act(async () => {
      await testState.latestAddWorkspaceDialogProps?.onAdd(
        '/tmp/payments',
        true,
        'Payments API',
      );
    });

    expect(mockWorkspaceActions.addWorkspace).toHaveBeenCalledWith(
      '/tmp/payments',
      { persist: true, displayName: 'Payments API' },
    );
    expect(mockWorkspace.refreshCapabilities).toHaveBeenCalledOnce();
  });

  it('omits unsupported persistence and display-name options', async () => {
    const added = {
      id: 'local',
      cwd: '/tmp/local',
      primary: false,
      trusted: true,
    };
    mockWorkspace.capabilities = {
      features: ['dynamic_workspace_registration'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    mockWorkspaceActions.addWorkspace.mockResolvedValue(added);
    mockWorkspace.refreshCapabilities.mockResolvedValue({
      ...mockWorkspace.capabilities,
      workspaces: [...mockWorkspace.capabilities.workspaces, added],
    });
    renderApp();
    await flush();
    act(() => {
      testState.latestChatEditorProps?.onOpenExistingWorkspace?.();
    });
    expect(testState.latestAddWorkspaceDialogProps).toMatchObject({
      displayNameEnabled: false,
      persistenceSupported: false,
    });

    await act(async () => {
      await testState.latestAddWorkspaceDialogProps?.onAdd(
        '/tmp/local',
        true,
        'Ignored name',
      );
    });

    expect(mockWorkspaceActions.addWorkspace).toHaveBeenCalledWith(
      '/tmp/local',
      { persist: false },
    );
  });

  it('rejects when the daemon does not confirm persistent registration', async () => {
    mockWorkspace.capabilities = {
      features: [
        'dynamic_workspace_registration',
        'persistent_workspace_registration',
      ],
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    mockWorkspaceActions.addWorkspace.mockResolvedValue({
      id: 'payments',
      cwd: '/tmp/payments',
      primary: false,
      trusted: true,
      persisted: false,
    });
    renderApp();
    await flush();
    act(() => {
      testState.latestChatEditorProps?.onOpenExistingWorkspace?.();
    });

    await expect(
      testState.latestAddWorkspaceDialogProps?.onAdd('/tmp/payments', true),
    ).rejects.toThrow(
      'The daemon did not confirm persistent workspace registration',
    );
  });

  it('surfaces an inline error when an added folder cannot refresh capabilities', async () => {
    const added = {
      id: 'payments',
      cwd: '/tmp/payments',
      primary: false,
      trusted: true,
    };
    mockWorkspace.capabilities = {
      features: ['dynamic_workspace_registration'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    mockWorkspaceActions.addWorkspace.mockResolvedValue(added);
    mockWorkspace.refreshCapabilities.mockRejectedValueOnce(
      new Error('refresh failed'),
    );
    renderApp();
    await flush();
    act(() => {
      testState.latestChatEditorProps?.onOpenExistingWorkspace?.();
    });

    await expect(
      testState.latestAddWorkspaceDialogProps?.onAdd('/tmp/payments', false),
    ).rejects.toThrow(
      'Workspace added, but the workspace list could not be refreshed',
    );
    expect(mockWorkspaceActions.addWorkspace).toHaveBeenCalledOnce();
  });

  it('retries only capability refresh after a committed scratch cannot reconcile', async () => {
    mockWorkspace.capabilities = {
      features: ['scratch_workspace_registration'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    const result = {
      id: 'scratch',
      cwd: '/managed/scratch-retry',
      primary: false,
      trusted: true,
      persisted: false as const,
    };
    const accepted = {
      features: ['scratch_workspace_registration'],
      workspaces: [...mockWorkspace.capabilities.workspaces, { ...result }],
    };
    mockWorkspaceActions.addScratchWorkspace.mockResolvedValue(result);
    mockWorkspace.refreshCapabilities
      .mockRejectedValueOnce(new Error('refresh failed'))
      .mockResolvedValueOnce(accepted);
    renderApp();
    await flush();

    await act(async () => {
      testState.latestChatEditorProps?.onCreateScratchWorkspace?.();
      await vi.waitFor(() => {
        expect(mockWorkspace.refreshCapabilities).toHaveBeenCalledOnce();
      });
    });
    act(() => {
      testState.latestChatEditorProps?.onCreateScratchWorkspace?.();
    });
    expect(mockWorkspaceActions.addScratchWorkspace).toHaveBeenCalledOnce();

    const refreshButton = Array.from(
      document.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'Refresh workspace list');
    await act(async () => {
      refreshButton?.click();
      await vi.waitFor(() => {
        expect(mockWorkspace.refreshCapabilities).toHaveBeenCalledTimes(2);
        expect(mockSessionActions.clearSession).toHaveBeenCalledOnce();
      });
    });

    expect(mockWorkspaceActions.addScratchWorkspace).toHaveBeenCalledOnce();
  });

  it('locks scratch creation after an unknown outcome until acknowledged', async () => {
    mockWorkspace.capabilities = {
      features: ['scratch_workspace_registration'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    mockWorkspaceActions.addScratchWorkspace.mockRejectedValue(
      new Error('Add scratch workspace timed out'),
    );
    mockWorkspace.refreshCapabilities.mockResolvedValue(
      mockWorkspace.capabilities,
    );
    renderApp();
    await flush();

    await act(async () => {
      testState.latestChatEditorProps?.onCreateScratchWorkspace?.();
      await vi.waitFor(() => {
        expect(mockWorkspaceActions.addScratchWorkspace).toHaveBeenCalledOnce();
        expect(mockWorkspace.refreshCapabilities).toHaveBeenCalledOnce();
      });
    });
    await flush();
    act(() => {
      testState.latestChatEditorProps?.onCreateScratchWorkspace?.();
    });

    expect(mockWorkspaceActions.addScratchWorkspace).toHaveBeenCalledOnce();
    expect(document.body.textContent).toContain('I checked the workspace list');

    const ackButton = Array.from(
      document.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'I checked the workspace list');
    expect(ackButton).toBeDefined();
    mockWorkspaceActions.addScratchWorkspace.mockResolvedValue({
      id: 'scratch-2',
      cwd: '/managed/scratch-2',
      primary: false,
      trusted: true,
      persisted: false,
    });
    mockWorkspace.refreshCapabilities.mockResolvedValue({
      features: ['scratch_workspace_registration'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'scratch-2',
          cwd: '/managed/scratch-2',
          primary: false,
          trusted: true,
        },
      ],
    });
    await act(async () => {
      ackButton?.click();
      await vi.waitFor(() => {
        expect(document.body.textContent).not.toContain(
          'I checked the workspace list',
        );
      });
    });

    await act(async () => {
      testState.latestChatEditorProps?.onCreateScratchWorkspace?.();
      await vi.waitFor(() => {
        expect(mockWorkspaceActions.addScratchWorkspace).toHaveBeenCalledTimes(
          2,
        );
      });
    });
  });

  it('reports a definitive 4xx rejection without locking scratch creation', async () => {
    mockWorkspace.capabilities = {
      features: ['scratch_workspace_registration'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    const { DaemonHttpError: MockDaemonHttpError } = await import(
      '@qwen-code/sdk/daemon'
    );
    mockWorkspaceActions.addScratchWorkspace.mockRejectedValue(
      new MockDaemonHttpError(403, {}, 'Forbidden'),
    );
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});
    renderApp();
    await flush();

    await act(async () => {
      testState.latestChatEditorProps?.onCreateScratchWorkspace?.();
      await vi.waitFor(() => {
        expect(mockWorkspaceActions.addScratchWorkspace).toHaveBeenCalledOnce();
      });
    });
    await flush();

    expect(consoleError).toHaveBeenCalledWith(
      '[web-shell]',
      expect.stringContaining('Forbidden'),
      expect.anything(),
    );
    expect(document.body.textContent).not.toContain(
      'I checked the workspace list',
    );

    mockWorkspaceActions.addScratchWorkspace.mockResolvedValue({
      id: 'scratch-3',
      cwd: '/managed/scratch-3',
      primary: false,
      trusted: true,
      persisted: false,
    });
    mockWorkspace.refreshCapabilities.mockResolvedValue({
      features: ['scratch_workspace_registration'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'scratch-3',
          cwd: '/managed/scratch-3',
          primary: false,
          trusted: true,
        },
      ],
    });
    await act(async () => {
      testState.latestChatEditorProps?.onCreateScratchWorkspace?.();
      await vi.waitFor(() => {
        expect(mockWorkspaceActions.addScratchWorkspace).toHaveBeenCalledTimes(
          2,
        );
      });
    });
    consoleError.mockRestore();
  });

  it.each(['composer', 'sidebar', 'locked host'])(
    'passes live workspace selection to pending creation from the %s',
    async (entry) => {
      mockConnection.sessionId = undefined;
      mockConnection.sessionContext = {
        kind: 'workspace',
        cwd: '/tmp/project',
      };
      mockWorkspace.capabilities = {
        workspaces: [
          { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
          { id: 'other', cwd: '/other', primary: false, trusted: true },
        ],
      } as typeof mockWorkspace.capabilities;
      const create = deferred<{ sessionId: string }>();
      mockSessionActions.createSession.mockReturnValueOnce(create.promise);
      const { container, rerender } = renderApp(
        entry === 'locked host' ? { lockedWorkspaceCwd: '/tmp/project' } : {},
      );
      await flush();

      await act(async () => {
        testState.latestChatEditorProps?.onSubmit('first prompt');
        await Promise.resolve();
      });
      const options = mockSessionActions.createSession.mock.calls[0]?.[0] as {
        getCurrentWorkspaceCwd?: () => string | undefined;
      };
      try {
        expect(options.getCurrentWorkspaceCwd?.()).toBe('/tmp/project');
        await act(async () => {
          if (entry === 'composer') {
            testState.latestChatEditorProps?.onSelectWorkspace?.('/other');
          } else if (entry === 'locked host') {
            mockConnection.sessionContext = {
              kind: 'workspace',
              cwd: '/other',
            };
            mockConnection.workspaceCwd = '/other';
            rerender({ lockedWorkspaceCwd: '/other' });
          } else {
            container
              .querySelector<HTMLButtonElement>(
                '[data-testid="select-other-workspace"]',
              )!
              .click();
          }
        });
        expect(mockConnection.sessionId).toBeUndefined();
        if (entry === 'locked host') {
          expect(testState.latestChatEditorProps?.atWorkspaceCwd).toBe(
            '/other',
          );
        } else {
          expect(mockConnection.sessionContext.cwd).toBe('/tmp/project');
        }
        expect(options.getCurrentWorkspaceCwd?.()).toBe('/other');
      } finally {
        await act(async () => {
          create.reject(
            new DOMException('Session creation interrupted', 'AbortError'),
          );
          await Promise.resolve();
        });
      }
    },
  );

  it('falls back to primary when the draft workspace becomes untrusted', async () => {
    mockConnection.sessionId = undefined;
    mockWorkspace.capabilities = {
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/work/secondary',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    const view = renderApp();
    await flush();

    await act(async () => {
      testState.latestChatEditorProps?.onSelectWorkspace?.('/work/secondary');
      await Promise.resolve();
    });
    expect(testState.latestChatEditorProps?.selectedWorkspaceCwd).toBe(
      '/work/secondary',
    );

    mockWorkspace.capabilities = {
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/work/secondary',
          primary: false,
          trusted: false,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    view.rerender();
    await flush();

    expect(
      testState.latestChatEditorProps?.selectedWorkspaceCwd,
    ).toBeUndefined();
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('primary prompt');
      await vi.waitFor(() => {
        expect(mockSessionActions.createSession).toHaveBeenCalled();
      });
    });
    expect(mockSessionActions.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceCwd: '/tmp/project' }),
    );
    const promptOptions = mockSessionActions.sendPrompt.mock.calls.at(
      -1,
    )?.[1] as { onAdmitted?: () => void } | undefined;
    act(() => promptOptions?.onAdmitted?.());
    expect(sessionCatalogController.promptAdmitted).toHaveBeenCalledWith(
      '/tmp/project',
      expect.any(String),
    );
    expect(sessionCatalogController.promptAdmitted).not.toHaveBeenCalledWith(
      '/work/secondary',
      expect.any(String),
    );
  });

  it('does not retarget a settled standalone session when a stale workspace selection becomes untrusted', async () => {
    mockConnection.sessionId = 'standalone-a';
    mockConnection.sessionContext = { kind: 'standalone' };
    mockConnection.workspaceCwd = '';
    mockWorkspace.capabilities = {
      features: ['standalone_sessions_v1'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/work/secondary',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    const view = renderApp({
      initialSelectedWorkspaceCwd: '/work/secondary',
    });
    await flush();

    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/work/secondary',
          primary: false,
          trusted: false,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    view.rerender({ initialSelectedWorkspaceCwd: '/work/secondary' });
    await flush();

    expect(testState.latestChatEditorProps).toMatchObject({
      composerScopeKey: 'standalone',
      workspaceFeaturesEnabled: false,
    });
  });

  it('uses the effective workspace model without saving it again on the first prompt', async () => {
    mockConnection.sessionId = undefined;
    mockConnection.workspaceCwd = '/workspace';
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/workspace' };
    mockConnection.currentModel = 'fixture-openai(openai)';
    mockConnection.providers = {
      v: 1,
      workspaceCwd: '/workspace',
      initialized: true,
      current: { authType: 'openai', modelId: 'fixture-openai(openai)' },
      providers: [],
    };
    renderApp();
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit(
        'First prompt with the workspace model',
      );
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.sendPrompt).toHaveBeenCalled();
    });
    expect(mockSessionActions.setModel).not.toHaveBeenCalled();
  });

  it('creates the first prompt in a newly selected secondary workspace', async () => {
    mockConnection.sessionId = undefined;
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/tmp/project' };
    mockWorkspace.capabilities = {
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/work/secondary',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    renderApp();
    await flush();

    await act(async () => {
      testState.latestChatEditorProps?.onSelectWorkspace?.('/work/secondary');
      await Promise.resolve();
    });
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('secondary prompt');
      await vi.waitFor(() => {
        expect(mockSessionActions.createSession).toHaveBeenCalled();
      });
    });

    expect(mockSessionActions.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceCwd: '/work/secondary',
        sessionContext: { kind: 'workspace', cwd: '/work/secondary' },
      }),
    );
  });

  it('starts a cold draft in the workspace the picker displays, not the leftover connection workspace', async () => {
    // A terminated session left the connection on the secondary workspace
    // with no session id; the draft has no selection yet, so the picker
    // spells the primary. The first prompt must create the session in the
    // workspace the picker shows.
    mockConnection.sessionId = undefined;
    mockConnection.workspaceCwd = '/work/secondary';
    mockConnection.sessionContext = {
      kind: 'workspace',
      cwd: '/work/secondary',
    };
    mockWorkspace.capabilities = {
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/work/secondary',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    // The chip mirrors daemon git-status pushes only for the workspace the
    // draft actually starts in (activeWorkspaceCwd): a push for the leftover
    // connection workspace must not be adopted. Reverting the draft-target
    // branch in that memo turns this red while the create-path assertion
    // below stays green. The push lands after mount, like a live
    // `git_status_changed` push: the async chip poll resets the chip on
    // mount and would otherwise hide whether the push was adopted.
    // Keep the poll from ever resolving so only the mirror effect can paint
    // the chip here.
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      getSessionToolCalls: mockWorkspace.client.getSessionToolCalls,
      getSessionTurnIndexPage: mockWorkspace.client.getSessionTurnIndexPage,
      workspaceGit: vi.fn(() => new Promise(() => {})),
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
      workspaceGitHubPullRequests: vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: '/workspace',
        available: true,
        pullRequests: [],
      }),
    }));
    const { rerender } = renderApp();
    await flush();

    expect(testState.latestChatEditorProps).toMatchObject({
      selectedWorkspaceCwd: undefined,
    });
    act(() => {
      mockConnection.gitStatus = {
        v: 2,
        workspaceCwd: '/work/secondary',
        branch: 'stale-secondary',
      };
    });
    rerender();
    await flush();

    expect(testState.latestChatEditorProps?.gitStatus?.branch).not.toBe(
      'stale-secondary',
    );

    act(() => {
      testState.latestChatEditorProps?.onSubmit('cold draft prompt');
    });
    await act(async () => {
      await vi.waitFor(() => {
        expect(mockSessionActions.createSession).toHaveBeenCalled();
      });
    });

    expect(mockSessionActions.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceCwd: '/tmp/project',
        sessionContext: { kind: 'workspace', cwd: '/tmp/project' },
      }),
    );
  });

  it('registers the first draft session under the workspace the picker displays when no primary is trusted yet', async () => {
    // The primary's trust is still settling (bootstrap / folder trust
    // absent) while the connection's leftover context parks on a trusted
    // secondary: the picker displays the primary for an unset selection, so
    // the first prompt must create the session there and register it under
    // it (R1-1) instead of the leftover taking the prompt in the SDK
    // fallback while the catalog never hears about it.
    mockConnection.sessionId = undefined;
    mockConnection.workspaceCwd = '/work/secondary';
    mockConnection.sessionContext = {
      kind: 'workspace',
      cwd: '/work/secondary',
    };
    mockWorkspace.capabilities = {
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: false,
        },
        {
          id: 'secondary',
          cwd: '/work/secondary',
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    renderApp();
    await flush();

    expect(testState.latestChatEditorProps).toMatchObject({
      selectedWorkspaceCwd: undefined,
    });

    act(() => {
      testState.latestChatEditorProps?.onSubmit('first prompt');
    });
    await act(async () => {
      await vi.waitFor(() => {
        expect(mockSessionActions.createSession).toHaveBeenCalled();
      });
    });

    // The created session's workspace is the primary the picker displays.
    expect(mockSessionActions.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceCwd: '/tmp/project',
        sessionContext: { kind: 'workspace', cwd: '/tmp/project' },
      }),
    );
    await act(async () => {
      await vi.waitFor(() => {
        expect(sessionCatalogController.sessionCreated).toHaveBeenCalled();
      });
    });
    expect(sessionCatalogController.sessionCreated).toHaveBeenCalledWith(
      '/tmp/project',
      'session-1',
    );
  });

  it('resolves a legacy single-project draft to the daemon cwd when no workspaces catalog exists', async () => {
    // R3-1: a daemon exposing only capabilities.workspaceCwd (no workspaces
    // array) still names its own cwd as the draft target — the chip, the
    // first prompt, and the session catalog all agree on it instead of
    // degrading while the session would be created via the connection
    // fallback without a catalog entry.
    mockConnection.sessionId = undefined;
    mockConnection.workspaceCwd = '/proj';
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/proj' };
    mockWorkspace.capabilities = {
      workspaceCwd: '/proj',
    } as typeof mockWorkspace.capabilities;
    // Keep the chip poll from ever resolving so only the mirror effect can
    // paint the chip here (same harness note as the cold-draft test above).
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      getSessionToolCalls: mockWorkspace.client.getSessionToolCalls,
      getSessionTurnIndexPage: mockWorkspace.client.getSessionTurnIndexPage,
      workspaceGit: vi.fn(() => new Promise(() => {})),
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
      workspaceGitHubPullRequests: vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: '/workspace',
        available: true,
        pullRequests: [],
      }),
    }));
    const { rerender } = renderApp();
    await flush();

    act(() => {
      mockConnection.gitStatus = {
        v: 2,
        workspaceCwd: '/proj',
        branch: 'proj-branch',
      };
    });
    rerender();
    await flush();

    // The chip adopts daemon git-status pushes only for the workspace the
    // draft resolves to.
    expect(testState.latestChatEditorProps?.gitStatus?.branch).toBe(
      'proj-branch',
    );

    act(() => {
      testState.latestChatEditorProps?.onSubmit('legacy daemon prompt');
    });
    await act(async () => {
      await vi.waitFor(() => {
        expect(mockSessionActions.createSession).toHaveBeenCalled();
      });
    });

    expect(mockSessionActions.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceCwd: '/proj',
        sessionContext: { kind: 'workspace', cwd: '/proj' },
      }),
    );
    await act(async () => {
      await vi.waitFor(() => {
        expect(sessionCatalogController.sessionCreated).toHaveBeenCalled();
      });
    });
    expect(sessionCatalogController.sessionCreated).toHaveBeenCalledWith(
      '/proj',
      'session-1',
    );
  });

  it('loads the new-session skills catalog from the workspace a cold draft starts in', async () => {
    // R3-6: a terminated session left the connection on the secondary
    // workspace; the draft starts in the primary the picker displays, so
    // the composer's skills catalog must be fetched for the primary — a
    // catalog fetched from the leftover would list skills the new session
    // will not have (/<skill> would go out as literal prompt text).
    mockConnection.sessionId = undefined;
    mockConnection.workspaceCwd = '/work/secondary';
    mockConnection.sessionContext = {
      kind: 'workspace',
      cwd: '/work/secondary',
    };
    mockWorkspace.capabilities = {
      features: ['workspace_skills_config_runtime'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/work/secondary',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    const skillsRequests: string[] = [];
    const recordedSkillsStatus = {
      initialized: true,
      skills: [{ name: 'configured', description: 'Config', status: 'ok' }],
    };
    mockWorkspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      workspaceGit: vi.fn().mockResolvedValue({ branch: 'main' }),
      workspaceConfigSkills: vi.fn(async () => {
        skillsRequests.push(cwd);
        return recordedSkillsStatus;
      }),
      ensureRuntime: vi.fn().mockResolvedValue({
        state: 'idle',
        runtimeLive: true,
        runtimeEpoch: 4,
        capabilities: {
          skills: { state: 'ready', revision: 0, runtimeEpoch: 4 },
        },
      }),
      runtimeStatus: vi.fn().mockResolvedValue(recordedSkillsStatus),
      workspaceRuntimeSkills: vi.fn().mockResolvedValue(recordedSkillsStatus),
    }));

    renderApp();
    await flush();
    await openComposerSkills();

    expect(testState.latestChatEditorProps?.skills).toEqual([
      { name: 'configured', description: 'Config' },
    ]);
    // The catalog was fetched for the draft's start workspace and never
    // for the leftover connection workspace.
    expect(skillsRequests).toContain('/tmp/project');
    expect(skillsRequests).not.toContain('/work/secondary');
  });

  it('scopes the agents panel to the workspace a cold draft starts in, not the leftover connection workspace', async () => {
    // A terminated session left the connection on the secondary workspace
    // with no session id; the draft starts in the primary it displays, so
    // the workspace-scoped agents panel follows the primary too.
    mockConnection.sessionId = undefined;
    mockConnection.workspaceCwd = '/work/secondary';
    mockConnection.sessionContext = {
      kind: 'workspace',
      cwd: '/work/secondary',
    };
    mockWorkspace.capabilities = {
      features: ['agent_collaboration_v1'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/work/secondary',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    const { container } = renderApp();
    await flush();

    // The opener only exists when collaboration is available for the
    // workspace the draft starts in (the leftover connection workspace
    // would fail this gate under per-workspace collaboration flags).
    const openAgents = container.querySelector<HTMLButtonElement>(
      '[data-testid="open-agents"]',
    );
    expect(openAgents).not.toBeNull();
    await act(async () => {
      openAgents!.click();
      await Promise.resolve();
    });
    await flush();

    expect(testState.latestAgentsManagerProps?.workspaceCwd).toBe(
      '/tmp/project',
    );
  });

  it('keeps a cwd-less New task on the workspace a cold draft starts in', async () => {
    // A terminated session left the connection on the secondary workspace
    // with no session id; a cwd-less New task must not move the draft onto
    // it — the first prompt creates the session in the primary the picker
    // displays (#16992).
    mockConnection.sessionId = undefined;
    mockConnection.workspaceCwd = '/work/secondary';
    mockConnection.sessionContext = {
      kind: 'workspace',
      cwd: '/work/secondary',
    };
    mockWorkspace.capabilities = {
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/work/secondary',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    const { container } = renderApp();
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLElement>('[data-testid="new-session"]')
        ?.click();
      await Promise.resolve();
    });
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('new task prompt');
      await vi.waitFor(() => {
        expect(mockSessionActions.createSession).toHaveBeenCalled();
      });
    });

    expect(mockSessionActions.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceCwd: '/tmp/project',
        sessionContext: { kind: 'workspace', cwd: '/tmp/project' },
      }),
    );
  });

  it('rejects an untrusted draft workspace before its cleanup effect runs', async () => {
    const onToast = vi.fn();
    mockConnection.sessionId = undefined;
    const secondaryWorkspace = {
      id: 'secondary',
      cwd: '/work/secondary',
      primary: false,
      trusted: true,
    };
    mockWorkspace.capabilities = {
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        secondaryWorkspace,
      ],
    } as typeof mockWorkspace.capabilities;
    renderApp({ onToast });
    await flush();

    await act(async () => {
      testState.latestChatEditorProps?.onSelectWorkspace?.('/work/secondary');
      await Promise.resolve();
    });
    // Mutate the accepted snapshot in place so the selection ref remains stale
    // and the create-time trust guard, rather than the cleanup effect, is tested.
    secondaryWorkspace.trusted = false;

    act(() => {
      testState.latestChatEditorProps?.onSubmit('blocked prompt');
    });
    await vi.waitFor(() => {
      expect(onToast).toHaveBeenCalledWith(
        'error',
        'The selected workspace is unavailable or untrusted',
      );
    });

    expect(mockSessionActions.createSession).not.toHaveBeenCalled();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(sessionCatalogController.promptAdmitted).not.toHaveBeenCalled();
  });

  it('does not start a new chat when selecting the active workspace', async () => {
    mockConnection.workspaceCwd = '/tmp/project';
    mockWorkspace.capabilities = {
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    renderApp();
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSelectWorkspace?.(undefined);
    });

    expect(mockSessionActions.clearSession).not.toHaveBeenCalled();
  });

  it('starts a fresh chat when an active session selects a different trusted workspace', async () => {
    mockConnection.sessionId = 'session-1';
    mockConnection.workspaceCwd = '/tmp/project';
    mockWorkspace.capabilities = {
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/work/secondary',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    renderApp();
    await flush();

    mockSessionActions.clearSession.mockClear();
    await act(async () => {
      testState.latestChatEditorProps?.onSelectWorkspace?.('/work/secondary');
      await vi.waitFor(() => {
        expect(mockSessionActions.clearSession).toHaveBeenCalled();
      });
    });

    expect(mockSessionActions.clearSession).toHaveBeenCalledTimes(1);
  });

  it('executes one clear when two workspace-switch intents arrive in the same tick', async () => {
    mockConnection.sessionId = 'session-1';
    mockConnection.workspaceCwd = '/tmp/project';
    mockWorkspace.capabilities = {
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/work/secondary',
          primary: false,
          trusted: true,
        },
        {
          id: 'tertiary',
          cwd: '/work/tertiary',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    renderApp();
    await flush();

    mockSessionActions.clearSession.mockClear();
    act(() => {
      testState.latestChatEditorProps?.onSelectWorkspace?.('/work/secondary');
      testState.latestChatEditorProps?.onSelectWorkspace?.('/work/tertiary');
    });
    await flush();

    expect(mockSessionActions.clearSession).toHaveBeenCalledTimes(1);
  });

  it('keeps composer workspace props stable across an equivalent list refresh', async () => {
    mockWorkspace.capabilities = {
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/work/secondary',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    const view = renderApp();
    await flush();
    const previousProps = testState.latestChatEditorProps;

    mockWorkspace.capabilities = {
      workspaces: mockWorkspace.capabilities.workspaces.map((entry) => ({
        ...entry,
      })),
    } as typeof mockWorkspace.capabilities;
    view.rerender();
    await flush();

    // Voice props are owned by the voice feature, which derives them from the
    // capabilities snapshot identity and so legitimately recomputes them on an
    // equivalent refresh; this assertion guards the workspace props above.
    const VOICE_OWNED_PROPS = new Set(['voiceTarget', 'voiceStatusRevision']);
    const changedProps = Object.keys(previousProps ?? {}).filter(
      (key) =>
        !VOICE_OWNED_PROPS.has(key) &&
        (previousProps as unknown as Record<string, unknown>)[key] !==
          (
            testState.latestChatEditorProps as unknown as Record<
              string,
              unknown
            >
          )[key],
    );
    expect(changedProps).toEqual([]);
    expect(testState.latestChatEditorProps?.workspaces).toBe(
      previousProps?.workspaces,
    );
    expect(testState.latestChatEditorProps?.onSelectWorkspace).toBe(
      previousProps?.onSelectWorkspace,
    );
    expect(testState.latestChatEditorProps?.onCreateScratchWorkspace).toBe(
      previousProps?.onCreateScratchWorkspace,
    );
    expect(testState.latestChatEditorProps?.onOpenExistingWorkspace).toBe(
      previousProps?.onOpenExistingWorkspace,
    );
  });

  it('keeps the Live runtime out of the ordinary composer workspace selector', async () => {
    mockWorkspace.capabilities = {
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'live',
          cwd: '/Users/test/Documents/Qwen Code/Conversations',
          displayName: 'Conversations',
          primary: false,
          trusted: true,
          kind: 'live',
        },
      ],
    } as typeof mockWorkspace.capabilities;

    renderApp();
    await flush();

    expect(testState.latestChatEditorProps?.workspaces).toEqual([
      expect.objectContaining({ id: 'primary', cwd: '/tmp/project' }),
    ]);
  });

  it('keeps project Git navigation while session Git controls stay scoped', async () => {
    mockConnection.sessionContext = { kind: 'standalone' };
    mockConnection.workspaceCwd = '';
    mockConnection.standaloneSession = {
      sessionId: 'session-1',
      context: { kind: 'standalone' },
    };
    const workspaceGit = vi.fn().mockResolvedValue({ branch: 'main' });
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      workspaceGit,
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
    }));

    const { container } = renderApp();
    await flush();

    const sidebar = container.querySelector('[data-testid="sidebar"]');
    expect(sidebar?.getAttribute('data-has-git-diff')).toBe('true');
    expect(sidebar?.getAttribute('data-has-commit')).toBe('true');
    expect(testState.latestChatEditorProps?.onOpenGitDiff).toBeUndefined();
    expect(workspaceGit).not.toHaveBeenCalled();

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle environment information"]',
        )
        ?.click();
    });
    const changes = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[data-testid="environment-panel"] button',
      ),
    ).find((button) => button.textContent?.trim().startsWith('Changes'));
    expect(changes?.disabled).toBe(true);
  });

  it('keeps composer git status stable across an equivalent refresh', async () => {
    const workspaceGit = vi
      .fn()
      .mockResolvedValueOnce({
        v: 2,
        workspaceCwd: '/tmp/project',
        branch: 'main',
        unstaged: 1,
        computedAt: 1,
      })
      .mockResolvedValue({
        v: 2,
        workspaceCwd: '/tmp/project',
        branch: 'main',
        unstaged: 1,
        computedAt: 2,
      });
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      workspaceGit,
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
    }));
    renderApp({ composerToolbarActions: ['gitBranch'] });
    await vi.waitFor(() => {
      expect(testState.latestChatEditorProps?.gitStatus?.computedAt).toBe(1);
    });
    const previousProps = testState.latestChatEditorProps;

    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
    });

    expect(workspaceGit).toHaveBeenCalledTimes(4);
    expect(testState.latestChatEditorProps?.gitStatus).toBe(
      previousProps?.gitStatus,
    );
    expect(testState.latestChatEditorProps?.onOpenGitDiff).toBe(
      previousProps?.onOpenGitDiff,
    );
  });

  it('creates new sessions in the locked workspace without a selector', async () => {
    mockConnection.sessionId = undefined;
    mockWorkspace.capabilities = {
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true },
        { id: 'secondary', cwd: '/work/secondary', primary: false },
      ],
    };
    renderApp({ lockedWorkspaceCwd: '/work/secondary' });
    await flush();

    expect(testState.latestChatEditorProps?.workspaces).toBeUndefined();
    expect(testState.latestChatEditorProps?.atWorkspaceCwd).toBe(
      '/work/secondary',
    );

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('locked prompt');
      await vi.waitFor(() => {
        expect(mockSessionActions.createSession).toHaveBeenCalled();
      });
    });
    expect(mockSessionActions.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceCwd: '/work/secondary' }),
    );
  });

  it('creates first sessions in the initial unlocked workspace', async () => {
    mockConnection.sessionId = undefined;
    mockWorkspace.capabilities = {
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true, trusted: true },
        {
          id: 'secondary',
          cwd: '/work/secondary',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    renderApp({ initialSelectedWorkspaceCwd: '/work/secondary' });
    await flush();

    expect(testState.latestChatEditorProps?.selectedWorkspaceCwd).toBe(
      '/work/secondary',
    );

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('secondary prompt');
      await vi.waitFor(() => {
        expect(mockSessionActions.createSession).toHaveBeenCalled();
      });
    });
    expect(mockSessionActions.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceCwd: '/work/secondary' }),
    );
  });

  it.each([true, false])(
    'uses the activated subscription on first send only while its draft is current (%s)',
    async (keepDraft) => {
      mockConnection.sessionId = undefined;
      mockConnection.currentModel = 'legacy-api-model(openai)';
      mockWorkspace.capabilities = {
        workspaces: [
          { id: 'primary', cwd: '/workspace', primary: true, trusted: true },
          { id: 'secondary', cwd: '/work/secondary', trusted: true },
        ],
      };
      const props = { initialSelectedWorkspaceCwd: '/work/secondary' };
      const { rerender } = renderApp({
        ...props,
        subscriptionDraft: { modelId: 'qwen3.8-max' },
      });
      await flush();

      act(() => {
        testState.latestChatEditorProps?.onSelectWorkspace?.('/work/secondary');
      });
      await flush();
      if (!keepDraft) rerender(props);
      await act(async () => {
        testState.latestChatEditorProps?.onSubmit('first message');
        await vi.waitFor(() => {
          expect(mockSessionActions.createSession).toHaveBeenCalled();
        });
      });
      expect(mockSessionActions.createSession.mock.calls[0]?.[0]).toMatchObject(
        { workspaceCwd: '/work/secondary' },
      );
      const options = mockSessionActions.createSession.mock.calls[0]?.[0];
      if (keepDraft) {
        expect(options).toMatchObject({
          startupConfig: { modelServiceId: 'qwen3.8-max(qwen-subscription)' },
        });
      } else {
        expect(options).not.toHaveProperty('startupConfig');
      }
    },
  );

  it('clears the git mode intent when starting a new session from the sidebar', async () => {
    mockConnection.sessionId = undefined;
    mockWorkspace.capabilities = {
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true, trusted: true },
      ],
    };
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      workspaceGit: vi.fn().mockResolvedValue({ branch: 'main' }),
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
    }));
    const { container } = renderApp();
    await flush();
    await flush();

    // Set branch intent via the ChatEditor prop.
    const intentChange = testState.latestChatEditorProps?.onGitModeIntentChange;
    expect(intentChange).toBeDefined();
    act(() => {
      intentChange?.({ mode: 'branch', name: 'feat/test' });
    });
    await flush();

    // Click "New session" from the sidebar — should reset the intent.
    await act(async () => {
      container
        .querySelector<HTMLElement>('[data-testid="new-session"]')
        ?.click();
      await Promise.resolve();
    });

    // Submit a message — createSession should NOT include branch.
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('regular session');
      await vi.waitFor(() => {
        expect(mockSessionActions.createSession).toHaveBeenCalled();
      });
    });
    const arg = mockSessionActions.createSession.mock.calls[0]?.[0] as
      | Record<string, unknown>
      | undefined;
    expect(arg?.['branch']).toBeUndefined();
  });

  it('hides the git mode chip when the workspace is not trusted', async () => {
    mockConnection.sessionId = undefined;
    mockWorkspace.capabilities = {
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true, trusted: false },
      ],
    };
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      workspaceGit: vi.fn().mockResolvedValue({ branch: 'main' }),
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
    }));
    renderApp();
    await flush();
    await flush();

    expect(testState.latestChatEditorProps?.gitModeIntent).toBeUndefined();
    expect(
      testState.latestChatEditorProps?.onGitModeIntentChange,
    ).toBeUndefined();
  });

  it('loads Git only while a configured UI consumer needs it', async () => {
    vi.useFakeTimers();
    const workspaceGit = vi.fn().mockResolvedValue({ branch: 'main' });
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      workspaceGit,
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
    }));
    const hidden = {
      composerToolbarActions: [] as const,
      header: undefined,
      sidebar: { enabled: false },
    };
    const { container, rerender } = renderApp(hidden);
    await flush();
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(workspaceGit).not.toHaveBeenCalled();

    rerender({ ...hidden, composerToolbarActions: ['gitBranch'] });
    await flush();
    expect(workspaceGit).toHaveBeenCalledTimes(2);
    expect(testState.latestChatEditorProps?.gitStatus?.branch).toBe('main');

    rerender(hidden);
    await flush();
    workspaceGit.mockClear();
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(workspaceGit).not.toHaveBeenCalled();

    const withEnvironment = {
      ...hidden,
      header: { items: ['environment'] as const },
    };
    rerender(withEnvironment);
    await flush();
    expect(workspaceGit).not.toHaveBeenCalled();
    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle environment information"]',
        )
        ?.click(),
    );
    await flush();
    expect(workspaceGit).toHaveBeenCalledTimes(2);
    rerender({
      ...withEnvironment,
      environmentPanel: { items: ['backgroundTasks'] },
    });
    await flush();
    workspaceGit.mockClear();
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(workspaceGit).not.toHaveBeenCalled();
    rerender(withEnvironment);
    await flush();
    expect(workspaceGit).toHaveBeenCalledTimes(2);
    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle environment information"]',
        )
        ?.click(),
    );
    await flush();
    workspaceGit.mockClear();
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(workspaceGit).not.toHaveBeenCalled();
  });

  it('uses fetched Git status for an attached session before its first branch event', async () => {
    mockConnection.gitBranch = undefined;
    mockConnection.gitStatus = undefined;
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      workspaceGit: vi.fn().mockResolvedValue({ branch: 'main' }),
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
    }));
    renderApp({ composerToolbarActions: ['gitBranch'], header: undefined });
    await flush();
    expect(testState.latestChatEditorProps?.gitBranch).toBe('main');
  });

  it('retains the current workspace Git snapshot while its consumer is hidden', async () => {
    mockConnection.sessionId = undefined;
    mockConnection.gitBranch = undefined;
    const workspaceGit = vi
      .fn()
      .mockResolvedValue({ branch: 'retained-branch' });
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      workspaceGit,
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
    }));
    const { rerender } = renderApp({ composerToolbarActions: ['gitBranch'] });
    await flush();
    expect(testState.latestChatEditorProps?.gitBranch).toBe('retained-branch');
    rerender({ composerToolbarActions: [] });
    await flush();
    workspaceGit.mockReturnValue(new Promise(() => {}));
    rerender({ composerToolbarActions: ['gitBranch'] });
    await flush();
    expect(testState.latestChatEditorProps?.gitBranch).toBe('retained-branch');
    rerender({ composerToolbarActions: [] });
    mockConnection.workspaceCwd = '/other-workspace';
    mockConnection.sessionId = 'other-session';
    rerender({ composerToolbarActions: ['gitBranch'] });
    await flush();
    expect(testState.latestChatEditorProps?.gitBranch).not.toBe(
      'retained-branch',
    );
  });

  it.each([false, true])(
    'clears failed Git snapshots unless recovery blocked the read: %s',
    async (offline) => {
      mockConnection.sessionId = undefined;
      mockConnection.gitBranch = undefined;
      mockConnection.gitStatus = undefined;
      const workspaceGit = vi
        .fn()
        .mockResolvedValue({ branch: 'retained-branch' });
      mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
        workspaceGit,
        workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
      }));
      renderApp({ composerToolbarActions: ['gitBranch'] });
      await flush();
      expect(testState.latestChatEditorProps?.gitBranch).toBe(
        'retained-branch',
      );
      const { DaemonUnavailableError } = await import('./daemon/availability');
      workspaceGit.mockRejectedValue(
        offline ? new DaemonUnavailableError() : new Error('HTTP 404'),
      );
      await act(async () => window.dispatchEvent(new Event('focus')));
      await flush();
      if (offline)
        expect(testState.latestChatEditorProps?.gitBranch).toBe(
          'retained-branch',
        );
      else
        expect(testState.latestChatEditorProps?.gitBranch).not.toBe(
          'retained-branch',
        );
    },
  );

  it('fetches the composer git status on both the fast and the wait:true fresh path', async () => {
    mockConnection.sessionId = undefined;
    mockWorkspace.capabilities = {
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true, trusted: true },
      ],
    };
    const workspaceGit = vi.fn().mockResolvedValue({ branch: 'main' });
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      workspaceGit,
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
    }));
    renderApp();
    await flush();
    await flush();

    // Fast path paints the chip from the daemon's last-known cache; the
    // wait:true fresh path fills in the enriched counters once the daemon's
    // background recomputation lands (no SSE exists before the first
    // prompt). Both share one daemon-side `git status` computation.
    await vi.waitFor(() => {
      expect(workspaceGit).toHaveBeenCalledWith({
        cwd: undefined,
        sessionId: undefined,
      });
      expect(workspaceGit).toHaveBeenCalledWith({
        wait: true,
        sessionId: undefined,
      });
    });
  });

  it('mirrors connection.gitStatus into the composer git chip', async () => {
    mockConnection.sessionId = undefined;
    mockWorkspace.capabilities = {
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true, trusted: true },
      ],
    };
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      workspaceGit: vi.fn().mockResolvedValue({ branch: 'main' }),
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
    }));
    const { rerender } = renderApp();
    await flush();
    await flush();

    expect(testState.latestChatEditorProps?.visibleToolbarActions).toContain(
      'gitBranch',
    );

    // Fast GET applied the branch-only last-known status.
    await vi.waitFor(() => {
      expect(testState.latestChatEditorProps?.gitStatus).toEqual({
        branch: 'main',
      });
    });

    // The daemon's `git_status_changed` push lands as connection.gitStatus
    // (a provider state update in production; simulated here by mutating the
    // connection object and rerendering the provider consumer).
    act(() => {
      mockConnection.gitStatus = {
        v: 2,
        workspaceCwd: '/workspace',
        branch: 'main',
        staged: 2,
        computedAt: 1_700_000_000_000,
      };
    });
    rerender();
    await flush();

    await vi.waitFor(() => {
      expect(testState.latestChatEditorProps?.gitStatus).toMatchObject({
        workspaceCwd: '/workspace',
        branch: 'main',
        staged: 2,
      });
    });
  });

  it('skips the wait:true fresh path for worktree sessions', async () => {
    const worktreePath = '/workspace/.worktrees/feat-a';
    mockWorkspace.client.sessionStatus.mockResolvedValue({
      worktree: { slug: 'feat-a', path: worktreePath, branch: 'feat-a' },
    });
    mockWorkspace.capabilities = {
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true, trusted: true },
      ],
    };
    const workspaceGit = vi.fn().mockResolvedValue({ branch: 'feat-a' });
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      workspaceGit,
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
    }));
    renderApp({ composerToolbarActions: ['gitBranch'] });
    await flush();
    await flush();

    // The worktree session status lands and the git effect re-runs with the
    // worktree path.
    await vi.waitFor(() => {
      expect(workspaceGit).toHaveBeenCalledWith({
        cwd: worktreePath,
        sessionId: 'session-1',
      });
    });

    // After the worktree cwd call, no wait:true call should follow — worktree
    // ?cwd= reads compute directly, so a second request would be a duplicate.
    const calls = workspaceGit.mock.calls.map(([arg]) => arg);
    const cwdIndex = calls.findIndex(
      (arg: Record<string, unknown>) => arg?.cwd === worktreePath,
    );
    const waitAfter = calls
      .slice(cwdIndex + 1)
      .filter((arg: Record<string, unknown>) => arg?.wait === true);
    expect(waitAfter).toHaveLength(0);
  });

  it('forwards the branch intent to createSession when submitting a prompt', async () => {
    mockConnection.sessionId = undefined;
    mockWorkspace.capabilities = {
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true, trusted: true },
      ],
    };
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      workspaceGit: vi.fn().mockResolvedValue({ branch: 'main' }),
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
    }));
    renderApp();
    await flush();
    await flush();

    const intentChange = testState.latestChatEditorProps?.onGitModeIntentChange;
    expect(intentChange).toBeDefined();
    act(() => {
      intentChange?.({ mode: 'branch', name: 'feat/test' });
    });
    await flush();

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('branch session');
      await vi.waitFor(() => {
        expect(mockSessionActions.createSession).toHaveBeenCalled();
      });
    });

    expect(mockSessionActions.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ branch: { name: 'feat/test' } }),
    );
  });

  it('forwards the worktree intent to createSession when submitting a prompt', async () => {
    mockConnection.sessionId = undefined;
    mockWorkspace.capabilities = {
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true, trusted: true },
      ],
    };
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      workspaceGit: vi.fn().mockResolvedValue({ branch: 'main' }),
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
    }));
    renderApp();
    await flush();
    await flush();

    const intentChange = testState.latestChatEditorProps?.onGitModeIntentChange;
    expect(intentChange).toBeDefined();
    act(() => {
      intentChange?.({ mode: 'worktree', slug: 'feat-a' });
    });
    await flush();

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('worktree session');
      await vi.waitFor(() => {
        expect(mockSessionActions.createSession).toHaveBeenCalled();
      });
    });

    expect(mockSessionActions.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ worktree: { slug: 'feat-a' } }),
    );
  });

  it('defaults the composer to worktree mode when the setting is on', async () => {
    mockConnection.sessionId = undefined;
    testState.settings = [worktreeDefaultSetting(true)];
    mockWorkspace.capabilities = {
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true, trusted: true },
      ],
    };
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      workspaceGit: vi.fn().mockResolvedValue({ branch: 'main' }),
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
    }));
    renderApp();
    await flush();
    await flush();

    await vi.waitFor(() => {
      expect(testState.latestChatEditorProps?.gitModeIntent).toEqual({
        mode: 'worktree',
      });
    });

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('default worktree session');
      await vi.waitFor(() => {
        expect(mockSessionActions.createSession).toHaveBeenCalled();
      });
    });

    const request = mockSessionActions.createSession.mock.calls[0][0];
    expect(request.worktree).toEqual({});
    expect(request.branch).toBeUndefined();
  });

  it('defaults a detached-HEAD workspace to worktree mode', async () => {
    mockConnection.sessionId = undefined;
    testState.settings = [worktreeDefaultSetting(true)];
    mockWorkspace.capabilities = {
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true, trusted: true },
      ],
    };
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      workspaceGit: vi.fn().mockResolvedValue({ branch: null, detached: true }),
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
    }));
    renderApp();
    await flush();
    await flush();

    await vi.waitFor(() => {
      expect(testState.latestChatEditorProps?.gitModeIntent).toEqual({
        mode: 'worktree',
      });
    });
  });

  it('keeps the composer off worktree mode when the workspace has no commits', async () => {
    mockConnection.sessionId = undefined;
    testState.settings = [worktreeDefaultSetting(true)];
    mockWorkspace.capabilities = {
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true, trusted: true },
      ],
    };
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      workspaceGit: vi
        .fn()
        .mockResolvedValue({ branch: 'main', hasHead: false }),
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
    }));
    renderApp();
    await flush();
    await flush();

    // An unborn HEAD has no worktree base; the create path would refuse
    // with worktree_base_unavailable, so the composer must stay current.
    expect(testState.latestChatEditorProps?.gitModeIntent).toBeUndefined();
    expect(
      testState.latestChatEditorProps?.onGitModeIntentChange,
    ).toBeUndefined();

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('unborn head session');
      await vi.waitFor(() => {
        expect(mockSessionActions.createSession).toHaveBeenCalled();
      });
    });

    const request = mockSessionActions.createSession.mock.calls[0][0];
    expect(request.worktree).toBeUndefined();
    expect(request.branch).toBeUndefined();
  });

  it('drops an armed worktree intent when the fresh status reports an unborn HEAD', async () => {
    mockConnection.sessionId = undefined;
    testState.settings = [worktreeDefaultSetting(true)];
    mockWorkspace.capabilities = {
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true, trusted: true },
      ],
    };
    // The fast status omits hasHead (eligible — the default arms); the
    // fresh status then reports the unborn HEAD. The intent must drop in
    // the same render the chip hides, or the first prompt requests a
    // worktree the daemon refuses with no control left to undo it.
    let status: { branch: string; hasHead?: boolean; workspaceCwd?: string } = {
      branch: 'main',
      workspaceCwd: '/workspace',
    };
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      workspaceGit: vi.fn().mockImplementation(async () => status),
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
    }));
    renderApp();
    await flush();
    await flush();
    await vi.waitFor(() => {
      expect(testState.latestChatEditorProps?.gitModeIntent).toEqual({
        mode: 'worktree',
      });
    });

    status = { branch: 'main', hasHead: false, workspaceCwd: '/workspace' };
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
      await Promise.resolve();
    });
    await flush();

    await vi.waitFor(() => {
      expect(testState.latestChatEditorProps?.gitModeIntent).toBeUndefined();
    });

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('unborn head session');
      await vi.waitFor(() => {
        expect(mockSessionActions.createSession).toHaveBeenCalled();
      });
    });
    const request = mockSessionActions.createSession.mock.calls[0][0];
    expect(request.worktree).toBeUndefined();
    expect(request.branch).toBeUndefined();
  });

  it('applies the branch and handoff responses to the worktree association', async () => {
    mockConnection.sessionId = 'session-1';
    mockConnection.workspaceCwd = '/workspace';
    mockSessionActions.createWorktreeBranch.mockResolvedValue({
      worktree: {
        slug: 'feat-a',
        path: '/workspace/.qwen/worktrees/feat-a',
        branch: 'feat/new',
      },
    });
    mockSessionActions.handoffWorktree.mockResolvedValue({
      sessionId: 'session-1',
      worktree: null,
      currentCwd: '/workspace',
    });
    const worktreePath = '/workspace/.qwen/worktrees/feat-a';
    mockWorkspace.client.sessionStatus.mockResolvedValue({
      worktree: { slug: 'feat-a', path: worktreePath, branch: '' },
    });
    mockWorkspace.capabilities = {
      features: ['session_worktree_handoff_v1', 'session_worktree_branch_v1'],
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true, trusted: true },
      ],
    };
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      workspaceGit: vi.fn().mockResolvedValue({ branch: 'main' }),
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
    }));
    renderApp();
    await flush();
    await flush();

    await vi.waitFor(() => {
      expect(testState.latestChatEditorProps?.onHandoff).toBeDefined();
      expect(testState.latestChatEditorProps?.gitWorktree).toBe(true);
    });
    expect(testState.latestChatEditorProps?.gitCwd).toBe(worktreePath);
    // A detached worktree with the capability offers "Create branch here".
    expect(
      testState.latestChatEditorProps?.onCreateWorktreeBranch,
    ).toBeDefined();

    // The callback's setSessionWorktree update is the only thing that
    // retires the affordance once the branch exists.
    await act(async () => {
      await testState.latestChatEditorProps?.onCreateWorktreeBranch?.(
        'feat/new',
      );
    });
    await flush();
    expect(mockSessionActions.createWorktreeBranch).toHaveBeenCalledWith(
      'feat/new',
    );
    expect(
      testState.latestChatEditorProps?.onCreateWorktreeBranch,
    ).toBeUndefined();

    // Handoff to local: the null worktree clears the association.
    await act(async () => {
      await testState.latestChatEditorProps?.onHandoff?.('local');
    });
    await flush();
    expect(mockSessionActions.handoffWorktree).toHaveBeenCalledWith('local');
    expect(testState.latestChatEditorProps?.gitWorktree).toBe(false);
    expect(testState.latestChatEditorProps?.gitCwd).toBeUndefined();
  });

  it('ignores a handoff response that lands after a session switch', async () => {
    mockConnection.sessionId = 'session-1';
    mockConnection.workspaceCwd = '/workspace';
    mockWorkspace.client.sessionStatus.mockResolvedValue({ worktree: null });
    mockWorkspace.capabilities = {
      features: ['session_worktree_handoff_v1'],
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true, trusted: true },
      ],
    };
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      workspaceGit: vi.fn().mockResolvedValue({ branch: 'main' }),
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
    }));
    renderApp();
    await flush();
    await flush();
    await vi.waitFor(() => {
      expect(testState.latestChatEditorProps?.onHandoff).toBeDefined();
    });
    expect(testState.latestChatEditorProps?.gitWorktree).toBe(false);

    let resolveHandoff!: (value: unknown) => void;
    mockSessionActions.handoffWorktree.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveHandoff = resolve;
        }),
    );
    let pending: Promise<void> | undefined;
    act(() => {
      pending = testState.latestChatEditorProps?.onHandoff?.('worktree');
    });
    // The user switches sessions while the request is in flight; the
    // response belongs to the old session and must not apply.
    mockConnection.sessionId = 'session-2';
    resolveHandoff({
      sessionId: 'session-1',
      worktree: { slug: 'stale', path: '/stale', branch: '' },
      currentCwd: '/stale',
    });
    await act(async () => {
      await pending;
    });
    await flush();
    expect(testState.latestChatEditorProps?.gitWorktree).toBe(false);
    mockConnection.sessionId = 'session-1';
  });

  it('re-arms the worktree default on New chat from an empty draft', async () => {
    mockConnection.sessionId = undefined;
    testState.settings = [worktreeDefaultSetting(true)];
    mockWorkspace.capabilities = {
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true, trusted: true },
      ],
    };
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      workspaceGit: vi.fn().mockResolvedValue({ branch: 'main' }),
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
    }));
    const { container } = renderApp();
    await flush();
    await flush();
    await vi.waitFor(() => {
      expect(testState.latestChatEditorProps?.gitModeIntent).toEqual({
        mode: 'worktree',
      });
    });

    // "New chat" with sessionId and workspace unchanged produces no
    // rising edge on the eligibility deps; the default must survive.
    const newSessionButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="new-session"]',
    )!;
    await act(async () => {
      newSessionButton.click();
      await Promise.resolve();
    });
    await flush();
    await flush();
    expect(testState.latestChatEditorProps?.gitModeIntent).toEqual({
      mode: 'worktree',
    });
  });

  it('keeps the current-branch default when the setting is off', async () => {
    mockConnection.sessionId = undefined;
    testState.settings = [worktreeDefaultSetting(false)];
    mockWorkspace.capabilities = {
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true, trusted: true },
      ],
    };
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      workspaceGit: vi.fn().mockResolvedValue({ branch: 'main' }),
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
    }));
    renderApp();
    await flush();
    await flush();

    expect(testState.latestChatEditorProps?.gitModeIntent).toEqual({
      mode: 'current',
    });

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('plain session');
      await vi.waitFor(() => {
        expect(mockSessionActions.createSession).toHaveBeenCalled();
      });
    });

    const request = mockSessionActions.createSession.mock.calls[0][0];
    expect(request.worktree).toBeUndefined();
    expect(request.branch).toBeUndefined();
  });

  it('applies the worktree default when settings arrive after the composer renders', async () => {
    mockConnection.sessionId = undefined;
    testState.settings = [];
    mockWorkspace.capabilities = {
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true, trusted: true },
      ],
    };
    // The status setter bails on content-equal statuses (isSameGitStatus),
    // so the focus refetch must report a changed branch to force the
    // re-render that reads the late settings (the real hook re-renders on
    // its own fetch resolution; the mock reads testState directly).
    let branch = 'main';
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      workspaceGit: vi.fn().mockImplementation(async () => ({ branch })),
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
    }));
    renderApp();
    await flush();
    await flush();
    expect(testState.latestChatEditorProps?.gitModeIntent).toEqual({
      mode: 'current',
    });

    testState.settings = [worktreeDefaultSetting(true)];
    branch = 'feat/late-settings';
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
      await Promise.resolve();
    });
    await flush();

    await vi.waitFor(() => {
      expect(testState.latestChatEditorProps?.gitModeIntent).toEqual({
        mode: 'worktree',
      });
    });
  });

  it('does not override an explicit current-branch choice when settings arrive late', async () => {
    mockConnection.sessionId = undefined;
    testState.settings = [];
    mockWorkspace.capabilities = {
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true, trusted: true },
      ],
    };
    let branch = 'main';
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      workspaceGit: vi.fn().mockImplementation(async () => ({ branch })),
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
    }));
    renderApp();
    await flush();
    await flush();

    const intentChange = testState.latestChatEditorProps?.onGitModeIntentChange;
    expect(intentChange).toBeDefined();
    act(() => {
      intentChange?.({ mode: 'current' });
    });
    await flush();

    testState.settings = [worktreeDefaultSetting(true)];
    branch = 'feat/late-settings';
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
      await Promise.resolve();
    });
    await flush();
    await flush();

    expect(testState.latestChatEditorProps?.gitModeIntent).toEqual({
      mode: 'current',
    });
  });

  it('does not re-apply the worktree default after the user resets to current', async () => {
    mockConnection.sessionId = undefined;
    testState.settings = [worktreeDefaultSetting(true)];
    mockWorkspace.capabilities = {
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true, trusted: true },
      ],
    };
    let branch = 'main';
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      workspaceGit: vi.fn().mockImplementation(async () => ({ branch })),
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
    }));
    renderApp();
    await flush();
    await flush();

    await vi.waitFor(() => {
      expect(testState.latestChatEditorProps?.gitModeIntent).toEqual({
        mode: 'worktree',
      });
    });

    const intentChange = testState.latestChatEditorProps?.onGitModeIntentChange;
    act(() => {
      intentChange?.({ mode: 'current' });
    });
    await flush();

    branch = 'feat/after-reset';
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
      await Promise.resolve();
    });
    await flush();
    await flush();

    expect(testState.latestChatEditorProps?.gitModeIntent).toEqual({
      mode: 'current',
    });
  });

  it('keeps an explicit current-branch choice across a transient git-status failure', async () => {
    mockConnection.sessionId = undefined;
    testState.settings = [worktreeDefaultSetting(true)];
    mockWorkspace.capabilities = {
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true, trusted: true },
      ],
    };
    const workspaceGit = vi.fn().mockResolvedValue({ branch: 'main' });
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      workspaceGit,
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
    }));
    renderApp();
    await flush();
    await flush();

    await vi.waitFor(() => {
      expect(testState.latestChatEditorProps?.gitModeIntent).toEqual({
        mode: 'worktree',
      });
    });
    const intentChange = testState.latestChatEditorProps?.onGitModeIntentChange;
    act(() => {
      intentChange?.({ mode: 'current' });
    });
    await flush();

    // Both fetch paths of one round fail: eligibility drops transiently.
    // The touched flag must survive the drop (no draft boundary occurred),
    // so the recovery round does not re-apply the worktree default.
    workspaceGit.mockRejectedValueOnce(new Error('daemon busy'));
    workspaceGit.mockRejectedValueOnce(new Error('daemon busy'));
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
      await Promise.resolve();
    });
    await flush();
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
      await Promise.resolve();
    });
    await flush();
    await flush();

    expect(testState.latestChatEditorProps?.gitModeIntent).toEqual({
      mode: 'current',
    });
  });

  it('keeps an armed worktree intent across a transient git-status failure', async () => {
    mockConnection.sessionId = undefined;
    mockWorkspace.capabilities = {
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true, trusted: true },
      ],
    };
    const workspaceGit = vi.fn().mockResolvedValue({ branch: 'main' });
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      workspaceGit,
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
    }));
    renderApp();
    await flush();
    await flush();

    const intentChange = testState.latestChatEditorProps?.onGitModeIntentChange;
    act(() => {
      intentChange?.({ mode: 'worktree', slug: 'feat-a' });
    });
    await flush();
    expect(testState.latestChatEditorProps?.gitModeIntent).toEqual({
      mode: 'worktree',
      slug: 'feat-a',
    });

    // One refetch round fails (daemon busy, network blip): the status is
    // transiently unknown, but the requested worktree must not silently
    // degrade to a plain session once the status recovers.
    workspaceGit.mockRejectedValueOnce(new Error('daemon busy'));
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
      await Promise.resolve();
    });
    await flush();
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
      await Promise.resolve();
    });
    await flush();
    await flush();
    expect(testState.latestChatEditorProps?.gitModeIntent).toEqual({
      mode: 'worktree',
      slug: 'feat-a',
    });
  });

  it('arms the worktree intent from the sidebar entry, unless another session start intervened', async () => {
    mockConnection.sessionId = undefined;
    mockWorkspace.capabilities = {
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true, trusted: true },
      ],
    };
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      workspaceGit: vi.fn().mockResolvedValue({ branch: 'main' }),
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
    }));
    const { container } = renderApp();
    await flush();
    await flush();
    const worktreeButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="new-worktree-session"]',
    )!;
    const newSessionButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="new-session"]',
    )!;

    // Alone: the draft is armed for a worktree.
    await act(async () => {
      worktreeButton.click();
      await Promise.resolve();
    });
    await flush();
    await flush();
    expect(testState.latestChatEditorProps?.gitModeIntent).toEqual({
      mode: 'worktree',
    });

    // A plain new task started while the worktree creation is still in
    // flight owns the draft; the late arm must not land on it.
    await act(async () => {
      worktreeButton.click();
      newSessionButton.click();
      await Promise.resolve();
    });
    await flush();
    await flush();
    expect(testState.latestChatEditorProps?.gitModeIntent).toEqual({
      mode: 'current',
    });
  });

  it('gives a prompt submitted while the worktree draft is still clearing the worktree', async () => {
    mockConnection.sessionId = undefined;
    mockWorkspace.capabilities = {
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true, trusted: true },
      ],
    };
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      workspaceGit: vi.fn().mockResolvedValue({ branch: 'main' }),
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
    }));
    let resolveClear: () => void = () => {};
    mockSessionActions.clearSession.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveClear = resolve;
        }),
    );
    const { container } = renderApp();
    await flush();
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="new-worktree-session"]',
        )!
        .click();
      await Promise.resolve();
    });
    // The clear is still in flight; the intent is already the draft's.
    expect(testState.latestChatEditorProps?.gitModeIntent).toEqual({
      mode: 'worktree',
    });
    await act(async () => {
      resolveClear();
      await Promise.resolve();
    });
    await flush();
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('first prompt');
      await vi.waitFor(() => {
        expect(mockSessionActions.createSession).toHaveBeenCalled();
      });
    });
    expect(mockSessionActions.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ worktree: { slug: undefined } }),
    );
  });

  it('drops the worktree intent when the draft is re-targeted before it settles', async () => {
    mockConnection.sessionId = undefined;
    mockWorkspace.capabilities = {
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true, trusted: true },
        { id: 'other', cwd: '/other', primary: false, trusted: true },
      ],
    };
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      workspaceGit: vi.fn().mockResolvedValue({ branch: 'main' }),
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
    }));
    let resolveClear: () => void = () => {};
    mockSessionActions.clearSession.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveClear = resolve;
        }),
    );
    const { container } = renderApp();
    await flush();
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="new-worktree-session"]',
        )!
        .click();
      await Promise.resolve();
    });
    // The sidebar re-targets the draft while the clear is still in flight.
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="select-other-workspace"]',
        )!
        .click();
      await Promise.resolve();
    });
    await act(async () => {
      resolveClear();
      await Promise.resolve();
    });
    await flush();
    await flush();
    expect(testState.latestChatEditorProps?.gitModeIntent).toEqual({
      mode: 'current',
    });
  });

  it('keeps the worktree intent when the composer re-selects the draft workspace', async () => {
    mockConnection.sessionId = undefined;
    mockWorkspace.capabilities = {
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true, trusted: true },
        { id: 'other', cwd: '/other', primary: false, trusted: true },
      ],
    };
    mockWorkspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      workspaceGit: vi
        .fn()
        .mockResolvedValue({ v: 2, workspaceCwd: cwd, branch: 'main' }),
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
    }));
    renderApp();
    await flush();
    await flush();
    act(() => {
      testState.latestChatEditorProps?.onSelectWorkspace?.('/other');
    });
    await flush();
    await flush();
    act(() => {
      testState.latestChatEditorProps?.onGitModeIntentChange?.({
        mode: 'worktree',
        slug: 'feat-a',
      });
    });
    await flush();
    expect(testState.latestChatEditorProps?.gitModeIntent).toEqual({
      mode: 'worktree',
      slug: 'feat-a',
    });

    // Radix fires onValueChange for the already-checked radio row too; a
    // re-select of the draft's own workspace changes nothing.
    act(() => {
      testState.latestChatEditorProps?.onSelectWorkspace?.('/other');
    });
    await flush();
    await flush();
    expect(testState.latestChatEditorProps?.gitModeIntent).toEqual({
      mode: 'worktree',
      slug: 'feat-a',
    });

    // A real switch still drops it.
    act(() => {
      testState.latestChatEditorProps?.onSelectWorkspace?.(undefined);
    });
    await flush();
    await flush();
    expect(testState.latestChatEditorProps?.gitModeIntent).toEqual({
      mode: 'current',
    });
  });

  it("keeps a worktree intent armed for another workspace across the draft's stale no-branch status", async () => {
    mockConnection.sessionId = undefined;
    mockWorkspace.capabilities = {
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true, trusted: true },
        { id: 'other', cwd: '/other', primary: false, trusted: true },
      ],
    };
    // The primary is not a repository; the daemon answers a definitive
    // no-branch status for it. The secondary is a repo on main.
    mockWorkspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      workspaceGit: vi
        .fn()
        .mockResolvedValue(
          cwd === '/other'
            ? { v: 2, workspaceCwd: '/other', branch: 'main' }
            : { v: 2, workspaceCwd: '/workspace', branch: null },
        ),
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
    }));
    const { container } = renderApp();
    await flush();
    await flush();
    expect(testState.latestChatEditorProps?.gitModeIntent).toBeUndefined();

    // "New worktree task" on the secondary's row while the draft still
    // holds the primary's no-branch answer.
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="new-worktree-session-other"]',
        )!
        .click();
      await Promise.resolve();
    });
    await flush();
    await flush();
    expect(testState.latestChatEditorProps?.gitModeIntent).toEqual({
      mode: 'worktree',
    });
    act(() => {
      testState.latestChatEditorProps?.onSubmit('first prompt');
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.createSession).toHaveBeenCalled();
    });
    expect(mockSessionActions.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceCwd: '/other',
        worktree: { slug: undefined },
      }),
    );
  });

  it("clears the worktree intent once the draft workspace's own status turns definitively no-branch", async () => {
    mockConnection.sessionId = undefined;
    mockWorkspace.capabilities = {
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true, trusted: true },
      ],
    };
    const workspaceGit = vi
      .fn()
      .mockResolvedValue({ v: 2, workspaceCwd: '/workspace', branch: 'main' });
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      workspaceGit,
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
    }));
    renderApp();
    await flush();
    await flush();
    act(() => {
      testState.latestChatEditorProps?.onGitModeIntentChange?.({
        mode: 'worktree',
        slug: 'feat-a',
      });
    });
    await flush();
    expect(testState.latestChatEditorProps?.gitModeIntent).toEqual({
      mode: 'worktree',
      slug: 'feat-a',
    });

    // The repository is gone (.git removed): the daemon now answers a
    // definitive no-branch status for this very workspace.
    workspaceGit.mockResolvedValue({
      v: 2,
      workspaceCwd: '/workspace',
      branch: null,
    });
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
      await Promise.resolve();
    });
    await flush();
    await flush();
    // The chip is gone with the branch; the reset is observable on the
    // session the next prompt creates.
    expect(testState.latestChatEditorProps?.gitModeIntent).toBeUndefined();
    act(() => {
      testState.latestChatEditorProps?.onSubmit('first prompt');
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.createSession).toHaveBeenCalled();
    });
    expect(mockSessionActions.createSession).toHaveBeenCalledWith(
      expect.not.objectContaining({ worktree: expect.anything() }),
    );
  });

  it('opens the Workspaces overview panel from the sidebar entry', async () => {
    mockConnection.sessionId = undefined;
    mockWorkspace.capabilities = {
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true, trusted: true },
      ],
    };
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      workspaceGit: vi.fn().mockResolvedValue({ branch: 'main' }),
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
    }));
    const { container } = renderApp();
    await flush();
    expect(
      container.querySelector('[data-testid="workspaces-overview-panel"]'),
    ).toBeNull();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-workspaces-overview"]',
        )!
        .click();
      await Promise.resolve();
    });
    await flush();
    const panel = container.querySelector(
      '[data-testid="workspaces-overview-panel"]',
    );
    expect(panel).not.toBeNull();
    // The panel renders its own header (no generic Back button), so the
    // focus effect must land on the panel heading.
    expect(document.activeElement).toBe(panel!.querySelector('h1'));

    // New task on a row starts a draft there and returns to the chat view.
    const newTask = Array.from(panel!.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('New session'),
    );
    expect(newTask).toBeDefined();
    await act(async () => {
      newTask!.click();
      await Promise.resolve();
    });
    await flush();
    expect(mockSessionActions.clearSession).toHaveBeenCalled();
    expect(
      container.querySelector('[data-testid="workspaces-overview-panel"]'),
    ).toBeNull();
  });

  it('opens the Workspaces overview while a standalone session is active', async () => {
    mockConnection.sessionContext = { kind: 'standalone' };
    mockConnection.workspaceCwd = '';
    mockConnection.standaloneSession = {
      sessionId: 'session-1',
      context: { kind: 'standalone' },
    };
    const { container } = renderApp();
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-workspaces-overview"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await flush();

    expect(
      container.querySelector('[data-testid="workspaces-overview-panel"]'),
    ).not.toBeNull();
  });

  it('does not preload Skills when starting a chat in another workspace', async () => {
    const { container } = renderApp({
      lockedWorkspaceCwd: '/work/secondary',
    });
    await flush();
    mockWorkspace.client.workspaceByCwd.mockClear();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="new-session"]')
        ?.click();
      await Promise.resolve();
    });

    expect(mockWorkspaceActions.loadSkillsStatus).not.toHaveBeenCalled();
  });

  it('uses a registered capability fallback while the workspace list is stale', async () => {
    mockConnection.sessionId = undefined;
    mockWorkspace.capabilities = {
      workspaceCwd: '/workspace',
      workspaces: undefined,
    };
    const lockedWorkspaceCapability = {
      id: 'secondary',
      cwd: '/work/secondary',
      primary: false,
      trusted: true,
    };
    testState.prompt = '/schedule';
    const { container } = renderApp({
      lockedWorkspaceCwd: '/work/secondary',
      lockedWorkspaceCapability,
    });
    await flush();
    await clickSubmit(container);
    await flush();

    expect(testState.latestScheduledTasksProps?.workspaces).toEqual([
      lockedWorkspaceCapability,
    ]);
    expect(testState.latestScheduledTasksProps?.lockedWorkspace).toEqual(
      lockedWorkspaceCapability,
    );
  });

  it('refreshes pending interactions when the live prompt boundary settles', async () => {
    mockWorkspace.capabilities = {
      features: ['scheduled_task_session_reuse'],
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true, trusted: true },
      ],
    };
    const activeStatus = deferred<DaemonSessionSummary>();
    const settledStatus = deferred<DaemonSessionSummary>();
    mockWorkspace.client.sessionStatus
      .mockReturnValueOnce(activeStatus.promise)
      .mockReturnValueOnce(settledStatus.promise);
    testState.sessionHasActivePrompt = true;
    testState.prompt = '/schedule';
    const { container, rerender } = renderApp();
    await flush();
    await clickSubmit(container);
    await flush();

    testState.sessionHasActivePrompt = false;
    rerender();
    await flush();

    settledStatus.resolve({
      sessionId: mockConnection.sessionId,
      workspaceCwd: mockConnection.workspaceCwd,
      hasActivePrompt: false,
      pendingInteractionCount: 0,
    });
    await flush();
    await vi.waitFor(() => {
      expect(
        testState.latestScheduledTasksProps?.currentSession
          ?.pendingInteractionCount,
      ).toBe(0);
    });

    activeStatus.resolve({
      sessionId: mockConnection.sessionId,
      workspaceCwd: mockConnection.workspaceCwd,
      hasActivePrompt: true,
      pendingInteractionCount: 1,
    });
    await flush();

    expect(
      testState.latestScheduledTasksProps?.currentSession
        ?.pendingInteractionCount,
    ).toBe(0);
    expect(
      testState.latestScheduledTasksProps?.currentSessionSchedulingAvailable,
    ).toBe(true);
    expect(mockWorkspace.client.sessionStatus).toHaveBeenCalledTimes(2);
  });

  it('uses configured composer placeholders by state and falls back for blank values', async () => {
    const composerPlaceholders = {
      idle: 'Ask a question',
      processing: 'Working on it',
    };
    const { rerender } = renderApp({ composerPlaceholders });
    await flush();

    expect(testState.latestChatEditorProps?.placeholderText).toBe(
      'Ask a question',
    );

    testState.streamingState = 'responding';
    rerender({ composerPlaceholders });
    await flush();
    expect(testState.latestChatEditorProps?.placeholderText).toBe(
      'Working on it',
    );

    rerender({ composerPlaceholders: { idle: 'Ask a question' } });
    await flush();
    expect(testState.latestChatEditorProps?.placeholderText).toBe(
      'Processing. New messages will be queued.',
    );

    mockConnection.catchingUp = true;
    rerender({ composerPlaceholders });
    await flush();
    // Catch-up no longer overrides the streaming placeholder: the composer
    // keeps its processing text while history replays in the background.
    expect(testState.latestChatEditorProps?.placeholderText).toBe(
      'Working on it',
    );

    mockConnection.catchingUp = false;
    testState.streamingState = 'idle';
    rerender({ composerPlaceholders: { idle: '   ' } });
    await flush();
    expect(testState.latestChatEditorProps?.placeholderText).toBe(
      'Type a message or @ file path',
    );
  });
});
