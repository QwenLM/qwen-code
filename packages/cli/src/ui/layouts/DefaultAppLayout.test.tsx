/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { render } from 'ink-testing-library';
import { Text, measureElement, type DOMElement } from 'ink';
import { createRef } from 'react';
import { DefaultAppLayout } from './DefaultAppLayout.js';
import { UIStateContext, type UIState } from '../contexts/UIStateContext.js';
import {
  UIActionsContext,
  type UIActions,
} from '../contexts/UIActionsContext.js';
import { useAgentViewState } from '../contexts/AgentViewContext.js';
import { StreamingState } from '../types.js';

const dialogManagerMockState = vi.hoisted(() => ({ lineCount: 1 }));
const btwMessagePropsSpy = vi.hoisted(() => vi.fn());
const dialogSizeSpy = vi.hoisted(() => vi.fn());
const agentComposerSpy = vi.hoisted(() => vi.fn());
const composerMockState = vi.hoisted(() => ({ lineCount: 1 }));

vi.mock('../components/MainContent.js', () => ({
  MainContent: () => <Text>MainContent</Text>,
}));

vi.mock('../components/UpdateNotification.js', () => ({
  UpdateNotification: ({ message }: { message: string }) => (
    <Text>{`UpdateNotification: ${message}`}</Text>
  ),
}));

vi.mock('../components/DialogManager.js', async () => {
  const { useDialogSize } = await import('../contexts/DialogSizeContext.js');
  return {
    DialogManager: () => {
      dialogSizeSpy(useDialogSize());
      return (
        <Text>
          {Array.from(
            { length: dialogManagerMockState.lineCount },
            (_, i) => `DialogManager ${i + 1}`,
          ).join('\n')}
        </Text>
      );
    },
  };
});

vi.mock('../components/Composer.js', () => ({
  Composer: () => (
    <Text>
      {Array.from(
        { length: composerMockState.lineCount },
        () => 'Composer',
      ).join('\n')}
    </Text>
  ),
}));

vi.mock('../components/ExitWarning.js', () => ({
  ExitWarning: () => <Text>ExitWarning</Text>,
}));

vi.mock('../components/messages/BtwMessage.js', () => ({
  BtwMessage: (props: unknown) => {
    btwMessagePropsSpy(props);
    return <Text>BtwMessage</Text>;
  },
}));

vi.mock('../components/StickyTodoList.js', () => ({
  StickyTodoList: () => <Text>StickyTodoList</Text>,
}));

vi.mock('../components/agent-view/AgentTabBar.js', () => ({
  AgentTabBar: () => <Text>AgentTabBar</Text>,
}));

vi.mock('../components/agent-view/AgentChatView.js', () => ({
  AgentChatView: () => <Text>AgentChatView</Text>,
}));

vi.mock('../components/agent-view/AgentComposer.js', () => ({
  AgentComposer: (props: { active: boolean; agentId: string }) => {
    agentComposerSpy(props);
    return props.active ? <Text>AgentComposer</Text> : null;
  },
}));

vi.mock('../hooks/useTerminalSize.js', () => ({
  useTerminalSize: () => ({ columns: 80 }),
}));

vi.mock('../contexts/AgentViewContext.js', () => ({
  useAgentViewState: vi.fn(),
}));

const mockedUseAgentViewState = useAgentViewState as Mock;

const mockUIActions = {
  refreshStatic: vi.fn(),
} as unknown as UIActions;

const baseUIState: Partial<UIState> = {
  confirmUpdateExtensionRequests: [],
  settingInputRequests: [],
  pluginChoiceRequests: [],
  dialogsVisible: false,
  isFeedbackDialogOpen: false,
  mainControlsRef: { current: null },
  mainAreaWidth: 80,
  terminalWidth: 80,
  terminalHeight: 24,
  staticExtraHeight: 0,
  constrainHeight: true,
  auth: {} as UIState['auth'],
  streamingState: StreamingState.Responding,
  useTerminalBuffer: false,
  historyManager: {
    addItem: vi.fn(),
    history: [],
    updateItem: vi.fn(),
    clearItems: vi.fn(),
    loadHistory: vi.fn(),
    truncateToItem: vi.fn(),
    compactOldItems: vi.fn(),
  },
  stickyTodos: [
    {
      id: 'todo-1',
      content: 'Pinned task',
      status: 'pending',
    },
  ],
  btwItem: null,
};

