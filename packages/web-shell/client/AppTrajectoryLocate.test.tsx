// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  messageListScrollToMessage,
  testState,
  renderApp,
  flush,
} from './test/app-fixture';
import { describe, expect, it } from 'vitest';
import { act } from 'react';
import type { TrajectoryRow } from './trajectory/types';
import { summaryRunId } from './components/summaryRunId';

const TOOL_ROW = {
  key: 'tool:call-1',
  kind: 'tool',
  depth: 0,
  turnIndex: 1,
  block: {
    id: 'call-1',
    kind: 'tool',
    toolCallId: 'call-1',
    toolName: 'read_file',
    title: 'ReadFile: note.txt',
    status: 'completed',
    sourceRecordIds: ['rec-1'],
  },
} as unknown as TrajectoryRow;

const THOUGHT_ROW = {
  key: 'message:think-1',
  kind: 'message',
  thought: true,
  depth: 0,
  turnIndex: 1,
  block: {
    id: 'think-1',
    kind: 'message',
    thought: true,
    sourceRecordIds: ['rec-t'],
  },
} as unknown as TrajectoryRow;

async function locate(
  messages: typeof testState.messages = [
    {
      id: 'tool-message',
      role: 'tool_group',
      sourceRecordIds: ['rec-1'],
      tools: [{ callId: 'call-1', toolName: 'read_file', status: 'completed' }],
    },
  ],
  row: TrajectoryRow = TOOL_ROW,
) {
  testState.messages = messages;
  window.localStorage.setItem(
    'qwen-code-web-shell-right-panel-state',
    JSON.stringify({
      '/tmp/project\0session-1': {
        open: true,
        activeTabId: 'trajectory:session-1',
        tabs: [
          {
            id: 'trajectory:session-1',
            kind: 'trajectory',
            title: 'Trajectory',
            sessionId: 'session-1',
          },
        ],
      },
    }),
  );
  renderApp({ rightPanel: { items: ['trajectory'] } });
  await flush();
  await flush();
  const navigation = testState.latestArtifactPanelProps?.trajectoryNavigation;
  expect(navigation).toBeDefined();
  messageListScrollToMessage.mockClear();
  let result: boolean | undefined;
  await act(async () => {
    result = await navigation!.locate(row);
  });
  return result;
}

describe('trajectory locate reports the transcript answer', () => {
  it('reports success when the transcript reaches the row', async () => {
    messageListScrollToMessage.mockReturnValue(true);
    expect(await locate()).toBe(true);
    expect(messageListScrollToMessage).toHaveBeenCalledWith(
      'tool-message',
      'call-1',
      undefined,
      ['rec-1'],
    );
  });

  it('reports failure when the transcript cannot reach the row', async () => {
    // The list renders a folded projection, so a unique match among messages
    // is not proof the row is reachable. Claiming success here would hide the
    // failure notice the reader needs.
    messageListScrollToMessage.mockReturnValue(false);
    expect(await locate()).toBe(false);
  });

  it('reaches a folded thought via its compact summary (production shape)', async () => {
    // Production assigns the message ref before MessageList folds, and the
    // raw thinking message carries records, so chatTarget returns the raw
    // id; only the summary carrying the thought is a display item.
    messageListScrollToMessage.mockImplementation(
      (id: string) => id === summaryRunId('think-1'),
    );
    expect(
      await locate(
        [
          {
            id: 'think-1',
            role: 'thinking',
            content: 'plan',
            sourceRecordIds: ['rec-t'],
          },
          {
            id: 'tool-message',
            role: 'tool_group',
            sourceRecordIds: ['rec-1'],
            tools: [
              { callId: 'call-1', toolName: 'read_file', status: 'completed' },
            ],
          },
        ],
        THOUGHT_ROW,
      ),
    ).toBe(true);
    expect(messageListScrollToMessage).toHaveBeenCalledWith(
      summaryRunId('think-1'),
      undefined,
      undefined,
      ['rec-t'],
    );
  });

  it('folds a thought beside a split standalone tool like the renderer does', async () => {
    // The renderer splits standalone tools before folding; a retry on the
    // unsplit list never folds a group carrying a completed ask_user_question
    // and would report "no unique match" for a row that is on screen.
    messageListScrollToMessage.mockImplementation(
      (id: string) => id === summaryRunId('think-1'),
    );
    expect(
      await locate(
        [
          {
            id: 'think-1',
            role: 'thinking',
            content: 'plan',
            sourceRecordIds: ['rec-t'],
          },
          {
            id: 'tg-1',
            role: 'tool_group',
            sourceRecordIds: ['rec-1'],
            tools: [
              { callId: 'call-1', toolName: 'read_file', status: 'completed' },
              {
                callId: 'ask-1',
                toolName: 'ask_user_question',
                status: 'completed',
              },
            ],
          },
        ],
        THOUGHT_ROW,
      ),
    ).toBe(true);
    expect(messageListScrollToMessage).toHaveBeenCalledWith(
      summaryRunId('think-1'),
      undefined,
      undefined,
      ['rec-t'],
    );
  });
});
