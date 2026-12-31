// @vitest-environment jsdom

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { expect, it } from 'vitest';
import {
  flush,
  mockConnection,
  mockSessionActions,
  mockStore,
  renderApp,
  testState,
} from '../test/app-fixture';

it.each([false, true])(
  'dispatches one notice per entry to Auto (attached: %s)',
  async (attached) => {
    if (!attached) mockConnection.sessionId = '';
    mockSessionActions.setApprovalMode.mockImplementation(
      async (mode: string) => ({ mode }),
    );
    renderApp();
    await flush();
    const select = async (mode: string, count: number) => {
      await act(async () =>
        testState.latestChatEditorProps!.onSelectMode!(mode),
      );
      await flush();
      const calls: [{ type: string; text?: string }[]][] =
        mockStore.dispatch.mock.calls;
      expect(
        calls
          .flatMap(([events]) => events)
          .filter(
            (event) =>
              event.type === 'status' &&
              event.text?.startsWith('Auto mode enabled.'),
          ),
      ).toHaveLength(count);
    };
    await select('auto', 1);
    await select('auto', 1);
    await select('default', 1);
    await select('auto', 2);
    expect(mockSessionActions.setApprovalMode).toHaveBeenCalledTimes(
      attached ? 4 : 0,
    );
  },
);