const renderLayout = (uiState: Partial<UIState>) =>
  render(
    <UIActionsContext.Provider value={mockUIActions}>
      <UIStateContext.Provider value={uiState as UIState}>
        <DefaultAppLayout />
      </UIStateContext.Provider>
    </UIActionsContext.Provider>,
  );

function frameHeight(frame: string): number {
  return frame.length === 0 ? 0 : frame.split('\n').length;
}

describe('DefaultAppLayout', () => {
  beforeEach(() => {
    dialogManagerMockState.lineCount = 1;
    composerMockState.lineCount = 1;
    dialogSizeSpy.mockClear();
    agentComposerSpy.mockClear();
    mockedUseAgentViewState.mockReturnValue({
      activeView: 'main',
      agents: new Map(),
    });
  });

  it('keeps the composer below the status line picker but not other dialogs', () => {
    mockedUseAgentViewState.mockReturnValue({
      activeView: 'main',
      agents: new Map(),
    });
    const { lastFrame } = renderLayout({
      ...baseUIState,
      dialogsVisible: true,
      isStatusLineDialogOpen: true,
    });
    const output = lastFrame() ?? '';
    expect(output).toContain('DialogManager');
    expect(output).toContain('Composer');
    expect(output.indexOf('DialogManager')).toBeLessThan(
      output.indexOf('Composer'),
    );
    expect(
      renderLayout({ ...baseUIState, dialogsVisible: true }).lastFrame(),
    ).not.toContain('Composer');
  });
  it.each([8, 10, 12])(
    'keeps the picker visible at %i rows',
    (terminalHeight) => {
      dialogManagerMockState.lineCount = 20;
      const { lastFrame, unmount } = renderLayout({
        ...baseUIState,
        constrainHeight: true,
        terminalHeight,
        staticExtraHeight: 3,
        dialogsVisible: true,
        isStatusLineDialogOpen: true,
      });
      expect(lastFrame()).toContain('DialogManager 1');
      expect(lastFrame()).not.toContain('DialogManager 2');
      expect(lastFrame()).toContain('Composer');
      unmount();
    },
  );
  it.each([
    { isStatusLineDialogOpen: true, useTerminalBuffer: false, lastRow: 12 },
    { isStatusLineDialogOpen: false, useTerminalBuffer: false, lastRow: 19 },
    { isStatusLineDialogOpen: true, useTerminalBuffer: true, lastRow: 12 },
  ] as const)(
    'reserves composer rows for the picker (picker=$isStatusLineDialogOpen, VP=$useTerminalBuffer)',
    ({ isStatusLineDialogOpen, useTerminalBuffer, lastRow }) => {
      dialogManagerMockState.lineCount = 20;
      const { lastFrame, unmount } = renderLayout({
        ...baseUIState,
        terminalHeight: 24,
        staticExtraHeight: 3,
        constrainHeight: true,
        dialogsVisible: true,
        isStatusLineDialogOpen,
        useTerminalBuffer,
      });
      const frame = lastFrame() ?? '';
      expect(frame).toContain(`DialogManager ${lastRow}`);
      expect(lastFrame()).not.toContain(`DialogManager ${lastRow + 1}`);
      if (isStatusLineDialogOpen) {
        expect(frame.indexOf(`DialogManager ${lastRow}`)).toBeLessThan(
          frame.indexOf('Composer'),
        );
      }
      unmount();
    },
  );
  it('PR17541 R1-4 replaces an inactive composer with a bounded inline dialog outside VP mode', () => {
    mockedUseAgentViewState.mockReturnValue({
      activeView: 'agent-1',
      agents: new Map([['agent-1', {}]]),
    });
    const { lastFrame } = renderLayout({
      ...baseUIState,
      useTerminalBuffer: false,
      dialogsVisible: true,
    });
    expect(lastFrame()).toContain('DialogManager');
    expect(lastFrame()).not.toContain('❯');
    expect(agentComposerSpy).toHaveBeenCalledWith(
      expect.objectContaining({ active: false, agentId: 'agent-1' }),
    );
    expect(frameHeight(lastFrame() ?? '')).toBeLessThanOrEqual(24);
  });

  it.each([40, 100])(
    'publishes the actual overlay width for main area %i',
    (mainAreaWidth) => {
      mockedUseAgentViewState.mockReturnValue({
        activeView: 'main',
        agents: new Map(),
      });
      renderLayout({
        ...baseUIState,
        dialogsVisible: true,
        useTerminalBuffer: true,
        staticExtraHeight: 3,
        mainAreaWidth,
      });
      expect(dialogSizeSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          columns: Math.min(mainAreaWidth, 76),
          rows: 19,
          isDialog: true,
        }),
      );
    },
  );

  it('keeps an uncapped long permissions dialog larger than thirty-two rows', () => {
    mockedUseAgentViewState.mockReturnValue({
      activeView: 'main',
      agents: new Map(),
    });
    dialogManagerMockState.lineCount = 50;
    const view = renderLayout({
      ...baseUIState,
      dialogsVisible: true,
      useTerminalBuffer: true,
      terminalHeight: 70,
      isPermissionsDialogOpen: true,
    });
    expect(view.lastFrame()).toContain('DialogManager 50');
  });

  it('remeasures controls before a dialog opens and preserves their larger space', () => {
    mockedUseAgentViewState.mockReturnValue({
      activeView: 'main',
      agents: new Map(),
    });
    composerMockState.lineCount = 9;
    const controls = createRef<DOMElement>();
    const uiState = {
      ...baseUIState,
      mainControlsRef: controls,
      useTerminalBuffer: true,
    };
    const view = renderLayout(uiState);
    const closedHeight = measureElement(controls.current!).height;
    expect(closedHeight).toBeGreaterThan(5);
    view.rerender(
      <UIActionsContext.Provider value={mockUIActions}>
        <UIStateContext.Provider
          value={{ ...uiState, dialogsVisible: true } as UIState}
        >
          <DefaultAppLayout />
        </UIStateContext.Provider>
      </UIActionsContext.Provider>,
    );
    expect(measureElement(controls.current!).height).toBeGreaterThanOrEqual(
      composerMockState.lineCount,
    );
  });

  it('renders sticky todo list before the composer in the main view', () => {
    mockedUseAgentViewState.mockReturnValue({
      activeView: 'main',
      agents: new Map(),
    });

    const { lastFrame } = renderLayout(baseUIState);
    const output = lastFrame() ?? '';

    expect(output).toContain('StickyTodoList');
    expect(output.indexOf('StickyTodoList')).toBeGreaterThan(
      output.indexOf('MainContent'),
    );
    expect(output.indexOf('StickyTodoList')).toBeLessThan(
      output.indexOf('Composer'),
    );
  });

  it('budgets the /btw answer viewport from the terminal height', () => {
    mockedUseAgentViewState.mockReturnValue({
      activeView: 'main',
      agents: new Map(),
    });
    btwMessagePropsSpy.mockClear();

    renderLayout({
      ...baseUIState,
      useTerminalBuffer: true,
      terminalHeight: 24,
      btwItem: {
        type: 'btw',
        btw: { question: 'side', answer: 'long answer', isPending: false },
      },
    });

    expect(btwMessagePropsSpy).toHaveBeenCalledWith(
      expect.objectContaining({ maxAnswerRows: 12 }),
    );
  });

  it('renders the whole /btw answer outside VP mode', () => {
    mockedUseAgentViewState.mockReturnValue({
      activeView: 'main',
      agents: new Map(),
    });
    btwMessagePropsSpy.mockClear();

    renderLayout({
      ...baseUIState,
      useTerminalBuffer: false,
      terminalHeight: 24,
      btwItem: {
        type: 'btw',
        btw: { question: 'side', answer: 'long answer', isPending: false },
      },
    });

    // A row budget would mount the panel's ScrollableList, which arms SGR
    // mouse tracking (bypassVpGate) on the non-VP main screen.
    expect(btwMessagePropsSpy).toHaveBeenCalledWith(
      expect.objectContaining({ maxAnswerRows: undefined }),
    );
  });

  it('renders an update that arrives after startup above the composer', () => {
    mockedUseAgentViewState.mockReturnValue({
      activeView: 'main',
      agents: new Map(),
    });

    const { lastFrame } = renderLayout({
      ...baseUIState,
      updateInfo: {
        message: 'Update successful!',
        update: {
          latest: '0.20.0',
          current: '0.19.12',
          type: 'latest',
          name: '@qwen-code/qwen-code',
        },
      },
    });
    const output = lastFrame() ?? '';

    expect(output).not.toContain('UpdateNotification: Update successful!');
    expect(output).toContain('MainContent');
    expect(output).toContain('Composer');
  });

  it('does not render sticky todo list when dialogs are visible', () => {
    mockedUseAgentViewState.mockReturnValue({
      activeView: 'main',
      agents: new Map(),
    });

    const { lastFrame } = renderLayout({
      ...baseUIState,
      dialogsVisible: true,
    });

    const output = lastFrame() ?? '';
    expect(output).not.toContain('StickyTodoList');
    expect(output).toContain('DialogManager 1');
  });

  it('keeps a tall dialog within the terminal frame when it appears', () => {
    mockedUseAgentViewState.mockReturnValue({
      activeView: 'main',
      agents: new Map(),
    });
    dialogManagerMockState.lineCount = 20;
    const terminalHeight = 8;

    const { lastFrame } = renderLayout({
      ...baseUIState,
      dialogsVisible: true,
      terminalHeight,
    });

    const output = lastFrame() ?? '';
    expect(frameHeight(output)).toBeLessThanOrEqual(terminalHeight);
    expect(output).toContain('DialogManager 1');
    expect(output).not.toContain('DialogManager 20');
  });

  it('anchors short main and agent conversations to the bottom in VP mode', () => {
    for (const activeView of ['main', 'agent-1']) {
      mockedUseAgentViewState.mockReturnValue({
        activeView,
        agents: activeView === 'main' ? new Map() : new Map([['agent-1', {}]]),
      });
      const { lastFrame } = renderLayout({
        ...baseUIState,
        stickyTodos: null,
        useTerminalBuffer: true,
        terminalHeight: 24,
      });
      const lines = (lastFrame() ?? '').split('\n');
      expect(lines).toHaveLength(24);
      expect(
        lines.findIndex((line) => line.includes('Composer')),
      ).toBeGreaterThanOrEqual(21);
    }
  });

  it('centers a floating dialog while keeping the transcript at the top', () => {
    mockedUseAgentViewState.mockReturnValue({
      activeView: 'main',
      agents: new Map(),
    });
    dialogManagerMockState.lineCount = 3;
    const { lastFrame } = renderLayout({
      ...baseUIState,
      dialogsVisible: true,
      useTerminalBuffer: true,
      terminalHeight: 24,
    });
    const lines = (lastFrame() ?? '').split('\n');
    expect(lines).toHaveLength(24);
    expect(lines[0]).toContain('MainContent');
    const top = lines.findIndex((line) => line.includes('DialogManager 1'));
    const bottom = lines.findIndex((line) => line.includes('DialogManager 3'));
    expect(bottom - top).toBe(2);
    // Centered within the canvas above the anchored bottom composer.
    const overlayHeight = lines.length - 5;
    expect(Math.abs(top - (overlayHeight - bottom - 1))).toBeLessThanOrEqual(1);
    expect(lines.slice(20).join('\n')).toContain('Composer');
  });

  it('does not render a backgrounded Composer beneath the startup FolderTrustDialog', () => {
    mockedUseAgentViewState.mockReturnValue({
      activeView: 'main',
      agents: new Map(),
    });
    dialogManagerMockState.lineCount = 3;
    const { lastFrame } = renderLayout({
      ...baseUIState,
      dialogsVisible: true,
      isFolderTrustDialogOpen: true,
      useTerminalBuffer: true,
      terminalHeight: 24,
    });
    const output = lastFrame() ?? '';
    expect(output).toContain('DialogManager 1');
    expect(output).not.toContain('Composer');
  });

  it('does not cap a tall dialog when height constraints are disabled', () => {
    mockedUseAgentViewState.mockReturnValue({
      activeView: 'main',
      agents: new Map(),
    });
    dialogManagerMockState.lineCount = 20;
    const terminalHeight = 8;

    const { lastFrame } = renderLayout({
      ...baseUIState,
      dialogsVisible: true,
      terminalHeight,
      constrainHeight: false,
    });

    const output = lastFrame() ?? '';
    expect(frameHeight(output)).toBeGreaterThan(terminalHeight);
    expect(output).toContain('DialogManager 20');
  });

  it('R3-6 releases the floating dialog budget when height constraints are disabled', () => {
    mockedUseAgentViewState.mockReturnValue({
      activeView: 'main',
      agents: new Map(),
    });
    dialogManagerMockState.lineCount = 20;
    const view = renderLayout({
      ...baseUIState,
      dialogsVisible: true,
      useTerminalBuffer: true,
      terminalHeight: 8,
      constrainHeight: false,
    });
    expect(view.lastFrame()).toContain('DialogManager 20');
    view.unmount();
  });

  it('caps floating settings and session windows on tall terminals', () => {
    mockedUseAgentViewState.mockReturnValue({
      activeView: 'main',
      agents: new Map(),
    });
    dialogManagerMockState.lineCount = 50;
    for (const dialog of [
      'isSettingsDialogOpen',
      'isResumeDialogOpen',
      'isDeleteDialogOpen',
    ]) {
      const { lastFrame } = renderLayout({
        ...baseUIState,
        useTerminalBuffer: true,
        dialogsVisible: true,
        terminalHeight: 70,
        [dialog]: true,
      });
      const output = lastFrame() ?? '';
      expect(output.split('\n')).toHaveLength(70);
      expect(output).toContain('DialogManager 32');
      expect(output).not.toContain('DialogManager 33');
    }
  });

  it.each<Partial<UIState['auth']>>([
    { isAuthDialogOpen: true },
    { authError: 'Authentication failed' },
  ])('does not clip authentication content for %j', (auth) => {
    mockedUseAgentViewState.mockReturnValue({
      activeView: 'main',
      agents: new Map(),
    });
    dialogManagerMockState.lineCount = 25;
    const { lastFrame } = renderLayout({
      ...baseUIState,
      dialogsVisible: true,
      terminalHeight: 24,
      staticExtraHeight: 3,
      auth: auth as UIState['auth'],
    });

    expect(lastFrame()).toContain('DialogManager 1');
    expect(lastFrame()).toContain('DialogManager 25');
  });

  it('does not render sticky todo list while waiting for confirmation', () => {
    mockedUseAgentViewState.mockReturnValue({
      activeView: 'main',
      agents: new Map(),
    });

    const { lastFrame } = renderLayout({
      ...baseUIState,
      streamingState: StreamingState.WaitingForConfirmation,
    });

    const output = lastFrame() ?? '';
    expect(output).not.toContain('StickyTodoList');
    expect(output).toContain('Composer');
  });

  it('does not render sticky todo list when agent is idle', () => {
    mockedUseAgentViewState.mockReturnValue({
      activeView: 'main',
      agents: new Map(),
    });

    const { lastFrame } = renderLayout({
      ...baseUIState,
      streamingState: StreamingState.Idle,
    });

    const output = lastFrame() ?? '';
    expect(output).not.toContain('StickyTodoList');
    expect(output).toContain('Composer');
  });

  it('does not render sticky todo list when feedback dialog is open', () => {
    mockedUseAgentViewState.mockReturnValue({
      activeView: 'main',
      agents: new Map(),
    });

    const { lastFrame } = renderLayout({
      ...baseUIState,
      isFeedbackDialogOpen: true,
    });

    const output = lastFrame() ?? '';
    expect(output).not.toContain('StickyTodoList');
    expect(output).toContain('Composer');
  });

  it('does not render sticky todo list in an agent tab view', () => {
    mockedUseAgentViewState.mockReturnValue({
      activeView: 'agent-1',
      agents: new Map([['agent-1', {}]]),
    });

    const { lastFrame } = renderLayout(baseUIState);

    const output = lastFrame() ?? '';
    expect(output).not.toContain('StickyTodoList');
    expect(output).toContain('AgentChatView');
    expect(output).toContain('AgentComposer');
  });

  it('renders update notifications in an agent tab view', () => {
    mockedUseAgentViewState.mockReturnValue({
      activeView: 'agent-1',
      agents: new Map([['agent-1', {}]]),
    });

    const { lastFrame } = renderLayout({
      ...baseUIState,
      updateInfo: {
        message: 'Update successful!',
        update: {
          latest: '0.20.0',
          current: '0.19.12',
          type: 'latest',
          name: '@qwen-code/qwen-code',
        },
      },
    });
    const output = lastFrame() ?? '';

    expect(output).not.toContain('UpdateNotification: Update successful!');
    expect(output).toContain('AgentChatView');
    expect(output).toContain('AgentComposer');
  });
});
