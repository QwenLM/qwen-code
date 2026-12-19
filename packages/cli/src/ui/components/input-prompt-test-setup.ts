/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import type { InputPromptProps } from './InputPrompt.js';
import { wrapClipboardPaste, CLIPBOARD_PASTE_FRAMING } from './InputPrompt.js';
import { type TextBuffer } from './shared/text-buffer.js';
import type { Config } from '@qwen-code/qwen-code-core';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import * as path from 'node:path';
import type { CommandContext, SlashCommand } from '../commands/types.js';
import { CommandKind } from '../commands/types.js';
import { beforeEach, vi } from 'vitest';
import type { UseShellHistoryReturn } from '../hooks/useShellHistory.js';
import { useShellHistory } from '../hooks/useShellHistory.js';
import type { UseCommandCompletionReturn } from '../hooks/useCommandCompletion.js';
import {
  useCommandCompletion,
  CompletionMode,
} from '../hooks/useCommandCompletion.js';
import type { UseInputHistoryReturn } from '../hooks/useInputHistory.js';
import { useInputHistory } from '../hooks/useInputHistory.js';
import type { UseReverseSearchCompletionReturn } from '../hooks/useReverseSearchCompletion.js';
import { useReverseSearchCompletion } from '../hooks/useReverseSearchCompletion.js';
import { useVoiceInput } from '../hooks/use-voice-input.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import { useUIState } from '../contexts/UIStateContext.js';
import { useUIActions } from '../contexts/UIActionsContext.js';
import {
  useAgentViewActions,
  useAgentViewState,
} from '../contexts/AgentViewContext.js';
import {
  useBackgroundTaskViewActions,
  useBackgroundTaskViewState,
} from '../contexts/BackgroundTaskViewContext.js';
import {
  clearPromptStash,
  savePromptStash,
} from '../../services/prompt-stash.js';
const mockViewActions = vi.hoisted(() => ({
  setAgentTabBarFocused: vi.fn(),
  setBgPillFocused: vi.fn(),
  setLivePanelFocused: vi.fn(),
  setLivePanelSelectedIndex: vi.fn(),
  setBgSelectedIndex: vi.fn(),
  enterBgDetailFromPanel: vi.fn(),
}));

vi.mock('../hooks/useShellHistory.js');
vi.mock('../hooks/useCommandCompletion.js');
vi.mock('../hooks/useInputHistory.js');
vi.mock('../hooks/useReverseSearchCompletion.js');
vi.mock('../hooks/use-voice-input.js');
vi.mock('../voice/voice-recorder.js', () => ({
  createVoiceRecorder: vi.fn(),
}));
vi.mock('../utils/clipboardUtils.js');
vi.mock('../../services/prompt-stash.js');

// Delegates to the real module except where a test installs an override; the
// promotion epoch test defers copyFile so the promotion outlives a submit.
const fsPromisesOverride = vi.hoisted(() => ({
  stat: undefined as
    | ((path: string) => Promise<{ isFile: () => boolean }>)
    | undefined,
  copyFile: undefined as
    | ((src: string, dest: string) => Promise<void>)
    | undefined,
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    stat: (path: string) =>
      fsPromisesOverride.stat
        ? fsPromisesOverride.stat(path)
        : actual.stat(path),
    copyFile: (src: string, dest: string) =>
      fsPromisesOverride.copyFile
        ? fsPromisesOverride.copyFile(src, dest)
        : actual.copyFile(src, dest),
  };
});
vi.mock('../contexts/UIStateContext.js', () => ({
  useUIState: vi.fn(() => ({ isFeedbackDialogOpen: false, messageQueue: [] })),
}));
vi.mock('../contexts/UIActionsContext.js', () => ({
  useUIActions: vi.fn(() => ({
    handleRetryLastPrompt: vi.fn(),
    temporaryCloseFeedbackDialog: vi.fn(),
    submitFeedback: vi.fn(),
    popAllQueuedMessages: vi.fn(() => null),
    invalidateSubmittedPromptProvenance: vi.fn(),
  })),
}));
vi.mock('../contexts/AgentViewContext.js', () => ({
  useAgentViewState: vi.fn(() => ({
    activeView: 'main',
    agents: new Map(),
    agentShellFocused: false,
    agentInputBufferText: '',
    agentTabBarFocused: false,
    agentApprovalModes: new Map(),
  })),
  useAgentViewActions: vi.fn(() => ({
    setAgentTabBarFocused: mockViewActions.setAgentTabBarFocused,
  })),
}));
vi.mock('../contexts/BackgroundTaskViewContext.js', () => ({
  useBackgroundTaskViewState: vi.fn(() => ({
    entries: [],
    selectedIndex: 0,
    dialogMode: 'closed',
    dialogOpen: false,
    pillFocused: false,
  })),
  useBackgroundTaskViewActions: vi.fn(() => ({
    setPillFocused: mockViewActions.setBgPillFocused,
    setLivePanelFocused: mockViewActions.setLivePanelFocused,
    setLivePanelSelectedIndex: mockViewActions.setLivePanelSelectedIndex,
  })),
}));

