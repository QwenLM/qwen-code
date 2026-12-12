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

async function locate() {
  testState.messages = [
    {
      id: 'tool-message',
      role: 'tool_group',
      sourceRecordIds: ['rec-1'],
      tools: [{ callId: 'call-1', toolName: 'read_file', status: 'completed' }],
    },
  ];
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
    result = await navigation!.locate(TOOL_ROW);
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
    );
  });

  it('reports failure when the transcript cannot reach the row', async () => {
    // The list renders a folded projection, so a unique match among messages
    // is not proof the row is reachable. Claiming success here would hide the
    // failure notice the reader needs.
    messageListScrollToMessage.mockReturnValue(false);
    expect(await locate()).toBe(false);
  });
});
