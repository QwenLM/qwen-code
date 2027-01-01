/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from 'ink-testing-library';
import { Text } from 'ink';
import { MainContent } from './MainContent.js';
import { UIStateContext, type UIState } from '../contexts/UIStateContext.js';
import {
  UIActionsContext,
  type UIActions,
} from '../contexts/UIActionsContext.js';
import { AppContext } from '../contexts/AppContext.js';
import { ThoughtExpandedProvider } from '../contexts/ThoughtExpandedContext.js';
import { ToolDetailsExpandedProvider } from '../contexts/ToolDetailsExpandedContext.js';
import { StreamingState } from '../types.js';

afterEach(cleanup);

const scrollableListPropsSpy = vi.hoisted(() => vi.fn());

vi.mock('./AppHeader.js', () => ({
  AppHeader: () => <Text>AppHeader</Text>,
}));

vi.mock('./DebugModeNotification.js', () => ({
  DebugModeNotification: () => null,
}));

vi.mock('./Notifications.js', () => ({
  Notifications: () => null,
}));

vi.mock('./ShowMoreLines.js', () => ({
  ShowMoreLines: () => null,
}));

vi.mock('./HistoryItemDisplay.js', () => ({
  HistoryItemDisplay: ({ item }: { item: { text?: string } }) => (
    <Text>{item.text ?? ''}</Text>
  ),
}));

vi.mock('./shared/ScrollableList.js', () => ({
  SCROLL_TO_ITEM_END: Number.MAX_SAFE_INTEGER,
  ScrollableList: (props: { data: unknown[]; containerHeight?: number }) => {
    scrollableListPropsSpy(props);
    return <Text>{`count=${props.data.length}`}</Text>;
  },
}));

vi.mock('../selection/use-text-selection.js', () => ({
  TextSelectionController: () => null,
}));

vi.mock('../context-menu/ContentMouseController.js', () => ({
  ContentMouseController: () => null,
}));

vi.mock('../context-menu/ContextMenuContext.js', () => ({
  useContextMenu: () => ({ menu: null }),
}));

function makeUIState(overrides: Partial<UIState> = {}): UIState {
  return {
    history: [{ id: 1, type: 'gemini', text: 'first' }],
    pendingHistoryItems: [],
    terminalWidth: 120,
    terminalHeight: 38,
    mainAreaWidth: 100,
    staticAreaMaxItemHeight: 30,
    availableTerminalHeight: 32,
    historyRemountKey: 0,
    useTerminalBuffer: true,
    constrainHeight: true,
    dialogsVisible: false,
    streamingState: StreamingState.Responding,
    slashCommands: [],
    currentModel: 'qwen',
    btwItem: null,
    historyManager: {
      sessionId: 'session-1',
      history: [],
      addItem: vi.fn(),
      updateItem: vi.fn(),
      clearItems: vi.fn(),
      loadHistory: vi.fn(),
      truncateToItem: vi.fn(),
      compactOldItems: vi.fn(),
    },
    ...overrides,
  } as unknown as UIState;
}

const mockUIActions = {} as UIActions;

function renderMain(uiState: UIState, freezeViewport: boolean) {
  return (
    <AppContext.Provider value={{ version: '1.0.0', startupWarnings: [] }}>
      <UIActionsContext.Provider value={mockUIActions}>
        <UIStateContext.Provider value={uiState}>
          <ThoughtExpandedProvider
            value={{
              allExpanded: false,
              expandedHeadIds: new Set(),
              toggle: vi.fn(),
            }}
          >
            <ToolDetailsExpandedProvider
              value={{
                expandedBatchIds: new Set(),
                toggleBatch: vi.fn(),
              }}
            >
              <MainContent freezeViewport={freezeViewport} />
            </ToolDetailsExpandedProvider>
          </ThoughtExpandedProvider>
        </UIStateContext.Provider>
      </UIActionsContext.Provider>
    </AppContext.Provider>
  );
}

describe('MainContent freezeViewport', () => {
  it('freezes virtual transcript data and height while a floating modal is open and resumes on close', () => {
    scrollableListPropsSpy.mockClear();
    const initial = makeUIState();
    const { rerender } = render(renderMain(initial, false));

    const beforeFreeze = scrollableListPropsSpy.mock.calls.at(-1)![0] as {
      data: unknown[];
      containerHeight: number;
    };
    expect(beforeFreeze.data).toHaveLength(2);
    expect(beforeFreeze.containerHeight).toBe(32);

    // Freeze when floating modal opens while streaming updates arrive behind it
    rerender(
      renderMain(
        makeUIState({
          dialogsVisible: true,
          history: [
            { id: 1, type: 'gemini', text: 'first' },
            { id: 2, type: 'gemini', text: 'streamed while modal open' },
          ],
          pendingHistoryItems: [{ type: 'gemini', text: 'live chunk' }],
          availableTerminalHeight: 30,
        }),
        true,
      ),
    );

    const whileFrozen = scrollableListPropsSpy.mock.calls.at(-1)![0] as {
      data: unknown[];
      containerHeight: number;
    };
    expect(whileFrozen.data).toBe(beforeFreeze.data);
    expect(whileFrozen.containerHeight).toBe(32);

    // Terminal resize while frozen still updates the snapshot so layout fits
    rerender(
      renderMain(
        makeUIState({
          dialogsVisible: true,
          terminalWidth: 100,
          terminalHeight: 30,
          availableTerminalHeight: 24,
          history: [
            { id: 1, type: 'gemini', text: 'first' },
            { id: 2, type: 'gemini', text: 'streamed while modal open' },
          ],
        }),
        true,
      ),
    );
    const afterResize = scrollableListPropsSpy.mock.calls.at(-1)![0] as {
      data: unknown[];
      containerHeight: number;
    };
    expect(afterResize.containerHeight).toBe(24);
    expect(afterResize.data).toHaveLength(3);

    // Closing the modal resumes live updates immediately
    rerender(
      renderMain(
        makeUIState({
          dialogsVisible: false,
          terminalWidth: 100,
          terminalHeight: 30,
          availableTerminalHeight: 24,
          history: [
            { id: 1, type: 'gemini', text: 'first' },
            { id: 2, type: 'gemini', text: 'streamed while modal open' },
            { id: 3, type: 'gemini', text: 'final line' },
          ],
        }),
        false,
      ),
    );
    const afterUnfreeze = scrollableListPropsSpy.mock.calls.at(-1)![0] as {
      data: unknown[];
      containerHeight: number;
    };
    expect(afterUnfreeze.data).toHaveLength(4);
  });
});