const mockSlashCommands: SlashCommand[] = [
  {
    name: 'quit',
    kind: CommandKind.BUILT_IN,
    description: 'Quit',
    action: vi.fn(),
  },
  {
    name: 'clear',
    kind: CommandKind.BUILT_IN,
    description: 'Clear screen',
    action: vi.fn(),
  },
  {
    name: 'memory',
    kind: CommandKind.BUILT_IN,
    description: 'Manage memory',
    // InputPrompt's live-slash submit gate requires action !== undefined.
    action: vi.fn(),
    subCommands: [
      {
        name: 'show',
        kind: CommandKind.BUILT_IN,
        description: 'Show memory',
        action: vi.fn(),
      },
      {
        name: 'add',
        kind: CommandKind.BUILT_IN,
        description: 'Add to memory',
        action: vi.fn(),
      },
      {
        name: 'refresh',
        kind: CommandKind.BUILT_IN,
        description: 'Refresh memory',
        action: vi.fn(),
      },
    ],
  },
  {
    name: 'export',
    kind: CommandKind.BUILT_IN,
    description: 'Export session',
    action: vi.fn(),
    subCommands: [
      {
        name: 'html',
        kind: CommandKind.BUILT_IN,
        description: 'Export HTML',
        action: vi.fn(),
      },
      {
        name: 'md',
        kind: CommandKind.BUILT_IN,
        description: 'Export Markdown',
        action: vi.fn(),
      },
      {
        name: 'json',
        kind: CommandKind.BUILT_IN,
        description: 'Export JSON',
        action: vi.fn(),
      },
      {
        name: 'jsonl',
        kind: CommandKind.BUILT_IN,
        description: 'Export JSONL',
        action: vi.fn(),
      },
    ],
  },
];

/**
 * A collapsed paste reaches the model inside the clipboard description. Spelled
 * as a name so each assertion says what it expects rather than repeating the
 * wording; the wording itself is pinned by its own case below.
 */
const markedPaste = (text: string): string =>
  `${wrapClipboardPaste(text)}\n${CLIPBOARD_PASTE_FRAMING}`;

let props: InputPromptProps;
let mockShellHistory: UseShellHistoryReturn;
let mockCommandCompletion: UseCommandCompletionReturn;
let mockInputHistory: UseInputHistoryReturn;
let mockReverseSearchCompletion: UseReverseSearchCompletionReturn;
let mockBuffer: TextBuffer;
let mockCommandContext: CommandContext;

const mockedUseShellHistory = vi.mocked(useShellHistory);
const mockedUseCommandCompletion = vi.mocked(useCommandCompletion);
const mockedUseInputHistory = vi.mocked(useInputHistory);
const mockedUseUIState = vi.mocked(useUIState);
const mockedUseUIActions = vi.mocked(useUIActions);
const mockedUseAgentViewState = vi.mocked(useAgentViewState);
const mockedUseAgentViewActions = vi.mocked(useAgentViewActions);
const mockedUseBackgroundTaskViewState = vi.mocked(useBackgroundTaskViewState);
const mockedUseBackgroundTaskViewActions = vi.mocked(
  useBackgroundTaskViewActions,
);
const mockedUseReverseSearchCompletion = vi.mocked(useReverseSearchCompletion);
const mockedUseVoiceInput = vi.mocked(useVoiceInput);
const mockedSavePromptStash = vi.mocked(savePromptStash);
const mockedClearPromptStash = vi.mocked(clearPromptStash);

