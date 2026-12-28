// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { describe, expect, it } from 'vitest';
import type {
  DaemonSessionSummary,
  DaemonToolTranscriptBlock,
} from '@qwen-code/sdk/daemon';
import {
  flush,
  mockConnection,
  mockWorkspace,
  renderApp,
  testState,
} from './test/app-fixture';

const DETAILS_STORAGE_KEY = 'qwen-code-web-shell-details-children';

function makeAsyncQuestionBlock(
  toolCallId: string,
  question: string,
): DaemonToolTranscriptBlock {
  return {
    id: `block-${toolCallId}`,
    kind: 'tool',
    toolName: 'ask_user_question_async',
    toolCallId,
    status: 'completed',
    title: 'Ask user question',
    preview: { kind: 'generic' },
    rawInput: {
      questions: [
        {
          header: 'Scope',
          question,
          options: [
            { label: 'Option A', description: 'First choice' },
            { label: 'Option B', description: 'Second choice' },
          ],
        },
      ],
    },
    clientReceivedAt: 1,
    createdAt: 1,
    updatedAt: 1,
  };
}

describe('App async AskUser details side task', () => {
  it('omits onAskDetails when side tasks are unavailable and opens a details tab when available', async () => {
    mockConnection.capabilities.features = [];
    testState.blocks = [
      makeAsyncQuestionBlock('async-q1', 'Which backend should we use?'),
    ];

    const { rerender } = renderApp();
    await flush();
    expect(testState.latestAskUserQuestionOnAskDetails).toBeNull();

    mockConnection.capabilities.features = ['session_side_task'];
    mockWorkspace.client.createSideTaskSession.mockResolvedValueOnce({
      sessionId: 'async-details-child-1',
      clientId: 'side-client-1',
      workspaceCwd: '/tmp/project',
      displayName: 'Side task',
    });

    await act(async () => {
      rerender();
    });
    await flush();

    expect(testState.latestAskUserQuestionOnAskDetails).toBeTypeOf('function');

    await act(async () => {
      await testState.latestAskUserQuestionOnAskDetails!();
    });
    await flush();

    const tabs = testState.latestArtifactPanelProps?.tabs ?? [];
    expect(tabs).toContainEqual(
      expect.objectContaining({
        id: 'side-task:details:async-q1',
        kind: 'side_task',
        sessionId: 'async-details-child-1',
        initialPrompt: expect.stringContaining('Which backend should we use?'),
      }),
    );
    expect(testState.latestArtifactPanelProps?.activeTabId).toBe(
      'side-task:details:async-q1',
    );
    expect(
      JSON.parse(window.localStorage.getItem(DETAILS_STORAGE_KEY) ?? '{}'),
    ).toEqual({
      v: 1,
      'session-1': {
        'async-q1': 'async-details-child-1',
      },
    });
  });

  it('preserves sibling pending async question bindings, prunes resolved ones, and reopens existing children', async () => {
    mockConnection.capabilities.features = ['session_side_task'];
    window.localStorage.setItem(
      DETAILS_STORAGE_KEY,
      JSON.stringify({
        v: 1,
        'session-1': {
          'resolved-old': 'old-child',
          'async-q1': 'child-q1',
        },
      }),
    );
    const activeChildren: DaemonSessionSummary[] = [
      {
        sessionId: 'child-q1',
        workspaceCwd: '/tmp/project',
      } as DaemonSessionSummary,
    ];
    mockWorkspace.client.listWorkspaceSessions.mockImplementation(
      async (_cwd, options) =>
        options?.archiveState === 'active' ? activeChildren : [],
    );
    mockWorkspace.client.createSideTaskSession.mockResolvedValueOnce({
      sessionId: 'child-q2',
      clientId: 'side-client-2',
      workspaceCwd: '/tmp/project',
      displayName: 'Side task',
    });

    testState.blocks = [
      makeAsyncQuestionBlock('async-q1', 'First async question?'),
      makeAsyncQuestionBlock('async-q2', 'Second async question?'),
    ];

    const { rerender } = renderApp();
    await flush();

    // The latest rendered AskUserQuestion in the tail corresponds to async-q2.
    await act(async () => {
      await testState.latestAskUserQuestionOnAskDetails!();
    });
    await flush();

    expect(
      JSON.parse(window.localStorage.getItem(DETAILS_STORAGE_KEY) ?? '{}'),
    ).toEqual({
      v: 1,
      'session-1': {
        'async-q1': 'child-q1',
        'async-q2': 'child-q2',
      },
    });
    expect(mockWorkspace.client.createSideTaskSession).toHaveBeenCalledTimes(1);

    // Answer async-q2 so only async-q1 remains in the tail, then trigger
    // Ask for details on async-q1: it must reopen child-q1 without creating a
    // second side task.
    testState.blocks = [
      ...testState.blocks,
      {
        id: 'reply-q2',
        kind: 'status',
        source: 'mid_turn_message_injected',
        text: '<ask_user_reply>{"toolUseId":"async-q2","answers":[{"questionIndex":0,"answer":"Option A"}]}</ask_user_reply>',
        clientReceivedAt: 2,
        createdAt: 2,
        updatedAt: 2,
      },
    ];
    await act(async () => {
      rerender();
    });
    await flush();
    await act(async () => {
      await testState.latestAskUserQuestionOnAskDetails!();
    });
    await flush();

    expect(mockWorkspace.client.createSideTaskSession).toHaveBeenCalledTimes(1);
    expect(testState.latestArtifactPanelProps?.tabs).toContainEqual(
      expect.objectContaining({
        id: 'side-task:details:async-q1',
        kind: 'side_task',
        sessionId: 'child-q1',
      }),
    );
  });

  it('does not open a details tab if the async question is answered while the active-child check is in flight', async () => {
    mockConnection.capabilities.features = ['session_side_task'];
    window.localStorage.setItem(
      DETAILS_STORAGE_KEY,
      JSON.stringify({
        v: 1,
        'session-1': {
          'async-q1': 'child-q1',
        },
      }),
    );
    let resolveCatalog!: (sessions: DaemonSessionSummary[]) => void;
    mockWorkspace.client.listWorkspaceSessions.mockImplementation(
      async (_cwd, options) => {
        if (options?.archiveState !== 'active') return [];
        return new Promise<DaemonSessionSummary[]>((resolve) => {
          resolveCatalog = resolve;
        });
      },
    );

    testState.blocks = [
      makeAsyncQuestionBlock('async-q1', 'Still pending when clicked?'),
    ];
    const { rerender } = renderApp();
    await flush();

    const pendingClick = testState.latestAskUserQuestionOnAskDetails!();
    await flush();

    // Mark async-q1 answered before the catalog lookup resolves.
    testState.blocks = [
      ...testState.blocks,
      {
        id: 'reply-q1',
        kind: 'status',
        source: 'mid_turn_message_injected',
        text: '<ask_user_reply>{"toolUseId":"async-q1","answers":[{"questionIndex":0,"answer":"Option A"}]}</ask_user_reply>',
        clientReceivedAt: 2,
        createdAt: 2,
        updatedAt: 2,
      },
    ];
    await act(async () => {
      rerender();
    });

    await act(async () => {
      resolveCatalog([
        {
          sessionId: 'child-q1',
          workspaceCwd: '/tmp/project',
        } as DaemonSessionSummary,
      ]);
      await pendingClick;
    });
    await flush();

    expect(testState.latestArtifactPanelProps?.tabs ?? []).toEqual([]);
    expect(mockWorkspace.client.createSideTaskSession).not.toHaveBeenCalled();
  });

  it('does not open a details tab if the async question answer is queued while the active-child check is in flight', async () => {
    mockConnection.capabilities.features = ['session_side_task'];
    window.localStorage.setItem(
      DETAILS_STORAGE_KEY,
      JSON.stringify({
        v: 1,
        'session-1': {
          'async-q1': 'child-q1',
        },
      }),
    );
    let resolveCatalog!: (sessions: DaemonSessionSummary[]) => void;
    mockWorkspace.client.listWorkspaceSessions.mockImplementation(
      async (_cwd, options) => {
        if (options?.archiveState !== 'active') return [];
        return new Promise<DaemonSessionSummary[]>((resolve) => {
          resolveCatalog = resolve;
        });
      },
    );

    testState.blocks = [
      makeAsyncQuestionBlock('async-q1', 'Still pending before queued reply?'),
    ];
    const { rerender } = renderApp();
    await flush();

    const pendingClick = testState.latestAskUserQuestionOnAskDetails!();
    await flush();

    // Queue an answer before the catalog lookup resolves.
    testState.queuedPrompts = [
      {
        id: 1,
        text: '<ask_user_reply>{"toolUseId":"async-q1","answers":[{"questionIndex":0,"answer":"Option A"}]}</ask_user_reply>',
      },
    ];
    await act(async () => {
      rerender();
    });
    await flush();

    await act(async () => {
      resolveCatalog([
        {
          sessionId: 'child-q1',
          workspaceCwd: '/tmp/project',
        } as DaemonSessionSummary,
      ]);
      await pendingClick;
    });
    await flush();

    expect(testState.latestArtifactPanelProps?.tabs ?? []).toEqual([]);
    expect(mockWorkspace.client.createSideTaskSession).not.toHaveBeenCalled();
  });

  it('isolates details side-task creation when two sessions reuse the same async toolCallId', async () => {
    mockConnection.capabilities.features = ['session_side_task'];
    let resolveSessionA!: (value: {
      sessionId: string;
      clientId: string;
      workspaceCwd: string;
      displayName: string;
    }) => void;
    let resolveSessionB!: (value: {
      sessionId: string;
      clientId: string;
      workspaceCwd: string;
      displayName: string;
    }) => void;
    mockWorkspace.client.createSideTaskSession.mockImplementation(
      (parentSessionId: string) =>
        new Promise((resolve) => {
          if (parentSessionId === 'session-1') {
            resolveSessionA = resolve;
          } else {
            resolveSessionB = resolve;
          }
        }),
    );

    // Session A opens a details draft for deterministic toolCallId call_qwen_1.
    testState.blocks = [
      makeAsyncQuestionBlock('call_qwen_1', 'Question in session A?'),
    ];
    const { rerender } = renderApp();
    await flush();
    await act(async () => {
      await testState.latestAskUserQuestionOnAskDetails!();
    });
    await flush();

    // Switch to Session B, which also has an async question with call_qwen_1.
    mockConnection.sessionId = 'session-2';
    testState.blocks = [
      makeAsyncQuestionBlock('call_qwen_1', 'Question in session B?'),
    ];
    await act(async () => {
      rerender();
    });
    await flush();
    await act(async () => {
      await testState.latestAskUserQuestionOnAskDetails!();
    });
    await flush();

    expect(mockWorkspace.client.createSideTaskSession).toHaveBeenCalledTimes(2);
    expect(mockWorkspace.client.createSideTaskSession).toHaveBeenNthCalledWith(
      1,
      'session-1',
      { name: 'Side task' },
      'client-1',
    );
    expect(mockWorkspace.client.createSideTaskSession).toHaveBeenNthCalledWith(
      2,
      'session-2',
      { name: 'Side task' },
      'client-1',
    );

    // Session A's creation resolves while Session B is active: it must record
    // under session-1 and leave session-2's live tab untouched.
    await act(async () => {
      resolveSessionA({
        sessionId: 'child-for-session-1',
        clientId: 'side-client-a',
        workspaceCwd: '/tmp/project',
        displayName: 'Side task',
      });
    });
    await flush();

    const liveTabAfterA = (testState.latestArtifactPanelProps?.tabs ?? []).find(
      (tab) => tab.id === 'side-task:details:call_qwen_1',
    );
    expect(liveTabAfterA?.sessionId).toBeUndefined();
    expect(
      JSON.parse(window.localStorage.getItem(DETAILS_STORAGE_KEY) ?? '{}'),
    ).toEqual({
      v: 1,
      'session-1': {
        call_qwen_1: 'child-for-session-1',
      },
    });

    // Now Session B's creation resolves and attaches to Session B's live tab.
    await act(async () => {
      resolveSessionB({
        sessionId: 'child-for-session-2',
        clientId: 'side-client-b',
        workspaceCwd: '/tmp/project',
        displayName: 'Side task',
      });
    });
    await flush();

    expect(testState.latestArtifactPanelProps?.tabs).toContainEqual(
      expect.objectContaining({
        id: 'side-task:details:call_qwen_1',
        parentSessionId: 'session-2',
        sessionId: 'child-for-session-2',
      }),
    );
    expect(
      JSON.parse(window.localStorage.getItem(DETAILS_STORAGE_KEY) ?? '{}'),
    ).toEqual({
      v: 1,
      'session-1': {
        call_qwen_1: 'child-for-session-1',
      },
      'session-2': {
        call_qwen_1: 'child-for-session-2',
      },
    });
  });
});
