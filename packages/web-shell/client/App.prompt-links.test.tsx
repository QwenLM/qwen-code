/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  deferred,
  flush,
  mockConnection,
  mockSessionActions,
  mockWorkspace,
  rawEnqueuePrompt,
  testState,
} from './test/app-fixture';
import { App } from './App';
import { PromptLinkContext, StandaloneContext } from './config/standalone';
import type { ParsedPromptLink } from './utils/prompt-link';

describe('App tracked prompt-link attribution', () => {
  const linkId = 'trackedLinkId12345678';
  const linkedPrompt = 'Audit auth boundary carefully';
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    testState.prompt = '';
    mockConnection.status = 'connected';
    mockConnection.sessionId = 'session-1';
    mockConnection.workspaceCwd = '/repo/app';
    mockConnection.capabilities = {
      features: ['session_prompt', 'session_rewind'],
    };
    mockWorkspace.baseUrl = '';
    mockWorkspace.workspaceCwd = '/repo/app';
    mockWorkspace.capabilities = {
      features: ['session_shell_command'],
      workspaces: [
        {
          id: 'ws-1',
          cwd: '/repo/app',
          primary: true,
        },
      ],
    };
    (mockWorkspace.client as unknown as Record<string, unknown>).promptLinks =
      () => ({
        list: vi
          .fn()
          .mockResolvedValue({ links: [], currentActor: { kind: 'local' } }),
        create: vi.fn(),
        get: vi.fn().mockResolvedValue({
          link: {
            id: linkId,
            text: linkedPrompt,
            workspaceId: 'ws-1',
            sessionId: 'session-1',
            createdAt: 1_700_000_000_000,
            maxUses: 1,
            createdBy: { kind: 'local' },
            status: 'active',
          },
        }),
        recordEvent: vi.fn().mockResolvedValue({ recorded: true }),
        revoke: vi.fn(),
        remove: vi.fn(),
      });
    testState.blocks = [
      {
        id: 'u0',
        kind: 'user',
        text: 'earlier question',
        promptId: 'daemon-u0',
      },
    ];
    mockSessionActions.getRewindSnapshots.mockResolvedValue({
      snapshots: [
        {
          promptId: 'p-0',
          daemonPromptId: 'daemon-u0',
          turnIndex: 0,
          timestamp: '2026-01-01T00:00:00.000Z',
          diffStats: { filesChanged: 0, insertions: 0, deletions: 0 },
        },
      ],
    });
    mockSessionActions.rewindSession.mockImplementation(async () => {
      testState.blocks = [];
    });
    mockSessionActions.sendPrompt.mockImplementation(async (_text, options) => {
      options?.onAdmissionStarted?.();
      options?.onAdmitted?.();
    });
  });

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    container?.remove();
    container = null;
  });

  function mountAppWithTrackedLink(
    options: { sessionId?: string | null } = {},
  ) {
    const linkSessionId =
      options.sessionId === null
        ? undefined
        : (options.sessionId ?? 'session-1');
    if (options.sessionId === null) {
      const client = mockWorkspace.client as unknown as Record<string, unknown>;
      const basePromptLinks = client.promptLinks as () => Record<
        string,
        unknown
      >;
      client.promptLinks = () => ({
        ...basePromptLinks(),
        get: vi.fn().mockResolvedValue({
          link: {
            id: linkId,
            text: linkedPrompt,
            workspaceId: 'ws-1',
            createdAt: 1_700_000_000_000,
            maxUses: 1,
            createdBy: { kind: 'local' },
            status: 'active',
          },
        }),
      });
    }
    const link: ParsedPromptLink = {
      kind: 'tracked',
      linkId,
      sessionId: linkSessionId,
      workspaceId: 'ws-1',
    };
    const dismiss = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <StandaloneContext.Provider value={true}>
          <PromptLinkContext.Provider value={{ link, dismiss }}>
            <App sidebar={{ enabled: true }} header={{}} language="en" />
          </PromptLinkContext.Provider>
        </StandaloneContext.Provider>,
      );
    });
  }

  async function confirmTrackedPromptDialog() {
    await flush();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const confirmBtn = Array.from(
      document.body.querySelectorAll('button'),
    ).find((b) => b.textContent === 'Use as draft');
    expect(confirmBtn, 'expected "Use as draft" button').toBeTruthy();
    await act(async () => {
      confirmBtn!.click();
      await Promise.resolve();
    });
  }

  it('does not consume armed composer attribution when editing and resending a historical message', async () => {
    mountAppWithTrackedLink();
    await confirmTrackedPromptDialog();

    // Edit and resend historical message u0 — must NOT carry or clear composer attribution.
    act(() => {
      testState.latestMessageListProps?.onEditUserMessage?.(
        0,
        'earlier question',
      );
    });
    let editAccepted = false;
    await act(async () => {
      editAccepted =
        (await testState.latestMessageListProps!.onSubmitUserMessageEdit!(
          0,
          'edited earlier question',
        )) === true;
    });
    expect(editAccepted).toBe(true);
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(1);
    const editSendOptions = mockSessionActions.sendPrompt.mock.calls[0][1];
    expect(editSendOptions?.promptLinkId).toBeUndefined();
    expect(editSendOptions?.promptLinkEdited).toBeUndefined();

    // Now submit the composer draft — attribution must still be intact and sent here.
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit(linkedPrompt);
      await Promise.resolve();
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);
    expect(mockSessionActions.sendPrompt.mock.calls[1][1]).toEqual(
      expect.objectContaining({
        promptLinkId: linkId,
        promptLinkEdited: false,
      }),
    );

    // Subsequent unrelated composer submit after admission must NOT reuse attribution.
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('follow-up unrelated prompt');
      await Promise.resolve();
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(3);
    expect(
      mockSessionActions.sendPrompt.mock.calls[2][1]?.promptLinkId,
    ).toBeUndefined();
  });

  it('preserves composer attribution across a failed-prompt retry and clears once admitted', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const firstAttempt = deferred<void>();
    mockSessionActions.sendPrompt
      .mockImplementationOnce((text) => {
        testState.blocks = [
          ...testState.blocks,
          {
            id: 'failed-u1',
            kind: 'user',
            text,
            clientReceivedAt: 1,
            createdAt: 1,
            updatedAt: 1,
          },
        ];
        return firstAttempt.promise;
      })
      .mockImplementationOnce(async (_text, options) => {
        options?.onAdmissionStarted?.();
        options?.onAdmitted?.();
      });

    mountAppWithTrackedLink();
    await confirmTrackedPromptDialog();

    act(() => {
      testState.latestChatEditorProps?.onSubmit(`${linkedPrompt} (edited)`);
    });
    await act(async () => {
      firstAttempt.reject(new Error('transient send failure'));
      await Promise.resolve();
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(1);
    expect(mockSessionActions.sendPrompt.mock.calls[0][1]).toEqual(
      expect.objectContaining({
        promptLinkId: linkId,
        promptLinkEdited: true,
      }),
    );

    const retryBtn = document.querySelector(
      '[data-testid="failed-prompt-retry"]',
    ) as HTMLButtonElement | null;
    expect(retryBtn, 'expected failed-prompt-retry button').toBeTruthy();

    // Typing a fresh unrelated composer prompt while the failed banner owns
    // retry attribution must not steal the prompt link id.
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('unrelated while failed');
      await Promise.resolve();
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);
    expect(
      mockSessionActions.sendPrompt.mock.calls[1][1]?.promptLinkId,
    ).toBeUndefined();

    // Retrying the failed prompt still carries the original attribution.
    await act(async () => {
      retryBtn!.click();
      await Promise.resolve();
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(3);
    expect(mockSessionActions.sendPrompt.mock.calls[2][1]).toEqual(
      expect.objectContaining({
        promptLinkId: linkId,
        promptLinkEdited: true,
      }),
    );

    // Once admitted on retry, attribution is cleared for subsequent submits.
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('after retry unrelated');
      await Promise.resolve();
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(4);
    expect(
      mockSessionActions.sendPrompt.mock.calls[3][1]?.promptLinkId,
    ).toBeUndefined();
  });

  it('clears armed composer attribution when a history recall replaces the draft', async () => {
    mountAppWithTrackedLink();
    await confirmTrackedPromptDialog();

    await act(async () => {
      testState.latestChatEditorProps?.onDraftReplaced?.();
      testState.latestChatEditorProps?.onSubmit('another history prompt');
      await Promise.resolve();
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(1);
    expect(
      mockSessionActions.sendPrompt.mock.calls[0][1]?.promptLinkId,
    ).toBeUndefined();
    expect(
      mockSessionActions.sendPrompt.mock.calls[0][1]?.promptLinkEdited,
    ).toBeUndefined();
  });

  it('does not reuse armed attribution after a command replaces the draft', async () => {
    mountAppWithTrackedLink();
    await confirmTrackedPromptDialog();

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('/theme');
      await Promise.resolve();
    });
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('unrelated after command');
      await Promise.resolve();
    });
    const lastCall = mockSessionActions.sendPrompt.mock.calls.at(-1);
    expect(lastCall?.[0]).toBe('unrelated after command');
    expect(lastCall?.[1]?.promptLinkId).toBeUndefined();
  });

  it('does not reuse armed attribution after a full-width shell command replaces the draft', async () => {
    mountAppWithTrackedLink();
    await confirmTrackedPromptDialog();

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('！pwd');
      await Promise.resolve();
    });
    expect(mockSessionActions.sendShellCommand).toHaveBeenCalledWith('pwd');
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit(
        'unrelated after full-width command',
      );
      await Promise.resolve();
    });
    const lastCall = mockSessionActions.sendPrompt.mock.calls.at(-1);
    expect(lastCall?.[0]).toBe('unrelated after full-width command');
    expect(lastCall?.[1]?.promptLinkId).toBeUndefined();
  });

  it('keeps attribution for the untouched draft when rerunning a historical shell card', async () => {
    mountAppWithTrackedLink();
    await confirmTrackedPromptDialog();
    const actions = (
      testState.latestMessageListProps as {
        userShellActions?: {
          onRerunCommand?: (command: string) => void;
        };
      } | null
    )?.userShellActions;

    await act(async () => {
      actions?.onRerunCommand?.('pwd');
      await Promise.resolve();
    });
    expect(mockSessionActions.sendShellCommand).toHaveBeenCalledWith('pwd');

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit(linkedPrompt);
      await Promise.resolve();
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(1);
    expect(mockSessionActions.sendPrompt.mock.calls[0][1]).toEqual(
      expect.objectContaining({
        promptLinkId: linkId,
        promptLinkEdited: false,
      }),
    );
  });

  it('keeps edited attribution for the draft after rerunning a historical shell card', async () => {
    mountAppWithTrackedLink();
    await confirmTrackedPromptDialog();
    const actions = (
      testState.latestMessageListProps as {
        userShellActions?: {
          onRerunCommand?: (command: string) => void;
        };
      } | null
    )?.userShellActions;

    await act(async () => {
      actions?.onRerunCommand?.('pwd');
      await Promise.resolve();
    });

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit(`${linkedPrompt} edited`);
      await Promise.resolve();
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(1);
    expect(mockSessionActions.sendPrompt.mock.calls[0][1]).toEqual(
      expect.objectContaining({
        promptLinkId: linkId,
        promptLinkEdited: true,
      }),
    );
  });

  it('clears attribution when editing a historical shell card replaces the draft', async () => {
    mountAppWithTrackedLink();
    await confirmTrackedPromptDialog();
    const actions = (
      testState.latestMessageListProps as {
        userShellActions?: {
          onEditCommand?: (command: string) => void;
        };
      } | null
    )?.userShellActions;

    await act(async () => {
      actions?.onEditCommand?.('pwd');
      await flush();
    });
    expect(testState.chatEditorShellMode).toBe(true);
    expect(testState.prompt).toBe('pwd');

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('pwd');
      await Promise.resolve();
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(1);
    expect(
      mockSessionActions.sendPrompt.mock.calls[0][1]?.promptLinkId,
    ).toBeUndefined();
    expect(
      mockSessionActions.sendPrompt.mock.calls[0][1]?.promptLinkEdited,
    ).toBeUndefined();
  });

  it('re-arms attribution when a queued prompt is restored to the editor', async () => {
    mountAppWithTrackedLink();
    await flush();
    expect(testState.onRestorePromptLink).toBeTypeOf('function');

    await act(async () => {
      testState.onRestorePromptLink?.({
        promptLink: { promptLinkId: linkId, promptLinkEdited: false },
        appliedText: linkedPrompt,
        fillToken: 'queued-restore-token',
        sessionId: 'session-1',
      });
      testState.prompt = linkedPrompt;
      testState.latestChatEditorProps?.onSubmit(linkedPrompt);
      await Promise.resolve();
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(1);
    expect(mockSessionActions.sendPrompt.mock.calls[0][1]).toEqual(
      expect.objectContaining({
        promptLinkId: linkId,
        promptLinkEdited: false,
      }),
    );
  });

  it('carries composer attribution onto a queued prompt and clears it after enqueue', async () => {
    rawEnqueuePrompt.mockClear();
    rawEnqueuePrompt.mockReturnValue(true);
    testState.streamingState = 'responding';
    mountAppWithTrackedLink();
    await confirmTrackedPromptDialog();

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit(linkedPrompt);
      await Promise.resolve();
    });
    expect(rawEnqueuePrompt).toHaveBeenCalledTimes(1);
    expect(rawEnqueuePrompt.mock.calls[0]?.[8]).toEqual({
      promptLinkId: linkId,
      promptLinkEdited: false,
    });
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('later unrelated prompt');
      await Promise.resolve();
    });
    expect(rawEnqueuePrompt).toHaveBeenCalledTimes(2);
    expect(rawEnqueuePrompt.mock.calls[1]?.[8]).toBeUndefined();
  });

  it('consumes attribution at submission so a later message during delayed admission is not attributed', async () => {
    const pending = deferred<void>();
    mockSessionActions.sendPrompt.mockImplementationOnce(
      (_text: string, options?: { onAdmissionStarted?: () => void }) => {
        options?.onAdmissionStarted?.();
        return pending.promise;
      },
    );
    mountAppWithTrackedLink();
    await confirmTrackedPromptDialog();

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit(linkedPrompt);
      await Promise.resolve();
    });
    await flush();
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(1);
    expect(mockSessionActions.sendPrompt.mock.calls[0][1]).toEqual(
      expect.objectContaining({
        promptLinkId: linkId,
        promptLinkEdited: false,
      }),
    );

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('unrelated while pending');
      await Promise.resolve();
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);
    expect(
      mockSessionActions.sendPrompt.mock.calls[1][1]?.promptLinkId,
    ).toBeUndefined();
    await act(async () => {
      pending.resolve();
      await Promise.resolve();
    });
  });

  it('releases attribution when undo restores the draft that preceded the linked fill', async () => {
    mountAppWithTrackedLink();
    testState.prompt = 'Original draft before apply';
    await confirmTrackedPromptDialog();
    const fillToken = testState.lastChatEditorSetTextOptions?.fillToken;
    expect(fillToken).toBeTruthy();

    await act(async () => {
      testState.prompt = 'Original draft before apply';
      testState.latestChatEditorProps?.onPromptLinkFillMarkers?.([
        { token: fillToken!, active: false },
      ]);
      testState.latestChatEditorProps?.onSubmit('Original draft before apply');
      await Promise.resolve();
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(1);
    expect(
      mockSessionActions.sendPrompt.mock.calls[0][1]?.promptLinkId,
    ).toBeUndefined();
  });

  it('keeps attribution when a transient local deletion reaches the old draft and is then undone', async () => {
    mountAppWithTrackedLink();
    await confirmTrackedPromptDialog();
    const deleted = 'Audit auth boundary';

    await act(async () => {
      testState.prompt = deleted;
      testState.latestChatEditorProps?.onInputTextChange?.(deleted);
      testState.prompt = linkedPrompt;
      testState.latestChatEditorProps?.onInputTextChange?.(linkedPrompt);
      testState.latestChatEditorProps?.onSubmit(linkedPrompt);
      await Promise.resolve();
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(1);
    expect(mockSessionActions.sendPrompt.mock.calls[0][1]).toEqual(
      expect.objectContaining({
        promptLinkId: linkId,
        promptLinkEdited: false,
      }),
    );
  });

  it('keeps attribution when undo reverses an edit inside the linked draft', async () => {
    mountAppWithTrackedLink();
    testState.prompt = 'Original draft before apply';
    await confirmTrackedPromptDialog();
    const editedLinked = `${linkedPrompt} edited`;

    await act(async () => {
      testState.prompt = editedLinked;
      testState.latestChatEditorProps?.onInputTextChange?.(editedLinked);
      testState.prompt = linkedPrompt;
      testState.latestChatEditorProps?.onInputTextChange?.(linkedPrompt);
      testState.latestChatEditorProps?.onSubmit(linkedPrompt);
      await Promise.resolve();
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(1);
    expect(mockSessionActions.sendPrompt.mock.calls[0][1]).toEqual(
      expect.objectContaining({
        promptLinkId: linkId,
        promptLinkEdited: false,
      }),
    );
  });

  it('sends prompt-link attribution on a new chat first message before early commit clears the editor', async () => {
    mockConnection.sessionId = undefined;
    mountAppWithTrackedLink({ sessionId: null });
    await confirmTrackedPromptDialog();
    const commit = vi.fn(() => {
      testState.prompt = '';
      testState.latestChatEditorProps?.onInputTextChange?.('');
    });

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit(
        linkedPrompt,
        undefined,
        undefined,
        commit,
      );
      await Promise.resolve();
    });
    await flush();
    expect(commit).toHaveBeenCalledTimes(1);
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(1);
    expect(mockSessionActions.sendPrompt.mock.calls[0][1]).toEqual(
      expect.objectContaining({
        promptLinkId: linkId,
        promptLinkEdited: false,
      }),
    );
  });

  it('restores attribution when session creation fails and the original draft is restored', async () => {
    mockConnection.sessionId = undefined;
    mockSessionActions.createSession.mockRejectedValueOnce(
      new Error('session creation failed'),
    );
    mountAppWithTrackedLink({ sessionId: null });
    await confirmTrackedPromptDialog();
    const commit = vi.fn(() => {
      testState.prompt = '';
      testState.latestChatEditorProps?.onInputTextChange?.('');
    });

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit(
        linkedPrompt,
        undefined,
        undefined,
        commit,
      );
      await Promise.resolve();
    });
    await flush();
    expect(testState.prompt).toBe(linkedPrompt);
    mockSessionActions.sendPrompt.mockClear();

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit(
        linkedPrompt,
        undefined,
        undefined,
        commit,
      );
      await Promise.resolve();
    });
    await flush();
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
      linkedPrompt,
      expect.objectContaining({
        promptLinkId: linkId,
        promptLinkEdited: false,
      }),
    );
  });
});