beforeEach(() => {
  vi.resetAllMocks();
  mockedSavePromptStash.mockReturnValue(true);
  mockedClearPromptStash.mockReturnValue(true);
  mockViewActions.setAgentTabBarFocused.mockReset();
  mockViewActions.setBgPillFocused.mockReset();
  mockViewActions.setLivePanelFocused.mockReset();
  mockViewActions.setLivePanelSelectedIndex.mockReset();
  mockViewActions.setBgSelectedIndex.mockReset();
  mockViewActions.enterBgDetailFromPanel.mockReset();

  mockedUseUIState.mockReturnValue({
    isFeedbackDialogOpen: false,
    messageQueue: [],
    pendingLlmHistoryItems: [],
  } as unknown as ReturnType<typeof useUIState>);
  mockedUseUIActions.mockReturnValue({
    handleRetryLastPrompt: vi.fn(),
    temporaryCloseFeedbackDialog: vi.fn(),
    submitFeedback: vi.fn(),
    popAllQueuedMessages: vi.fn(() => null),
    invalidateSubmittedPromptProvenance: vi.fn(),
  } as unknown as ReturnType<typeof useUIActions>);
  mockedUseAgentViewState.mockReturnValue({
    activeView: 'main',
    agents: new Map(),
    agentShellFocused: false,
    agentInputBufferText: '',
    agentTabBarFocused: false,
    agentApprovalModes: new Map(),
    agentMessageQueues: new Map(),
  });
  mockedUseAgentViewActions.mockReturnValue({
    setAgentTabBarFocused: mockViewActions.setAgentTabBarFocused,
  } as unknown as ReturnType<typeof useAgentViewActions>);
  mockedUseBackgroundTaskViewState.mockReturnValue({
    entries: [],
    selectedIndex: 0,
    dialogMode: 'closed',
    dialogOpen: false,
    autoOpened: false,
    pillFocused: false,
    livePanelFocused: false,
    livePanelSelectedIndex: 0,
  });
  mockedUseBackgroundTaskViewActions.mockReturnValue({
    setPillFocused: mockViewActions.setBgPillFocused,
    setLivePanelFocused: mockViewActions.setLivePanelFocused,
    setLivePanelSelectedIndex: mockViewActions.setLivePanelSelectedIndex,
    setSelectedIndex: mockViewActions.setBgSelectedIndex,
    enterDetailFromPanel: mockViewActions.enterBgDetailFromPanel,
  } as unknown as ReturnType<typeof useBackgroundTaskViewActions>);

  mockCommandContext = createMockCommandContext();

  mockBuffer = {
    text: '',
    cursor: [0, 0],
    lines: [''],
    setText: vi.fn((newText: string) => {
      mockBuffer.text = newText;
      mockBuffer.lines = [newText];
      mockBuffer.cursor = [0, newText.length];
      mockBuffer.viewportVisualLines = [newText];
      mockBuffer.allVisualLines = [newText];
      mockBuffer.visualToLogicalMap = [[0, 0]];
      // Mirror real buffer: setText positions cursor at end of last visual line
      mockBuffer.visualCursor = [0, newText.length];
    }),
    replaceRangeByOffset: vi.fn(),
    viewportVisualLines: [''],
    allVisualLines: [''],
    visualCursor: [0, 0],
    visualScrollRow: 0,
    handleInput: vi.fn(),
    move: vi.fn(),
    moveToOffset: vi.fn((offset: number) => {
      mockBuffer.cursor = [0, offset];
    }),
    killLineRight: vi.fn(),
    killLineLeft: vi.fn(),
    openInExternalEditor: vi.fn(),
    newline: vi.fn(),
    undo: vi.fn(),
    redo: vi.fn(),
    backspace: vi.fn(),
    preferredCol: null,
    selectionAnchor: null,
    insert: vi.fn(),
    del: vi.fn(),
    replaceRange: vi.fn(),
    deleteWordLeft: vi.fn(),
    deleteWordRight: vi.fn(),
    visualToLogicalMap: [[0, 0]],
  } as unknown as TextBuffer;

  mockShellHistory = {
    history: [],
    addCommandToHistory: vi.fn(),
    getPreviousCommand: vi.fn().mockReturnValue(null),
    getNextCommand: vi.fn().mockReturnValue(null),
    resetHistoryPosition: vi.fn(),
  };
  mockedUseShellHistory.mockReturnValue(mockShellHistory);

  mockCommandCompletion = {
    suggestions: [],
    activeSuggestionIndex: -1,
    isLoadingSuggestions: false,
    showSuggestions: false,
    visibleStartIndex: 0,
    isPerfectMatch: false,
    midInputGhostText: null,
    completionMode: CompletionMode.IDLE,
    navigateUp: vi.fn(),
    navigateDown: vi.fn(),
    resetCompletionState: vi.fn(),
    dismissCompletion: vi.fn(),
    setActiveSuggestionIndex: vi.fn(),
    setShowSuggestions: vi.fn(),
    handleAutocomplete: vi.fn(),
    activeCategory: 'all' as const,
    availableCategories: ['all'] as Array<'all'>,
    selectCategory: vi.fn(),
    switchCategory: vi.fn(),
  };
  mockedUseCommandCompletion.mockReturnValue(mockCommandCompletion);

  mockInputHistory = {
    navigateUp: vi.fn(),
    navigateDown: vi.fn(),
    handleSubmit: vi.fn(),
    resetHistoryNav: vi.fn(),
  };
  mockedUseInputHistory.mockReturnValue(mockInputHistory);

  mockReverseSearchCompletion = {
    setActiveSuggestionIndex: vi.fn(),
    suggestions: [],
    activeSuggestionIndex: -1,
    visibleStartIndex: 0,
    showSuggestions: false,
    isLoadingSuggestions: false,
    navigateUp: vi.fn(),
    navigateDown: vi.fn(),
    handleAutocomplete: vi.fn(),
    resetCompletionState: vi.fn(),
  };
  mockedUseReverseSearchCompletion.mockReturnValue(mockReverseSearchCompletion);
  mockedUseVoiceInput.mockReturnValue({
    status: 'idle',
    interimText: '',
    audioLevel: 0,
    handleKeypress: vi.fn(() => false),
  });

  props = {
    buffer: mockBuffer,
    onSubmit: vi.fn(),
    userMessages: [],
    onClearScreen: vi.fn(),
    config: {
      getProjectRoot: () => path.join('test', 'project'),
      getTargetDir: () => path.join('test', 'project', 'src'),
      getVimMode: () => false,
      getFastModel: () => undefined,
      getWorkspaceContext: () => ({
        getDirectories: () => ['/test/project/src'],
      }),
    } as unknown as Config,
    slashCommands: mockSlashCommands,
    commandContext: mockCommandContext,
    shellModeActive: false,
    setShellModeActive: vi.fn(),
    approvalMode: ApprovalMode.DEFAULT,
    inputWidth: 80,
    suggestionsWidth: 80,
    focus: true,
    placeholder: '  Type your message or @path/to/file',
  };
});
export {
  mockViewActions,
  fsPromisesOverride,
  mockSlashCommands,
  markedPaste,
  props,
  mockShellHistory,
  mockCommandCompletion,
  mockInputHistory,
  mockReverseSearchCompletion,
  mockBuffer,
  mockCommandContext,
  mockedUseCommandCompletion,
  mockedUseInputHistory,
  mockedUseUIState,
  mockedUseUIActions,
  mockedUseAgentViewState,
  mockedUseBackgroundTaskViewState,
  mockedUseReverseSearchCompletion,
  mockedUseVoiceInput,
  mockedSavePromptStash,
  mockedClearPromptStash,
};
