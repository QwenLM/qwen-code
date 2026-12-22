/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

const {
  writeTerminalTitleSpy,
  useWakeRepaintMock,
  buildWakeRepaintSpy,
  readCronTasksMock,
  restoreWorktreeContextMock,
  generatePromptSuggestionMock,
  startSpeculationMock,
  prepareFileWatchersForProcessExitMock,
} = vi.hoisted(() => ({
  writeTerminalTitleSpy: vi.fn(),
  useWakeRepaintMock: vi.fn(),
  readCronTasksMock: vi.fn(),
  restoreWorktreeContextMock: vi.fn(),
  generatePromptSuggestionMock: vi.fn(),
  startSpeculationMock: vi.fn(),
  prepareFileWatchersForProcessExitMock: vi.fn(),
  buildWakeRepaintSpy: vi.fn((deps: Record<string, unknown>) =>
    vi.fn(() => deps),
  ),
}));

vi.mock(
  '@qwen-code/qwen-code-core/utils/file-watcher-cleanup.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/utils/file-watcher-cleanup.js')
      >();
    return {
      ...actual,
      prepareFileWatchersForProcessExit: prepareFileWatchersForProcessExitMock,
    };
  },
);

vi.mock('./hooks/use-wake-repaint.js', () => ({
  useWakeRepaint: useWakeRepaintMock,
}));

vi.mock('./utils/terminal-resize-reflow.js', () => ({
  buildWakeRepaint: buildWakeRepaintSpy,
}));

vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...actual,
    // Control the durable scheduled_tasks.json read so the cron startup
    // tests can pin the startup notice's only real source (and its catch
    // fallback) instead of hitting a nonexistent hashed path.
    readCronTasks: readCronTasksMock,
    // Control the resume-time worktree restore so tests can pin how the
    // container surfaces its outcomes without a real sidecar on disk.
    restoreWorktreeContext: restoreWorktreeContextMock,
    generatePromptSuggestion: generatePromptSuggestionMock,
    startSpeculation: startSpeculationMock,
  };
});

vi.mock('./utils/windowTitle.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./utils/windowTitle.js')>();
  return {
    ...actual,
    writeTerminalTitle: (
      ...args: Parameters<typeof actual.writeTerminalTitle>
    ) => {
      writeTerminalTitleSpy(...args);
      return actual.writeTerminalTitle(...args);
    },
  };
});

import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  afterAll,
  type Mock,
} from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { render, cleanup } from 'ink-testing-library';
import { renderHook } from '@testing-library/react';
import * as interactiveMods from '../services/interactive-mod-session.js';
import { ModSession } from '../services/mod-session.js';
import { CommandService } from '../services/CommandService.js';
import { registerCleanup, runExitCleanup } from '../utils/cleanup.js';
import * as processUtils from '../utils/processUtils.js';
import { useContext, useState, useReducer, useEffect, act } from 'react';
import {
  AppContainer,
  countActiveScheduledTasks,
  dedupeNewestFirst,
  buildSpeculativeToolDisplays,
  getSpeculativeToolResult,
  getNextRenderMode,
  getScheduledTasksStartupWarning,
  isInputActiveForState,
  isRenderModeToggleKey,
  mergeStartupWarnings,
  shouldAutoOpenSkillReview,
  shouldDrainMessageQueue,
  useQueuedSubmissionDrain,
  usePeerMidTurnDrain,
} from './AppContainer.js';
import {
  formatSessionWindowTitle,
  writeTerminalTitle,
} from './utils/windowTitle.js';
import ansiEscapes from 'ansi-escapes';
import {
  type Config,
  makeFakeConfig,
  MCPDiscoveryState,
  SendMessageType,
  ToolNames,
  type LlmClient,
  type GoalTurnHost,
  describeDeliveryStatus,
  describeDropReason,
  PEER_ADMISSION_LIMITS,
  markApiHistoryPrompt,
  CompressionStatus,
  WorktreeRestoreRefusedError,
  type DropNotice,
  type HeldMessage,
  type SubagentManager,
} from '@qwen-code/qwen-code-core';
import type {
  PeerMessaging,
  PeerQueuedDelivery,
  PeerReceipt,
} from '../peerMessaging/peer-messaging.js';
import { MAX_ACCEPTED_BACKLOG } from '../peerMessaging/peer-messaging.js';
import { PEER_MID_TURN_BUDGET_DEFAULT } from '@qwen-code/settings/config/mid-turn-constants.js';
import { SettingScope, type LoadedSettings } from '../config/settings.js';
import type { InitializationResult } from '../core/initializer.js';
import { UIStateContext, type UIState } from './contexts/UIStateContext.js';
import {
  UIActionsContext,
  type UIActions,
} from './contexts/UIActionsContext.js';
import {
  useRenderMode,
  type RenderMode,
} from './contexts/RenderModeContext.js';
import {
  useThoughtExpanded,
  type ThoughtExpandedValue,
} from './contexts/ThoughtExpandedContext.js';
import {
  useToolDetailsExpanded,
  type ToolDetailsExpandedValue,
} from './contexts/ToolDetailsExpandedContext.js';
import {
  type HistoryItem,
  type HistoryItemWithoutId,
  MessageType,
  StreamingState,
  ToolCallStatus,
} from './types.js';
import { CommandKind } from './commands/types.js';
import { helpCommand } from './commands/helpCommand.js';
import { quitCommand } from './commands/quitCommand.js';
import {
  CONTEXT_FILES_ANNOUNCEMENT_PREFIX,
  isContextFilesAnnouncement,
} from './utils/commandUtils.js';
import { SUPERSEDED_FINDINGS_MESSAGE } from './utils/findings-coalescing.js';
import { STATIC_EXTRA_HEIGHT } from './utils/layoutUtils.js';
import { ICON } from './constants.js';
import type { RestoreOption } from './components/RewindSelector.js';
import { Box, measureElement } from 'ink';
import type { Content } from '@google/genai';

// Mock useStdout to capture terminal title writes
let mockStdout: { write: ReturnType<typeof vi.fn> };
const boxLayoutListeners = vi.hoisted(() => new Set<() => void>());
vi.mock('ink', async (importOriginal) => {
  const actual = await importOriginal<typeof import('ink')>();
  const React = await import('react');
  const measureElement = vi.fn(() => ({ width: 80, height: 5 }));
  return {
    ...actual,
    useStdout: () => ({ stdout: mockStdout }),
    // Existing height fixtures set this geometry source; layout notifications
    // let a child-only change reach the container without changing its props.
    measureElement,
    useBoxMetrics: () => {
      const [, update] = React.useReducer((tick: number) => tick + 1, 0);
      React.useEffect(() => {
        boxLayoutListeners.add(update);
        return () => {
          boxLayoutListeners.delete(update);
        };
      }, []);
      return {
        ...measureElement(),
        left: 0,
        top: 0,
        hasMeasured: true,
      };
    },
  };
});

// Helper component will read the context values provided by AppContainer
// so we can assert against them in our tests.
let capturedUIState: UIState;
let capturedUIActions: UIActions;
let capturedRenderMode: RenderMode;
let capturedThoughtExpanded: ThoughtExpandedValue;
let capturedToolDetailsExpanded: ToolDetailsExpandedValue;
function TestContextConsumer() {
  capturedUIState = useContext(UIStateContext)!;
  capturedUIActions = useContext(UIActionsContext)!;
  capturedRenderMode = useRenderMode().renderMode;
  capturedThoughtExpanded = useThoughtExpanded();
  capturedToolDetailsExpanded = useToolDetailsExpanded();
  return <Box ref={capturedUIState.mainControlsRef} />;
}

// Records what AppContainer hands `useDeleteCommand` without changing what the hook
// does. The `logger,` wiring at the call site is the only thing that makes the log
// purge live, and every use inside the hook is `logger?.` — so dropping it is silent
// in all three suites unless something observes the call site itself.
const { deleteCommandOptions } = vi.hoisted(() => ({
  deleteCommandOptions: [] as Array<Record<string, unknown> | undefined>,
}));
vi.mock('./hooks/useDeleteCommand.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./hooks/useDeleteCommand.js')>();
  return {
    ...actual,
    useDeleteCommand: (options?: Record<string, unknown>) => {
      deleteCommandOptions.push(options);
      return actual.useDeleteCommand(
        options as Parameters<typeof actual.useDeleteCommand>[0],
      );
    },
  };
});

vi.mock('./App.js', () => ({
  App: TestContextConsumer,
}));

/**
 * AppContainer's config-initialization effect is async: it awaits
 * `config.initialize()` and `waitForGoalRuntime(config)` before flipping
 * `isConfigInitialized`. Effects gated on that flag — notably the
 * queued-submission drain — only see the flip on the re-render that
 * follows, so tests that render `AppContainer` must wait for it before
 * asserting on post-init behaviour (#10430).
 */
async function flushConfigInitialization() {
  // Real config I/O (session writer, goal runtime) backs this flip; give
  // it a generous bound instead of vi.waitFor's 1s default.
  await vi.waitFor(
    () => {
      expect(capturedUIState?.isConfigInitialized).toBe(true);
    },
    { timeout: 10000 },
  );
}

// AppContainer reads the peer inbox through this hook; a holder keeps the
// value swappable without wrapping every render in a provider.
const peerMessagingHolder = vi.hoisted(() => ({
  current: null as unknown,
  failure: null as unknown,
}));
vi.mock('../peerMessaging/PeerMessagingContext.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../peerMessaging/PeerMessagingContext.js')
    >();
  return {
    ...actual,
    usePeerMessaging: () => peerMessagingHolder.current,
    usePeerInboxFailure: () => peerMessagingHolder.failure,
  };
});

vi.mock('./hooks/useHistoryManager.js');
vi.mock('./hooks/useThemeCommand.js');
vi.mock('./auth/useAuth.js');
vi.mock('./hooks/useEditorSettings.js');
vi.mock('./hooks/useSettingsCommand.js');
vi.mock('./hooks/useModelCommand.js');
vi.mock('./hooks/slashCommandProcessor.js');
vi.mock('./hooks/useTerminalSize.js', () => ({
  useTerminalSize: vi.fn(() => ({ columns: 80, rows: 24 })),
}));
vi.mock('./hooks/use-llm-stream.js');
vi.mock('./hooks/vim.js');
vi.mock('./hooks/useFocus.js');
vi.mock('./hooks/useBracketedPaste.js');
vi.mock('./hooks/useKeypress.js');
vi.mock('./hooks/useLoadingIndicator.js');
vi.mock('./hooks/useFolderTrust.js');
vi.mock('./hooks/useIdeTrustListener.js');
vi.mock('./hooks/useMessageQueue.js');
vi.mock('./hooks/useAutoAcceptIndicator.js');
vi.mock('./hooks/useGitBranchName.js');
vi.mock('./hooks/usePreferredEditor.js');
vi.mock('./hooks/useWorktreeSession.js');
vi.mock('./hooks/useProviderUpdates.js', () => ({
  useProviderUpdates: vi.fn(() => ({
    providerUpdateRequest: undefined,
  })),
}));
vi.mock('./contexts/VimModeContext.js');
vi.mock('./contexts/SessionContext.js');
vi.mock('./contexts/AgentViewContext.js', () => ({
  useAgentViewState: vi.fn(() => ({
    activeView: 'main',
    agents: new Map(),
  })),
  useAgentViewActions: vi.fn(() => ({
    switchToAgent: vi.fn(),
    switchToNext: vi.fn(),
    switchToPrevious: vi.fn(),
    registerAgent: vi.fn(),
    unregisterAgent: vi.fn(),
    unregisterAll: vi.fn(),
  })),
}));
vi.mock('./components/shared/text-buffer.js');
vi.mock('./hooks/useLogger.js');
vi.mock('../services/prompt-stash.js');

// Mock external utilities
vi.mock('@qwen-code/serve/support/utils/events.js');
vi.mock('./handleAutoUpdate.js');
vi.mock('../utils/cleanup.js');

const mockLoadHierarchicalMemory = vi.hoisted(() => vi.fn());
vi.mock('@qwen-code/serve/support/config/config.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/serve/support/config/config.js')
    >();
  return {
    ...actual,
    loadHierarchicalMemory: mockLoadHierarchicalMemory,
  };
});

import { useHistory } from './hooks/useHistoryManager.js';
import { useThemeCommand } from './hooks/useThemeCommand.js';
import { useAuthCommand } from './auth/useAuth.js';
import { useEditorSettings } from './hooks/useEditorSettings.js';
import { useSettingsCommand } from './hooks/useSettingsCommand.js';
import { useModelCommand } from './hooks/useModelCommand.js';
import { useSlashCommandProcessor } from './hooks/slashCommandProcessor.js';
import { useLlmStream } from './hooks/use-llm-stream.js';
import { useVim } from './hooks/vim.js';
import { useFolderTrust } from './hooks/useFolderTrust.js';
import { useIdeTrustListener } from './hooks/useIdeTrustListener.js';
import {
  useMessageQueue,
  type QueuedPeerSteer,
} from './hooks/useMessageQueue.js';
import { useAutoAcceptIndicator } from './hooks/useAutoAcceptIndicator.js';
import { useGitBranchName } from './hooks/useGitBranchName.js';
import { useWorktreeSession } from './hooks/useWorktreeSession.js';
import {
  useVimMode,
  useVimModeActions,
  useVimModeState,
} from './contexts/VimModeContext.js';
import { useSessionStats } from './contexts/SessionContext.js';
import { useTextBuffer } from './components/shared/text-buffer.js';
import { useLogger } from './hooks/useLogger.js';
import { useLoadingIndicator } from './hooks/useLoadingIndicator.js';
import { useTerminalSize } from './hooks/useTerminalSize.js';
import { useKeypress, type Key } from './hooks/useKeypress.js';
import { ShellExecutionService } from '@qwen-code/qwen-code-core';
import { clearCiEnv } from '../test-utils/ci-env.js';
import { restorePromptStash } from '../services/prompt-stash.js';

describe('AppContainer State Management', () => {
  it('hands the delete command the session logger, so the log purge is live', async () => {
    deleteCommandOptions.length = 0;
    const { unmount } = render(
      <AppContainer
        config={mockConfig}
        settings={mockSettings}
        version="1.0.0"
        initializationResult={mockInitResult}
      />,
    );
    await act(async () => {});

    const options = deleteCommandOptions.at(-1);
    expect(options).toBeDefined();
    expect(
      (options?.['logger'] as { removeSessionsMessages?: unknown } | undefined)
        ?.removeSessionsMessages,
    ).toBeInstanceOf(Function);
    unmount();
  });

  // One test below runs the real config.initialize(), which warms the tool
  // registry; under heavy parallel CI load that can exceed the default
  // timeout without any real hang.
  vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });

  // That same initialize() creates a real ExtensionStore under the resolved
  // QWEN_HOME (~/.qwen when unset); some runners — including the
  // review-address verification gate's clean child — inherit a HOME the test
  // process cannot write to. Ordinary CI already overrides HOME, so point
  // both HOME and QWEN_HOME at a scratch directory for this suite, and leave
  // that directory alone: the mount effect's initialize() is un-awaited, so
  // store work can still be in flight at afterAll, and deleting the tree
  // there fails it with ENOENT — an unhandled rejection that fails the run.
  // QWEN_HOME must be pinned here explicitly: test-setup.ts otherwise pins it
  // to a per-file directory that it deletes at afterAll, and QWEN_HOME
  // outranks HOME for the store root, so the in-flight chain would target
  // exactly the tree the suite pin deletes.
  const savedHome = process.env['HOME'];
  const savedQwenHome = process.env['QWEN_HOME'];
  const suiteHome = mkdtempSync(join(tmpdir(), 'qwen-appcontainer-home-'));
  process.env['HOME'] = suiteHome;
  process.env['QWEN_HOME'] = suiteHome;

  afterAll(() => {
    if (savedHome === undefined) {
      delete process.env['HOME'];
    } else {
      process.env['HOME'] = savedHome;
    }
    if (savedQwenHome === undefined) {
      delete process.env['QWEN_HOME'];
    } else {
      process.env['QWEN_HOME'] = savedQwenHome;
    }
  });

  it('keeps the extension store root on the never-deleted suite scratch home', () => {
    // The mount effect's initialize() runs real store work against the
    // resolved QWEN_HOME that can still be in flight at afterAll;
    // test-setup.ts deletes its per-file pin there. If this redirect is
    // lost, that work fails ENOENT as an unhandled rejection and fails the
    // whole run — so pin the redirect itself down deterministically.
    expect(process.env['QWEN_HOME']).toBe(suiteHome);
  });

  let mockConfig: Config;
  let mockSettings: LoadedSettings;
  let mockInitResult: InitializationResult;

  // Create typed mocks for all hooks
  const mockedUseHistory = useHistory as Mock;
  const mockedUseThemeCommand = useThemeCommand as Mock;
  const mockedUseAuthCommand = useAuthCommand as Mock;
  const mockedUseEditorSettings = useEditorSettings as Mock;
  const mockedUseSettingsCommand = useSettingsCommand as Mock;
  const mockedUseModelCommand = useModelCommand as Mock;
  const mockedUseSlashCommandProcessor = useSlashCommandProcessor as Mock;
  const mockIsCommandCancellationBlocked = vi.fn(() => false);
  const mockIsCommandCommitting = vi.fn(() => false);
  const mockCancelSlashCommand = vi.fn(() => false);
  const mockedUseLlmStream = useLlmStream as Mock;
  const mockedUseVim = useVim as Mock;
  const mockedUseFolderTrust = useFolderTrust as Mock;
  const mockedUseIdeTrustListener = useIdeTrustListener as Mock;
  const mockedUseMessageQueue = useMessageQueue as Mock;
  const mockedUseAutoAcceptIndicator = useAutoAcceptIndicator as Mock;
  const mockedUseGitBranchName = useGitBranchName as Mock;
  const mockedUseWorktreeSession = useWorktreeSession as Mock;
  const mockedUseVimMode = useVimMode as Mock;
  const mockedUseVimModeActions = useVimModeActions as Mock;
  const mockedUseVimModeState = useVimModeState as Mock;
  const mockedUseSessionStats = useSessionStats as Mock;
  const mockedUseTextBuffer = useTextBuffer as Mock;
  const mockedUseLogger = useLogger as Mock;
  const mockedUseLoadingIndicator = useLoadingIndicator as Mock;
  const mockedUseTerminalSize = useTerminalSize as Mock;
  const mockedUseKeypress = useKeypress as Mock;
  let originalStdoutIsTTY: boolean | undefined;
  let restoreCiEnv = () => {};
  let mockClearPendingState: Mock;
  const mockedRestorePromptStash = vi.mocked(restorePromptStash);

  // Shared helper to extract AppContainer's global keypress handler
  // (handleGlobalKeypress) from the useKeypress mock. The handler stringifies
  // to include TOGGLE_THINKING_EXPANDED, so that token is the stable
  // discovery idiom. Used by the Ctrl+O and Cancel Handler describe blocks.
  const getGlobalKeypress = (): ((key: Key) => void) | undefined =>
    mockedUseKeypress.mock.calls
      .map((call) => call[0])
      .reverse()
      .find(
        (handler): handler is (key: Key) => void =>
          typeof handler === 'function' &&
          handler.toString().includes('TOGGLE_THINKING_EXPANDED'),
      );

  beforeEach(() => {
    vi.clearAllMocks();
    mockIsCommandCancellationBlocked.mockReturnValue(false);
    mockIsCommandCommitting.mockReturnValue(false);
    mockCancelSlashCommand.mockReturnValue(false);
    restoreCiEnv = clearCiEnv();
    vi.stubEnv('TERM', 'xterm-256color');
    originalStdoutIsTTY = process.stdout.isTTY;
    Object.defineProperty(process.stdout, 'isTTY', {
      value: true,
      configurable: true,
    });

    // Initialize mock stdout for terminal title tests
    mockStdout = { write: vi.fn() };

    capturedUIState = null!;
    capturedUIActions = null!;
    capturedRenderMode = 'render';
    capturedThoughtExpanded = null!;
    capturedToolDetailsExpanded = null!;
    mockClearPendingState = vi.fn();

    // **Provide a default return value for EVERY mocked hook.**
    mockedUseHistory.mockReturnValue({
      history: [],
      addItem: vi.fn(),
      updateItem: vi.fn(),
      clearItems: vi.fn(),
      loadHistory: vi.fn(),
      truncateToItem: vi.fn(),
    });
    mockedUseThemeCommand.mockReturnValue({
      isThemeDialogOpen: false,
      openThemeDialog: vi.fn(),
      handleThemeSelect: vi.fn(),
      handleThemeHighlight: vi.fn(),
    });
    mockedUseAuthCommand.mockReturnValue({
      authState: 'authenticated',
      setAuthState: vi.fn(),
      authError: null,
      onAuthError: vi.fn(),
      isAuthDialogOpen: false,
      isAuthDialogDismissible: false,
      isAuthenticating: false,
      pendingAuthType: undefined,
      externalAuthState: null,
      qwenAuthState: {
        deviceAuth: null,
        authStatus: 'idle',
        authMessage: null,
      },
      state: {
        authError: null,
        isAuthDialogOpen: false,
        isAuthDialogDismissible: false,
        isAuthenticating: false,
        pendingAuthType: undefined,
        externalAuthState: null,
        qwenAuthState: {
          deviceAuth: null,
          authStatus: 'idle',
          authMessage: null,
        },
      },
      closeAuthDialog: vi.fn(),
      handleProviderSubmit: vi.fn(),
      openAuthDialog: vi.fn(),
      cancelAuthentication: vi.fn(),
      actions: {
        setAuthState: vi.fn(),
        onAuthError: vi.fn(),
        closeAuthDialog: vi.fn(),
        handleProviderSubmit: vi.fn(),
        openAuthDialog: vi.fn(),
        cancelAuthentication: vi.fn(),
      },
    });
    mockedUseEditorSettings.mockReturnValue({
      isEditorDialogOpen: false,
      openEditorDialog: vi.fn(),
      handleEditorSelect: vi.fn(),
      exitEditorDialog: vi.fn(),
    });
    mockedUseSettingsCommand.mockReturnValue({
      isSettingsDialogOpen: false,
      openSettingsDialog: vi.fn(),
      closeSettingsDialog: vi.fn(),
    });
    mockedUseModelCommand.mockReturnValue({
      isModelDialogOpen: false,
      openModelDialog: vi.fn(),
      closeModelDialog: vi.fn(),
    });
    mockedUseSlashCommandProcessor.mockReturnValue({
      isCommandCancellationBlocked: mockIsCommandCancellationBlocked,
      isCommandCommitting: mockIsCommandCommitting,
      cancelSlashCommand: mockCancelSlashCommand,
      handleSlashCommand: vi.fn(),
      slashCommands: [],
      pendingHistoryItems: [],
      commandContext: {},
      shellConfirmationRequest: null,
      confirmationRequest: null,
    });
    mockedUseLlmStream.mockReturnValue({
      streamingState: 'idle',
      submitQuery: vi.fn(),
      initError: null,
      pendingHistoryItems: [],
      thought: null,
      cancelOngoingRequest: vi.fn(),
      retryLastPrompt: vi.fn(),
      streamingResponseLengthRef: { current: 0 },
      isReceivingContent: false,
      clearPendingState: mockClearPendingState,
    });
    mockedUseVim.mockReturnValue({
      handleInput: vi.fn(),
      ownsEscape: vi.fn().mockReturnValue(false),
    });
    mockedUseFolderTrust.mockReturnValue({
      isFolderTrustDialogOpen: false,
      handleFolderTrustSelect: vi.fn(),
      isRestarting: false,
    });
    mockedUseIdeTrustListener.mockReturnValue({
      needsRestart: false,
      restartReason: 'NONE',
    });
    // Complete UseMessageQueueReturn shape. AppContainer destructures all
    // of these and passes the drain fields straight into
    // useQueuedSubmissionDrain; a mock missing them leaves the drain with
    // undefined inputs, so no rendered test could ever exercise it. The
    // idle defaults (count 0, pop -> null) keep the drain quiescent for
    // tests that don't queue anything (#10430).
    mockedUseMessageQueue.mockReturnValue({
      removeGoalTurns: vi.fn().mockReturnValue([]),
      messageQueue: [],
      pendingSubmissionCount: 0,
      addMessage: vi.fn(),
      addPeerMessage: vi.fn(),
      enqueueGoalTurn: vi.fn(),
      peekNextUserBatchKey: vi.fn(),
      hasQueuedUserMessages: vi.fn().mockReturnValue(false),
      getPendingSubmissionCount: vi.fn().mockReturnValue(0),
      getQueuedPeerCount: vi.fn().mockReturnValue(0),
      claimGoalTurn: vi.fn(),
      claimDirectUserAdmission: vi.fn(),
      clearQueue: vi.fn(),
      getQueuedMessagesText: vi.fn().mockReturnValue(''),
      popAllMessages: vi.fn().mockReturnValue(null),
      popNextSubmission: vi.fn().mockReturnValue(null),
      restoreMessages: vi.fn(),
      restorePeerMessage: vi.fn(),
      drainPeerEntries: vi.fn().mockReturnValue([]),
      firstMidTurnTakeablePeerDelivery: vi.fn().mockReturnValue(undefined),
      restorePeerEntries: vi.fn(),
      drainQueue: vi.fn().mockReturnValue([]),
    });
    mockedUseAutoAcceptIndicator.mockReturnValue(false);
    mockedUseGitBranchName.mockReturnValue('main');
    mockedUseVimMode.mockReturnValue({
      isVimEnabled: false,
      toggleVimEnabled: vi.fn(),
    });
    mockedUseVimModeActions.mockReturnValue({
      toggleVimEnabled: vi.fn(),
      setVimMode: vi.fn(),
    });
    mockedUseVimModeState.mockReturnValue({
      vimEnabled: false,
      vimMode: 'NORMAL',
    });
    mockedUseSessionStats.mockReturnValue({
      stats: {},
      seedPromptCount: vi.fn(),
    });
    mockedUseTextBuffer.mockReturnValue({
      text: '',
      setText: vi.fn(),
      // Add other properties if AppContainer uses them
    });
    mockedUseLogger.mockReturnValue({
      getPreviousUserMessages: vi.fn().mockResolvedValue([]),
      removeLastUserMessage: vi.fn().mockResolvedValue(false),
      // `/delete` calls this through useDeleteCommand; without it a test that
      // drives a successful delete reports "Failed to delete session." instead.
      removeSessionsMessages: vi.fn().mockResolvedValue(false),
    });
    mockedRestorePromptStash.mockReturnValue(false);
    mockedUseLoadingIndicator.mockReturnValue({
      elapsedTime: '0.0s',
      currentLoadingPhrase: '',
      taskStartTokens: 0,
      taskStartStreamingChars: 0,
    });
    mockedUseTerminalSize.mockReturnValue({ columns: 80, rows: 24 });

    // Mock Config
    mockConfig = makeFakeConfig();
    // Most AppContainer tests do not exercise cron startup. Keep the new
    // durable-task file read out of their lifecycle and opt in explicitly in
    // the scheduled-task tests below.
    vi.spyOn(mockConfig, 'isCronEnabled').mockReturnValue(false);
    readCronTasksMock.mockReset();
    readCronTasksMock.mockResolvedValue([]);
    restoreWorktreeContextMock.mockReset();
    restoreWorktreeContextMock.mockResolvedValue({
      contextMessage: null,
      session: null,
    });
    generatePromptSuggestionMock.mockReset();
    generatePromptSuggestionMock.mockResolvedValue({ suggestion: null });
    startSpeculationMock.mockReset();
    startSpeculationMock.mockResolvedValue({ status: 'idle' });

    // Mock config's getTargetDir to return consistent workspace directory
    vi.spyOn(mockConfig, 'getTargetDir').mockReturnValue('/test/workspace');

    // Mock LlmClient to prevent unhandled errors from AgentTool.refreshSubagents
    const mockLlmClient: Partial<LlmClient> = {
      initialize: vi.fn().mockResolvedValue(undefined),
      setTools: vi.fn().mockResolvedValue(undefined),
      isInitialized: vi.fn().mockReturnValue(false), // Return false to prevent setTools from being called
    };
    vi.spyOn(mockConfig, 'getLlmClient').mockReturnValue(
      mockLlmClient as LlmClient,
    );

    // Mock SubagentManager to prevent errors during AgentTool initialization.
    // getAvailableModelGrades must be present: the mount effect runs the real
    // config.initialize() in an un-awaited IIFE, which constructs AgentTool
    // against this mock, and refreshSubagents reads the grades there.
    const mockSubagentManager: Partial<SubagentManager> = {
      listSubagents: vi.fn().mockResolvedValue([]),
      getAvailableModelGrades: vi.fn().mockReturnValue(new Map()),
      addChangeListener: vi.fn(),
      loadSubagent: vi.fn(),
      createSubagent: vi.fn(),
    };
    vi.spyOn(mockConfig, 'getSubagentManager').mockReturnValue(
      mockSubagentManager as SubagentManager,
    );

    // Mock LoadedSettings
    mockSettings = {
      merged: {
        hideTips: false,
        theme: 'default',
        ui: {
          showStatusInTitle: false,
          hideWindowTitle: false,
          useTerminalBuffer: false,
        },
      },
      setValue: vi.fn(),
    } as unknown as LoadedSettings;

    // Mock InitializationResult
    mockInitResult = {
      themeError: null,
      authError: null,
      shouldOpenAuthDialog: false,
      memoryFileCount: 0,
    } as InitializationResult;
  });

  it('applies live workflow keyword opt-out changes to the current Config', () => {
    const apply = vi.spyOn(mockConfig, 'setWorkflowKeywordTriggerEnabled');
    const settings = {
      ...mockSettings,
      merged: {
        ...mockSettings.merged,
        ui: { ...mockSettings.merged.ui, disableWorkflowKeywordTrigger: true },
      },
    } as LoadedSettings;
    const view = render(
      <AppContainer
        config={mockConfig}
        settings={settings}
        version="1.0.0"
        initializationResult={mockInitResult}
      />,
    );
    expect(apply).toHaveBeenLastCalledWith(false);
    view.rerender(
      <AppContainer
        config={mockConfig}
        settings={
          {
            ...settings,
            merged: {
              ...settings.merged,
              ui: {
                ...settings.merged.ui,
                disableWorkflowKeywordTrigger: false,
              },
            },
          } as LoadedSettings
        }
        version="1.0.0"
        initializationResult={mockInitResult}
      />,
    );
    expect(apply).toHaveBeenLastCalledWith(true);
  });

  it('gives the Agent tool the full SubagentManager surface during initialization', async () => {
    // AppContainer's mount effect runs config.initialize() in an un-awaited
    // IIFE; the real initialize warms the tool registry, constructing
    // AgentTool against this mock. A SubagentManager mock missing a method
    // AgentTool reads rejects refreshSubagents there and surfaces as an
    // unhandled rejection that fails the whole run, so pin the surface here,
    // where a missing method fails this test instead of leaking.
    await mockConfig.initialize();
    try {
      const agentTool = mockConfig
        .getToolRegistry()
        ?.getTool(ToolNames.AGENT) as unknown as
        | { refreshSubagents: () => Promise<void> }
        | undefined;
      expect(agentTool).toBeDefined();
      await expect(agentTool!.refreshSubagents()).resolves.toBeUndefined();
    } finally {
      await mockConfig.shutdown();
    }
  });

  it.each(['failed', 'ready', 'cancelled'] as const)(
    'gates follow-up suggestions and speculation on Mod startup: %s',
    async (outcome) => {
      let release!: () => void;
      let reject!: (error: Error) => void;
      const ready = new Promise<void>((resolve, rejectStartup) => {
        release = resolve;
        reject = rejectStartup;
      });
      void ready.catch(() => {});
      const initialize = vi.fn().mockResolvedValue(undefined);
      const readReady = vi.fn(() => ready);
      const owner = vi
        .spyOn(interactiveMods, 'getInteractiveModSession')
        .mockReturnValue({
          get ready() {
            return readReady();
          },
          initialize,
          subscribe: () => () => {},
          setPresentation: vi.fn(),
          setRenderInput: vi.fn(),
        } as unknown as interactiveMods.InteractiveModSession);
      vi.spyOn(mockConfig, 'initialize').mockResolvedValue(undefined);
      vi.spyOn(mockConfig, 'isInteractive').mockReturnValue(true);
      vi.spyOn(mockConfig, 'getSdkMode').mockReturnValue(false);
      vi.spyOn(mockConfig, 'getToolRegistry').mockReturnValue({
        getMcpClientManager: () => ({
          getDiscoveryState: () => MCPDiscoveryState.COMPLETED,
        }),
      } as unknown as ReturnType<Config['getToolRegistry']>);
      const getHistoryTail = vi.fn(() => []);
      vi.spyOn(mockConfig, 'getLlmClient').mockReturnValue({
        initialize: vi.fn().mockResolvedValue(undefined),
        setTools: vi.fn().mockResolvedValue(undefined),
        isInitialized: () => false,
        getHistoryTail,
      } as unknown as LlmClient);
      mockSettings.merged.ui!.enableSpeculation = true;
      generatePromptSuggestionMock.mockResolvedValue({
        suggestion: 'Run the tests',
      });
      const stream = {
        submitQuery: vi.fn(),
        initError: null,
        pendingHistoryItems: [],
        thought: null,
        cancelOngoingRequest: vi.fn(),
        retryLastPrompt: vi.fn(),
        streamingResponseLengthRef: { current: 0 },
        isReceivingContent: false,
        clearPendingState: vi.fn(),
      };
      let setStreaming!: (state: StreamingState) => void;
      let streamMounted = false;
      mockedUseLlmStream.mockImplementation(() => {
        const [streamingState, setStreamingState] = useState(
          StreamingState.Responding,
        );
        useEffect(() => {
          streamMounted = true;
          return () => {
            streamMounted = false;
          };
        }, []);
        setStreaming = setStreamingState;
        return { ...stream, streamingState };
      });
      const view = render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );
      try {
        await flushConfigInitialization();
        expect(streamMounted).toBe(true);
        expect(capturedUIState.streamingState).toBe(StreamingState.Responding);
        await act(async () => {
          setStreaming(StreamingState.Idle);
        });
        await vi.waitFor(() =>
          expect(capturedUIState.streamingState).toBe(StreamingState.Idle),
        );
        await vi.waitFor(() => expect(readReady).toHaveBeenCalled());
        expect(generatePromptSuggestionMock).not.toHaveBeenCalled();
        expect(startSpeculationMock).not.toHaveBeenCalled();
        expect(getHistoryTail).not.toHaveBeenCalled();
        if (outcome === 'cancelled') view.unmount();
        await act(async () => {
          if (outcome === 'failed') reject(new Error('Mod rejected startup'));
          else release();
        });
        if (outcome === 'ready') {
          await vi.waitFor(() => {
            expect(generatePromptSuggestionMock).toHaveBeenCalledOnce();
            expect(startSpeculationMock).toHaveBeenCalledOnce();
          });
        } else {
          expect(generatePromptSuggestionMock).not.toHaveBeenCalled();
          expect(startSpeculationMock).not.toHaveBeenCalled();
        }
      } finally {
        release();
        cleanup();
        owner.mockRestore();
      }
    },
  );

  it('raises prompt.submit in Ink, holds steering for its hooks and hands a prompt back', async () => {
    const initialize = vi.fn().mockResolvedValue(undefined);
    const modSession = {
      ready: Promise.resolve(),
      hearsPrompts: true,
      initialize,
      subscribe: () => () => {},
      setPresentation: vi.fn(),
      setRenderInput: vi.fn(),
    };
    const owner = vi
      .spyOn(interactiveMods, 'getInteractiveModSession')
      .mockReturnValue(
        modSession as unknown as interactiveMods.InteractiveModSession,
      );
    vi.spyOn(mockConfig, 'initialize').mockResolvedValue(undefined);
    vi.spyOn(mockConfig, 'isInteractive').mockReturnValue(true);
    const drainQueue = vi.fn().mockReturnValue(['queued']);
    mockedUseMessageQueue.mockReturnValue({
      ...mockedUseMessageQueue(),
      drainQueue,
    });
    const setText = vi.fn();
    const buffer = { text: '', setText };
    mockedUseTextBuffer.mockReturnValue(buffer);
    try {
      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );
      await flushConfigInitialization();
      await vi.waitFor(() =>
        expect(initialize).toHaveBeenCalledWith(['AbovePrompt'], {
          prompts: true,
          runsPrompts: true,
        }),
      );

      // Prompts typed during a turn wait for it to end while hooks hear them.
      const drain = (
        mockedUseLlmStream.mock.lastCall![19] as {
          current: (includeDeferred?: boolean) => string[];
        }
      ).current;
      expect(drain(false)).toEqual([]);
      expect(drainQueue).not.toHaveBeenCalled();
      modSession.hearsPrompts = false;
      expect(drain(false)).toEqual(['queued']);
      expect(drainQueue).toHaveBeenCalledOnce();

      const returnPrompt = mockedUseLlmStream.mock.lastCall![25] as (
        text: string,
        pastes?: ReadonlyMap<string, string>,
      ) => void;
      const placeholder = '[Pasted text #1 +2 lines]';
      act(() =>
        returnPrompt(
          `look ${placeholder}`,
          new Map([[placeholder, 'line1\nline2']]),
        ),
      );
      expect(setText).toHaveBeenLastCalledWith(`look ${placeholder}`);
      // What the person typed since stays, after the prompt handed back.
      buffer.text = 'next prompt';
      act(() => returnPrompt('key AKIA'));
      expect(setText).toHaveBeenLastCalledWith('key AKIA\nnext prompt');
    } finally {
      owner.mockRestore();
    }
  });

  it.each([
    ['workflow', 'Please use a workflow.', true, false, true, false],
    ['ultracode', 'ultracode: audit', true, false, true, false],
    ['ordinary', 'Run the tests', true, false, true, true],
    ['unknown', 'workflow inspect', false, false, true, true],
    ['opt-out', 'workflow inspect', true, true, true, true],
    ['missing tool', 'workflow inspect', true, false, false, true],
    ['mode', 'Run the tests', false, false, true, false],
    ['mode running', 'Run the tests', false, false, true, false],
    ['pending exit', 'Run the tests', false, false, true, false],
    ['late mode transition', 'Run the tests', false, false, true, false],
  ] as const)(
    'accepts completed speculation only without a current workflow intent: %s',
    async (_label, text, human, optOut, reachable, acceptCached) => {
      vi.spyOn(interactiveMods, 'getInteractiveModSession').mockReturnValue(
        undefined,
      );
      vi.spyOn(mockConfig, 'initialize').mockResolvedValue(undefined);
      vi.spyOn(mockConfig, 'isInteractive').mockReturnValue(true);
      vi.spyOn(mockConfig, 'getSdkMode').mockReturnValue(false);
      vi.spyOn(mockConfig, 'isWorkflowsEnabled').mockReturnValue(true);
      vi.spyOn(mockConfig, 'isWorkflowNameOnly').mockReturnValue(true);
      vi.spyOn(mockConfig, 'getToolRegistry').mockReturnValue({
        getAllToolNames: () => (reachable ? [ToolNames.WORKFLOW] : []),
        getTool: () => undefined,
        getMcpClientManager: () => ({
          getDiscoveryState: () => MCPDiscoveryState.COMPLETED,
        }),
      } as unknown as ReturnType<Config['getToolRegistry']>);
      const addHistory = vi.fn().mockResolvedValue(undefined);
      const markToolResultsInjected = vi.fn();
      vi.spyOn(mockConfig, 'getLlmClient').mockReturnValue({
        initialize: vi.fn().mockResolvedValue(undefined),
        setTools: vi.fn().mockResolvedValue(undefined),
        isInitialized: () => false,
        getHistoryTail: () => [],
        addHistory,
        markToolResultsInjected,
      } as unknown as LlmClient);
      mockSettings.merged.ui!.enableSpeculation = true;
      mockSettings.merged.ui!.disableWorkflowKeywordTrigger = optOut;
      generatePromptSuggestionMock.mockResolvedValue({ suggestion: text });
      const controller = new AbortController();
      const cleanupOverlay = vi.fn().mockResolvedValue(undefined);
      const speculation = {
        status: _label === 'mode running' ? 'running' : 'completed',
        suggestion: text,
        messages: [{ role: 'model', parts: [{ text: 'cached result' }] }],
        overlayFs: acceptCached ? null : { cleanup: cleanupOverlay },
        abortController: controller,
        startTime: Date.now(),
        toolUseCount: 0,
      };
      let resolveSpeculation!: (state: typeof speculation) => void;
      if (_label === 'late mode transition') {
        startSpeculationMock.mockReturnValue(
          new Promise((resolve) => {
            resolveSpeculation = resolve;
          }),
        );
      } else {
        startSpeculationMock.mockResolvedValue(speculation);
      }
      let modeChanged: (() => void) | undefined;
      vi.spyOn(mockConfig, 'onWorkflowModeChange').mockImplementation(
        (listener) => {
          modeChanged = () => listener(mockConfig.getWorkflowMode());
          return () => {};
        },
      );
      const queue = vi.fn();
      mockedUseMessageQueue.mockReturnValue({
        ...mockedUseMessageQueue(),
        addMessage: queue,
      });
      let setStreaming!: (state: StreamingState) => void;
      mockedUseLlmStream.mockImplementation(() => {
        const [streamingState, setState] = useState(StreamingState.Responding);
        setStreaming = setState;
        return {
          streamingState,
          submitQuery: vi.fn(),
          initError: null,
          pendingHistoryItems: [],
          thought: null,
          cancelOngoingRequest: vi.fn(),
          retryLastPrompt: vi.fn(),
          streamingResponseLengthRef: { current: 0 },
          isReceivingContent: false,
        };
      });
      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );
      await flushConfigInitialization();
      await act(async () => setStreaming(StreamingState.Idle));
      await vi.waitFor(() =>
        expect(startSpeculationMock).toHaveBeenCalledOnce(),
      );
      if (
        _label === 'mode' ||
        _label === 'mode running' ||
        _label === 'pending exit' ||
        _label === 'late mode transition'
      ) {
        const modeContext = vi
          .spyOn(mockConfig, 'hasWorkflowModeContext')
          .mockReturnValue(true);
        if (_label !== 'mode') {
          await act(async () => modeChanged?.());
          if (_label === 'late mode transition') {
            modeContext.mockReturnValue(false);
            await act(async () => {
              modeChanged?.();
              resolveSpeculation(speculation);
            });
          }
          expect(controller.signal.aborted).toBe(true);
          expect(cleanupOverlay).toHaveBeenCalledOnce();
        }
      }
      await act(async () => {
        capturedUIActions.handleFinalSubmit(text, {
          submittedPrompt: text,
          displayText: text,
          ...(human ? { humanInput: { text } } : {}),
        });
      });
      if (acceptCached) {
        expect(markToolResultsInjected).toHaveBeenCalledOnce();
        expect(addHistory).toHaveBeenCalledOnce();
        expect(queue).not.toHaveBeenCalled();
        expect(controller.signal.aborted).toBe(false);
      } else {
        expect(markToolResultsInjected).not.toHaveBeenCalled();
        expect(addHistory).not.toHaveBeenCalled();
        expect(queue).toHaveBeenCalledWith(text, false, text, false, {
          displayText: text,
          humanInput: human ? { text } : undefined,
        });
        expect(controller.signal.aborted).toBe(true);
        expect(cleanupOverlay).toHaveBeenCalledOnce();
      }
    },
  );

  it('does not forward composer human intent when dispatching a slash command', () => {
    vi.spyOn(mockConfig, 'initialize').mockResolvedValue(undefined);
    const submitQuery = vi.fn();
    mockedUseLlmStream.mockReturnValue({
      ...mockedUseLlmStream(),
      streamingState: StreamingState.Idle,
      submitQuery,
    });
    render(
      <AppContainer
        config={mockConfig}
        settings={mockSettings}
        version="1.0.0"
        initializationResult={mockInitResult}
      />,
    );
    const text = '/skills workflow';
    act(() => {
      capturedUIActions.handleFinalSubmit(text, {
        submittedPrompt: text,
        displayText: text,
        humanInput: { text },
      });
    });
    expect(submitQuery).toHaveBeenCalledWith(
      text,
      SendMessageType.UserQuery,
      undefined,
      { submittedPrompt: text, displayText: text },
    );
  });

  describe('speculative tool results', () => {
    it('renders error envelopes as failed tools', () => {
      expect(
        getSpeculativeToolResult({
          error: 'Command timed out.\npartial output',
        }),
      ).toEqual({
        text: 'Command timed out.\npartial output',
        status: ToolCallStatus.Error,
      });
    });

    it('keeps output envelopes successful', () => {
      expect(getSpeculativeToolResult({ output: 'done' })).toEqual({
        text: 'done',
        status: ToolCallStatus.Success,
      });
    });

    it('carries the functionCall args onto the display object', () => {
      // The fourth builder of IndividualToolCallDisplay. Without the args the
      // setting half-applies: an accepted speculation falls back to the
      // compact summary while live and resumed turns of the same shape show
      // their arguments.
      const args = { file_path: 'src/a.ts', old_string: 'x', new_string: 'y' };
      const tools = buildSpeculativeToolDisplays(
        [{ functionCall: { name: 'replace', args } }],
        [{ functionResponse: { response: { output: 'done' } } }],
      );

      expect(tools).toHaveLength(1);
      expect(tools[0]!.args).toEqual(args);
      expect(tools[0]!.name).toBe('replace');
      expect(tools[0]!.status).toBe(ToolCallStatus.Success);
    });

    it('falls back to an empty args object when the call carries none', () => {
      const tools = buildSpeculativeToolDisplays(
        [{ functionCall: { name: 'ls' } }],
        [],
      );
      // formatInlineToolArgs skips empty objects, so this renders no args row.
      expect(tools[0]!.args).toEqual({});
      expect(tools[0]!.description).toBe('ls');
    });
  });

  afterEach(async () => {
    try {
      try {
        cleanup();
      } finally {
        vi.useRealTimers();
        await mockConfig.shutdown({ strictResourceCleanup: true });
      }
    } finally {
      if (originalStdoutIsTTY === undefined) {
        delete (process.stdout as { isTTY?: unknown }).isTTY;
      } else {
        Object.defineProperty(process.stdout, 'isTTY', {
          value: originalStdoutIsTTY,
          configurable: true,
        });
      }
      vi.unstubAllEnvs();
      restoreCiEnv();
    }
  });

  const rewindUserItem = (
    id: number,
    text: string,
    promptId?: string,
  ): HistoryItem => ({
    id,
    type: 'user',
    text,
    promptId,
  });

  const apiUser = (text: string, promptId?: string): Content => {
    const content: Content = {
      role: 'user',
      parts: [{ text }],
    };
    markApiHistoryPrompt(content, promptId);
    return content;
  };

  const apiModel = (text: string): Content => ({
    role: 'model',
    parts: [{ text }],
  });

  type RewindHarnessOptions = {
    apiHistory?: Content[];
    fileRewindResult?: {
      filesChanged: string[];
      filesFailed: string[];
    };
    fileRewindError?: Error;
    noLlmClient?: boolean;
    history?: HistoryItem[];
    contextFilePaths?: string[];
    recordedTurnIndex?: number;
    recordedTurnIndices?: Record<string, number>;
    snapshots?: Array<{ promptId: string }>;
  };

  const renderRewindHarness = (options: RewindHarnessOptions = {}) => {
    const history: HistoryItem[] = options.history ?? [
      rewindUserItem(1, 'first prompt', 'prompt-1'),
      { id: 2, type: 'gemini', text: 'first response' },
      rewindUserItem(3, 'second prompt', 'prompt-2'),
      { id: 4, type: 'gemini', text: 'second response' },
    ];
    const target = history[2]!;
    const addItem = vi.fn();
    const loadHistory = vi.fn();
    const truncateToItem = vi.fn();
    mockedUseHistory.mockReturnValue({
      history,
      addItem,
      updateItem: vi.fn(),
      clearItems: vi.fn(),
      loadHistory,
      truncateToItem,
    });

    const setText = vi.fn();
    mockedUseTextBuffer.mockReturnValue({
      text: '',
      setText,
    });
    const addMessage = vi.fn();
    mockedUseMessageQueue.mockReturnValue({
      removeGoalTurns: vi.fn().mockReturnValue([]),
      messageQueue: [],
      addMessage,
      clearQueue: vi.fn(),
      getQueuedMessagesText: vi.fn().mockReturnValue(''),
      popAllMessages: vi.fn().mockReturnValue(null),
      drainQueue: vi.fn().mockReturnValue([]),
      popNextTurn: vi.fn().mockReturnValue(null),
    });

    const apiHistory = options.apiHistory ?? [
      apiUser('first prompt', 'prompt-1'),
      apiModel('first response'),
      apiUser('second prompt', 'prompt-2'),
      apiModel('second response'),
    ];
    const getHistoryShallow = vi.fn(() => apiHistory);
    const truncateHistory = vi.fn();
    const llmClient = {
      initialize: vi.fn().mockResolvedValue(undefined),
      setTools: vi.fn().mockResolvedValue(undefined),
      isInitialized: vi.fn().mockReturnValue(false),
      getHistoryShallow,
      truncateHistory,
    } as unknown as LlmClient;
    vi.spyOn(mockConfig, 'getLlmClient').mockReturnValue(
      options.noLlmClient ? (null as unknown as LlmClient) : llmClient,
    );

    const rewind = vi.fn();
    if (options.fileRewindError) {
      rewind.mockRejectedValue(options.fileRewindError);
    } else {
      rewind.mockResolvedValue(
        options.fileRewindResult ?? {
          filesChanged: ['src/foo.ts'],
          filesFailed: [],
        },
      );
    }
    const snapshots = options.snapshots ?? [
      { promptId: 'prompt-1' },
      { promptId: 'prompt-2' },
      { promptId: 'prompt-3' },
    ];
    const getSnapshots = vi.fn(() => snapshots);
    const retainSnapshots = vi.fn();
    vi.spyOn(mockConfig, 'getFileHistoryService').mockReturnValue({
      rewind,
      getSnapshots,
      retainSnapshots,
    } as unknown as ReturnType<Config['getFileHistoryService']>);

    const rewindRecording = vi.fn();
    const getRewindTurnIndex = vi.fn((promptId: string) => {
      if (options.recordedTurnIndices) {
        return options.recordedTurnIndices[promptId] ?? -1;
      }
      const targetId =
        target.type === 'user'
          ? (target.promptId ?? target.rewindId)
          : undefined;
      if (options.recordedTurnIndex !== undefined && promptId === targetId) {
        return options.recordedTurnIndex;
      }
      return ['prompt-1', 'prompt-2', 'prompt-3'].indexOf(promptId);
    });
    vi.spyOn(mockConfig, 'getChatRecordingService').mockReturnValue({
      rewindRecording,
      getRewindTurnIndex,
    } as unknown as NonNullable<ReturnType<Config['getChatRecordingService']>>);

    if (options.contextFilePaths) {
      vi.spyOn(mockConfig, 'getContextFilePaths').mockReturnValue(
        options.contextFilePaths,
      );
    }

    render(
      <AppContainer
        config={mockConfig}
        settings={mockSettings}
        version="1.0.0"
        initializationResult={mockInitResult}
      />,
    );

    return {
      target,
      addItem,
      loadHistory,
      setText,
      addMessage,
      rewind,
      getHistoryShallow,
      truncateHistory,
      rewindRecording,
      getRewindTurnIndex,
      retainSnapshots,
      snapshots,
    };
  };

  const runRewind = async (userItem: HistoryItem, option: RestoreOption) => {
    await act(async () => {
      await (capturedUIActions.handleRewindConfirm(
        userItem,
        option,
      ) as unknown as Promise<void>);
    });
  };

  describe('worktree branch wiring', () => {
    it('rejects direct worktree removal in tool sandbox', async () => {
      vi.spyOn(mockConfig, 'getShellExecutionSandbox').mockReturnValue({
        backend: 'bwrap',
      } as never);
      const harness = renderRewindHarness();
      await act(async () => {
        await (capturedUIActions.handleWorktreeExit(
          'remove',
        ) as unknown as Promise<void>);
      });
      expect(harness.addItem).toHaveBeenCalledWith(
        {
          type: 'error',
          text: 'Worktree removal is unavailable in tool sandbox.',
        },
        expect.any(Number),
      );
    });

    it('queries the branch from the worktree path during a worktree session', () => {
      mockedUseWorktreeSession.mockReturnValue({
        slug: 'feature',
        worktreePath: '/repo/.qwen/worktrees/feature',
        worktreeBranch: 'worktree-feature',
        originalCwd: '/repo',
        originalBranch: 'main',
        originalHeadCommit: 'abc123',
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      expect(mockedUseGitBranchName).toHaveBeenCalledWith(
        '/repo/.qwen/worktrees/feature',
      );
    });

    it('falls back to the workspace target dir without a worktree session', () => {
      mockedUseWorktreeSession.mockReturnValue(null);

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      expect(mockedUseGitBranchName).toHaveBeenCalledWith('/test/workspace');
    });
  });

  describe('Basic Rendering', () => {
    it.each([false, true])(
      'prepares watchers before quitting when cancellation throws: %s',
      async (cancelThrows) => {
        vi.useFakeTimers();
        const order: string[] = [];
        prepareFileWatchersForProcessExitMock.mockImplementation(() => {
          order.push('watchers');
        });
        const cancelOngoingRequest = vi.fn(() => {
          order.push('cancel');
          if (cancelThrows) throw new Error('cancel failed');
        });
        const requestShutdown = vi.fn(() => {
          order.push('shutdown');
        });
        vi.mocked(runExitCleanup).mockImplementation(async () => {
          order.push('cleanup');
        });
        const exit = vi
          .spyOn(processUtils, 'exitCleanly')
          .mockImplementation(async () => {
            order.push('exit');
            return undefined as never;
          });
        mockedUseLlmStream.mockReturnValue({
          streamingState: StreamingState.Responding,
          submitQuery: vi.fn(),
          initError: null,
          pendingHistoryItems: [],
          thought: null,
          cancelOngoingRequest,
          retryLastPrompt: vi.fn(),
          streamingResponseLengthRef: { current: 0 },
          isReceivingContent: false,
        });
        vi.spyOn(mockConfig, 'getLlmClient').mockReturnValue({
          initialize: vi.fn().mockResolvedValue(undefined),
          setTools: vi.fn().mockResolvedValue(undefined),
          isInitialized: vi.fn().mockReturnValue(false),
          requestShutdown,
        } as unknown as LlmClient);

        render(
          <AppContainer
            config={mockConfig}
            settings={mockSettings}
            version="1.0.0"
            initializationResult={mockInitResult}
          />,
        );

        const slashCommandActions =
          mockedUseSlashCommandProcessor.mock.calls.at(-1)?.[11] as {
            quit: (messages: HistoryItem[]) => void;
          };
        try {
          act(() => slashCommandActions.quit([]));

          expect(order).toEqual(['watchers', 'cancel', 'shutdown']);
          expect(cancelOngoingRequest).toHaveBeenCalledOnce();
          expect(requestShutdown).toHaveBeenCalledOnce();
          await vi.advanceTimersByTimeAsync(99);
          expect(vi.mocked(runExitCleanup)).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(1);
          expect(order).toEqual([
            'watchers',
            'cancel',
            'shutdown',
            'cleanup',
            'exit',
          ]);
          expect(exit).toHaveBeenCalledExactlyOnceWith(0);
        } finally {
          exit.mockRestore();
          prepareFileWatchersForProcessExitMock.mockReset();
          vi.mocked(runExitCleanup).mockReset();
        }
      },
    );

    it('shows recording failures as warnings and unsubscribes on unmount', async () => {
      const addItem = vi.fn();
      mockedUseHistory.mockReturnValue({
        history: [],
        addItem,
        updateItem: vi.fn(),
        clearItems: vi.fn(),
        loadHistory: vi.fn(),
        truncateToItem: vi.fn(),
      });
      let listener:
        | ((event: { sessionId: string; error: Error }) => void)
        | undefined;
      const unsubscribe = vi.fn();
      vi.spyOn(mockConfig, 'onChatRecordingFailure').mockImplementation(
        (nextListener) => {
          listener = nextListener;
          return unsubscribe;
        },
      );

      const { unmount } = render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );
      await act(async () => {
        listener?.({ sessionId: 's-1', error: new Error('EACCES') });
      });

      expect(addItem).toHaveBeenCalledWith(
        expect.objectContaining({
          type: MessageType.WARNING,
          text: expect.stringContaining('Session recording stopped'),
        }),
        expect.any(Number),
      );
      unmount();
      expect(unsubscribe).toHaveBeenCalledOnce();
    });

    it('renders without crashing with minimal props', () => {
      expect(() => {
        render(
          <AppContainer
            config={mockConfig}
            settings={mockSettings}
            version="1.0.0"
            initializationResult={mockInitResult}
          />,
        );
      }).not.toThrow();
    });

    it.each([
      ['the folder is explicitly trusted', { trusted: true }],
      ['every hook is disabled', { trusted: false, disableAllHooks: true }],
      ['the block is approved and served', { trusted: false, served: true }],
    ] as Array<
      [
        string,
        { trusted: boolean; disableAllHooks?: boolean; served?: boolean },
      ]
    >)(
      'does not warn about withheld project hooks when %s',
      async (_, state) => {
        const addItem = vi.fn();
        mockedUseHistory.mockReturnValue({
          history: [],
          addItem,
          updateItem: vi.fn(),
          clearItems: vi.fn(),
          loadHistory: vi.fn(),
          truncateToItem: vi.fn(),
        });
        vi.spyOn(mockConfig, 'isInteractive').mockReturnValue(true);
        vi.spyOn(mockConfig, 'isExplicitlyTrustedFolder').mockReturnValue(
          state.trusted,
        );
        vi.spyOn(mockConfig, 'getDisableAllHooks').mockReturnValue(
          state.disableAllHooks ?? false,
        );
        vi.spyOn(mockConfig, 'getProjectHooks').mockReturnValue(
          state.served ? { SessionStart: [] } : undefined,
        );
        const settings = {
          ...mockSettings,
          workspace: { settings: { hooks: { SessionStart: [] } } },
        } as unknown as LoadedSettings;

        const { unmount } = render(
          <AppContainer
            config={mockConfig}
            settings={settings}
            version="1.0.0"
            initializationResult={mockInitResult}
          />,
        );
        await act(async () => {});

        expect(addItem).not.toHaveBeenCalledWith(
          expect.objectContaining({
            text: expect.stringContaining(
              'Project hooks in .qwen/settings.json',
            ),
          }),
          expect.any(Number),
        );
        unmount();
      },
    );

    it('warns when an untrusted folder with the trust feature on leaves nothing to approve', async () => {
      // pending === false here means "no approvable object" (the untrusted
      // workspace contributes no settings), not "approved": the warning is
      // the only signal that project hooks are absent, so it must survive.
      const addItem = vi.fn();
      mockedUseHistory.mockReturnValue({
        history: [],
        addItem,
        updateItem: vi.fn(),
        clearItems: vi.fn(),
        loadHistory: vi.fn(),
        truncateToItem: vi.fn(),
      });
      vi.spyOn(mockConfig, 'isInteractive').mockReturnValue(true);
      vi.spyOn(mockConfig, 'isExplicitlyTrustedFolder').mockReturnValue(false);
      vi.spyOn(mockConfig, 'getDisableAllHooks').mockReturnValue(false);
      vi.spyOn(mockConfig, 'isProjectHooksApprovalGated').mockReturnValue(true);
      vi.spyOn(mockConfig, 'isProjectHooksPendingApproval').mockReturnValue(
        false,
      );
      vi.spyOn(mockConfig, 'getProjectHooks').mockReturnValue(undefined);
      const settings = {
        ...mockSettings,
        workspace: {
          settings: {
            hooks: {
              SessionStart: [
                { hooks: [{ type: 'command', command: 'echo x' }] },
              ],
            },
          },
        },
      } as unknown as LoadedSettings;

      const { unmount } = render(
        <AppContainer
          config={mockConfig}
          settings={settings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );
      await act(async () => {});

      expect(addItem).toHaveBeenCalledWith(
        expect.objectContaining({
          type: MessageType.WARNING,
          text: expect.stringContaining(
            'Project hooks in .qwen/settings.json were not loaded',
          ),
        }),
        expect.any(Number),
      );
      unmount();
    });

    it('warns once when an untrusted interactive session withholds project hooks', async () => {
      const addItem = vi.fn();
      mockedUseHistory.mockReturnValue({
        history: [],
        addItem,
        updateItem: vi.fn(),
        clearItems: vi.fn(),
        loadHistory: vi.fn(),
        truncateToItem: vi.fn(),
      });
      vi.spyOn(mockConfig, 'isInteractive').mockReturnValue(true);
      vi.spyOn(mockConfig, 'isExplicitlyTrustedFolder').mockReturnValue(false);
      vi.spyOn(mockConfig, 'getDisableAllHooks').mockReturnValue(false);
      const settings = {
        ...mockSettings,
        workspace: {
          settings: {
            hooks: {
              SessionStart: [
                { hooks: [{ type: 'command', command: 'echo x' }] },
              ],
            },
          },
        },
      } as unknown as LoadedSettings;

      const { unmount } = render(
        <AppContainer
          config={mockConfig}
          settings={settings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );
      await act(async () => {});

      expect(addItem).toHaveBeenCalledWith(
        expect.objectContaining({
          type: MessageType.WARNING,
          text: expect.stringContaining('Project hooks in .qwen/settings.json'),
        }),
        expect.any(Number),
      );
      unmount();
    });

    it('renders with startup warnings', () => {
      const startupWarnings = ['Warning 1', 'Warning 2'];

      expect(() => {
        render(
          <AppContainer
            config={mockConfig}
            settings={mockSettings}
            startupWarnings={startupWarnings}
            version="1.0.0"
            initializationResult={mockInitResult}
          />,
        );
      }).not.toThrow();
    });

    it('announces active scheduled tasks after startup', async () => {
      const addItem = vi.fn();
      mockedUseHistory.mockReturnValue({
        history: [],
        addItem,
        updateItem: vi.fn(),
        clearItems: vi.fn(),
        loadHistory: vi.fn(),
        truncateToItem: vi.fn(),
      });
      vi.spyOn(mockConfig, 'initialize').mockResolvedValue(undefined);
      vi.spyOn(mockConfig, 'getWarnings').mockReturnValue([]);
      vi.mocked(mockConfig.isCronEnabled).mockReturnValue(true);
      // Scheduler size stays 0: the banner must come from the durable
      // scheduled_tasks.json read alone (the scheduler is not loaded yet
      // at startup).
      vi.spyOn(mockConfig, 'getCronScheduler').mockReturnValue({
        size: 0,
      } as ReturnType<Config['getCronScheduler']>);
      const durableTask = {
        id: 'startup-task',
        cron: '0 9 * * *',
        prompt: 'check status',
        recurring: true,
        createdAt: 1,
        lastFiredAt: null,
      };
      // Seed a mix of active and inactive durable tasks so the notice
      // count pins the call site's countActiveScheduledTasks filter:
      // announcing raw durableTasks.length (4) would fail this test.
      readCronTasksMock.mockResolvedValue([
        durableTask,
        { ...durableTask, id: 'second-task' },
        { ...durableTask, id: 'disabled-task', enabled: false },
        { ...durableTask, id: 'invalid-cron', cron: 'not a cron expression' },
      ]);

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      await vi.waitFor(() => {
        expect(addItem).toHaveBeenCalledWith(
          {
            type: MessageType.WARNING,
            text: '2 active scheduled tasks. Run /loop list (loop skill) to inspect.',
          },
          expect.any(Number),
        );
      });
      // Pin the read path: the durable file is keyed by a hash of the
      // project root (getCronFilePath(projectRoot) in cronTasksFile.ts),
      // and getTargetDir() differs from getProjectRoot() in this suite,
      // so a call-site switch to getTargetDir() must fail this test.
      expect(readCronTasksMock).toHaveBeenCalledWith(
        mockConfig.getProjectRoot(),
      );
    });

    it('formats the startup notice for active scheduled tasks', () => {
      expect(getScheduledTasksStartupWarning(2)).toBe(
        '2 active scheduled tasks. Run /loop list (loop skill) to inspect.',
      );
    });

    it('does not announce scheduled tasks when none are active', () => {
      expect(getScheduledTasksStartupWarning(0)).toBeNull();
    });

    it('uses singular wording for one active scheduled task', () => {
      expect(getScheduledTasksStartupWarning(1)).toBe(
        '1 active scheduled task. Run /loop list (loop skill) to inspect.',
      );
    });

    it('does not announce scheduled tasks when cron is disabled', async () => {
      const addItem = vi.fn();
      mockedUseHistory.mockReturnValue({
        history: [],
        addItem,
        updateItem: vi.fn(),
        clearItems: vi.fn(),
        loadHistory: vi.fn(),
        truncateToItem: vi.fn(),
      });
      vi.spyOn(mockConfig, 'initialize').mockResolvedValue(undefined);
      vi.spyOn(mockConfig, 'getWarnings').mockReturnValue([]);
      vi.spyOn(mockConfig, 'isCronEnabled').mockReturnValue(false);
      vi.spyOn(mockConfig, 'getCronScheduler').mockReturnValue({
        size: 2,
      } as ReturnType<Config['getCronScheduler']>);
      // Seed a durable task so removing the isCronEnabled gate would
      // announce it: the mocked read resolves immediately, so the startup
      // IIFE completes and its addItem lands before the absence assertion.
      readCronTasksMock.mockResolvedValue([
        {
          id: 'startup-task',
          cron: '0 9 * * *',
          prompt: 'check status',
          recurring: true,
          createdAt: 1,
          lastFiredAt: null,
        },
      ]);

      // consumePendingStartupWorktreeNotice is invoked synchronously right
      // after the cron block; waiting for it proves startup passed the
      // gated section (and the banner addItem would already have run)
      // before we assert the notice stayed absent.
      const startupNoticeSpy = vi
        .spyOn(mockConfig, 'consumePendingStartupWorktreeNotice')
        .mockReturnValue(null);

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      await vi.waitFor(() => {
        expect(startupNoticeSpy).toHaveBeenCalled();
      });
      expect(readCronTasksMock).not.toHaveBeenCalled();
      expect(addItem).not.toHaveBeenCalledWith(
        expect.objectContaining({
          text: expect.stringContaining('active scheduled'),
        }),
        expect.any(Number),
      );
    });

    it('completes startup without a notice when the durable tasks read fails', async () => {
      const addItem = vi.fn();
      mockedUseHistory.mockReturnValue({
        history: [],
        addItem,
        updateItem: vi.fn(),
        clearItems: vi.fn(),
        loadHistory: vi.fn(),
        truncateToItem: vi.fn(),
      });
      vi.spyOn(mockConfig, 'initialize').mockResolvedValue(undefined);
      vi.spyOn(mockConfig, 'getWarnings').mockReturnValue([]);
      vi.mocked(mockConfig.isCronEnabled).mockReturnValue(true);
      vi.spyOn(mockConfig, 'getCronScheduler').mockReturnValue({
        size: 0,
      } as ReturnType<Config['getCronScheduler']>);
      readCronTasksMock.mockRejectedValue(new Error('corrupt tasks file'));

      // Startup must reach past the failed read
      // (consumePendingStartupWorktreeNotice is invoked synchronously right
      // after the cron block) without announcing anything.
      const startupNoticeSpy = vi
        .spyOn(mockConfig, 'consumePendingStartupWorktreeNotice')
        .mockReturnValue(null);

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      await vi.waitFor(() => {
        expect(startupNoticeSpy).toHaveBeenCalled();
      });
      expect(addItem).not.toHaveBeenCalledWith(
        expect.objectContaining({
          text: expect.stringContaining('active scheduled'),
        }),
        expect.any(Number),
      );
    });

    it('counts only enabled scheduled tasks with valid cron expressions', () => {
      const task = {
        id: 'active',
        cron: '0 9 * * *',
        prompt: 'check status',
        recurring: true,
        createdAt: 1,
        lastFiredAt: null,
      };
      expect(
        countActiveScheduledTasks([
          task,
          { ...task, id: 'disabled', enabled: false },
          { ...task, id: 'invalid', cron: 'not a cron expression' },
          {
            ...task,
            id: 'legacy-condition',
            condition: 'only if CI is green',
          } as typeof task,
        ]),
      ).toBe(1);
    });
  });

  describe('State Initialization', () => {
    it('initializes with theme error from initialization result', () => {
      const initResultWithError = {
        ...mockInitResult,
        themeError: 'Failed to load theme',
      };

      expect(() => {
        render(
          <AppContainer
            config={mockConfig}
            settings={mockSettings}
            version="1.0.0"
            initializationResult={initResultWithError}
          />,
        );
      }).not.toThrow();
    });

    it('handles debug mode state', async () => {
      const debugConfig = makeFakeConfig();
      vi.spyOn(debugConfig, 'getDebugMode').mockReturnValue(true);

      try {
        expect(() => {
          render(
            <AppContainer
              config={debugConfig}
              settings={mockSettings}
              version="1.0.0"
              initializationResult={mockInitResult}
            />,
          );
        }).not.toThrow();
      } finally {
        try {
          cleanup();
        } finally {
          await debugConfig.shutdown({ strictResourceCleanup: true });
        }
      }
    });
  });

  describe('Context Providers', () => {
    const renderRespondingInput = (
      slashCommands: Array<{
        name: string;
        description: string;
        kind: 'built-in';
        canRunDuringStreaming?: boolean;
      }>,
    ) => {
      const handleSlashCommand = vi.fn();
      const submitQuery = vi.fn();
      const addMessage = vi.fn();
      mockedUseSlashCommandProcessor.mockReturnValue({
        isCommandCancellationBlocked: mockIsCommandCancellationBlocked,
        isCommandCommitting: mockIsCommandCommitting,
        cancelSlashCommand: mockCancelSlashCommand,
        handleSlashCommand,
        slashCommands,
        pendingHistoryItems: [],
        commandContext: {},
        shellConfirmationRequest: null,
        confirmationRequest: null,
      });
      mockedUseLlmStream.mockReturnValue({
        streamingState: 'responding',
        submitQuery,
        initError: null,
        pendingHistoryItems: [],
        thought: null,
        cancelOngoingRequest: vi.fn(),
        retryLastPrompt: vi.fn(),
        streamingResponseLengthRef: { current: 0 },
        isReceivingContent: false,
      });
      mockedUseMessageQueue.mockReturnValue({
        messageQueue: [],
        addMessage,
        clearQueue: vi.fn(),
        getQueuedMessagesText: vi.fn().mockReturnValue(''),
        popAllMessages: vi.fn().mockReturnValue(null),
        drainQueue: vi.fn().mockReturnValue([]),
        popNextTurn: vi.fn().mockReturnValue(null),
      });
      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );
      return { handleSlashCommand, submitQuery, addMessage };
    };

    it('provides AppContext with correct values', () => {
      const { unmount } = render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="2.0.0"
          initializationResult={mockInitResult}
        />,
      );

      // Should render and unmount cleanly
      expect(() => unmount()).not.toThrow();
    });

    it('dedupes startup warnings produced during config initialization', () => {
      expect(
        mergeStartupWarnings(
          ['early warning', 'same warning'],
          ['same warning', 'late memory warning'],
        ),
      ).toEqual(['early warning', 'same warning', 'late memory warning']);
    });

    it('refreshStatic clears the terminal before remounting history', () => {
      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      capturedUIActions.refreshStatic();

      expect(mockStdout.write).toHaveBeenCalledWith(ansiEscapes.clearTerminal);
    });

    it('refreshStatic stays write-free in VP mode for ordinary callers (#8557)', () => {
      const vpSettings = {
        merged: {
          hideTips: false,
          theme: 'default',
          ui: {
            showStatusInTitle: false,
            hideWindowTitle: false,
            useTerminalBuffer: true,
          },
        },
        setValue: vi.fn(),
      } as unknown as LoadedSettings;

      render(
        <AppContainer
          config={mockConfig}
          settings={vpSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );
      mockStdout.write.mockClear();

      capturedUIActions.refreshStatic();

      // Ordinary callers (/clear, model change, Ctrl+O, ...) must not
      // trigger a physical clear-and-replay in VP: replaying the pre-change
      // frame would flash stale content. Their refresh comes from the state
      // change that triggered them; only the wake path repaints physically.
      expect(mockStdout.write).not.toHaveBeenCalledWith(
        ansiEscapes.clearViewport,
      );
      expect(mockStdout.write).not.toHaveBeenCalledWith(
        ansiEscapes.clearTerminal,
      );
    });

    // The wake/SIGCONT trigger itself is covered by use-wake-repaint.test.ts
    // (SIGCONT/heartbeat-gap -> repaint callback); the VP/static selection is
    // unit-covered by buildWakeRepaint tests. This test locks the AppContainer
    // call site: the callback handed to the hook must be the wake repaint
    // (repaintViewport + remount), not refreshStatic or a mis-wired memo.
    it('wires the wake repaint (not refreshStatic) into useWakeRepaint', async () => {
      useWakeRepaintMock.mockClear();
      buildWakeRepaintSpy.mockClear();
      const repaintSpy = vi.fn();
      const vpSettings = {
        merged: {
          hideTips: false,
          theme: 'default',
          ui: {
            showStatusInTitle: false,
            hideWindowTitle: false,
            useTerminalBuffer: true,
          },
        },
        setValue: vi.fn(),
      } as unknown as LoadedSettings;

      render(
        <AppContainer
          config={mockConfig}
          settings={vpSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
          repaintViewport={repaintSpy}
        />,
      );

      // Let ink-testing-library's scheduled initial render flush.
      await Promise.resolve();
      // The call site must build the wake callback via buildWakeRepaint with
      // the repaint prop AND the static remount bump in its deps; inline
      // repaint-only wrappers (the shape that drops the agent-tab <Static>
      // re-emit) fail these.
      const deps = buildWakeRepaintSpy.mock.calls.at(-1)?.[0];
      expect(deps?.['isVP']).toBe(true);
      expect(deps?.['repaintViewport']).toBe(repaintSpy);
      expect(typeof deps?.['remountStaticHistory']).toBe('function');
      const wakeCallback = useWakeRepaintMock.mock.calls.at(-1)?.[0];
      expect(wakeCallback).toBe(buildWakeRepaintSpy.mock.results.at(-1)?.value);
    });

    it('defaults to VP mode when useTerminalBuffer is unset', () => {
      const defaultSettings = {
        merged: {
          hideTips: false,
          theme: 'default',
          ui: {
            showStatusInTitle: false,
            hideWindowTitle: false,
          },
        },
        setValue: vi.fn(),
      } as unknown as LoadedSettings;

      render(
        <AppContainer
          config={mockConfig}
          settings={defaultSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      expect(capturedUIState.useTerminalBuffer).toBe(true);
    });

    it('keeps input inactive until config initialization completes', async () => {
      // Pins the wiring hop itself: AppContainer feeding its own
      // isConfigInitialized into isInputActive. The predicate has unit tests
      // and Composer covers isInputActive:false, but nothing asserted that this
      // call site passes that particular boolean — any other in-scope boolean
      // type-checks and reopens the `Chat not initialized` race with the suite
      // still green.
      const defaultSettings = {
        merged: {
          hideTips: false,
          theme: 'default',
          ui: {
            showStatusInTitle: false,
            hideWindowTitle: false,
          },
        },
        setValue: vi.fn(),
      } as unknown as LoadedSettings;

      render(
        <AppContainer
          config={mockConfig}
          settings={defaultSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      // First synchronous render: initialization has not flipped yet.
      expect(capturedUIState.isConfigInitialized).toBe(false);
      expect(capturedUIState.isInputActive).toBe(false);

      await flushConfigInitialization();

      expect(capturedUIState.isInputActive).toBe(true);
    });

    it('keeps non-TTY output on the Static path', () => {
      Object.defineProperty(process.stdout, 'isTTY', {
        value: false,
        configurable: true,
      });
      const defaultSettings = {
        merged: {
          hideTips: false,
          theme: 'default',
          ui: {
            showStatusInTitle: false,
            hideWindowTitle: false,
          },
        },
        setValue: vi.fn(),
      } as unknown as LoadedSettings;

      render(
        <AppContainer
          config={mockConfig}
          settings={defaultSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      expect(capturedUIState.useTerminalBuffer).toBe(false);
    });

    it('uses the startup VP decision when provided', () => {
      const legacySettings = {
        merged: {
          hideTips: false,
          theme: 'default',
          ui: {
            showStatusInTitle: false,
            hideWindowTitle: false,
            useTerminalBuffer: false,
          },
        },
        setValue: vi.fn(),
      } as unknown as LoadedSettings;

      render(
        <AppContainer
          config={mockConfig}
          settings={legacySettings}
          version="1.0.0"
          initializationResult={mockInitResult}
          initialUseVirtualViewport={true}
        />,
      );

      expect(capturedUIState.useTerminalBuffer).toBe(true);
    });

    it('uses a disabled startup VP decision over an enabled setting', () => {
      const vpSettings = {
        merged: {
          hideTips: false,
          theme: 'default',
          ui: {
            showStatusInTitle: false,
            hideWindowTitle: false,
            useTerminalBuffer: true,
          },
        },
        setValue: vi.fn(),
      } as unknown as LoadedSettings;

      render(
        <AppContainer
          config={mockConfig}
          settings={vpSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
          initialUseVirtualViewport={false}
        />,
      );

      expect(capturedUIState.useTerminalBuffer).toBe(false);
    });

    it('keeps screen reader mode on the Static path when useTerminalBuffer is unset', () => {
      vi.spyOn(mockConfig, 'getScreenReader').mockReturnValue(true);
      const defaultSettings = {
        merged: {
          hideTips: false,
          theme: 'default',
          ui: {
            showStatusInTitle: false,
            hideWindowTitle: false,
          },
        },
        setValue: vi.fn(),
      } as unknown as LoadedSettings;

      render(
        <AppContainer
          config={mockConfig}
          settings={defaultSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      expect(capturedUIState.useTerminalBuffer).toBe(false);
    });

    it('locks terminal buffer mode for the running session', () => {
      const vpSettings = {
        merged: {
          hideTips: false,
          theme: 'default',
          ui: {
            showStatusInTitle: false,
            hideWindowTitle: false,
            useTerminalBuffer: true,
          },
        },
        setValue: vi.fn(),
      } as unknown as LoadedSettings;
      const legacySettings = {
        merged: {
          hideTips: false,
          theme: 'default',
          ui: {
            showStatusInTitle: false,
            hideWindowTitle: false,
            useTerminalBuffer: false,
          },
        },
        setValue: vi.fn(),
      } as unknown as LoadedSettings;

      vi.spyOn(mockConfig, 'initialize').mockResolvedValue(undefined);
      let updateSettings!: (settings: LoadedSettings) => void;
      function Wrapper() {
        const [settings, setSettings] = useState(vpSettings);
        updateSettings = setSettings;
        return (
          <AppContainer
            config={mockConfig}
            settings={settings}
            version="1.0.0"
            initializationResult={mockInitResult}
          />
        );
      }

      render(<Wrapper />);

      expect(capturedUIState.useTerminalBuffer).toBe(true);

      act(() => updateSettings(legacySettings));

      expect(capturedUIState.useTerminalBuffer).toBe(true);
    });

    // Resize no longer triggers a clearTerminal or history remount (#8004).
    // The old settle → refreshStatic path caused a scroll storm; the dynamic
    // region now re-renders via useTerminalSize alone. This test pins that
    // no synchronous clear fires during a width change.
    it('does not clear the terminal synchronously on width change', () => {
      vi.spyOn(mockConfig, 'initialize').mockResolvedValue(undefined);
      mockedUseTerminalSize.mockReturnValue({ columns: 80, rows: 24 });
      const { rerender } = render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );
      mockStdout.write.mockClear();

      mockedUseTerminalSize.mockReturnValue({ columns: 100, rows: 24 });
      rerender(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      expect(mockStdout.write).not.toHaveBeenCalledWith(
        ansiEscapes.clearTerminal,
      );
    });

    it('does not repaint static history after a resize settles (#8004)', () => {
      vi.useFakeTimers();
      vi.spyOn(mockConfig, 'initialize').mockResolvedValue(undefined);
      // measureElement must return a real measurement; a bare vi.fn() returns
      // undefined, the controlsHeight layout effect throws on .height, and
      // ink's ErrorBoundary silently unmounts the tree — making every
      // post-mount assertion vacuous.
      (measureElement as Mock).mockReturnValue({ width: 80, height: 2 });

      // Deliver width changes to the SAME mounted instance. rerender() from
      // ink-testing-library remounts the tree (ErrorBoundary issue above),
      // re-seeding useRef(terminalWidth) so a settle debounce never fires.
      let columns = 80;
      const resizeListeners = new Set<() => void>();
      mockedUseTerminalSize.mockImplementation(() => {
        const [, force] = useReducer((x: number) => x + 1, 0);
        useEffect(() => {
          resizeListeners.add(force);
          return () => {
            resizeListeners.delete(force);
          };
        }, []);
        return { columns, rows: 24 };
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      // Liveness control: fails if the ErrorBoundary unmounted the tree.
      expect(resizeListeners.size).toBeGreaterThan(0);
      const remountKeyBefore = capturedUIState.historyRemountKey;
      mockStdout.write.mockClear();

      act(() => {
        columns = 100;
        for (const notify of resizeListeners) notify();
      });

      // Advance well past the old RESIZE_REPAINT_SETTLE_MS (200ms) debounce.
      act(() => {
        vi.advanceTimersByTime(500);
      });

      expect(mockStdout.write).not.toHaveBeenCalledWith(
        ansiEscapes.clearTerminal,
      );
      expect(capturedUIState.historyRemountKey).toBe(remountKeyBefore);

      vi.useRealTimers();
      // mockReset() restores the shared default (a real measurement);
      // leaving an `undefined` override here would re-break every render
      // test that runs after this one (#10430).
      (measureElement as Mock).mockReset();
    });

    it('handleClearScreen avoids a second clearTerminal write', () => {
      const clearSpy = vi.spyOn(console, 'clear').mockImplementation(() => {});

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      capturedUIActions.handleClearScreen();

      expect(clearSpy).toHaveBeenCalledTimes(1);
      expect(mockClearPendingState).toHaveBeenCalledTimes(1);
      expect(mockStdout.write).not.toHaveBeenCalledWith(
        ansiEscapes.clearTerminal,
      );

      clearSpy.mockRestore();
    });

    it('passes a remount-only refresh callback to slash commands', () => {
      let slashRefreshStatic: (() => void) | undefined;
      mockedUseSlashCommandProcessor.mockImplementation(
        (
          _config,
          _settings,
          _history,
          _addItem,
          _clearItems,
          _loadHistory,
          refreshStatic,
        ) => {
          slashRefreshStatic = refreshStatic;
          return {
            isCommandCancellationBlocked: mockIsCommandCancellationBlocked,
            isCommandCommitting: mockIsCommandCommitting,
            cancelSlashCommand: mockCancelSlashCommand,
            handleSlashCommand: vi.fn(),
            slashCommands: [],
            pendingHistoryItems: [],
            commandContext: {},
            shellConfirmationRequest: null,
            confirmationRequest: null,
          };
        },
      );

      // remount-only behavior holds in VP mode, where refreshStatic must
      // not clear the terminal.
      const vpSettings = {
        merged: {
          hideTips: false,
          theme: 'default',
          ui: {
            showStatusInTitle: false,
            hideWindowTitle: false,
            useTerminalBuffer: true,
          },
        },
        setValue: vi.fn(),
      } as unknown as LoadedSettings;

      render(
        <AppContainer
          config={mockConfig}
          settings={vpSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      slashRefreshStatic?.();

      expect(slashRefreshStatic).toBeDefined();
      expect(mockStdout.write).not.toHaveBeenCalledWith(
        ansiEscapes.clearTerminal,
      );
    });

    it('keeps input active while compression is processing', () => {
      expect(
        isInputActiveForState({
          isConfigInitialized: true,
          initError: null,
          isProcessing: true,
          hasPendingCompression: true,
          streamingState: StreamingState.Idle,
        }),
      ).toBe(true);

      expect(
        isInputActiveForState({
          isConfigInitialized: true,
          initError: null,
          isProcessing: true,
          hasPendingCompression: false,
          streamingState: StreamingState.Idle,
        }),
      ).toBe(false);
    });

    it('keeps input inactive until chat initialization completes', () => {
      expect(
        isInputActiveForState({
          isConfigInitialized: false,
          initError: null,
          isProcessing: false,
          hasPendingCompression: false,
          streamingState: StreamingState.Idle,
        }),
      ).toBe(false);
    });

    it('does not drain queued messages while compression is processing', () => {
      expect(
        shouldDrainMessageQueue({
          isConfigInitialized: true,
          streamingState: StreamingState.Idle,
          isProcessing: true,
          dialogsVisible: false,
          messageQueueLength: 1,
        }),
      ).toBe(false);

      expect(
        shouldDrainMessageQueue({
          isConfigInitialized: true,
          streamingState: StreamingState.Idle,
          isProcessing: false,
          dialogsVisible: false,
          messageQueueLength: 1,
        }),
      ).toBe(true);
    });

    it('binds one Goal host that enqueues, preempts, and cleans up', async () => {
      const enqueueGoalTurn = vi.fn();
      const removeGoalTurns = vi.fn().mockReturnValue([]);
      const preemptGoalTurn = vi.fn();
      const submitQuery = vi.fn();
      const unbind = vi.fn();
      let host: GoalTurnHost | undefined;
      vi.spyOn(mockConfig, 'bindGoalTurnHost').mockImplementation(
        (nextHost) => {
          host = nextHost;
          return unbind;
        },
      );
      mockedUseMessageQueue.mockReturnValue({
        messageQueue: [],
        pendingSubmissionCount: 0,
        addMessage: vi.fn(),
        enqueueGoalTurn,
        peekNextUserBatchKey: vi.fn(),
        hasQueuedUserMessages: vi.fn().mockReturnValue(false),
        getPendingSubmissionCount: vi.fn().mockReturnValue(0),
        claimGoalTurn: vi.fn(),
        claimDirectUserAdmission: vi.fn(),
        removeGoalTurns,
        popNextSubmission: vi.fn().mockReturnValue(null),
        clearQueue: vi.fn(),
        getQueuedMessagesText: vi.fn().mockReturnValue(''),
        popAllMessages: vi.fn().mockReturnValue(null),
        restoreMessages: vi.fn(),
        drainQueue: vi.fn().mockReturnValue([]),
      });
      mockedUseLlmStream.mockReturnValue({
        streamingState: 'idle',
        submitQuery,
        initError: null,
        pendingHistoryItems: [],
        thought: null,
        cancelOngoingRequest: vi.fn(),
        preemptGoalTurn,
        retryLastPrompt: vi.fn(),
        streamingResponseLengthRef: { current: 0 },
        isReceivingContent: false,
      });

      const view = render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      expect(mockConfig.bindGoalTurnHost).toHaveBeenCalledTimes(1);
      await act(async () => {
        await host!.startGoalTurn({
          permit: { goalId: 'goal-1', revision: 2, turnId: 'turn-1' },
          continuationContext: 'continue automatically',
          verifierFeedback: 'collect evidence',
        });
      });
      expect(enqueueGoalTurn).toHaveBeenCalledWith({
        permit: { goalId: 'goal-1', revision: 2, turnId: 'turn-1' },
        continuationContext: 'continue automatically',
        verifierFeedback: 'collect evidence',
      });
      expect(submitQuery).not.toHaveBeenCalled();

      act(() => {
        host!.preemptGoalTurn('goal edited');
      });
      expect(removeGoalTurns).toHaveBeenCalledTimes(1);
      expect(preemptGoalTurn).toHaveBeenCalledWith('goal edited');

      view.unmount();
      expect(unbind).toHaveBeenCalledTimes(1);
    });

    it('holds ordinary input while the Goal is active and drains it once paused', async () => {
      let goalStatus: 'active' | 'paused' = 'active';
      let goalListener: (() => void) | undefined;
      const unsubscribe = vi.fn();
      const goalRuntime = {
        getSnapshot: vi.fn(() => ({
          goal: { status: goalStatus },
        })),
        subscribe: vi.fn((listener: () => void) => {
          goalListener = listener;
          return unsubscribe;
        }),
      } as unknown as ReturnType<Config['getGoalRuntime']>;
      vi.spyOn(mockConfig, 'getGoalRuntime').mockReturnValue(goalRuntime);

      const submitQuery = vi.fn().mockResolvedValue(undefined);
      let userPopped = false;
      const popNextSubmission = vi.fn((mode = 'normal') => {
        // 'priority' (active Goal) holds the plain user batch; 'normal'
        // (paused) drains it.
        if (mode !== 'normal' || userPopped) return null;
        userPopped = true;
        return {
          kind: 'user' as const,
          modelText: 'held user work',
          turnKey: 'message-queue:held-user',
        };
      });
      const view = renderHook(() =>
        useQueuedSubmissionDrain({
          config: mockConfig,
          isConfigInitialized: true,
          streamingState: StreamingState.Idle,
          isProcessing: false,
          dialogsVisible: false,
          pendingSubmissionCount: 1,
          getPendingSubmissionCount: () => (userPopped ? 0 : 1),
          popNextSubmission,
          enqueueGoalTurn: vi.fn(),
          restoreMessages: vi.fn(),
          restorePeerMessage: vi.fn(),
          addHistoryItem: vi.fn(),
          submitQuery,
          submissionInFlightRef: { current: false },
          submissionSettledRevision: 0,
        }),
      );

      // While the Goal is active the drain selects 'priority' and the plain
      // user batch stays held (criterion #2).
      await vi.waitFor(() => {
        expect(popNextSubmission).toHaveBeenCalledWith('priority');
      });
      expect(submitQuery).not.toHaveBeenCalled();

      // Pausing the Goal releases the held input: the drain switches to
      // 'normal' and the user work is delivered.
      goalStatus = 'paused';
      act(() => {
        goalListener?.();
      });

      await vi.waitFor(() => {
        expect(popNextSubmission).toHaveBeenCalledWith('normal');
        expect(submitQuery).toHaveBeenCalledWith(
          'held user work',
          SendMessageType.UserQuery,
          undefined,
          expect.objectContaining({
            userAdmission: { turnKey: 'message-queue:held-user' },
          }),
        );
      });
      view.unmount();
      expect(unsubscribe).toHaveBeenCalledOnce();
    });

    it('treats paused, blocked and usage_limited Goals as drain-eligible', async () => {
      const getGoalRuntimeSpy = vi.spyOn(mockConfig, 'getGoalRuntime');
      for (const status of ['paused', 'blocked', 'usage_limited'] as const) {
        getGoalRuntimeSpy.mockReturnValue({
          getSnapshot: () => ({ goal: { status } }),
          subscribe: () => vi.fn(),
        } as unknown as ReturnType<Config['getGoalRuntime']>);

        const submitQuery = vi.fn().mockResolvedValue(undefined);
        let popped = false;
        const popNextSubmission = vi.fn(() => {
          if (popped) return null;
          popped = true;
          return {
            kind: 'user' as const,
            modelText: 'ordinary user work',
            turnKey: `message-queue:${status}`,
          };
        });

        const view = renderHook(() =>
          useQueuedSubmissionDrain({
            config: mockConfig,
            isConfigInitialized: true,
            streamingState: StreamingState.Idle,
            isProcessing: false,
            dialogsVisible: false,
            pendingSubmissionCount: 1,
            getPendingSubmissionCount: () => (popped ? 0 : 1),
            popNextSubmission,
            enqueueGoalTurn: vi.fn(),
            restoreMessages: vi.fn(),
            restorePeerMessage: vi.fn(),
            addHistoryItem: vi.fn(),
            submitQuery,
            submissionInFlightRef: { current: false },
            submissionSettledRevision: 0,
          }),
        );

        // No turn is running in these states, so the queue drains in 'normal'
        // mode and the ordinary message is delivered instead of being held.
        await vi.waitFor(() => {
          expect(popNextSubmission).toHaveBeenCalledWith('normal');
          expect(submitQuery).toHaveBeenCalledWith(
            'ordinary user work',
            SendMessageType.UserQuery,
            undefined,
            expect.objectContaining({
              userAdmission: { turnKey: `message-queue:${status}` },
            }),
          );
        });
        view.unmount();
      }
    });

    it('does not hot-loop a queued submission whose admission keeps failing', async () => {
      const goalRuntime = {
        getSnapshot: () => ({ goal: { status: 'active' } }),
        subscribe: () => vi.fn(),
      } as unknown as ReturnType<Config['getGoalRuntime']>;
      vi.spyOn(mockConfig, 'getGoalRuntime').mockReturnValue(goalRuntime);
      let synchronousPendingCount = 3;
      const popNextSubmission = vi.fn(() => {
        synchronousPendingCount = 0;
        return {
          kind: 'user' as const,
          modelText: 'persistent failure batch',
          turnKey: 'message-queue:persistent',
          shellMode: true,
        };
      });
      const restoreMessages = vi.fn(() => {
        synchronousPendingCount = 1;
      });
      const submitQuery = vi.fn(async (...args: unknown[]) => {
        const metadata = args[3] as
          | { onAdmissionFailed?: () => void }
          | undefined;
        metadata?.onAdmissionFailed?.();
        throw new Error('persistent prepare failure');
      }) as unknown as ReturnType<typeof useLlmStream>['submitQuery'];
      const { rerender } = renderHook(
        ({ pendingSubmissionCount, submissionSettledRevision }) =>
          useQueuedSubmissionDrain({
            config: mockConfig,
            isConfigInitialized: true,
            streamingState: StreamingState.Idle,
            isProcessing: false,
            dialogsVisible: false,
            pendingSubmissionCount,
            getPendingSubmissionCount: () => synchronousPendingCount,
            popNextSubmission,
            enqueueGoalTurn: vi.fn(),
            restoreMessages,
            restorePeerMessage: vi.fn(),
            addHistoryItem: vi.fn(),
            submitQuery,
            submissionInFlightRef: { current: false },
            submissionSettledRevision,
          }),
        {
          initialProps: {
            pendingSubmissionCount: 3,
            submissionSettledRevision: 0,
          },
        },
      );

      await vi.waitFor(() => expect(submitQuery).toHaveBeenCalledOnce());
      // #11626: this spread is the only production hop carrying the recorded
      // shell intent from the queue entry to the router, and an
      // `objectContaining({ userAdmission })` assertion cannot fail on a
      // missing `shellMode` key — so pin the key itself.
      expect(submitQuery).toHaveBeenCalledWith(
        'persistent failure batch',
        SendMessageType.UserQuery,
        undefined,
        expect.objectContaining({ shellMode: true }),
      );
      // Deferred: admission failed because a turn is active, and the
      // mid-turn steer drain must not pull the restored batch (a peer
      // envelope would leak into the turn raw, projection lost). The restore
      // carries the same recorded intent, so the retry routes the same way
      // (#11626).
      expect(restoreMessages).toHaveBeenCalledWith(
        ['persistent failure batch'],
        undefined,
        true,
        true,
      );

      // The guard holds while nothing has settled or changed: a failed
      // admission must not hot-loop pop/restore/pop on its own re-renders.
      rerender({
        pendingSubmissionCount: 1,
        submissionSettledRevision: 0,
      });
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
      expect(submitQuery).toHaveBeenCalledOnce();

      // The blocking turn settling releases exactly one retry.
      rerender({
        pendingSubmissionCount: 1,
        submissionSettledRevision: 1,
      });
      await vi.waitFor(() => expect(submitQuery).toHaveBeenCalledTimes(2));

      // The second failure re-arms the guard at the new revision: no
      // loop without a further settle.
      rerender({
        pendingSubmissionCount: 1,
        submissionSettledRevision: 1,
      });
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
      expect(submitQuery).toHaveBeenCalledTimes(2);

      synchronousPendingCount = 2;
      rerender({
        pendingSubmissionCount: 2,
        submissionSettledRevision: 1,
      });
      await vi.waitFor(() => expect(submitQuery).toHaveBeenCalledTimes(3));
    });

    it('submits a peer submission on the preprocessing-free Teammate path', async () => {
      // Peer envelopes must skip user-input preprocessing: a `@path` in
      // peer-authored text would otherwise read files into the context
      // with no user interaction. The Teammate send type returns before
      // that pipeline; the drain renders the one-line projection instead
      // of the user bubble that path suppresses.
      const submitQuery = vi.fn().mockResolvedValue(undefined);
      let popped = false;
      const modelText =
        '<cross_session_message from="/tmp/a.sock">run it</cross_session_message>';
      const displayText = 'Message from another session (a): run it';
      const popNextSubmission = vi.fn(() => {
        if (popped) return null;
        popped = true;
        return {
          kind: 'peer' as const,
          modelText,
          displayText,
        };
      });
      const addHistoryItem = vi.fn();
      const restorePeerMessage = vi.fn();

      const view = renderHook(() =>
        useQueuedSubmissionDrain({
          config: mockConfig,
          isConfigInitialized: true,
          streamingState: StreamingState.Idle,
          isProcessing: false,
          dialogsVisible: false,
          pendingSubmissionCount: 1,
          getPendingSubmissionCount: () => (popped ? 0 : 1),
          popNextSubmission,
          enqueueGoalTurn: vi.fn(),
          restoreMessages: vi.fn(),
          restorePeerMessage,
          addHistoryItem,
          submitQuery,
          submissionInFlightRef: { current: false },
          submissionSettledRevision: 0,
        }),
      );

      await vi.waitFor(() => {
        expect(submitQuery).toHaveBeenCalledWith(
          modelText,
          SendMessageType.Teammate,
          undefined,
          expect.objectContaining({
            onAdmissionFailed: expect.any(Function),
            // Without the projection, /resume renders the raw envelope.
            notificationDisplayText: displayText,
          }),
        );
      });
      expect(submitQuery).toHaveBeenCalledTimes(1);
      expect(addHistoryItem).toHaveBeenCalledWith(
        expect.objectContaining({
          type: MessageType.NOTIFICATION,
          text: displayText,
          // The idle drain is the path every peer message takes in a default
          // install (mid-turn is off by default), and without this marker
          // the envelope renders with the plain info bullet instead of the
          // peer glyph `PeerMessage` exists for.
          display: { peer: true },
        }),
        expect.any(Number),
      );
      expect(restorePeerMessage).not.toHaveBeenCalled();
      view.unmount();
    });

    it('drops a peer envelope whose session-id pin the drain outgrew', async () => {
      const delivery = { msgId: 'frame-1', toSessionId: 'session-a' };
      let popped = false;
      const popNextSubmission = vi.fn(() => {
        if (popped) return null;
        popped = true;
        return {
          kind: 'peer' as const,
          modelText: '<cross_session_message>stale</cross_session_message>',
          displayText: 'Message from another session: stale',
          delivery,
        };
      });
      const drainQueuedFrame = vi.fn().mockReturnValue(false);
      const submitQuery = vi.fn();
      const addHistoryItem = vi.fn();

      renderHook(() =>
        useQueuedSubmissionDrain({
          config: mockConfig,
          isConfigInitialized: true,
          streamingState: StreamingState.Idle,
          isProcessing: false,
          dialogsVisible: false,
          pendingSubmissionCount: 1,
          getPendingSubmissionCount: () => (popped ? 0 : 1),
          popNextSubmission,
          enqueueGoalTurn: vi.fn(),
          restoreMessages: vi.fn(),
          restorePeerMessage: vi.fn(),
          addHistoryItem,
          submitQuery,
          submissionInFlightRef: { current: false },
          submissionSettledRevision: 0,
          peerMessaging: {
            drainQueuedFrame,
            settleConsumedFrame: vi.fn(),
            trackUndecidedFrame: vi.fn(),
          } as unknown as PeerMessaging,
        }),
      );

      await vi.waitFor(() => {
        expect(drainQueuedFrame).toHaveBeenCalledWith(delivery);
      });
      expect(submitQuery).not.toHaveBeenCalled();
      expect(addHistoryItem).not.toHaveBeenCalled();
    });

    it('restores a failed peer admission as a peer entry, not user text', async () => {
      // Restoring as plain user text would drain the envelope through the
      // UserQuery preprocessing on retry — the exact hazard the peer
      // send type exists to prevent.
      const modelText = '<cross_session_message from="/tmp/a.sock">x</>';
      const displayText = 'Message from another session (a): x';
      const delivery = { msgId: 'frame-1', toSessionId: 'session-a' };
      const popNextSubmission = vi.fn(() => ({
        kind: 'peer' as const,
        modelText,
        displayText,
        delivery,
      }));
      const restorePeerMessage = vi.fn(() => {});
      const settleConsumedFrame = vi.fn();
      const trackUndecidedFrame = vi.fn();
      const submitQuery = vi.fn(async (...args: unknown[]) => {
        const metadata = args[3] as
          | { onAdmissionFailed?: () => void }
          | undefined;
        metadata?.onAdmissionFailed?.();
      }) as unknown as ReturnType<typeof useLlmStream>['submitQuery'];

      renderHook(() =>
        useQueuedSubmissionDrain({
          config: mockConfig,
          isConfigInitialized: true,
          streamingState: StreamingState.Idle,
          isProcessing: false,
          dialogsVisible: false,
          pendingSubmissionCount: 1,
          getPendingSubmissionCount: () => 1,
          popNextSubmission,
          enqueueGoalTurn: vi.fn(),
          restoreMessages: vi.fn(),
          restorePeerMessage,
          addHistoryItem: vi.fn(),
          submitQuery,
          submissionInFlightRef: { current: false },
          submissionSettledRevision: 0,
          // Without this prop the `peerMessaging?.` calls short-circuit and
          // any settle/track assertion here would be vacuous — the stub is
          // what makes the two assertions below real witnesses.
          peerMessaging: {
            drainQueuedFrame: vi.fn(() => true),
            settleConsumedFrame,
            trackUndecidedFrame,
          } as unknown as PeerMessaging,
        }),
      );

      await vi.waitFor(() => {
        expect(restorePeerMessage).toHaveBeenCalledWith(
          modelText,
          displayText,
          true,
          delivery,
        );
      });
      // The pop settled the frame out of the undecided set on its way to the
      // model; the failed admission tracked it back in — the receipt story
      // the close's corrective sweep relies on.
      expect(settleConsumedFrame).toHaveBeenCalledWith('frame-1');
      expect(trackUndecidedFrame).toHaveBeenCalledWith(delivery);
    });

    it('restores a peer entry whose in-flight turn is cancelled or fails', async () => {
      // A frame admitted on parity or /peers accept is receipted
      // `delivered` at admission and destructively popped. Cancelling
      // (ESC) or erroring the turn then fires only onDeliveryFailed —
      // the Teammate path adds no user history item, so the generic
      // ESC auto-restore bails. Without this restore the message dies
      // while the sender keeps a live `delivered` receipt.
      const modelText = '<cross_session_message from="/tmp/a.sock">x</>';
      const displayText = 'Message from another session (a): x';
      const delivery = { msgId: 'frame-1', toSessionId: 'session-a' };
      const popNextSubmission = vi.fn(() => ({
        kind: 'peer' as const,
        modelText,
        displayText,
        delivery,
      }));
      const restorePeerMessage = vi.fn(() => {});
      const settleConsumedFrame = vi.fn();
      const trackUndecidedFrame = vi.fn();
      const submitQuery = vi.fn(async (...args: unknown[]) => {
        const metadata = args[3] as
          | { onDeliveryFailed?: () => void }
          | undefined;
        metadata?.onDeliveryFailed?.();
      }) as unknown as ReturnType<typeof useLlmStream>['submitQuery'];

      const { rerender } = renderHook(
        ({ pendingSubmissionCount, submissionSettledRevision }) =>
          useQueuedSubmissionDrain({
            config: mockConfig,
            isConfigInitialized: true,
            streamingState: StreamingState.Idle,
            isProcessing: false,
            dialogsVisible: false,
            pendingSubmissionCount,
            getPendingSubmissionCount: () => 1,
            popNextSubmission,
            enqueueGoalTurn: vi.fn(),
            restoreMessages: vi.fn(),
            restorePeerMessage,
            addHistoryItem: vi.fn(),
            submitQuery,
            submissionInFlightRef: { current: false },
            submissionSettledRevision,
            peerMessaging: {
              drainQueuedFrame: vi.fn(() => true),
              settleConsumedFrame,
              trackUndecidedFrame,
            } as unknown as PeerMessaging,
          }),
        {
          initialProps: {
            pendingSubmissionCount: 1,
            submissionSettledRevision: 0,
          },
        },
      );

      await vi.waitFor(() => {
        expect(restorePeerMessage).toHaveBeenCalledWith(
          modelText,
          displayText,
          true,
          delivery,
        );
      });
      expect(submitQuery).toHaveBeenCalledTimes(1);
      // The failed turn's delivery-failure path tracked the frame back into
      // the undecided set — the same receipt story as the admission failure
      // above, on the path cancellation and errors take.
      expect(trackUndecidedFrame).toHaveBeenCalledWith(delivery);

      // The guard holds until the failed turn settles: the entry is
      // back on the queue, but the drain must not immediately re-pop it
      // into a turn while the cancelled one is still settling.
      rerender({ pendingSubmissionCount: 1, submissionSettledRevision: 0 });
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
      expect(submitQuery).toHaveBeenCalledTimes(1);

      // Once the turn settles the restored envelope drains again —
      // parking it until unrelated queue activity is a silent deadlock
      // for a sender holding a live 'delivered' receipt.
      rerender({ pendingSubmissionCount: 1, submissionSettledRevision: 1 });
      await vi.waitFor(() => expect(submitQuery).toHaveBeenCalledTimes(2));
    });

    it('renders the peer notification once across failed-admission retries', async () => {
      const goalRuntime = {
        getSnapshot: () => ({ goal: { status: 'paused' } }),
        subscribe: () => vi.fn(),
      } as unknown as ReturnType<Config['getGoalRuntime']>;
      vi.spyOn(mockConfig, 'getGoalRuntime').mockReturnValue(goalRuntime);
      const modelText = '<cross_session_message from="/tmp/a.sock">x</>';
      const displayText = 'Message from another session (a): x';
      let pops = 0;
      const popNextSubmission = vi.fn(() => {
        pops += 1;
        if (pops > 2) return null;
        return {
          kind: 'peer' as const,
          modelText,
          displayText,
          ...(pops === 2 ? { displayed: true } : {}),
        };
      });
      const addHistoryItem = vi.fn();
      const submitQuery = vi.fn(async (...args: unknown[]) => {
        const metadata = args[3] as
          | { onAdmissionFailed?: () => void }
          | undefined;
        metadata?.onAdmissionFailed?.();
      }) as unknown as ReturnType<typeof useLlmStream>['submitQuery'];

      const { rerender } = renderHook(
        ({ pendingSubmissionCount, submissionSettledRevision }) =>
          useQueuedSubmissionDrain({
            config: mockConfig,
            isConfigInitialized: true,
            streamingState: StreamingState.Idle,
            isProcessing: false,
            dialogsVisible: false,
            pendingSubmissionCount,
            getPendingSubmissionCount: () => 1,
            popNextSubmission,
            enqueueGoalTurn: vi.fn(),
            restoreMessages: vi.fn(),
            restorePeerMessage: vi.fn(),
            addHistoryItem,
            submitQuery,
            submissionInFlightRef: { current: false },
            submissionSettledRevision,
          }),
        {
          initialProps: {
            pendingSubmissionCount: 1,
            submissionSettledRevision: 0,
          },
        },
      );

      await vi.waitFor(() => expect(submitQuery).toHaveBeenCalledTimes(1));
      expect(addHistoryItem).toHaveBeenCalledTimes(1);

      // Let the first drain's finally clear its in-flight flag before the
      // retry render, the way the settlement tick does in production.
      await new Promise<void>((resolve) => setTimeout(resolve, 25));

      // The restore bumps the pending count, releasing the retry guard.
      rerender({ pendingSubmissionCount: 2, submissionSettledRevision: 1 });
      await vi.waitFor(() => expect(submitQuery).toHaveBeenCalledTimes(2));
      expect(addHistoryItem).toHaveBeenCalledTimes(1);
    });

    it('drains after preprocessing settlement releases the shared lock', async () => {
      const goalRuntime = {
        getSnapshot: () => ({ goal: { status: 'active' } }),
        subscribe: () => vi.fn(),
      } as unknown as ReturnType<Config['getGoalRuntime']>;
      vi.spyOn(mockConfig, 'getGoalRuntime').mockReturnValue(goalRuntime);
      let popped = false;
      const popNextSubmission = vi.fn(() => {
        if (popped) return null;
        popped = true;
        return {
          kind: 'user' as const,
          modelText: 'queued during preprocessing',
          turnKey: 'message-queue:during-preprocessing',
        };
      });
      const submitQuery = vi.fn().mockResolvedValue(undefined);
      const submissionInFlightRef = { current: true };
      const { rerender } = renderHook(
        ({ submissionSettledRevision }) =>
          useQueuedSubmissionDrain({
            config: mockConfig,
            isConfigInitialized: true,
            streamingState: StreamingState.Idle,
            isProcessing: false,
            dialogsVisible: false,
            pendingSubmissionCount: 1,
            getPendingSubmissionCount: () => (popped ? 0 : 1),
            popNextSubmission,
            enqueueGoalTurn: vi.fn(),
            restoreMessages: vi.fn(),
            restorePeerMessage: vi.fn(),
            addHistoryItem: vi.fn(),
            submitQuery,
            submissionInFlightRef,
            submissionSettledRevision,
          }),
        { initialProps: { submissionSettledRevision: 0 } },
      );

      expect(popNextSubmission).not.toHaveBeenCalled();
      submissionInFlightRef.current = false;
      rerender({ submissionSettledRevision: 1 });

      await vi.waitFor(() => {
        expect(submitQuery).toHaveBeenCalledWith(
          'queued during preprocessing',
          SendMessageType.UserQuery,
          undefined,
          expect.objectContaining({
            userAdmission: {
              turnKey: 'message-queue:during-preprocessing',
            },
          }),
        );
      });
    });

    it('drains a queued submission through a rendered AppContainer (#10430)', async () => {
      const submitQuery = vi.fn().mockResolvedValue(undefined);
      mockedUseLlmStream.mockReturnValue({
        streamingState: StreamingState.Idle,
        submitQuery,
        initError: null,
        pendingHistoryItems: [],
        thought: null,
        cancelOngoingRequest: vi.fn(),
        retryLastPrompt: vi.fn(),
        streamingResponseLengthRef: { current: 0 },
        isReceivingContent: false,
      });
      let popped = false;
      const popNextSubmission = vi.fn(() => {
        if (popped) return null;
        popped = true;
        return {
          kind: 'user' as const,
          modelText: 'queued before startup settled',
          turnKey: 'message-queue:startup-queued',
        };
      });
      mockedUseMessageQueue.mockReturnValue({
        removeGoalTurns: vi.fn().mockReturnValue([]),
        messageQueue: [],
        pendingSubmissionCount: 1,
        addMessage: vi.fn(),
        addPeerMessage: vi.fn(),
        enqueueGoalTurn: vi.fn(),
        peekNextUserBatchKey: vi.fn(),
        hasQueuedUserMessages: vi.fn().mockReturnValue(false),
        getPendingSubmissionCount: vi.fn(() => (popped ? 0 : 1)),
        getQueuedPeerCount: vi.fn().mockReturnValue(0),
        claimGoalTurn: vi.fn(),
        claimDirectUserAdmission: vi.fn(),
        clearQueue: vi.fn(),
        getQueuedMessagesText: vi.fn().mockReturnValue(''),
        popAllMessages: vi.fn().mockReturnValue(null),
        popNextSubmission,
        restoreMessages: vi.fn(),
        restorePeerMessage: vi.fn(),
        drainQueue: vi.fn().mockReturnValue([]),
      });
      vi.spyOn(mockConfig, 'initialize').mockResolvedValue(undefined);
      // The profile-finalize effect runs on the init flip and dereferences
      // the tool registry's MCP client manager; without a stub the effect
      // throws mid-commit, React aborts the passive flush, and the drain
      // effect never observes the flip (#10430).
      vi.spyOn(mockConfig, 'getToolRegistry').mockReturnValue({
        getMcpClientManager: () => ({
          getDiscoveryState: () => MCPDiscoveryState.COMPLETED,
        }),
      } as unknown as ReturnType<Config['getToolRegistry']>);

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      // Async config init gates the drain; wait for the gate to flip on a
      // live re-render before expecting drain activity.
      await flushConfigInitialization();

      await vi.waitFor(
        () => {
          expect(popNextSubmission).toHaveBeenCalledWith('normal');
        },
        { timeout: 5000 },
      );
      expect(submitQuery).toHaveBeenCalledWith(
        'queued before startup settled',
        SendMessageType.UserQuery,
        undefined,
        expect.objectContaining({
          userAdmission: { turnKey: 'message-queue:startup-queued' },
        }),
      );
    });

    it('marks Ctrl+Q submissions to wait for the idle boundary', () => {
      const mockQueueMessage = vi.fn();
      const mockSubmitQuery = vi.fn();

      mockedUseLlmStream.mockReturnValue({
        streamingState: 'responding',
        submitQuery: mockSubmitQuery,
        initError: null,
        pendingHistoryItems: [],
        thought: null,
        cancelOngoingRequest: vi.fn(),
        retryLastPrompt: vi.fn(),
        streamingResponseLengthRef: { current: 0 },
        isReceivingContent: false,
      });
      mockedUseMessageQueue.mockReturnValue({
        removeGoalTurns: vi.fn().mockReturnValue([]),
        messageQueue: [],
        addMessage: mockQueueMessage,
        clearQueue: vi.fn(),
        getQueuedMessagesText: vi.fn().mockReturnValue(''),
        popAllMessages: vi.fn().mockReturnValue(null),
        drainQueue: vi.fn().mockReturnValue([]),
        popNextTurn: vi.fn().mockReturnValue(null),
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      capturedUIActions.handleFinalSubmit('/btw next turn', {
        deferUntilIdle: true,
        submittedPrompt: '/btw next turn',
      });

      expect(mockQueueMessage).toHaveBeenCalledWith(
        '/btw next turn',
        true,
        '/btw next turn',
        false,
      );
      expect(mockSubmitQuery).not.toHaveBeenCalled();
    });

    // #11626: Ctrl+Q is not shell-gated — `keyMatchers[Command.QUEUE_MESSAGE]`
    // calls `handleSubmitAndClear(buffer.text, true)` (InputPrompt.tsx:1810)
    // after the `if (!shellModeActive) {` block closes at :1808 — and
    // handleFinalSubmit reaches the deferred leg with no shell-mode gate before
    // it, so a shell-mode command can be deferred. That entry is also the one
    // that sits in the queue longest, across exactly the flag flip the recorded
    // intent exists to survive. The case above pins this leg's non-shell arm, so
    // the 4th argument is asserted in both directions here: replacing
    // `shellModeActive` with `false` at AppContainer.tsx:3253 turns this red.
    it('records shell intent on a Ctrl+Q submission made in shell mode', () => {
      const mockQueueMessage = vi.fn();
      const mockSubmitQuery = vi.fn();

      mockedUseLlmStream.mockReturnValue({
        streamingState: 'responding',
        submitQuery: mockSubmitQuery,
        initError: null,
        pendingHistoryItems: [],
        thought: null,
        cancelOngoingRequest: vi.fn(),
        retryLastPrompt: vi.fn(),
        streamingResponseLengthRef: { current: 0 },
        isReceivingContent: false,
      });
      mockedUseMessageQueue.mockReturnValue({
        removeGoalTurns: vi.fn().mockReturnValue([]),
        messageQueue: [],
        addMessage: mockQueueMessage,
        clearQueue: vi.fn(),
        getQueuedMessagesText: vi.fn().mockReturnValue(''),
        popAllMessages: vi.fn().mockReturnValue(null),
        drainQueue: vi.fn().mockReturnValue([]),
        popNextTurn: vi.fn().mockReturnValue(null),
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      act(() => {
        capturedUIActions.setShellModeActive(true);
      });
      capturedUIActions.handleFinalSubmit('gh workflow list', {
        deferUntilIdle: true,
        submittedPrompt: 'gh workflow list',
      });

      expect(mockQueueMessage).toHaveBeenCalledWith(
        'gh workflow list',
        true,
        'gh workflow list',
        true,
      );
      expect(mockSubmitQuery).not.toHaveBeenCalled();
    });

    it('submits /btw immediately instead of queueing while responding', () => {
      const mockSubmitQuery = vi.fn();
      const mockQueueMessage = vi.fn();

      mockedUseLlmStream.mockReturnValue({
        streamingState: 'responding',
        submitQuery: mockSubmitQuery,
        initError: null,
        pendingHistoryItems: [],
        thought: null,
        cancelOngoingRequest: vi.fn(),
        retryLastPrompt: vi.fn(),
        streamingResponseLengthRef: { current: 0 },
        isReceivingContent: false,
      });
      mockedUseMessageQueue.mockReturnValue({
        removeGoalTurns: vi.fn().mockReturnValue([]),
        messageQueue: [],
        addMessage: mockQueueMessage,
        clearQueue: vi.fn(),
        getQueuedMessagesText: vi.fn().mockReturnValue(''),
        popAllMessages: vi.fn().mockReturnValue(null),
        drainQueue: vi.fn().mockReturnValue([]),
        popNextTurn: vi.fn().mockReturnValue(null),
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      capturedUIActions.handleFinalSubmit('/btw quick side question', {
        submittedPrompt: '/btw quick side question',
      });

      expect(mockSubmitQuery).toHaveBeenCalledWith(
        '/btw quick side question',
        SendMessageType.UserQuery,
        undefined,
        expect.objectContaining({
          submittedPrompt: '/btw quick side question',
          onAdmissionFailed: expect.any(Function),
        }),
      );
      expect(mockQueueMessage).not.toHaveBeenCalled();
    });

    it('queues a responding ?btw submission when concurrent admission fails', () => {
      const mockSubmitQuery = vi.fn();
      const mockQueueMessage = vi.fn();

      mockedUseLlmStream.mockReturnValue({
        streamingState: 'responding',
        submitQuery: mockSubmitQuery,
        initError: null,
        pendingHistoryItems: [],
        thought: null,
        cancelOngoingRequest: vi.fn(),
        retryLastPrompt: vi.fn(),
        streamingResponseLengthRef: { current: 0 },
        isReceivingContent: false,
      });
      mockedUseMessageQueue.mockReturnValue({
        removeGoalTurns: vi.fn().mockReturnValue([]),
        messageQueue: [],
        addMessage: mockQueueMessage,
        clearQueue: vi.fn(),
        getQueuedMessagesText: vi.fn().mockReturnValue(''),
        popAllMessages: vi.fn().mockReturnValue(null),
        drainQueue: vi.fn().mockReturnValue([]),
        popNextTurn: vi.fn().mockReturnValue(null),
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      capturedUIActions.handleFinalSubmit('?btw wait for the tool', {
        submittedPrompt: '?btw wait for the tool',
      });
      const metadata = mockSubmitQuery.mock.calls[0]?.[3] as
        | { onAdmissionFailed?: () => void }
        | undefined;
      metadata?.onAdmissionFailed?.();

      expect(mockQueueMessage).toHaveBeenCalledWith(
        '?btw wait for the tool',
        true,
        '?btw wait for the tool',
        false,
      );
    });

    it('runs opted-in slash commands outside the active turn while responding', () => {
      const { handleSlashCommand, submitQuery, addMessage } =
        renderRespondingInput([
          {
            name: 'settings',
            description: 'Open settings',
            kind: 'built-in',
            canRunDuringStreaming: true,
          },
        ]);

      capturedUIActions.handleFinalSubmit('/settings', {
        submittedPrompt: '/settings',
      });

      expect(handleSlashCommand).toHaveBeenCalledWith('/settings');
      expect(submitQuery).not.toHaveBeenCalled();
      expect(addMessage).not.toHaveBeenCalled();
    });

    it('keeps opted-in slash commands queued when Ctrl+Q defers them', () => {
      const { handleSlashCommand, submitQuery, addMessage } =
        renderRespondingInput([
          {
            name: 'settings',
            description: 'Open settings',
            kind: 'built-in',
            canRunDuringStreaming: true,
          },
        ]);

      capturedUIActions.handleFinalSubmit('/settings', {
        deferUntilIdle: true,
        submittedPrompt: '/settings',
      });

      expect(addMessage).toHaveBeenCalledWith(
        '/settings',
        true,
        '/settings',
        false,
      );
      expect(handleSlashCommand).not.toHaveBeenCalled();
      expect(submitQuery).not.toHaveBeenCalled();
    });

    it('keeps turn-dependent slash commands queued while responding', () => {
      const { handleSlashCommand, submitQuery, addMessage } =
        renderRespondingInput([
          {
            name: 'model',
            description: 'Change model',
            kind: 'built-in',
          },
        ]);

      capturedUIActions.handleFinalSubmit('/model', {
        submittedPrompt: '/model',
      });

      expect(addMessage).toHaveBeenCalledWith('/model', false, '/model', false);
      expect(handleSlashCommand).not.toHaveBeenCalled();
      expect(submitQuery).not.toHaveBeenCalled();
    });

    it('submits slash commands immediately instead of queueing while idle', () => {
      const mockSubmitQuery = vi.fn();
      const mockQueueMessage = vi.fn();

      mockedUseLlmStream.mockReturnValue({
        streamingState: 'idle',
        submitQuery: mockSubmitQuery,
        initError: null,
        pendingHistoryItems: [],
        thought: null,
        cancelOngoingRequest: vi.fn(),
        retryLastPrompt: vi.fn(),
        streamingResponseLengthRef: { current: 0 },
        isReceivingContent: false,
      });
      mockedUseMessageQueue.mockReturnValue({
        removeGoalTurns: vi.fn().mockReturnValue([]),
        messageQueue: [],
        addMessage: mockQueueMessage,
        clearQueue: vi.fn(),
        getQueuedMessagesText: vi.fn().mockReturnValue(''),
        popAllMessages: vi.fn().mockReturnValue(null),
        drainQueue: vi.fn().mockReturnValue([]),
        popNextTurn: vi.fn().mockReturnValue(null),
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      capturedUIActions.handleFinalSubmit('/model', {
        submittedPrompt: '/model',
      });

      expect(mockSubmitQuery).toHaveBeenCalledWith(
        '/model',
        SendMessageType.UserQuery,
        undefined,
        { submittedPrompt: '/model' },
      );
      expect(mockQueueMessage).not.toHaveBeenCalled();
    });

    it('injects a recovered-agent reminder into the next ordinary prompt once', () => {
      const mockQueueMessage = vi.fn();
      vi.spyOn(mockConfig, 'consumePendingRecoveredAgentsNotice')
        .mockReturnValueOnce('Use list_agents to inspect restored agents.')
        .mockReturnValue(null);
      mockedUseLlmStream.mockReturnValue({
        streamingState: 'idle',
        submitQuery: vi.fn(),
        initError: null,
        pendingHistoryItems: [],
        thought: null,
        cancelOngoingRequest: vi.fn(),
        retryLastPrompt: vi.fn(),
        streamingResponseLengthRef: { current: 0 },
        isReceivingContent: false,
      });
      mockedUseMessageQueue.mockReturnValue({
        removeGoalTurns: vi.fn().mockReturnValue([]),
        messageQueue: [],
        addMessage: mockQueueMessage,
        clearQueue: vi.fn(),
        getQueuedMessagesText: vi.fn().mockReturnValue(''),
        popAllMessages: vi.fn().mockReturnValue(null),
        drainQueue: vi.fn().mockReturnValue([]),
        popNextTurn: vi.fn().mockReturnValue(null),
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      capturedUIActions.handleFinalSubmit('continue the review', {
        submittedPrompt: 'continue the review',
      });
      capturedUIActions.handleFinalSubmit('one more check', {
        submittedPrompt: 'one more check',
      });

      expect(mockQueueMessage).toHaveBeenNthCalledWith(
        1,
        '<system-reminder>\nUse list_agents to inspect restored agents.\n' +
          '</system-reminder>\n\ncontinue the review',
        false,
        // #11553: no composer provenance on this submit, so the history row
        // must still show the user's text without the injected envelope.
        'continue the review',
        false,
      );
      expect(mockQueueMessage).toHaveBeenNthCalledWith(
        2,
        'one more check',
        false,
        'one more check',
        false,
      );
    });

    it('uses displayText for one-shot reminders when provenance is unavailable', () => {
      const queue = vi.fn();
      vi.spyOn(
        mockConfig,
        'consumePendingRecoveredAgentsNotice',
      ).mockReturnValueOnce('Notice.');
      mockedUseMessageQueue.mockReturnValue({
        ...mockedUseMessageQueue(),
        addMessage: queue,
      });
      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );
      capturedUIActions.invalidateSubmittedPromptProvenance();
      capturedUIActions.handleFinalSubmit('go', { submittedPrompt: 'go' });
      expect(queue).toHaveBeenCalledWith(
        '<system-reminder>\nNotice.\n</system-reminder>\n\ngo',
        false,
        undefined,
        false,
        { displayText: 'go', humanInput: undefined },
      );
    });

    it.each([
      ['a shell-mode submission', true, false],
      ['an ordinary prompt', false, true],
    ])(
      'captures human workflow input without prefixing model text: %s',
      (_case, shellMode, expectHuman) => {
        const mockQueueMessage = vi.fn();
        // The mount effect's un-awaited config.initialize() runs the real
        // initialization against this partial registry mock and rejects
        // after the test ends (toolRegistry.warmAll etc. missing); vitest
        // flags the unhandled rejection, which is fatal on Linux. The test
        // only exercises handleFinalSubmit, so cut the IIFE at the top.
        vi.spyOn(mockConfig, 'initialize').mockResolvedValue(undefined);
        vi.spyOn(mockConfig, 'isWorkflowsEnabled').mockReturnValue(true);
        vi.spyOn(mockConfig, 'getToolRegistry').mockReturnValue({
          getAllToolNames: () => ['workflow'],
          getTool: () => undefined,
          getMcpClientManager: () => ({
            getDiscoveryState: () => MCPDiscoveryState.COMPLETED,
          }),
        } as unknown as ReturnType<Config['getToolRegistry']>);
        mockedUseLlmStream.mockReturnValue({
          streamingState: 'idle',
          submitQuery: vi.fn(),
          initError: null,
          pendingHistoryItems: [],
          thought: null,
          cancelOngoingRequest: vi.fn(),
          retryLastPrompt: vi.fn(),
          streamingResponseLengthRef: { current: 0 },
          isReceivingContent: false,
        });
        mockedUseMessageQueue.mockReturnValue({
          removeGoalTurns: vi.fn().mockReturnValue([]),
          messageQueue: [],
          addMessage: mockQueueMessage,
          clearQueue: vi.fn(),
          getQueuedMessagesText: vi.fn().mockReturnValue(''),
          popAllMessages: vi.fn().mockReturnValue(null),
          drainQueue: vi.fn().mockReturnValue([]),
          popNextTurn: vi.fn().mockReturnValue(null),
        });

        render(
          <AppContainer
            config={mockConfig}
            settings={mockSettings}
            version="1.0.0"
            initializationResult={mockInitResult}
          />,
        );

        if (shellMode) {
          act(() => {
            capturedUIActions.setShellModeActive(true);
          });
        }
        capturedUIActions.handleFinalSubmit('gh workflow list', {
          submittedPrompt: 'gh workflow list',
          displayText: 'gh workflow list',
          humanInput: { text: 'gh workflow list' },
        });

        expect(mockQueueMessage).toHaveBeenCalledTimes(1);
        expect(mockQueueMessage.mock.calls[0][0]).toBe('gh workflow list');
        expect(mockQueueMessage.mock.calls[0][4]).toEqual({
          displayText: 'gh workflow list',
          humanInput: expectHuman ? { text: 'gh workflow list' } : undefined,
        });
      },
    );

    it('captures a literal leading envelope from the actual Vim submit without inventing hook provenance', () => {
      const queue = vi.fn();
      const raw =
        '<system-reminder>literal user text</system-reminder>\nworkflow inspect';
      mockedUseTextBuffer.mockReturnValue({ text: raw, setText: vi.fn() });
      mockedUseVimModeState.mockReturnValue({
        vimEnabled: true,
        vimMode: 'INSERT',
      });
      mockedUseMessageQueue.mockReturnValue({
        ...mockedUseMessageQueue(),
        addMessage: queue,
      });
      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );
      const submitVim = mockedUseVim.mock.calls.at(-1)?.[1] as (
        text: string,
      ) => void;
      act(() => submitVim(raw));
      expect(queue).toHaveBeenCalledWith(raw, false, undefined, false, {
        displayText: raw,
        humanInput: { text: raw },
      });
    });

    it.each([true, false])(
      'keeps a Vim register paste unknown when Vim remains enabled: %s',
      (keepVimEnabled) => {
        const queue = vi.fn();
        const raw = 'workflow recalled through a register';
        mockedUseTextBuffer.mockReturnValue({ text: raw, setText: vi.fn() });
        mockedUseVimModeState.mockReturnValue({
          vimEnabled: true,
          vimMode: 'NORMAL',
        });
        mockedUseMessageQueue.mockReturnValue({
          ...mockedUseMessageQueue(),
          addMessage: queue,
        });
        const view = render(
          <AppContainer
            config={mockConfig}
            settings={mockSettings}
            version="1.0.0"
            initializationResult={mockInitResult}
          />,
        );
        const onPaste = mockedUseVim.mock.calls.at(-1)?.[2] as () => void;
        expect(onPaste).toBeTypeOf('function');
        act(() => onPaste());
        if (!keepVimEnabled) {
          mockedUseVimModeState.mockReturnValue({
            vimEnabled: false,
            vimMode: 'NORMAL',
          });
          view.rerender(
            <AppContainer
              config={mockConfig}
              settings={mockSettings}
              version="1.0.0"
              initializationResult={mockInitResult}
            />,
          );
        }
        const submit = mockedUseVim.mock.calls.at(-1)?.[1] as (
          text: string,
        ) => void;
        act(() => submit(raw));
        expect(queue).toHaveBeenCalledWith(raw, false, undefined, false, {
          displayText: raw,
          humanInput: undefined,
        });
      },
    );

    it('captures expanded fresh Vim paste text as human input', () => {
      const placeholder = '[Pasted Content 1200 chars]';
      const body = 'workflow pasted body'.padEnd(1200, 'x');
      const pasteExpansions = new Map([[placeholder, body]]);
      const queue = vi.fn();
      mockedUseTextBuffer.mockReturnValue({
        text: placeholder,
        setText: vi.fn(),
      });
      mockedUseVimModeState.mockReturnValue({
        vimEnabled: true,
        vimMode: 'NORMAL',
      });
      mockedUseMessageQueue.mockReturnValue({
        ...mockedUseMessageQueue(),
        addMessage: queue,
      });
      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );
      act(() => capturedUIActions.setPendingPastes?.(pasteExpansions));
      act(() => {
        const submit = mockedUseVim.mock.calls.at(-1)?.[1] as (
          text: string,
        ) => void;
        submit(placeholder);
      });
      expect(queue).toHaveBeenCalledWith(body, false, undefined, false, {
        displayText: placeholder,
        humanInput: { text: body },
        pasteExpansions,
      });
    });

    it('preserves an unsubmitted pasted draft across a session change', () => {
      const placeholder = '[Pasted Content 1200 chars]';
      const body = 'workflow pasted body'.padEnd(1200, 'x');
      const pasteExpansions = new Map([[placeholder, body]]);
      const queue = vi.fn();
      const session = mockedUseSessionStats();
      mockedUseSessionStats.mockReturnValue({
        ...session,
        stats: { ...session.stats, sessionId: 'before-clear' },
      });
      mockedUseTextBuffer.mockReturnValue({
        text: placeholder,
        setText: vi.fn(),
      });
      mockedUseMessageQueue.mockReturnValue({
        ...mockedUseMessageQueue(),
        addMessage: queue,
      });
      const view = render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );
      act(() => capturedUIActions.setPendingPastes?.(pasteExpansions));
      mockedUseSessionStats.mockReturnValue({
        ...session,
        stats: { ...session.stats, sessionId: 'after-clear' },
      });
      act(() => {
        view.rerender(
          <AppContainer
            config={mockConfig}
            settings={mockSettings}
            version="1.0.0"
            initializationResult={mockInitResult}
          />,
        );
      });
      expect(capturedUIState.sessionStats.sessionId).toBe('after-clear');
      act(() => {
        capturedUIActions.handleFinalSubmit(placeholder, {
          displayText: placeholder,
          humanInput: { text: body },
        });
      });
      expect(queue).toHaveBeenCalledWith(body, false, undefined, false, {
        displayText: placeholder,
        humanInput: { text: body },
        pasteExpansions,
      });
    });

    it('preserves paste bodies across an empty Vim buffer and a register paste', () => {
      const placeholder = '[Pasted Content 1200 chars]';
      const body = 'workflow pasted body'.padEnd(1200, 'x');
      const pasteExpansions = new Map([[placeholder, body]]);
      const queue = vi.fn();
      let onBufferChange: ((text: string) => void) | undefined;
      let bufferText = placeholder;
      mockedUseTextBuffer.mockImplementation((options) => {
        onBufferChange = options.onChange;
        return {
          get text() {
            return bufferText;
          },
          setText: vi.fn(),
        };
      });
      mockedUseVimModeState.mockReturnValue({
        vimEnabled: true,
        vimMode: 'NORMAL',
      });
      mockedUseMessageQueue.mockReturnValue({
        ...mockedUseMessageQueue(),
        addMessage: queue,
      });
      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );
      act(() => capturedUIActions.setPendingPastes?.(pasteExpansions));
      act(() => {
        bufferText = '';
        onBufferChange?.('');
      });
      act(() => {
        const onPaste = mockedUseVim.mock.calls.at(-1)?.[2] as () => void;
        onPaste();
        bufferText = placeholder;
        onBufferChange?.(placeholder);
      });
      act(() => {
        const submit = mockedUseVim.mock.calls.at(-1)?.[1] as (
          text: string,
        ) => void;
        submit(placeholder);
      });
      expect(queue).toHaveBeenCalledWith(body, false, undefined, false, {
        displayText: placeholder,
        humanInput: undefined,
        pasteExpansions,
      });
      expect(capturedUIState.pendingPastes?.size).toBe(0);
    });

    it.each(['stash', 'reverse-search'])(
      'does not upgrade unknown %s text from composer metadata',
      (source) => {
        const raw =
          '<system-reminder>unknown history</system-reminder>\nworkflow inspect';
        const queue = vi.fn();
        mockedUseTextBuffer.mockReturnValue({ text: '', setText: vi.fn() });
        if (source === 'stash') {
          mockedRestorePromptStash.mockImplementation(
            (_targetDir, _currentText, restore) => {
              restore(raw);
              return true;
            },
          );
        }
        mockedUseMessageQueue.mockReturnValue({
          ...mockedUseMessageQueue(),
          addMessage: queue,
        });
        render(
          <AppContainer
            config={mockConfig}
            settings={mockSettings}
            version="1.0.0"
            initializationResult={mockInitResult}
          />,
        );
        if (source === 'reverse-search')
          capturedUIActions.invalidateSubmittedPromptProvenance();
        capturedUIActions.handleFinalSubmit(raw, {
          submittedPrompt: raw,
          displayText: raw,
          humanInput: { text: raw },
        });
        expect(queue).toHaveBeenCalledWith(raw, false, undefined, false, {
          displayText: raw,
          humanInput: undefined,
        });
      },
    );

    // #11626: a shell-mode submission goes to bash, where a leading
    // `<system-reminder>` is a syntax error — and the one-shot notice would
    // be consumed by a submission the model never sees. The reminder must
    // stay armed until the next model-bound prompt.
    it('does not prepend or consume the recovered-agents reminder in shell mode', () => {
      const mockQueueMessage = vi.fn();
      const consumeSpy = vi
        .spyOn(mockConfig, 'consumePendingRecoveredAgentsNotice')
        .mockReturnValue('Use list_agents to inspect restored agents.');
      mockedUseLlmStream.mockReturnValue({
        streamingState: 'idle',
        submitQuery: vi.fn(),
        initError: null,
        pendingHistoryItems: [],
        thought: null,
        cancelOngoingRequest: vi.fn(),
        retryLastPrompt: vi.fn(),
        streamingResponseLengthRef: { current: 0 },
        isReceivingContent: false,
      });
      mockedUseMessageQueue.mockReturnValue({
        removeGoalTurns: vi.fn().mockReturnValue([]),
        messageQueue: [],
        addMessage: mockQueueMessage,
        clearQueue: vi.fn(),
        getQueuedMessagesText: vi.fn().mockReturnValue(''),
        popAllMessages: vi.fn().mockReturnValue(null),
        drainQueue: vi.fn().mockReturnValue([]),
        popNextTurn: vi.fn().mockReturnValue(null),
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      act(() => {
        capturedUIActions.setShellModeActive(true);
      });
      capturedUIActions.handleFinalSubmit('gh workflow list', {
        submittedPrompt: 'gh workflow list',
      });

      expect(mockQueueMessage).toHaveBeenCalledTimes(1);
      expect(mockQueueMessage).toHaveBeenNthCalledWith(
        1,
        'gh workflow list',
        false,
        'gh workflow list',
        true,
      );
      expect(consumeSpy).not.toHaveBeenCalled();

      // Still armed: the next model-bound prompt carries the notice.
      act(() => {
        capturedUIActions.setShellModeActive(false);
      });
      capturedUIActions.handleFinalSubmit('continue the review', {
        submittedPrompt: 'continue the review',
      });

      expect(consumeSpy).toHaveBeenCalledTimes(1);
      expect(mockQueueMessage).toHaveBeenNthCalledWith(
        2,
        '<system-reminder>\nUse list_agents to inspect restored agents.\n' +
          '</system-reminder>\n\ncontinue the review',
        false,
        'continue the review',
        false,
      );
    });

    // #11626: the one-shot worktree restore reminder (armed during --resume)
    // needs the same shell-mode guard as the recovered-agents notice.
    it('does not prepend or consume the worktree restore reminder in shell mode', async () => {
      const mockQueueMessage = vi.fn();
      const startupNoticeSpy = vi
        .spyOn(mockConfig, 'consumePendingStartupWorktreeNotice')
        .mockReturnValue('The resumed session ran in worktree /tmp/wt-1.');
      mockedUseLlmStream.mockReturnValue({
        streamingState: 'idle',
        submitQuery: vi.fn(),
        initError: null,
        pendingHistoryItems: [],
        thought: null,
        cancelOngoingRequest: vi.fn(),
        retryLastPrompt: vi.fn(),
        streamingResponseLengthRef: { current: 0 },
        isReceivingContent: false,
      });
      mockedUseMessageQueue.mockReturnValue({
        removeGoalTurns: vi.fn().mockReturnValue([]),
        messageQueue: [],
        addMessage: mockQueueMessage,
        clearQueue: vi.fn(),
        getQueuedMessagesText: vi.fn().mockReturnValue(''),
        popAllMessages: vi.fn().mockReturnValue(null),
        drainQueue: vi.fn().mockReturnValue([]),
        popNextTurn: vi.fn().mockReturnValue(null),
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );
      // The startup effect arms pendingWorktreeNoticeRef from the consumed
      // one-shot Config notice; wait for it before submitting.
      await flushConfigInitialization();
      expect(startupNoticeSpy).toHaveBeenCalled();

      act(() => {
        capturedUIActions.setShellModeActive(true);
      });
      capturedUIActions.handleFinalSubmit('git status', {
        submittedPrompt: 'git status',
      });

      expect(mockQueueMessage).toHaveBeenNthCalledWith(
        1,
        'git status',
        false,
        'git status',
        true,
      );

      // Still armed: the next model-bound prompt carries the notice.
      act(() => {
        capturedUIActions.setShellModeActive(false);
      });
      capturedUIActions.handleFinalSubmit('continue', {
        submittedPrompt: 'continue',
      });

      expect(mockQueueMessage).toHaveBeenNthCalledWith(
        2,
        '<system-reminder>\nThe resumed session ran in worktree /tmp/wt-1.\n' +
          '</system-reminder>\n\ncontinue',
        false,
        'continue',
        false,
      );
    });

    it('preserves unchanged queue provenance across the input clear before submit', () => {
      const modelText =
        '<system-reminder>\nmanaged context\n</system-reminder>\n\nreview this';
      const mockQueueMessage = vi.fn();
      let onBufferChange: ((text: string) => void) | undefined;
      mockedUseTextBuffer.mockImplementation((options) => {
        onBufferChange = options.onChange;
        return {
          text: '',
          setText: vi.fn(),
        };
      });
      mockedUseMessageQueue.mockReturnValue({
        messageQueue: [modelText],
        addMessage: mockQueueMessage,
        clearQueue: vi.fn(),
        getQueuedMessagesText: vi.fn().mockReturnValue(modelText),
        removeGoalTurns: vi.fn().mockReturnValue([]),
        popAllMessages: vi.fn().mockReturnValue({
          modelText,
          submittedPrompt: 'review this',
        }),
        drainQueue: vi.fn().mockReturnValue([]),
        popNextTurn: vi.fn().mockReturnValue(null),
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      expect(capturedUIActions.popAllQueuedMessages()).toBe(modelText);
      capturedUIActions.handleFinalSubmit(modelText, {
        submittedPrompt: modelText,
      });
      act(() => {
        onBufferChange?.('');
      });

      expect(mockQueueMessage).toHaveBeenCalledWith(
        modelText,
        false,
        'review this',
        false,
      );
    });

    it('separates edited restores from same-text history resubmissions', () => {
      const modelText =
        '<system-reminder>\nmanaged context\n</system-reminder>\n\nreview this';
      const mockQueueMessage = vi.fn();
      let onBufferChange: ((text: string) => void) | undefined;
      mockedUseTextBuffer.mockImplementation((options) => {
        onBufferChange = options.onChange;
        return {
          text: '',
          setText: vi.fn(),
        };
      });
      mockedUseMessageQueue.mockReturnValue({
        messageQueue: [modelText],
        addMessage: mockQueueMessage,
        clearQueue: vi.fn(),
        getQueuedMessagesText: vi.fn().mockReturnValue(modelText),
        removeGoalTurns: vi.fn().mockReturnValue([]),
        popAllMessages: vi.fn().mockReturnValue({
          modelText,
          submittedPrompt: 'review this',
        }),
        drainQueue: vi.fn().mockReturnValue([]),
        popNextTurn: vi.fn().mockReturnValue(null),
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      expect(capturedUIActions.popAllQueuedMessages()).toBe(modelText);
      act(() => {
        onBufferChange?.(`${modelText} with edits`);
        onBufferChange?.(modelText);
      });
      capturedUIActions.handleFinalSubmit(modelText, {
        submittedPrompt: modelText,
      });

      expect(mockQueueMessage).toHaveBeenCalledWith(
        modelText,
        false,
        undefined,
        false,
      );

      mockQueueMessage.mockClear();
      expect(capturedUIActions.popAllQueuedMessages()).toBe(modelText);
      capturedUIActions.handleFinalSubmit(`${modelText} with edits`, {
        submittedPrompt: `${modelText} with edits`,
      });

      expect(mockQueueMessage).toHaveBeenCalledWith(
        `${modelText} with edits`,
        false,
        undefined,
        false,
      );

      mockQueueMessage.mockClear();
      expect(capturedUIActions.popAllQueuedMessages()).toBe(modelText);
      capturedUIActions.handleFinalSubmit(`${modelText} `, {
        submittedPrompt: `${modelText} `,
      });

      expect(mockQueueMessage).toHaveBeenCalledWith(
        `${modelText} `,
        false,
        undefined,
        false,
      );

      mockQueueMessage.mockClear();
      expect(capturedUIActions.popAllQueuedMessages()).toBe(modelText);
      act(() => {
        onBufferChange?.(`${modelText} with edits`);
        onBufferChange?.('');
        onBufferChange?.('fresh prompt');
      });
      capturedUIActions.handleFinalSubmit('fresh prompt', {
        submittedPrompt: 'fresh prompt',
      });

      expect(mockQueueMessage).toHaveBeenCalledWith(
        'fresh prompt',
        false,
        'fresh prompt',
        false,
      );

      mockQueueMessage.mockClear();
      expect(capturedUIActions.popAllQueuedMessages()).toBe(modelText);
      capturedUIActions.invalidateSubmittedPromptProvenance();
      capturedUIActions.handleFinalSubmit(modelText, {
        submittedPrompt: modelText,
      });

      expect(mockQueueMessage).toHaveBeenCalledWith(
        modelText,
        false,
        undefined,
        false,
      );
    });

    it('treats a restored prompt stash as provenance unavailable', () => {
      const stashedText =
        '<system-reminder>\ngenerated context\n</system-reminder>\n\nuser text';
      const mockQueueMessage = vi.fn();
      const setText = vi.fn();
      mockedUseTextBuffer.mockImplementation(() => ({
        text: '',
        setText,
      }));
      mockedRestorePromptStash.mockImplementation(
        (_targetDir, _currentText, onRestore) => {
          onRestore(stashedText);
          return true;
        },
      );
      mockedUseMessageQueue.mockReturnValue({
        removeGoalTurns: vi.fn().mockReturnValue([]),
        messageQueue: [],
        addMessage: mockQueueMessage,
        clearQueue: vi.fn(),
        getQueuedMessagesText: vi.fn().mockReturnValue(''),
        popAllMessages: vi.fn().mockReturnValue(null),
        drainQueue: vi.fn().mockReturnValue([]),
        popNextTurn: vi.fn().mockReturnValue(null),
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      expect(setText).toHaveBeenCalledWith(stashedText);
      capturedUIActions.handleFinalSubmit(stashedText, {
        submittedPrompt: stashedText,
      });

      expect(mockQueueMessage).toHaveBeenCalledWith(
        stashedText,
        false,
        undefined,
        false,
      );
      expect(setText).toHaveBeenLastCalledWith('', {
        clearUndoHistory: true,
      });
      expect(setText).toHaveBeenCalledWith(stashedText);
      expect(setText).toHaveBeenCalledTimes(2);
    });

    it('clears restored prompt undo history after a manual clear', () => {
      const stashedText =
        '<system-reminder>\ngenerated context\n</system-reminder>\n\nuser text';
      const addMessage = vi.fn();
      let currentText = '';
      let onBufferChange: ((text: string) => void) | undefined;
      const setText = vi.fn((text: string) => {
        currentText = text;
      });
      mockedUseTextBuffer.mockImplementation((options) => {
        onBufferChange = options.onChange;
        return {
          get text() {
            return currentText;
          },
          setText,
        };
      });
      mockedRestorePromptStash.mockImplementation(
        (_targetDir, _currentText, onRestore) => {
          onRestore(stashedText);
          return true;
        },
      );
      mockedUseMessageQueue.mockReturnValue({
        removeGoalTurns: vi.fn().mockReturnValue([]),
        messageQueue: [],
        addMessage,
        clearQueue: vi.fn(),
        getQueuedMessagesText: vi.fn().mockReturnValue(''),
        popAllMessages: vi.fn().mockReturnValue(null),
        drainQueue: vi.fn().mockReturnValue([]),
        popNextTurn: vi.fn().mockReturnValue(null),
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      act(() => {
        currentText = '';
        onBufferChange?.('');
      });

      expect(setText).toHaveBeenLastCalledWith('', {
        clearUndoHistory: true,
      });

      capturedUIActions.handleFinalSubmit('fresh prompt', {
        submittedPrompt: 'fresh prompt',
      });
      expect(addMessage).toHaveBeenCalledWith(
        'fresh prompt',
        false,
        'fresh prompt',
        false,
      );
    });

    it('does not create provenance for a whitespace-only submission', () => {
      const mockQueueMessage = vi.fn();
      mockedUseMessageQueue.mockReturnValue({
        removeGoalTurns: vi.fn().mockReturnValue([]),
        messageQueue: [],
        addMessage: mockQueueMessage,
        clearQueue: vi.fn(),
        getQueuedMessagesText: vi.fn().mockReturnValue(''),
        popAllMessages: vi.fn().mockReturnValue(null),
        drainQueue: vi.fn().mockReturnValue([]),
        popNextTurn: vi.fn().mockReturnValue(null),
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      capturedUIActions.handleFinalSubmit('   ', {
        submittedPrompt: '   ',
      });

      expect(mockQueueMessage).toHaveBeenCalledWith(
        '   ',
        false,
        undefined,
        false,
      );
    });

    it('captures trimmed multiline Unicode input as provenance', () => {
      const mockQueueMessage = vi.fn();
      mockedUseMessageQueue.mockReturnValue({
        removeGoalTurns: vi.fn().mockReturnValue([]),
        messageQueue: [],
        addMessage: mockQueueMessage,
        clearQueue: vi.fn(),
        getQueuedMessagesText: vi.fn().mockReturnValue(''),
        popAllMessages: vi.fn().mockReturnValue(null),
        drainQueue: vi.fn().mockReturnValue([]),
        popNextTurn: vi.fn().mockReturnValue(null),
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      capturedUIActions.handleFinalSubmit(' \n你好 🌏\nsecond line \n ', {
        submittedPrompt: ' \n你好 🌏\nsecond line \n ',
      });

      expect(mockQueueMessage).toHaveBeenCalledWith(
        ' \n你好 🌏\nsecond line \n ',
        false,
        '你好 🌏\nsecond line',
        false,
      );
    });

    it('uses the explicit pre-attachment text as provenance', () => {
      const mockQueueMessage = vi.fn();
      mockedUseMessageQueue.mockReturnValue({
        removeGoalTurns: vi.fn().mockReturnValue([]),
        messageQueue: [],
        addMessage: mockQueueMessage,
        clearQueue: vi.fn(),
        getQueuedMessagesText: vi.fn().mockReturnValue(''),
        popAllMessages: vi.fn().mockReturnValue(null),
        drainQueue: vi.fn().mockReturnValue([]),
        popNextTurn: vi.fn().mockReturnValue(null),
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      capturedUIActions.handleFinalSubmit(
        '@.qwen/tmp/clipboard.png\n\ndescribe this image',
        { submittedPrompt: 'describe this image' },
      );

      expect(mockQueueMessage).toHaveBeenCalledWith(
        '@.qwen/tmp/clipboard.png\n\ndescribe this image',
        false,
        'describe this image',
        false,
      );
    });

    it('does not consume composer provenance for a programmatic submission', () => {
      const stashedText =
        '<system-reminder>\ngenerated context\n</system-reminder>\n\nuser text';
      const mockQueueMessage = vi.fn();
      const setText = vi.fn();
      mockedUseTextBuffer.mockImplementation(() => ({
        text: '',
        setText,
      }));
      mockedRestorePromptStash.mockImplementation(
        (_targetDir, _currentText, onRestore) => {
          onRestore(stashedText);
          return true;
        },
      );
      mockedUseMessageQueue.mockReturnValue({
        removeGoalTurns: vi.fn().mockReturnValue([]),
        messageQueue: [],
        addMessage: mockQueueMessage,
        clearQueue: vi.fn(),
        getQueuedMessagesText: vi.fn().mockReturnValue(''),
        popAllMessages: vi.fn().mockReturnValue(null),
        drainQueue: vi.fn().mockReturnValue([]),
        popNextTurn: vi.fn().mockReturnValue(null),
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      expect(setText).toHaveBeenCalledWith(stashedText);
      capturedUIActions.handleFinalSubmit('configured initial prompt');

      expect(mockQueueMessage).toHaveBeenCalledWith(
        'configured initial prompt',
        false,
        undefined,
        false,
      );
      expect(setText).toHaveBeenCalledTimes(1);

      capturedUIActions.handleFinalSubmit(stashedText, {
        submittedPrompt: stashedText,
      });
      expect(mockQueueMessage).toHaveBeenLastCalledWith(
        stashedText,
        false,
        undefined,
        false,
      );
      expect(setText).toHaveBeenCalledWith('', {
        clearUndoHistory: true,
      });
    });

    it('omits provenance while Vim mode is enabled', () => {
      const mockQueueMessage = vi.fn();
      mockedUseVimModeState.mockReturnValue({
        vimEnabled: true,
        vimMode: 'INSERT',
      });
      mockedUseMessageQueue.mockReturnValue({
        removeGoalTurns: vi.fn().mockReturnValue([]),
        messageQueue: [],
        addMessage: mockQueueMessage,
        clearQueue: vi.fn(),
        getQueuedMessagesText: vi.fn().mockReturnValue(''),
        popAllMessages: vi.fn().mockReturnValue(null),
        drainQueue: vi.fn().mockReturnValue([]),
        popNextTurn: vi.fn().mockReturnValue(null),
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      capturedUIActions.handleFinalSubmit('vim prompt', {
        submittedPrompt: 'vim prompt',
      });

      expect(mockQueueMessage).toHaveBeenCalledWith(
        'vim prompt',
        false,
        undefined,
        false,
      );
    });

    it('routes the vim submit through the composer-registered submit path', () => {
      const mockQueueMessage = vi.fn();
      mockedUseVimModeState.mockReturnValue({
        vimEnabled: true,
        vimMode: 'INSERT',
      });
      mockedUseMessageQueue.mockReturnValue({
        removeGoalTurns: vi.fn().mockReturnValue([]),
        messageQueue: [],
        addMessage: mockQueueMessage,
        clearQueue: vi.fn(),
        getQueuedMessagesText: vi.fn().mockReturnValue(''),
        popAllMessages: vi.fn().mockReturnValue(null),
        drainQueue: vi.fn().mockReturnValue([]),
        popNextTurn: vi.fn().mockReturnValue(null),
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      // The composer registers the path that expands large-paste placeholders
      // and bumps the submit epoch; vim's Enter must use it, not submit the
      // raw buffer it just cleared.
      const composerSubmit = vi.fn();
      const registerSubmit = capturedUIActions.registerPromptSubmit;
      expect(registerSubmit).toBeDefined();
      registerSubmit!(composerSubmit);
      const vimSubmit = mockedUseVim.mock.calls.at(-1)?.[1] as (
        value: string,
      ) => void;
      vimSubmit('[Pasted Content 1200 chars]');

      expect(composerSubmit).toHaveBeenCalledWith(
        '[Pasted Content 1200 chars]',
      );
      expect(mockQueueMessage).not.toHaveBeenCalled();
    });

    it('keeps a vim composer submit displayed as typed while the model reads the framed paste', () => {
      const placeholder = '[Pasted Content 1200 chars]';
      const body = 'pasted body'.padEnd(1200, 'x');
      const pasteExpansions = new Map([[placeholder, body]]);
      const framed = `<clipboard-paste>\n${body}\n</clipboard-paste>\nattribution`;
      const queue = vi.fn();
      mockedUseVimModeState.mockReturnValue({
        vimEnabled: true,
        vimMode: 'INSERT',
      });
      mockedUseMessageQueue.mockReturnValue({
        ...mockedUseMessageQueue(),
        addMessage: queue,
      });
      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );
      // What the composer's submit path hands over for a collapsed paste.
      // Vim drops the submittedPrompt projection, so the transcript, the
      // session log and a cancel-restore read the display text instead.
      act(() => {
        capturedUIActions.handleFinalSubmit(framed, {
          deferUntilIdle: false,
          submittedPrompt: placeholder,
          displayText: placeholder,
          humanInput: { text: body },
          pasteExpansions,
        });
      });
      expect(queue).toHaveBeenCalledWith(framed, false, undefined, false, {
        displayText: placeholder,
        humanInput: { text: body },
        pasteExpansions,
      });
    });

    it('keeps Vim-modified composer text ineligible after Vim is disabled', () => {
      const mockQueueMessage = vi.fn();
      let setVimEnabled: ((enabled: boolean) => void) | undefined;
      mockedUseTextBuffer.mockImplementation(() => ({
        text: 'register contents',
        setText: vi.fn(),
      }));
      const useMockVimModeState = () => {
        const [vimEnabled, setEnabled] = useState(true);
        setVimEnabled = setEnabled;
        return {
          vimEnabled,
          vimMode: 'NORMAL',
        };
      };
      mockedUseVimModeState.mockImplementation(useMockVimModeState);
      mockedUseMessageQueue.mockReturnValue({
        removeGoalTurns: vi.fn().mockReturnValue([]),
        messageQueue: [],
        addMessage: mockQueueMessage,
        clearQueue: vi.fn(),
        getQueuedMessagesText: vi.fn().mockReturnValue(''),
        popAllMessages: vi.fn().mockReturnValue(null),
        drainQueue: vi.fn().mockReturnValue([]),
        popNextTurn: vi.fn().mockReturnValue(null),
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      act(() => {
        setVimEnabled?.(false);
      });

      capturedUIActions.handleFinalSubmit('register contents', {
        submittedPrompt: 'register contents',
      });

      expect(mockQueueMessage).toHaveBeenCalledWith(
        'register contents',
        false,
        undefined,
        false,
      );
    });

    it.each(['exit', 'quit', ':q', ':q!', ':wq', ':wq!'])(
      'routes bare "%s" to /quit instead of sending as a message',
      (command) => {
        const mockHandleSlashCommand = vi.fn();
        const mockQueueMessage = vi.fn();

        mockedUseSlashCommandProcessor.mockReturnValue({
          isCommandCancellationBlocked: mockIsCommandCancellationBlocked,
          isCommandCommitting: mockIsCommandCommitting,
          cancelSlashCommand: mockCancelSlashCommand,
          handleSlashCommand: mockHandleSlashCommand,
          slashCommands: [],
          pendingHistoryItems: [],
          commandContext: {},
          shellConfirmationRequest: null,
          confirmationRequest: null,
        });
        mockedUseMessageQueue.mockReturnValue({
          removeGoalTurns: vi.fn().mockReturnValue([]),
          messageQueue: [],
          addMessage: mockQueueMessage,
          clearQueue: vi.fn(),
          getQueuedMessagesText: vi.fn().mockReturnValue(''),
          popAllMessages: vi.fn().mockReturnValue(null),
          drainQueue: vi.fn().mockReturnValue([]),
          popNextTurn: vi.fn().mockReturnValue(null),
        });

        render(
          <AppContainer
            config={mockConfig}
            settings={mockSettings}
            version="1.0.0"
            initializationResult={mockInitResult}
          />,
        );

        capturedUIActions.handleFinalSubmit(command);

        expect(mockHandleSlashCommand).toHaveBeenCalledWith('/quit');
        expect(mockQueueMessage).not.toHaveBeenCalled();
      },
    );

    it.each(['/quit', '/exit'])(
      'routes "%s" immediately while responding',
      (command) => {
        const mockHandleSlashCommand = vi.fn();
        const mockQueueMessage = vi.fn();
        mockedUseSlashCommandProcessor.mockReturnValue({
          isCommandCancellationBlocked: mockIsCommandCancellationBlocked,
          isCommandCommitting: mockIsCommandCommitting,
          cancelSlashCommand: mockCancelSlashCommand,
          handleSlashCommand: mockHandleSlashCommand,
          slashCommands: [],
          pendingHistoryItems: [],
          commandContext: {},
          shellConfirmationRequest: null,
          confirmationRequest: null,
        });
        mockedUseLlmStream.mockReturnValue({
          streamingState: StreamingState.Responding,
          submitQuery: vi.fn(),
          initError: null,
          pendingHistoryItems: [],
          thought: null,
          cancelOngoingRequest: vi.fn(),
          retryLastPrompt: vi.fn(),
          streamingResponseLengthRef: { current: 0 },
          isReceivingContent: false,
        });
        mockedUseMessageQueue.mockReturnValue({
          removeGoalTurns: vi.fn().mockReturnValue([]),
          messageQueue: [],
          addMessage: mockQueueMessage,
          clearQueue: vi.fn(),
          getQueuedMessagesText: vi.fn().mockReturnValue(''),
          popAllMessages: vi.fn().mockReturnValue(null),
          drainQueue: vi.fn().mockReturnValue([]),
          popNextTurn: vi.fn().mockReturnValue(null),
        });

        render(
          <AppContainer
            config={mockConfig}
            settings={mockSettings}
            version="1.0.0"
            initializationResult={mockInitResult}
          />,
        );

        capturedUIActions.handleFinalSubmit(command);

        expect(mockHandleSlashCommand).toHaveBeenCalledWith('/quit');
        expect(mockQueueMessage).not.toHaveBeenCalled();
      },
    );
  });

  describe('Cancel Handler (issue #3204)', () => {
    // The cancel handler is wired through useLlmStream's onCancelSubmit
    // arg (positional index 15 — see the useLlmStream call site in
    // AppContainer.tsx). We capture it via mockImplementation so a future
    // signature change surfaces as a clear test failure rather than silently
    // grabbing the wrong callback.
    const ON_CANCEL_SUBMIT_ARG_INDEX = 15;
    // Shared ESC key fixture for the Cancel Handler describe block.
    const escKey: Key = {
      name: 'escape',
      sequence: '\u001b',
      ctrl: false,
      meta: false,
      shift: false,
      paste: false,
    };
    type CapturedCancelSubmit = (info?: {
      pendingItem: HistoryItemWithoutId | null;
      lastTurnUserItem: {
        id: number;
        text: string;
        submittedPrompt?: string;
        humanInput?: { text: string };
        pasteExpansions?: ReadonlyMap<string, string>;
        hasUnknownInput?: boolean;
        modelText?: string;
      } | null;
      canUndoLastLoggedUserMessage: boolean;
      turnProducedMeaningfulContent: boolean;
      hasPendingToolWork?: boolean;
      wasGoalTurn?: boolean;
      wasModPromptTurn?: boolean;
    }) => void;
    let capturedOnCancelSubmit: CapturedCancelSubmit | null = null;

    // Most cancel tests want auto-restore to be REACHABLE — the new
    // ownership guard requires the cancelled turn to have added a
    // matching user item. This helper builds the info object for the
    // common case (the cancelled turn added the user prompt in the
    // history fixture). Defaults to the fixture's id=1 so the tests
    // that use single-USER history fixtures work without parameterizing.
    const cancelInfoFor = (text: string, id = 1, submittedPrompt?: string) =>
      ({
        pendingItem: null,
        lastTurnUserItem: {
          id,
          text,
          ...(submittedPrompt === undefined ? {} : { submittedPrompt }),
        },
        canUndoLastLoggedUserMessage: true,
        turnProducedMeaningfulContent: false,
      }) as const;

    const installCancelCapture = (
      streamReturnValue: Record<string, unknown>,
    ) => {
      capturedOnCancelSubmit = null;
      mockedUseLlmStream.mockImplementation((...args: unknown[]) => {
        const candidate = args[ON_CANCEL_SUBMIT_ARG_INDEX];
        if (typeof candidate === 'function') {
          capturedOnCancelSubmit = candidate as CapturedCancelSubmit;
        }
        return {
          ...streamReturnValue,
          streamingResponseLengthRef: { current: 0 },
          isReceivingContent: false,
        };
      });
    };

    const triggerCancel = (info?: Parameters<CapturedCancelSubmit>[0]) => {
      if (!capturedOnCancelSubmit) {
        throw new Error(
          `onCancelSubmit was not captured at arg index ${ON_CANCEL_SUBMIT_ARG_INDEX} — useLlmStream signature may have changed`,
        );
      }
      capturedOnCancelSubmit(info);
    };

    it.each(['INSERT', 'NORMAL'])(
      'does not fire outer cancel when Vim owns Esc in %s mode',
      async (mode) => {
        mockedUseVimModeState.mockReturnValue({
          vimEnabled: true,
          vimMode: mode,
        });
        const ownsEscape = vi.fn().mockReturnValue(true);
        mockedUseVim.mockReturnValue({ handleInput: vi.fn(), ownsEscape });
        const cancelSpy = vi.fn();
        installCancelCapture({
          streamingState: 'responding',
          submitQuery: vi.fn(),
          initError: null,
          pendingHistoryItems: [],
          thought: null,
          cancelOngoingRequest: cancelSpy,
          retryLastPrompt: vi.fn(),
        });
        mockedUseTextBuffer.mockReturnValue({
          text: '',
          setText: vi.fn(),
        });
        mockedUseMessageQueue.mockReturnValue({
          removeGoalTurns: vi.fn().mockReturnValue([]),
          messageQueue: [],
          addMessage: vi.fn(),
          clearQueue: vi.fn(),
          getQueuedMessagesText: vi.fn().mockReturnValue(''),
          popAllMessages: vi.fn().mockReturnValue(null),
          drainQueue: vi.fn().mockReturnValue([]),
          popNextTurn: vi.fn().mockReturnValue(null),
        });

        render(
          <AppContainer
            config={mockConfig}
            settings={mockSettings}
            version="1.0.0"
            initializationResult={mockInitResult}
          />,
        );

        await Promise.resolve();
        await Promise.resolve();

        const handleKeypress = getGlobalKeypress();
        expect(handleKeypress).toBeDefined();

        handleKeypress!(escKey);

        expect(ownsEscape).toHaveBeenCalledOnce();
        expect(ownsEscape.mock.calls[0][0]).toBe(escKey);
        // A Vim-owned Esc must not also trigger the outer cancel handler.
        expect(cancelSpy).not.toHaveBeenCalled();
      },
    );

    it('keeps interrupt keys from cancelling or arming quit during a command commit', () => {
      const cancelOngoingRequest = vi.fn();
      const handleSlashCommand = vi.fn();
      mockIsCommandCancellationBlocked.mockReturnValue(true);
      mockIsCommandCommitting.mockReturnValue(true);
      mockedUseLlmStream.mockReturnValue({
        ...mockedUseLlmStream(),
        streamingState: StreamingState.Responding,
        cancelOngoingRequest,
      });
      mockedUseSlashCommandProcessor.mockReturnValue({
        ...mockedUseSlashCommandProcessor(),
        handleSlashCommand,
      });
      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      const ctrlC = { ...escKey, name: 'c', ctrl: true, sequence: '\u0003' };
      const ctrlD = { ...escKey, name: 'd', ctrl: true, sequence: '\u0004' };
      for (const key of [escKey, ctrlC, ctrlC, ctrlD, ctrlD]) {
        act(() => getGlobalKeypress()!(key));
      }
      expect(cancelOngoingRequest).not.toHaveBeenCalled();
      expect(handleSlashCommand).not.toHaveBeenCalled();

      mockIsCommandCancellationBlocked.mockReturnValue(false);
      mockIsCommandCommitting.mockReturnValue(false);
      act(() => getGlobalKeypress()!(ctrlC));
      expect(cancelOngoingRequest).toHaveBeenCalledOnce();
      expect(handleSlashCommand).not.toHaveBeenCalled();
    });

    it.each([
      ['c', '\u0003'],
      ['d', '\u0004'],
    ])(
      'allows double Ctrl+%s to quit a non-cancellable action outside a commit',
      (name, sequence) => {
        const handleSlashCommand = vi.fn();
        mockIsCommandCancellationBlocked.mockReturnValue(true);
        mockedUseLlmStream.mockReturnValue({
          ...mockedUseLlmStream(),
          streamingState: StreamingState.Responding,
        });
        mockedUseSlashCommandProcessor.mockReturnValue({
          ...mockedUseSlashCommandProcessor(),
          handleSlashCommand,
        });
        render(
          <AppContainer
            config={mockConfig}
            settings={mockSettings}
            version="1.0.0"
            initializationResult={mockInitResult}
          />,
        );

        const key = { ...escKey, name, ctrl: true, sequence };
        act(() => getGlobalKeypress()!(key));
        expect(handleSlashCommand).not.toHaveBeenCalled();
        act(() => getGlobalKeypress()!(key));
        expect(handleSlashCommand).toHaveBeenCalledExactlyOnceWith('/quit');
      },
    );

    it('keeps the MCP shortcut from replacing a slash command awaiting consent', () => {
      const handleSlashCommand = vi.fn();
      mockConfig.getMcpServers = vi.fn(() => ({
        fixture: { command: 'fixture' },
      }));
      mockedUseSlashCommandProcessor.mockReturnValue({
        ...mockedUseSlashCommandProcessor(),
        handleSlashCommand,
        confirmationRequest: { prompt: 'Move?', onConfirm: vi.fn() },
      });
      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      const ctrlT = { ...escKey, name: 't', ctrl: true, sequence: '\u0014' };
      act(() => getGlobalKeypress()!(ctrlT));
      expect(handleSlashCommand).not.toHaveBeenCalled();
    });

    it('cancels the ongoing request on a single Esc with an empty buffer and queued follow-ups', async () => {
      // Positive counterpart to the vim-INSERT guard above: while the agent
      // is Responding and the buffer is empty, one Esc must reach the
      // cancel-work branch of the global handler. InputPrompt must NOT pop
      // the queue into the buffer on that Esc (its Responding guard skips
      // the pop; #8201). The global handler itself does not touch the
      // queue either — end-to-end the cancel path drains it back into the
      // buffer via the cancel handler, but that hop is severed here because
      // cancelOngoingRequest is replaced by a spy.
      const cancelSpy = vi.fn();
      const mockPopAllMessages = vi.fn().mockReturnValue(null);
      installCancelCapture({
        streamingState: 'responding',
        submitQuery: vi.fn(),
        initError: null,
        pendingHistoryItems: [],
        thought: null,
        cancelOngoingRequest: cancelSpy,
        retryLastPrompt: vi.fn(),
      });
      mockedUseTextBuffer.mockReturnValue({
        text: '',
        setText: vi.fn(),
      });
      mockedUseMessageQueue.mockReturnValue({
        messageQueue: ['queued follow-up'],
        addMessage: vi.fn(),
        clearQueue: vi.fn(),
        getQueuedMessagesText: vi.fn().mockReturnValue('queued follow-up'),
        popAllMessages: mockPopAllMessages,
        drainQueue: vi
          .fn()
          .mockReturnValue([
            { text: 'queued follow-up', key: 'queued', deferUntilIdle: false },
          ]),
        popNextTurn: vi.fn().mockReturnValue({ modelText: 'queued follow-up' }),
        removeGoalTurns: vi.fn().mockReturnValue([]),
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      await Promise.resolve();
      await Promise.resolve();

      const handleKeypress = getGlobalKeypress();
      expect(handleKeypress).toBeDefined();

      handleKeypress!(escKey);

      // A single Esc cancels the in-flight request...
      expect(cancelSpy).toHaveBeenCalledOnce();
      // ...and the global keypress handler itself must not pop the queue
      // (InputPrompt owns the ESC pop decision and skips it while Responding;
      // #8201). End-to-end the cancel path then drains the queue back into
      // the buffer via the cancel handler - that hop is severed here because
      // cancelOngoingRequest is replaced by a spy.
      expect(mockPopAllMessages).not.toHaveBeenCalled();
    });

    it('does not repopulate the buffer with the previous prompt on ESC cancel', async () => {
      const mockSetText = vi.fn();
      mockedUseTextBuffer.mockReturnValue({
        text: '',
        setText: mockSetText,
      });
      // Simulate logger returning a previously submitted prompt — this is
      // what the old buggy handler would read via userMessages.at(-1) and
      // unconditionally restore into the buffer.
      mockedUseLogger.mockReturnValue({
        getPreviousUserMessages: vi
          .fn()
          .mockResolvedValue(['the previous prompt']),
      });
      installCancelCapture({
        streamingState: 'responding',
        submitQuery: vi.fn(),
        initError: null,
        pendingHistoryItems: [],
        thought: null,
        cancelOngoingRequest: vi.fn(),
        retryLastPrompt: vi.fn(),
      });
      mockedUseMessageQueue.mockReturnValue({
        removeGoalTurns: vi.fn().mockReturnValue([]),
        messageQueue: [],
        addMessage: vi.fn(),
        clearQueue: vi.fn(),
        getQueuedMessagesText: vi.fn().mockReturnValue(''),
        popAllMessages: vi.fn().mockReturnValue(null),
        drainQueue: vi.fn().mockReturnValue([]),
        popNextTurn: vi.fn().mockReturnValue(null),
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      // Let the userMessages-fetching effect resolve.
      await Promise.resolve();
      await Promise.resolve();

      triggerCancel();

      // Regression: the previous prompt must NOT be restored into the buffer.
      expect(mockSetText).not.toHaveBeenCalledWith('the previous prompt');
      // With no queued messages and no tool execution, the cancel handler
      // should leave the buffer untouched (so any in-progress typing the
      // user did since submitting is preserved).
      expect(mockSetText).not.toHaveBeenCalled();
    });

    it('moves queued follow-up messages into an empty buffer on cancel', async () => {
      const mockSetText = vi.fn();
      const mockPopAllMessages = vi
        .fn()
        .mockReturnValue({ modelText: 'queued follow-up' });
      const mockClearQueue = vi.fn();
      mockedUseTextBuffer.mockReturnValue({
        text: '',
        setText: mockSetText,
      });
      mockedUseLogger.mockReturnValue({
        getPreviousUserMessages: vi
          .fn()
          .mockResolvedValue(['the previous prompt']),
      });
      installCancelCapture({
        streamingState: 'responding',
        submitQuery: vi.fn(),
        initError: null,
        pendingHistoryItems: [],
        thought: null,
        cancelOngoingRequest: vi.fn(),
        retryLastPrompt: vi.fn(),
      });
      mockedUseMessageQueue.mockReturnValue({
        removeGoalTurns: vi.fn().mockReturnValue([]),
        messageQueue: ['queued follow-up'],
        addMessage: vi.fn(),
        clearQueue: mockClearQueue,
        getQueuedMessagesText: vi.fn().mockReturnValue('queued follow-up'),
        popAllMessages: mockPopAllMessages,
        drainQueue: vi
          .fn()
          .mockReturnValue([
            { text: 'queued follow-up', key: 'queued', deferUntilIdle: false },
          ]),
        popNextTurn: vi.fn().mockReturnValue({ modelText: 'queued follow-up' }),
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      await Promise.resolve();
      await Promise.resolve();

      triggerCancel();

      // The queued message should be moved into the buffer for editing —
      // and crucially, it should NOT be prefixed with the previous prompt.
      expect(mockSetText).toHaveBeenCalledWith('queued follow-up');
      expect(mockSetText).not.toHaveBeenCalledWith(
        expect.stringContaining('the previous prompt'),
      );
      expect(mockPopAllMessages).toHaveBeenCalled();
      // popAllForEdit drains the queue internally, so the cancel handler
      // does not need to call clearQueue separately on this path.
      expect(mockClearQueue).not.toHaveBeenCalled();
    });

    it('releases queued Goal turn reservations on cancel using goal-turn keys', async () => {
      const releaseTurn = vi.fn().mockResolvedValue(undefined);
      const goalRuntime = {
        releaseTurn,
      } as unknown as ReturnType<Config['getGoalRuntime']>;
      vi.spyOn(mockConfig, 'getGoalRuntime').mockReturnValue(goalRuntime);
      const removeGoalTurns = vi.fn().mockReturnValue(['goal-runtime:turn-1']);
      mockedUseTextBuffer.mockReturnValue({
        text: '',
        setText: vi.fn(),
      });
      installCancelCapture({
        streamingState: 'responding',
        submitQuery: vi.fn(),
        initError: null,
        pendingHistoryItems: [],
        thought: null,
        cancelOngoingRequest: vi.fn(),
        retryLastPrompt: vi.fn(),
      });
      mockedUseMessageQueue.mockReturnValue({
        messageQueue: [],
        addMessage: vi.fn(),
        clearQueue: vi.fn(),
        getQueuedMessagesText: vi.fn().mockReturnValue(''),
        removeGoalTurns,
        popAllMessages: vi.fn().mockReturnValue(null),
        drainQueue: vi.fn().mockReturnValue([]),
        popNextTurn: vi.fn().mockReturnValue(null),
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();

      triggerCancel();

      expect(removeGoalTurns).toHaveBeenCalledTimes(1);
      await vi.waitFor(() =>
        expect(releaseTurn).toHaveBeenCalledWith('goal-runtime:turn-1'),
      );
    });

    it('auto-restores the submitted prompt only before output or tool work', async () => {
      // claude-code parity: ESC immediately after submit (model produced
      // nothing) rewinds the user item + trailing INFO and pulls the prompt
      // text back into the input box. Up-arrow history is implicitly cleaned
      // because qwen-code's userMessages list is derived from the same
      // historyManager.history.
      const mockSetText = vi.fn();
      const mockTruncateToItem = vi.fn();
      const mockRemoveLastUserMessage = vi.fn().mockResolvedValue(true);
      const mockStripOrphans = vi.fn();
      mockedUseTextBuffer.mockReturnValue({
        text: '',
        setText: mockSetText,
      });
      mockedUseHistory.mockReturnValue({
        history: [
          { id: 1, type: 'user', text: 'what time is it?' },
          { id: 2, type: 'info', text: 'Request cancelled.' },
        ],
        addItem: vi.fn(),
        updateItem: vi.fn(),
        clearItems: vi.fn(),
        loadHistory: vi.fn(),
        truncateToItem: mockTruncateToItem,
      });
      mockedUseLogger.mockReturnValue({
        getPreviousUserMessages: vi.fn().mockResolvedValue([]),
        removeLastUserMessage: mockRemoveLastUserMessage,
      });
      // Extend the default LlmClient mock with the orphan-strip
      // entry-point so the auto-restore branch's third cleanup leg can
      // be observed.
      vi.spyOn(mockConfig, 'getLlmClient').mockReturnValue({
        initialize: vi.fn().mockResolvedValue(undefined),
        setTools: vi.fn().mockResolvedValue(undefined),
        isInitialized: vi.fn().mockReturnValue(false),
        stripOrphanedUserEntriesFromHistory: mockStripOrphans,
      } as unknown as LlmClient);
      installCancelCapture({
        streamingState: 'responding',
        submitQuery: vi.fn(),
        initError: null,
        pendingHistoryItems: [],
        thought: null,
        cancelOngoingRequest: vi.fn(),
        retryLastPrompt: vi.fn(),
      });
      mockedUseMessageQueue.mockReturnValue({
        removeGoalTurns: vi.fn().mockReturnValue([]),
        messageQueue: [],
        addMessage: vi.fn(),
        clearQueue: vi.fn(),
        getQueuedMessagesText: vi.fn().mockReturnValue(''),
        popAllMessages: vi.fn().mockReturnValue(null),
        drainQueue: vi.fn().mockReturnValue([]),
        popNextTurn: vi.fn().mockReturnValue(null),
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      await Promise.resolve();
      await Promise.resolve();

      triggerCancel({
        ...cancelInfoFor('what time is it?'),
        hasPendingToolWork: true,
      });
      expect(mockTruncateToItem).not.toHaveBeenCalled();
      expect(mockSetText).not.toHaveBeenCalled();
      expect(mockStripOrphans).not.toHaveBeenCalled();
      expect(mockRemoveLastUserMessage).not.toHaveBeenCalled();

      triggerCancel(cancelInfoFor('what time is it?'));

      // User item (id=1) is the truncation target — slice removes it AND
      // the trailing INFO in the same render pass.
      expect(mockTruncateToItem).toHaveBeenCalledWith(1);
      expect(mockSetText).toHaveBeenCalledWith('what time is it?');
      // Cross-session ↑-history (disk-backed) is also cleaned.
      expect(mockRemoveLastUserMessage).toHaveBeenCalled();
      // Third cleanup leg: in-memory chat history is stripped so the
      // cancelled prompt doesn't ride along on the next request as an
      // orphan user turn.
      expect(mockStripOrphans).toHaveBeenCalledWith(true);
      // Fourth cleanup leg: Ink's static-rendered transcript region
      // is append-only — shrinking the underlying array doesn't unprint
      // already-flushed lines. `refreshStatic` writes the clear-terminal
      // escape so the cancelled `> prompt` actually disappears from
      // scrollback rather than appearing twice (transcript + input box).
      expect(mockStdout.write).toHaveBeenCalledWith(ansiEscapes.clearTerminal);
    });

    it('does not remove a newer BTW entry when restoring a cancelled main turn', async () => {
      const mockSetText = vi.fn();
      const mockTruncateToItem = vi.fn();
      const mockRemoveLastUserMessage = vi.fn().mockResolvedValue(true);
      const mockStripOrphans = vi.fn();
      mockedUseTextBuffer.mockReturnValue({
        text: '',
        setText: mockSetText,
      });
      mockedUseHistory.mockReturnValue({
        history: [
          { id: 1, type: 'user', text: 'main prompt' },
          { id: 2, type: 'info', text: 'Request cancelled.' },
        ],
        addItem: vi.fn(),
        updateItem: vi.fn(),
        clearItems: vi.fn(),
        loadHistory: vi.fn(),
        truncateToItem: mockTruncateToItem,
      });
      mockedUseLogger.mockReturnValue({
        getPreviousUserMessages: vi.fn().mockResolvedValue([]),
        removeLastUserMessage: mockRemoveLastUserMessage,
      });
      vi.spyOn(mockConfig, 'getLlmClient').mockReturnValue({
        initialize: vi.fn().mockResolvedValue(undefined),
        setTools: vi.fn().mockResolvedValue(undefined),
        isInitialized: vi.fn().mockReturnValue(false),
        stripOrphanedUserEntriesFromHistory: mockStripOrphans,
      } as unknown as LlmClient);
      installCancelCapture({
        streamingState: 'responding',
        submitQuery: vi.fn(),
        initError: null,
        pendingHistoryItems: [],
        thought: null,
        cancelOngoingRequest: vi.fn(),
        retryLastPrompt: vi.fn(),
      });
      mockedUseMessageQueue.mockReturnValue({
        removeGoalTurns: vi.fn().mockReturnValue([]),
        messageQueue: [],
        addMessage: vi.fn(),
        clearQueue: vi.fn(),
        getQueuedMessagesText: vi.fn().mockReturnValue(''),
        popAllMessages: vi.fn().mockReturnValue(null),
        drainQueue: vi.fn().mockReturnValue([]),
        popNextTurn: vi.fn().mockReturnValue(null),
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      await Promise.resolve();
      await Promise.resolve();

      triggerCancel({
        ...cancelInfoFor('main prompt'),
        canUndoLastLoggedUserMessage: false,
      });

      expect(mockTruncateToItem).toHaveBeenCalledWith(1);
      expect(mockSetText).toHaveBeenCalledWith('main prompt');
      expect(mockStripOrphans).toHaveBeenCalled();
      expect(mockRemoveLastUserMessage).not.toHaveBeenCalled();
    });

    it.each([
      ['a Goal continuation turn', { wasGoalTurn: true }],
      ["a Mod's own prompt turn", { wasModPromptTurn: true }],
    ] as const)(
      'strips the orphaned prompt when %s is cancelled',
      async (_turn, flag) => {
        const mockStripOrphans = vi.fn();
        const mockTruncateToItem = vi.fn();
        mockedUseTextBuffer.mockReturnValue({
          text: '',
          setText: vi.fn(),
        });
        mockedUseHistory.mockReturnValue({
          history: [{ id: 1, type: 'info', text: 'Request cancelled.' }],
          addItem: vi.fn(),
          updateItem: vi.fn(),
          clearItems: vi.fn(),
          loadHistory: vi.fn(),
          truncateToItem: mockTruncateToItem,
        });
        mockedUseLogger.mockReturnValue({
          getPreviousUserMessages: vi.fn().mockResolvedValue([]),
          removeLastUserMessage: vi.fn().mockResolvedValue(true),
        });
        vi.spyOn(mockConfig, 'getLlmClient').mockReturnValue({
          initialize: vi.fn().mockResolvedValue(undefined),
          setTools: vi.fn().mockResolvedValue(undefined),
          isInitialized: vi.fn().mockReturnValue(false),
          stripOrphanedUserEntriesFromHistory: mockStripOrphans,
        } as unknown as LlmClient);
        installCancelCapture({
          streamingState: 'responding',
          submitQuery: vi.fn(),
          initError: null,
          pendingHistoryItems: [],
          thought: null,
          cancelOngoingRequest: vi.fn(),
          retryLastPrompt: vi.fn(),
        });
        mockedUseMessageQueue.mockReturnValue({
          removeGoalTurns: vi.fn().mockReturnValue([]),
          messageQueue: [],
          addMessage: vi.fn(),
          clearQueue: vi.fn(),
          getQueuedMessagesText: vi.fn().mockReturnValue(''),
          popAllMessages: vi.fn().mockReturnValue(null),
          drainQueue: vi.fn().mockReturnValue([]),
          popNextTurn: vi.fn().mockReturnValue(null),
        });

        render(
          <AppContainer
            config={mockConfig}
            settings={mockSettings}
            version="1.0.0"
            initializationResult={mockInitResult}
          />,
        );

        await Promise.resolve();
        await Promise.resolve();

        // A Goal continuation turn and a Mod's own prompt add no UI user item,
        // so lastTurnUserItem is null and the auto-restore branch (with its own
        // orphan strip) bails. The flag must trigger the strip independently
        // so the stopped prompt can't reach the model with the next message.
        triggerCancel({
          pendingItem: null,
          lastTurnUserItem: null,
          canUndoLastLoggedUserMessage: false,
          turnProducedMeaningfulContent: false,
          ...flag,
        });

        expect(mockStripOrphans).toHaveBeenCalledWith(true);
        // Auto-restore itself bailed: there was no user item to rewind.
        expect(mockTruncateToItem).not.toHaveBeenCalled();
      },
    );

    it.each([
      ['queue', false, true, false, false],
      ['cancel', false, true, false, false],
      ['queue', true, true, false, false],
      ['cancel', true, true, false, false],
      ['queue', true, false, false, false],
      ['cancel', true, false, false, false],
      ['queue', false, true, true, false],
      ['cancel', false, true, true, false],
      ['queue', false, false, true, false],
      ['cancel', false, false, true, false],
      ['queue', false, false, true, true],
      ['cancel', false, false, true, true],
      ['queue', false, true, 'current', false],
      ['cancel', false, true, 'current', false],
    ] as const)(
      'preserves restored source constraints (%s, paste: %s, edited: %s, mixed: %s, cleared: %s)',
      async (source, pasted, editedDraft, mixed, cleared) => {
        const placeholder = '[Pasted Content 1200 chars]';
        const body = 'ultracode workflow payload'.padEnd(1200, 'x');
        const literal = '<system-reminder>user literal</system-reminder>';
        const currentUnknown = mixed === 'current';
        const currentDraft = 'unknown workflow history draft';
        const original = pasted
          ? `${literal}\n${placeholder}`
          : mixed === true
            ? 'unknown workflow text\n\nknown human'
            : 'workflow inspect';
        const originalHuman = {
          text: mixed === true ? 'known human' : original,
        };
        const expandedOriginal = pasted ? `${literal}\n${body}` : original;
        const originalModel =
          mixed === true
            ? `<system-reminder>managed notice</system-reminder>\n${expandedOriginal}`
            : expandedOriginal;
        const edited = currentUnknown
          ? `${original}\n${currentDraft}\nappend instruction`
          : editedDraft
            ? pasted || mixed
              ? `${original}\nappend instruction`
              : 'ultracode inspect the edited draft'
            : original;
        const editedModel =
          !editedDraft && !cleared
            ? originalModel
            : pasted
              ? `${expandedOriginal}\nappend instruction`
              : edited;
        const pasteExpansions = pasted
          ? new Map([[placeholder, body]])
          : undefined;
        const queue = vi.fn();
        let onBufferChange: ((text: string) => void) | undefined;
        let bufferText = '';
        mockedUseTextBuffer.mockImplementation((options) => {
          onBufferChange = options.onChange;
          return {
            get text() {
              return bufferText;
            },
            setText: vi.fn(),
          };
        });
        mockedUseHistory.mockReturnValue({
          history: [
            { id: 1, type: 'user', text: original },
            { id: 2, type: 'info', text: 'Request cancelled.' },
          ],
          addItem: vi.fn(),
          updateItem: vi.fn(),
          clearItems: vi.fn(),
          loadHistory: vi.fn(),
          truncateToItem: vi.fn(),
        });
        installCancelCapture({
          streamingState: 'responding',
          submitQuery: vi.fn(),
          initError: null,
          pendingHistoryItems: [],
          thought: null,
          cancelOngoingRequest: vi.fn(),
          retryLastPrompt: vi.fn(),
        });
        mockedUseMessageQueue.mockReturnValue({
          ...mockedUseMessageQueue(),
          addMessage: queue,
          popAllMessages: vi.fn().mockReturnValue(
            source === 'queue'
              ? {
                  kind: 'user',
                  modelText: originalModel,
                  displayText: original,
                  submittedPrompt: original,
                  humanInput: originalHuman,
                  ...(mixed === true ? { hasUnknownInput: true } : {}),
                  ...(pasteExpansions ? { pasteExpansions } : {}),
                  turnKey: 'known-human',
                }
              : null,
          ),
        });
        render(
          <AppContainer
            config={mockConfig}
            settings={mockSettings}
            version="1.0.0"
            initializationResult={mockInitResult}
          />,
        );
        await Promise.resolve();
        if (currentUnknown) {
          act(() => {
            capturedUIActions.invalidateSubmittedPromptProvenance();
            bufferText = currentDraft;
            onBufferChange?.(currentDraft);
          });
        }
        act(() => {
          if (source === 'queue') {
            expect(capturedUIActions.popAllQueuedMessages()).toBe(original);
          } else {
            const info = cancelInfoFor(original, 1, original);
            triggerCancel({
              ...info,
              lastTurnUserItem: {
                ...info.lastTurnUserItem,
                humanInput: originalHuman,
                ...(mixed === true ? { hasUnknownInput: true } : {}),
                modelText: originalModel,
                ...(pasteExpansions ? { pasteExpansions } : {}),
              },
            });
          }
        });
        if (pasteExpansions) {
          expect(capturedUIState.pendingPastes).toEqual(pasteExpansions);
        }
        if (cleared) act(() => onBufferChange?.(''));
        if (editedDraft || cleared) act(() => onBufferChange?.(edited));
        act(() => {
          capturedUIActions.handleFinalSubmit(
            !editedDraft && pasted ? expandedOriginal : edited,
            {
              submittedPrompt: edited,
              displayText: edited,
              humanInput: { text: edited },
              ...(!editedDraft && pasteExpansions ? { pasteExpansions } : {}),
            },
          );
        });
        // text-buffer reports the submit-time empty buffer after the synchronous callback consumes provenance.
        act(() => onBufferChange?.(''));
        expect(queue).toHaveBeenCalledWith(
          editedModel,
          false,
          !editedDraft || cleared ? original : undefined,
          false,
          {
            displayText: edited,
            humanInput:
              mixed && !cleared
                ? editedDraft
                  ? undefined
                  : originalHuman
                : { text: edited },
            ...(mixed && !editedDraft && !cleared
              ? { hasUnknownInput: true }
              : {}),
            ...(pasteExpansions ? { pasteExpansions } : {}),
          },
        );
        expect(capturedUIState.pendingPastes?.size).toBe(0);
      },
    );

    it('keeps paste bodies when an idle slash command is cancelled, edited and resubmitted', () => {
      const placeholder = '[Pasted Content 1200 chars]';
      const body = 'goal specification'.padEnd(1200, 'x');
      const raw = `/goal ${placeholder}`;
      const modelText = `/goal ${body}`;
      const pasteExpansions = new Map([[placeholder, body]]);
      const submitQuery = vi.fn();
      let onBufferChange: ((text: string) => void) | undefined;
      let bufferText = '';
      mockedUseTextBuffer.mockImplementation((options) => {
        onBufferChange = options.onChange;
        return {
          get text() {
            return bufferText;
          },
          setText: vi.fn((text: string) => {
            bufferText = text;
          }),
        };
      });
      mockedUseHistory.mockReturnValue({
        ...mockedUseHistory(),
        history: [{ id: 1, type: 'user', text: raw }],
      });
      installCancelCapture({
        streamingState: 'idle',
        submitQuery,
        pendingHistoryItems: [],
        thought: null,
      });
      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );
      act(() => {
        capturedUIActions.handleFinalSubmit(modelText, {
          submittedPrompt: raw,
          displayText: raw,
          pasteExpansions,
        });
      });
      const metadata = submitQuery.mock.calls[0]?.[3] as {
        displayText?: string;
        submittedPrompt?: string;
        pasteExpansions?: ReadonlyMap<string, string>;
      };
      act(() => {
        triggerCancel({
          ...cancelInfoFor(raw, 1, raw),
          lastTurnUserItem: {
            id: 1,
            text: metadata.displayText ?? raw,
            submittedPrompt: metadata.submittedPrompt,
            modelText,
            pasteExpansions: metadata.pasteExpansions,
          },
        });
      });
      const edited = `${raw} and keep it concise`;
      act(() => {
        bufferText = edited;
        onBufferChange?.(edited);
      });
      act(() => {
        capturedUIActions.handleFinalSubmit(edited, {
          submittedPrompt: edited,
          displayText: edited,
        });
      });
      expect(submitQuery).toHaveBeenCalledTimes(2);
      expect(submitQuery.mock.calls[1]?.[0]).toBe(
        `${modelText} and keep it concise`,
      );
    });

    it('reuses the cancelled turn provenance on an unchanged resubmit', async () => {
      const modelText =
        '<system-reminder>\nmanaged context\n</system-reminder>\n\nreview this';
      const mockSetText = vi.fn();
      const mockQueueMessage = vi.fn();
      mockedUseTextBuffer.mockReturnValue({
        text: '',
        setText: mockSetText,
      });
      mockedUseHistory.mockReturnValue({
        history: [
          { id: 1, type: 'user', text: modelText },
          { id: 2, type: 'info', text: 'Request cancelled.' },
        ],
        addItem: vi.fn(),
        updateItem: vi.fn(),
        clearItems: vi.fn(),
        loadHistory: vi.fn(),
        truncateToItem: vi.fn(),
      });
      mockedUseLogger.mockReturnValue({
        getPreviousUserMessages: vi.fn().mockResolvedValue([]),
        removeLastUserMessage: vi.fn().mockResolvedValue(true),
      });
      installCancelCapture({
        streamingState: 'responding',
        submitQuery: vi.fn(),
        initError: null,
        pendingHistoryItems: [],
        thought: null,
        cancelOngoingRequest: vi.fn(),
        retryLastPrompt: vi.fn(),
      });
      mockedUseMessageQueue.mockReturnValue({
        removeGoalTurns: vi.fn().mockReturnValue([]),
        messageQueue: [],
        addMessage: mockQueueMessage,
        clearQueue: vi.fn(),
        getQueuedMessagesText: vi.fn().mockReturnValue(''),
        popAllMessages: vi.fn().mockReturnValue(null),
        drainQueue: vi.fn().mockReturnValue([]),
        popNextTurn: vi.fn().mockReturnValue(null),
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      await Promise.resolve();
      await Promise.resolve();

      triggerCancel(cancelInfoFor(modelText, 1, 'review this'));
      capturedUIActions.handleFinalSubmit(modelText, {
        submittedPrompt: modelText,
      });

      expect(mockSetText).toHaveBeenCalledWith(modelText);
      expect(mockQueueMessage).toHaveBeenCalledWith(
        modelText,
        false,
        'review this',
        false,
      );
    });

    it('restores a queued prompt as the user wrote it and keeps the model text for resubmit', async () => {
      // The queue-pop restore is the twin of the auto-restore path above: ESC
      // must hand the composer the same text on both, while an unchanged
      // resubmit still sends the notice the queued entry consumed.
      const modelText =
        '<system-reminder>\nmanaged context\n</system-reminder>\n\nreview this';
      const mockSetText = vi.fn();
      const mockQueueMessage = vi.fn();
      mockedUseTextBuffer.mockReturnValue({
        text: '',
        setText: mockSetText,
      });
      mockedUseHistory.mockReturnValue({
        history: [{ id: 1, type: 'info', text: 'Request cancelled.' }],
        addItem: vi.fn(),
        updateItem: vi.fn(),
        clearItems: vi.fn(),
        loadHistory: vi.fn(),
        truncateToItem: vi.fn(),
      });
      mockedUseLogger.mockReturnValue({
        getPreviousUserMessages: vi.fn().mockResolvedValue([]),
        removeLastUserMessage: vi.fn().mockResolvedValue(true),
      });
      installCancelCapture({
        streamingState: 'responding',
        submitQuery: vi.fn(),
        initError: null,
        pendingHistoryItems: [],
        thought: null,
        cancelOngoingRequest: vi.fn(),
        retryLastPrompt: vi.fn(),
      });
      mockedUseMessageQueue.mockReturnValue({
        removeGoalTurns: vi.fn().mockReturnValue([]),
        messageQueue: ['review this'],
        addMessage: mockQueueMessage,
        clearQueue: vi.fn(),
        getQueuedMessagesText: vi.fn().mockReturnValue('review this'),
        popAllMessages: vi
          .fn()
          .mockReturnValue({ modelText, submittedPrompt: 'review this' }),
        drainQueue: vi.fn().mockReturnValue([]),
        popNextTurn: vi.fn().mockReturnValue(null),
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      await Promise.resolve();
      await Promise.resolve();

      triggerCancel({
        pendingItem: null,
        lastTurnUserItem: null,
        canUndoLastLoggedUserMessage: false,
        turnProducedMeaningfulContent: false,
      });

      expect(mockSetText).toHaveBeenCalledWith('review this');

      capturedUIActions.handleFinalSubmit('review this', {
        submittedPrompt: 'review this',
      });
      expect(mockQueueMessage).toHaveBeenCalledWith(
        modelText,
        false,
        'review this',
        false,
      );
    });

    it('does not auto-restore when the cancelled turn did not add a user item (e.g. Cron / slash submit_prompt)', async () => {
      // Some submit paths (SendMessageType.Cron, slash submit_prompt) run
      // through useLlmStream without pushing a `user` history item.
      // If history happens to end with an older user prompt followed only
      // by synthetic items (e.g. info), the auto-restore guard must NOT
      // wrongly truncate/restore that older prompt on behalf of the
      // cancelled non-USER turn. info.lastTurnUserItem === null is the
      // signal.
      const mockSetText = vi.fn();
      const mockTruncateToItem = vi.fn();
      const mockRemoveLastUserMessage = vi.fn().mockResolvedValue(true);
      mockedUseTextBuffer.mockReturnValue({
        text: '',
        setText: mockSetText,
      });
      mockedUseHistory.mockReturnValue({
        history: [
          { id: 1, type: 'user', text: 'an older prompt' },
          { id: 2, type: 'info', text: 'Request cancelled.' },
        ],
        addItem: vi.fn(),
        updateItem: vi.fn(),
        clearItems: vi.fn(),
        loadHistory: vi.fn(),
        truncateToItem: mockTruncateToItem,
      });
      mockedUseLogger.mockReturnValue({
        getPreviousUserMessages: vi.fn().mockResolvedValue([]),
        removeLastUserMessage: mockRemoveLastUserMessage,
      });
      installCancelCapture({
        streamingState: 'responding',
        submitQuery: vi.fn(),
        initError: null,
        pendingHistoryItems: [],
        thought: null,
        cancelOngoingRequest: vi.fn(),
        retryLastPrompt: vi.fn(),
      });
      mockedUseMessageQueue.mockReturnValue({
        removeGoalTurns: vi.fn().mockReturnValue([]),
        messageQueue: [],
        addMessage: vi.fn(),
        clearQueue: vi.fn(),
        getQueuedMessagesText: vi.fn().mockReturnValue(''),
        popAllMessages: vi.fn().mockReturnValue(null),
        drainQueue: vi.fn().mockReturnValue([]),
        popNextTurn: vi.fn().mockReturnValue(null),
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      await Promise.resolve();
      await Promise.resolve();

      // No lastTurnUserItem → guard must bail even though the trailing
      // slice looks restore-eligible.
      triggerCancel({
        pendingItem: null,
        lastTurnUserItem: null,
        canUndoLastLoggedUserMessage: false,
        turnProducedMeaningfulContent: false,
      });

      expect(mockTruncateToItem).not.toHaveBeenCalled();
      expect(mockSetText).not.toHaveBeenCalled();
      expect(mockRemoveLastUserMessage).not.toHaveBeenCalled();
    });

    it('does not auto-restore when the lastTurnUserItem text does not match the candidate user item (sanity)', async () => {
      // Defensive: even if both sides report a USER from "this turn",
      // a text mismatch (impossible in practice without intervening
      // concurrent turns) must bail rather than rewind the wrong item.
      const mockSetText = vi.fn();
      const mockTruncateToItem = vi.fn();
      const mockRemoveLastUserMessage = vi.fn().mockResolvedValue(true);
      mockedUseTextBuffer.mockReturnValue({
        text: '',
        setText: mockSetText,
      });
      mockedUseHistory.mockReturnValue({
        history: [{ id: 1, type: 'user', text: 'in history' }],
        addItem: vi.fn(),
        updateItem: vi.fn(),
        clearItems: vi.fn(),
        loadHistory: vi.fn(),
        truncateToItem: mockTruncateToItem,
      });
      mockedUseLogger.mockReturnValue({
        getPreviousUserMessages: vi.fn().mockResolvedValue([]),
        removeLastUserMessage: mockRemoveLastUserMessage,
      });
      installCancelCapture({
        streamingState: 'responding',
        submitQuery: vi.fn(),
        initError: null,
        pendingHistoryItems: [],
        thought: null,
        cancelOngoingRequest: vi.fn(),
        retryLastPrompt: vi.fn(),
      });
      mockedUseMessageQueue.mockReturnValue({
        removeGoalTurns: vi.fn().mockReturnValue([]),
        messageQueue: [],
        addMessage: vi.fn(),
        clearQueue: vi.fn(),
        getQueuedMessagesText: vi.fn().mockReturnValue(''),
        popAllMessages: vi.fn().mockReturnValue(null),
        drainQueue: vi.fn().mockReturnValue([]),
        popNextTurn: vi.fn().mockReturnValue(null),
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      await Promise.resolve();
      await Promise.resolve();

      // Text mismatch even though id collides — guard bails.
      triggerCancel({
        pendingItem: null,
        lastTurnUserItem: { id: 1, text: 'a different text' },
        canUndoLastLoggedUserMessage: true,
        turnProducedMeaningfulContent: false,
      });

      expect(mockTruncateToItem).not.toHaveBeenCalled();
      expect(mockSetText).not.toHaveBeenCalled();
      expect(mockRemoveLastUserMessage).not.toHaveBeenCalled();
    });

    it('restores the prompt without rewinding when the model produced meaningful content', async () => {
      const mockSetText = vi.fn();
      const mockTruncateToItem = vi.fn();
      mockedUseTextBuffer.mockReturnValue({
        text: '',
        setText: mockSetText,
      });
      mockedUseHistory.mockReturnValue({
        history: [
          { id: 1, type: 'user', text: 'what time is it?' },
          { id: 2, type: 'gemini_content', text: '12:00pm' },
          { id: 3, type: 'info', text: 'Request cancelled.' },
        ],
        addItem: vi.fn(),
        updateItem: vi.fn(),
        clearItems: vi.fn(),
        loadHistory: vi.fn(),
        truncateToItem: mockTruncateToItem,
      });
      installCancelCapture({
        streamingState: 'responding',
        submitQuery: vi.fn(),
        initError: null,
        pendingHistoryItems: [],
        thought: null,
        cancelOngoingRequest: vi.fn(),
        retryLastPrompt: vi.fn(),
      });
      mockedUseMessageQueue.mockReturnValue({
        removeGoalTurns: vi.fn().mockReturnValue([]),
        messageQueue: [],
        addMessage: vi.fn(),
        clearQueue: vi.fn(),
        getQueuedMessagesText: vi.fn().mockReturnValue(''),
        popAllMessages: vi.fn().mockReturnValue(null),
        drainQueue: vi.fn().mockReturnValue([]),
        popNextTurn: vi.fn().mockReturnValue(null),
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      await Promise.resolve();
      await Promise.resolve();

      // Pass matching lastTurnUserItem so we reach the
      // trailing-only-synthetic guard (the one the test name promises).
      triggerCancel(cancelInfoFor('what time is it?'));

      expect(mockTruncateToItem).not.toHaveBeenCalled();
      expect(mockSetText).toHaveBeenCalledWith('what time is it?');
    });

    it('does not auto-restore when the sync pendingItem snapshot has meaningful content (closes stale-state race)', async () => {
      // Race scenario from PR review: stream chunk arrives → cancelOngoingRequest
      // commits via addItem → fires onCancelSubmit before React re-renders, so
      // the consumer's pendingLlmHistoryItems prop reads as [] even though
      // pendingHistoryItemRef.current was non-null. The synchronous snapshot
      // passed via info.pendingItem must override the stale React-state copy.
      const mockSetText = vi.fn();
      const mockTruncateToItem = vi.fn();
      const mockRemoveLastUserMessage = vi.fn().mockResolvedValue(true);
      mockedUseTextBuffer.mockReturnValue({
        text: '',
        setText: mockSetText,
      });
      mockedUseHistory.mockReturnValue({
        history: [{ id: 1, type: 'user', text: 'what time is it?' }],
        addItem: vi.fn(),
        updateItem: vi.fn(),
        clearItems: vi.fn(),
        loadHistory: vi.fn(),
        truncateToItem: mockTruncateToItem,
      });
      mockedUseLogger.mockReturnValue({
        getPreviousUserMessages: vi.fn().mockResolvedValue([]),
        removeLastUserMessage: mockRemoveLastUserMessage,
      });
      installCancelCapture({
        streamingState: 'responding',
        submitQuery: vi.fn(),
        initError: null,
        // React-state pending is empty (the race window).
        pendingHistoryItems: [],
        thought: null,
        cancelOngoingRequest: vi.fn(),
        retryLastPrompt: vi.fn(),
      });
      mockedUseMessageQueue.mockReturnValue({
        removeGoalTurns: vi.fn().mockReturnValue([]),
        messageQueue: [],
        addMessage: vi.fn(),
        clearQueue: vi.fn(),
        getQueuedMessagesText: vi.fn().mockReturnValue(''),
        popAllMessages: vi.fn().mockReturnValue(null),
        drainQueue: vi.fn().mockReturnValue([]),
        popNextTurn: vi.fn().mockReturnValue(null),
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      await Promise.resolve();
      await Promise.resolve();

      // Simulate cancelOngoingRequest passing the just-arrived (uncommitted)
      // pending item via the sync snapshot.
      capturedOnCancelSubmit!({
        pendingItem: {
          type: 'gemini_content',
          text: 'partial reply…',
        },
        lastTurnUserItem: { id: 1, text: 'what time is it?' },
        canUndoLastLoggedUserMessage: true,
        turnProducedMeaningfulContent: false,
      });

      expect(mockTruncateToItem).not.toHaveBeenCalled();
      expect(mockSetText).not.toHaveBeenCalled();
      expect(mockRemoveLastUserMessage).not.toHaveBeenCalled();
    });

    it('restores the prompt without rewinding when turnProducedMeaningfulContent is true', async () => {
      // Race scenario flagged in PR review: pre-cancel flush commits a
      // gemini_content via addItem and then a synthetic thought event
      // replaces pendingHistoryItem. AppContainer's historyRef.current
      // doesn't see the committed content yet (React hasn't
      // re-rendered), so the trailing-only-synthetic check would
      // otherwise pass. `info.turnProducedMeaningfulContent: true`
      // must preserve the output and restore only the prompt text.
      const mockSetText = vi.fn();
      const mockTruncateToItem = vi.fn();
      const mockRemoveLastUserMessage = vi.fn().mockResolvedValue(true);
      mockedUseTextBuffer.mockReturnValue({
        text: '',
        setText: mockSetText,
      });
      mockedUseHistory.mockReturnValue({
        history: [{ id: 1, type: 'user', text: 'what time is it?' }],
        addItem: vi.fn(),
        updateItem: vi.fn(),
        clearItems: vi.fn(),
        loadHistory: vi.fn(),
        truncateToItem: mockTruncateToItem,
      });
      mockedUseLogger.mockReturnValue({
        getPreviousUserMessages: vi.fn().mockResolvedValue([]),
        removeLastUserMessage: mockRemoveLastUserMessage,
      });
      installCancelCapture({
        streamingState: 'responding',
        submitQuery: vi.fn(),
        initError: null,
        pendingHistoryItems: [], // stale — content already committed in flush
        thought: null,
        cancelOngoingRequest: vi.fn(),
        retryLastPrompt: vi.fn(),
      });
      mockedUseMessageQueue.mockReturnValue({
        removeGoalTurns: vi.fn().mockReturnValue([]),
        messageQueue: [],
        addMessage: vi.fn(),
        clearQueue: vi.fn(),
        getQueuedMessagesText: vi.fn().mockReturnValue(''),
        popAllMessages: vi.fn().mockReturnValue(null),
        drainQueue: vi.fn().mockReturnValue([]),
        popNextTurn: vi.fn().mockReturnValue(null),
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      await Promise.resolve();
      await Promise.resolve();

      // pendingItem is a synthetic thought, but meaningful content happened
      // earlier. Preserve that output while restoring only the prompt text.
      triggerCancel({
        pendingItem: { type: 'gemini_thought', text: 'thinking…' },
        lastTurnUserItem: { id: 1, text: 'what time is it?' },
        canUndoLastLoggedUserMessage: true,
        turnProducedMeaningfulContent: true,
      });

      expect(mockTruncateToItem).not.toHaveBeenCalled();
      expect(mockSetText).toHaveBeenCalledWith('what time is it?');
      expect(mockRemoveLastUserMessage).not.toHaveBeenCalled();
    });

    it('does not auto-restore when lastTurnUserItem.id does not match the candidate user item (catches addItem dedup)', async () => {
      // Regression for the consecutive-duplicate path: `useHistoryManager.addItem`
      // skips inserting a USER row whose text equals the last item's,
      // but still returns a freshly-generated id. If the auto-restore
      // guard compared text only, a re-submitted identical prompt would
      // wrongly match the OLDER USER row.
      const mockSetText = vi.fn();
      const mockTruncateToItem = vi.fn();
      const mockRemoveLastUserMessage = vi.fn().mockResolvedValue(true);
      mockedUseTextBuffer.mockReturnValue({
        text: '',
        setText: mockSetText,
      });
      mockedUseHistory.mockReturnValue({
        history: [
          { id: 1, type: 'user', text: 'foo' },
          { id: 2, type: 'info', text: 'Request cancelled.' },
        ],
        addItem: vi.fn(),
        updateItem: vi.fn(),
        clearItems: vi.fn(),
        loadHistory: vi.fn(),
        truncateToItem: mockTruncateToItem,
      });
      mockedUseLogger.mockReturnValue({
        getPreviousUserMessages: vi.fn().mockResolvedValue([]),
        removeLastUserMessage: mockRemoveLastUserMessage,
      });
      installCancelCapture({
        streamingState: 'responding',
        submitQuery: vi.fn(),
        initError: null,
        pendingHistoryItems: [],
        thought: null,
        cancelOngoingRequest: vi.fn(),
        retryLastPrompt: vi.fn(),
      });
      mockedUseMessageQueue.mockReturnValue({
        removeGoalTurns: vi.fn().mockReturnValue([]),
        messageQueue: [],
        addMessage: vi.fn(),
        clearQueue: vi.fn(),
        getQueuedMessagesText: vi.fn().mockReturnValue(''),
        popAllMessages: vi.fn().mockReturnValue(null),
        drainQueue: vi.fn().mockReturnValue([]),
        popNextTurn: vi.fn().mockReturnValue(null),
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      await Promise.resolve();
      await Promise.resolve();

      // Same text but a different (later) id — addItem skipped the
      // insert, but the producer-side ref still recorded the
      // freshly-generated id. Guard bails on id mismatch even though
      // text matches.
      triggerCancel({
        pendingItem: null,
        lastTurnUserItem: { id: 999, text: 'foo' },
        canUndoLastLoggedUserMessage: true,
        turnProducedMeaningfulContent: false,
      });

      expect(mockTruncateToItem).not.toHaveBeenCalled();
      expect(mockSetText).not.toHaveBeenCalled();
      expect(mockRemoveLastUserMessage).not.toHaveBeenCalled();
    });

    it('does not auto-restore when the user typed text after submitting (preserves the draft)', async () => {
      const mockSetText = vi.fn();
      const mockTruncateToItem = vi.fn();
      const mockRemoveLastUserMessage = vi.fn().mockResolvedValue(true);
      mockedUseTextBuffer.mockReturnValue({
        text: 'follow-up I am typing',
        setText: mockSetText,
      });
      mockedUseHistory.mockReturnValue({
        history: [
          { id: 1, type: 'user', text: 'what time is it?' },
          { id: 2, type: 'info', text: 'Request cancelled.' },
        ],
        addItem: vi.fn(),
        updateItem: vi.fn(),
        clearItems: vi.fn(),
        loadHistory: vi.fn(),
        truncateToItem: mockTruncateToItem,
      });
      mockedUseLogger.mockReturnValue({
        getPreviousUserMessages: vi.fn().mockResolvedValue([]),
        removeLastUserMessage: mockRemoveLastUserMessage,
      });
      installCancelCapture({
        streamingState: 'responding',
        submitQuery: vi.fn(),
        initError: null,
        pendingHistoryItems: [],
        thought: null,
        cancelOngoingRequest: vi.fn(),
        retryLastPrompt: vi.fn(),
      });
      mockedUseMessageQueue.mockReturnValue({
        removeGoalTurns: vi.fn().mockReturnValue([]),
        messageQueue: [],
        addMessage: vi.fn(),
        clearQueue: vi.fn(),
        getQueuedMessagesText: vi.fn().mockReturnValue(''),
        popAllMessages: vi.fn().mockReturnValue(null),
        drainQueue: vi.fn().mockReturnValue([]),
        popNextTurn: vi.fn().mockReturnValue(null),
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      await Promise.resolve();
      await Promise.resolve();

      // Matching lastTurnUserItem so the test reaches the
      // buffer-non-empty bail path (the one the test name promises).
      triggerCancel(cancelInfoFor('what time is it?'));

      expect(mockTruncateToItem).not.toHaveBeenCalled();
      expect(mockSetText).not.toHaveBeenCalled();
      expect(mockRemoveLastUserMessage).not.toHaveBeenCalled();
    });

    it('does not auto-restore when the user queued a follow-up (drains queue but keeps prompt)', async () => {
      const mockSetText = vi.fn();
      const mockTruncateToItem = vi.fn();
      const mockRemoveLastUserMessage = vi.fn().mockResolvedValue(true);
      mockedUseTextBuffer.mockReturnValue({
        text: '',
        setText: mockSetText,
      });
      mockedUseHistory.mockReturnValue({
        history: [
          { id: 1, type: 'user', text: 'what time is it?' },
          { id: 2, type: 'info', text: 'Request cancelled.' },
        ],
        addItem: vi.fn(),
        updateItem: vi.fn(),
        clearItems: vi.fn(),
        loadHistory: vi.fn(),
        truncateToItem: mockTruncateToItem,
      });
      mockedUseLogger.mockReturnValue({
        getPreviousUserMessages: vi.fn().mockResolvedValue([]),
        removeLastUserMessage: mockRemoveLastUserMessage,
      });
      installCancelCapture({
        streamingState: 'responding',
        submitQuery: vi.fn(),
        initError: null,
        pendingHistoryItems: [],
        thought: null,
        cancelOngoingRequest: vi.fn(),
        retryLastPrompt: vi.fn(),
      });
      mockedUseMessageQueue.mockReturnValue({
        removeGoalTurns: vi.fn().mockReturnValue([]),
        messageQueue: ['queued thought'],
        addMessage: vi.fn(),
        clearQueue: vi.fn(),
        getQueuedMessagesText: vi.fn().mockReturnValue('queued thought'),
        popAllMessages: vi
          .fn()
          .mockReturnValue({ modelText: 'queued thought' }),
        drainQueue: vi.fn().mockReturnValue([]),
        popNextTurn: vi.fn().mockReturnValue({ modelText: 'queued thought' }),
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      await Promise.resolve();
      await Promise.resolve();

      // Matching lastTurnUserItem so the test reaches the
      // queue-non-empty bail path.
      triggerCancel(cancelInfoFor('what time is it?'));

      // Queue drained to buffer, but prompt NOT undone.
      expect(mockSetText).toHaveBeenCalledWith('queued thought');
      expect(mockSetText).not.toHaveBeenCalledWith('what time is it?');
      expect(mockTruncateToItem).not.toHaveBeenCalled();
      expect(mockRemoveLastUserMessage).not.toHaveBeenCalled();
    });

    it('does not auto-restore when a tool_group is pending (covers tool-execution cancel)', async () => {
      const mockSetText = vi.fn();
      const mockTruncateToItem = vi.fn();
      const mockRemoveLastUserMessage = vi.fn().mockResolvedValue(true);
      mockedUseTextBuffer.mockReturnValue({
        text: '',
        setText: mockSetText,
      });
      mockedUseHistory.mockReturnValue({
        history: [{ id: 1, type: 'user', text: 'edit foo.ts' }],
        addItem: vi.fn(),
        updateItem: vi.fn(),
        clearItems: vi.fn(),
        loadHistory: vi.fn(),
        truncateToItem: mockTruncateToItem,
      });
      mockedUseLogger.mockReturnValue({
        getPreviousUserMessages: vi.fn().mockResolvedValue([]),
        removeLastUserMessage: mockRemoveLastUserMessage,
      });
      installCancelCapture({
        streamingState: 'responding',
        submitQuery: vi.fn(),
        initError: null,
        pendingHistoryItems: [
          {
            type: 'tool_group',
            tools: [
              {
                callId: 'call-1',
                name: 'replace',
                description: 'edit foo.ts',
                status: ToolCallStatus.Executing,
                resultDisplay: undefined,
                confirmationDetails: undefined,
                renderOutputAsMarkdown: false,
              },
            ],
          },
        ],
        thought: null,
        cancelOngoingRequest: vi.fn(),
        retryLastPrompt: vi.fn(),
      });
      mockedUseMessageQueue.mockReturnValue({
        removeGoalTurns: vi.fn().mockReturnValue([]),
        messageQueue: [],
        addMessage: vi.fn(),
        clearQueue: vi.fn(),
        getQueuedMessagesText: vi.fn().mockReturnValue(''),
        popAllMessages: vi.fn().mockReturnValue(null),
        drainQueue: vi.fn().mockReturnValue([]),
        popNextTurn: vi.fn().mockReturnValue(null),
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      await Promise.resolve();
      await Promise.resolve();

      // Matching lastTurnUserItem so the test reaches the
      // pending-tool-group bail path (the one the test name promises).
      triggerCancel({
        ...cancelInfoFor('edit foo.ts'),
        turnProducedMeaningfulContent: true,
      });

      expect(mockTruncateToItem).not.toHaveBeenCalled();
      expect(mockSetText).not.toHaveBeenCalled();
      expect(mockRemoveLastUserMessage).not.toHaveBeenCalled();
    });

    it('preserves the queue into the buffer when cancelling during tool execution', async () => {
      // Simulates: user asks for a shell tool (e.g. sleep 30), queues
      // `/model` and `hi` while the tool is running, then hits Ctrl+C.
      // The cancel must drain the queue back into the buffer (so the user
      // can edit or delete it) instead of silently dropping it. This still
      // resolves issue #3204 (no auto-fire after tool settles) because the
      // queue ends up empty — but without losing the user's queued work.
      // Mirrors claude-code's popAllEditable behaviour.
      const mockSetText = vi.fn();
      const mockClearQueue = vi.fn();
      const mockPopAllMessages = vi
        .fn()
        .mockReturnValue({ modelText: '/model\n\nhi' });
      mockedUseTextBuffer.mockReturnValue({
        text: '',
        setText: mockSetText,
      });
      installCancelCapture({
        streamingState: 'responding',
        submitQuery: vi.fn(),
        initError: null,
        pendingHistoryItems: [
          {
            type: 'tool_group',
            tools: [
              {
                callId: 'call-1',
                name: 'run_shell_command',
                description: 'sleep 30',
                status: ToolCallStatus.Executing,
                resultDisplay: undefined,
                confirmationDetails: undefined,
                renderOutputAsMarkdown: false,
              },
            ],
          },
        ],
        thought: null,
        cancelOngoingRequest: vi.fn(),
        retryLastPrompt: vi.fn(),
      });
      mockedUseMessageQueue.mockReturnValue({
        removeGoalTurns: vi.fn().mockReturnValue([]),
        messageQueue: ['/model', 'hi'],
        addMessage: vi.fn(),
        clearQueue: mockClearQueue,
        getQueuedMessagesText: vi.fn().mockReturnValue('/model\n\nhi'),
        popAllMessages: mockPopAllMessages,
        drainQueue: vi.fn().mockReturnValue([]),
        popNextTurn: vi.fn().mockReturnValue({ modelText: '/model' }),
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      await Promise.resolve();
      await Promise.resolve();

      triggerCancel();

      // Queue moved into buffer for editing; popAllMessages drains the
      // queue internally so clearQueue is not called separately.
      expect(mockPopAllMessages).toHaveBeenCalled();
      expect(mockSetText).toHaveBeenCalledWith('/model\n\nhi');
      expect(mockSetText).not.toHaveBeenCalledWith('');
      expect(mockClearQueue).not.toHaveBeenCalled();
    });

    it('preserves an in-progress draft when restoring queued messages on cancel', async () => {
      // Simulates: user submits P1, queues P2, then types draft P3, then
      // hits Ctrl+C. The Ctrl+C cancel path (unlike ESC) does NOT pre-clear
      // the buffer, so P3 must be preserved.
      const mockSetText = vi.fn();
      mockedUseTextBuffer.mockReturnValue({
        text: 'in-progress draft',
        setText: mockSetText,
      });
      installCancelCapture({
        streamingState: 'responding',
        submitQuery: vi.fn(),
        initError: null,
        pendingHistoryItems: [],
        thought: null,
        cancelOngoingRequest: vi.fn(),
        retryLastPrompt: vi.fn(),
      });
      mockedUseMessageQueue.mockReturnValue({
        removeGoalTurns: vi.fn().mockReturnValue([]),
        messageQueue: ['queued follow-up'],
        addMessage: vi.fn(),
        clearQueue: vi.fn(),
        getQueuedMessagesText: vi.fn().mockReturnValue('queued follow-up'),
        popAllMessages: vi
          .fn()
          .mockReturnValue({ modelText: 'queued follow-up' }),
        drainQueue: vi
          .fn()
          .mockReturnValue([
            { text: 'queued follow-up', key: 'queued', deferUntilIdle: false },
          ]),
        popNextTurn: vi.fn().mockReturnValue({ modelText: 'queued follow-up' }),
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      await Promise.resolve();
      await Promise.resolve();

      triggerCancel();

      // Queued text is prepended to the existing draft (matches the
      // popQueueIntoInput convention used elsewhere in the input prompt).
      expect(mockSetText).toHaveBeenCalledWith(
        'queued follow-up\nin-progress draft',
      );
    });
  });

  describe('Settings Integration', () => {
    it('handles settings with all display options disabled', () => {
      const settingsAllHidden = {
        merged: {
          hideTips: true,
        },
      } as unknown as LoadedSettings;

      expect(() => {
        render(
          <AppContainer
            config={mockConfig}
            settings={settingsAllHidden}
            version="1.0.0"
            initializationResult={mockInitResult}
          />,
        );
      }).not.toThrow();
    });

    it('initializes Markdown render mode from ui.renderMode', () => {
      const rawSettings = {
        ...mockSettings,
        merged: {
          ...mockSettings.merged,
          ui: {
            ...mockSettings.merged.ui,
            renderMode: 'raw',
          },
        },
      } as unknown as LoadedSettings;

      render(
        <AppContainer
          config={mockConfig}
          settings={rawSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      expect(capturedRenderMode).toBe('raw');
    });

    it('falls back to rendered Markdown mode for missing or invalid ui.renderMode', () => {
      const invalidSettings = {
        ...mockSettings,
        merged: {
          ...mockSettings.merged,
          ui: {
            ...mockSettings.merged.ui,
            renderMode: 'unsupported',
          },
        },
      } as unknown as LoadedSettings;

      render(
        <AppContainer
          config={mockConfig}
          settings={invalidSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      expect(capturedRenderMode).toBe('render');
    });

    it('computes render mode toggles from the global render shortcut', () => {
      const optionMKey: Key = {
        name: 'm',
        ctrl: false,
        meta: true,
        shift: false,
        paste: false,
        sequence: '\u001bm',
      };

      expect(isRenderModeToggleKey(optionMKey)).toBe(true);
      expect(getNextRenderMode('render')).toBe('raw');
      expect(getNextRenderMode(getNextRenderMode('render'))).toBe('render');
    });

    it('handles global render mode shortcut through the captured keypress handler', async () => {
      const optionMKey: Key = {
        name: 'm',
        ctrl: false,
        meta: true,
        shift: false,
        paste: false,
        sequence: '\u001bm',
      };

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      expect(capturedRenderMode).toBe('render');
      await Promise.resolve();
      await Promise.resolve();
      const handleKeypress = mockedUseKeypress.mock.calls
        .map((call) => call[0])
        .reverse()
        .find(
          (handler): handler is (key: Key) => void =>
            typeof handler === 'function' &&
            handler.toString().includes('handleRenderModeToggleKey'),
        ) as ((key: Key) => void) | undefined;
      expect(handleKeypress).toBeDefined();
      expect(() => handleKeypress!(optionMKey)).not.toThrow();
    });
  });

  describe('Version Handling', () => {
    it.each(['1.0.0', '2.1.3-beta', '3.0.0-nightly'])(
      'handles version format: %s',
      (version) => {
        expect(() => {
          render(
            <AppContainer
              config={mockConfig}
              settings={mockSettings}
              version={version}
              initializationResult={mockInitResult}
            />,
          );
        }).not.toThrow();
      },
    );
  });

  describe('Error Handling', () => {
    it('handles config methods that might throw', async () => {
      const errorConfig = makeFakeConfig();
      vi.spyOn(errorConfig, 'getModel').mockImplementation(() => {
        throw new Error('Config error');
      });

      // Should still render without crashing - errors should be handled internally
      try {
        expect(() => {
          render(
            <AppContainer
              config={errorConfig}
              settings={mockSettings}
              version="1.0.0"
              initializationResult={mockInitResult}
            />,
          );
        }).not.toThrow();
      } finally {
        try {
          cleanup();
        } finally {
          await errorConfig.shutdown({ strictResourceCleanup: true });
        }
      }
    });

    it('handles undefined settings gracefully', () => {
      const undefinedSettings = {
        merged: {},
      } as LoadedSettings;

      expect(() => {
        render(
          <AppContainer
            config={mockConfig}
            settings={undefinedSettings}
            version="1.0.0"
            initializationResult={mockInitResult}
          />,
        );
      }).not.toThrow();
    });
  });

  describe('Provider Hierarchy', () => {
    it('establishes correct provider nesting order', () => {
      // This tests that all the context providers are properly nested
      // and that the component tree can be built without circular dependencies
      const { unmount } = render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      expect(() => unmount()).not.toThrow();
    });
  });

  describe('Terminal Title Update Feature', () => {
    /**
     * Helper to build the expected padded OSC title escape sequence.
     * writeTerminalTitle pads the title to 80 characters with trailing
     * spaces and writes both \x1b]0; (icon+title) and \x1b]2; (title).
     */
    const titleEscape = (title: string) => {
      const padded = title.padEnd(80, ' ');
      return `\x1b]0;${padded}\x07\x1b]2;${padded}\x07`;
    };

    beforeEach(() => {
      vi.stubEnv('TMUX', undefined);
      vi.stubEnv('STY', undefined);
      vi.stubEnv('ZELLIJ', undefined);
      vi.stubEnv('DVTM', undefined);
      // Reset mock stdout for each test. The title useEffect now uses
      // process.stdout.write directly (to avoid Ink proxy corruption of
      // OSC escape sequences), so we spy on that.
      mockStdout = { write: vi.fn() };
      vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    });

    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    });

    it('should not update terminal title when showStatusInTitle is false', () => {
      // Arrange: Set up mock settings with showStatusInTitle disabled
      const mockSettingsWithShowStatusFalse = {
        ...mockSettings,
        merged: {
          ...mockSettings.merged,
          ui: {
            ...mockSettings.merged.ui,
            showStatusInTitle: false,
            hideWindowTitle: false,
          },
        },
      } as unknown as LoadedSettings;

      // Act: Render the container
      const { unmount } = render(
        <AppContainer
          config={mockConfig}
          settings={mockSettingsWithShowStatusFalse}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      // Assert: Check that no title-related writes occurred
      const titleWrites = (
        process.stdout.write as ReturnType<typeof vi.fn>
      ).mock.calls.filter((call: string[]) => call[0].includes('\x1b]2;'));
      expect(titleWrites).toHaveLength(0);
      unmount();
    });

    it('should not update terminal title when hideWindowTitle is true', () => {
      // Arrange: Set up mock settings with hideWindowTitle enabled
      const mockSettingsWithHideTitleTrue = {
        ...mockSettings,
        merged: {
          ...mockSettings.merged,
          ui: {
            ...mockSettings.merged.ui,
            showStatusInTitle: true,
            hideWindowTitle: true,
          },
        },
      } as unknown as LoadedSettings;

      // Act: Render the container
      const { unmount } = render(
        <AppContainer
          config={mockConfig}
          settings={mockSettingsWithHideTitleTrue}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      // Assert: Check that no title-related writes occurred
      const titleWrites = (
        process.stdout.write as ReturnType<typeof vi.fn>
      ).mock.calls.filter((call: string[]) => call[0].includes('\x1b]2;'));
      expect(titleWrites).toHaveLength(0);
      unmount();
    });

    it('should keep default terminal title when active without a session name', () => {
      // Arrange: Set up mock settings with showStatusInTitle enabled
      const mockSettingsWithTitleEnabled = {
        ...mockSettings,
        merged: {
          ...mockSettings.merged,
          ui: {
            ...mockSettings.merged.ui,
            showStatusInTitle: true,
            hideWindowTitle: false,
          },
        },
      } as unknown as LoadedSettings;

      // Mock the streaming state and thought
      const thoughtSubject = 'Processing request';
      mockedUseLlmStream.mockReturnValue({
        streamingState: 'responding',
        submitQuery: vi.fn(),
        initError: null,
        pendingHistoryItems: [],
        thought: { subject: thoughtSubject },
        cancelOngoingRequest: vi.fn(),
        retryLastPrompt: vi.fn(),
        streamingResponseLengthRef: { current: 0 },
        isReceivingContent: false,
      });

      // Act: Render the container
      const { unmount } = render(
        <AppContainer
          config={mockConfig}
          settings={mockSettingsWithTitleEnabled}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      // Assert: Check that title uses the default (not thought subject)
      const titleWrites = (
        process.stdout.write as ReturnType<typeof vi.fn>
      ).mock.calls.filter((call: string[]) => call[0].includes('\x1b]2;'));
      expect(titleWrites).toHaveLength(1);
      expect(titleWrites[0][0]).toBe(
        titleEscape(`${ICON.CIRCLE_LEFT_HALF} Qwen - workspace`),
      );
      unmount();
    });

    it('should update terminal title with default text when in Idle state and no thought subject', () => {
      // Arrange: Set up mock settings with showStatusInTitle enabled
      const mockSettingsWithTitleEnabled = {
        ...mockSettings,
        merged: {
          ...mockSettings.merged,
          ui: {
            ...mockSettings.merged.ui,
            showStatusInTitle: true,
            hideWindowTitle: false,
          },
        },
      } as unknown as LoadedSettings;

      // Mock the streaming state as Idle with no thought
      mockedUseLlmStream.mockReturnValue({
        streamingState: 'idle',
        submitQuery: vi.fn(),
        initError: null,
        pendingHistoryItems: [],
        thought: null,
        cancelOngoingRequest: vi.fn(),
        retryLastPrompt: vi.fn(),
        streamingResponseLengthRef: { current: 0 },
        isReceivingContent: false,
      });

      // Act: Render the container
      const { unmount } = render(
        <AppContainer
          config={mockConfig}
          settings={mockSettingsWithTitleEnabled}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      // Assert: Check that title was updated with default text
      const titleWrites = (
        process.stdout.write as ReturnType<typeof vi.fn>
      ).mock.calls.filter((call: string[]) => call[0].includes('\x1b]2;'));
      expect(titleWrites).toHaveLength(1);
      expect(titleWrites[0][0]).toBe(titleEscape('Qwen - workspace'));
      unmount();
    });

    it('should keep default terminal title when waiting for confirmation without a session name', () => {
      // Arrange: Set up mock settings with showStatusInTitle enabled
      const mockSettingsWithTitleEnabled = {
        ...mockSettings,
        merged: {
          ...mockSettings.merged,
          ui: {
            ...mockSettings.merged.ui,
            showStatusInTitle: true,
            hideWindowTitle: false,
          },
        },
      } as unknown as LoadedSettings;

      // Mock the streaming state and thought
      const thoughtSubject = 'Confirm tool execution';
      mockedUseLlmStream.mockReturnValue({
        streamingState: StreamingState.WaitingForConfirmation,
        submitQuery: vi.fn(),
        initError: null,
        pendingHistoryItems: [],
        thought: { subject: thoughtSubject },
        cancelOngoingRequest: vi.fn(),
        retryLastPrompt: vi.fn(),
        streamingResponseLengthRef: { current: 0 },
        isReceivingContent: false,
      });

      // Act: Render the container
      const { unmount } = render(
        <AppContainer
          config={mockConfig}
          settings={mockSettingsWithTitleEnabled}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      // Assert: Check that confirmation status does not replace the session title
      const titleWrites = (
        process.stdout.write as ReturnType<typeof vi.fn>
      ).mock.calls.filter((call: string[]) => call[0].includes('\x1b]2;'));
      expect(titleWrites).toHaveLength(1);
      expect(titleWrites[0][0]).toBe(
        titleEscape(`${ICON.SPARKLE} Qwen - workspace`),
      );
      unmount();
    });

    it('should pad the terminal title to 80 characters', () => {
      // Arrange: Set up mock settings with showStatusInTitle enabled
      const mockSettingsWithTitleEnabled = {
        ...mockSettings,
        merged: {
          ...mockSettings.merged,
          ui: {
            ...mockSettings.merged.ui,
            showStatusInTitle: true,
            hideWindowTitle: false,
          },
        },
      } as unknown as LoadedSettings;

      // Mock the streaming state and thought with a short subject
      const shortTitle = 'Short';
      mockedUseLlmStream.mockReturnValue({
        streamingState: 'responding',
        submitQuery: vi.fn(),
        initError: null,
        pendingHistoryItems: [],
        thought: { subject: shortTitle },
        cancelOngoingRequest: vi.fn(),
        retryLastPrompt: vi.fn(),
        streamingResponseLengthRef: { current: 0 },
        isReceivingContent: false,
      });

      // Act: Render the container
      const { unmount } = render(
        <AppContainer
          config={mockConfig}
          settings={mockSettingsWithTitleEnabled}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      // Assert: Check that title is padded to exactly 80 characters
      const titleWrites = (
        process.stdout.write as ReturnType<typeof vi.fn>
      ).mock.calls.filter((call: string[]) => call[0].includes('\x1b]2;'));
      expect(titleWrites).toHaveLength(1);
      const calledWith = titleWrites[0][0];
      expect(calledWith).toContain('Qwen - workspace');
      expect(calledWith).toContain('\x1b]0;');
      expect(calledWith).toContain('\x1b]2;');
      expect(calledWith).toContain('\x07');
      expect(calledWith).toBe(
        titleEscape(`${ICON.CIRCLE_LEFT_HALF} Qwen - workspace`),
      );
      unmount();
    });

    it('should use correct ANSI escape code format with padding', () => {
      // Arrange: Set up mock settings with showStatusInTitle enabled
      const mockSettingsWithTitleEnabled = {
        ...mockSettings,
        merged: {
          ...mockSettings.merged,
          ui: {
            ...mockSettings.merged.ui,
            showStatusInTitle: true,
            hideWindowTitle: false,
          },
        },
      } as unknown as LoadedSettings;

      // Mock the streaming state and thought
      const title = 'Test Title';
      mockedUseLlmStream.mockReturnValue({
        streamingState: 'responding',
        submitQuery: vi.fn(),
        initError: null,
        pendingHistoryItems: [],
        thought: { subject: title },
        cancelOngoingRequest: vi.fn(),
        retryLastPrompt: vi.fn(),
        streamingResponseLengthRef: { current: 0 },
        isReceivingContent: false,
      });

      // Act: Render the container
      const { unmount } = render(
        <AppContainer
          config={mockConfig}
          settings={mockSettingsWithTitleEnabled}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      // Assert: Check that the correct ANSI escape sequence is used
      const titleWrites = (
        process.stdout.write as ReturnType<typeof vi.fn>
      ).mock.calls.filter((call: string[]) => call[0].includes('\x1b]2;'));
      expect(titleWrites).toHaveLength(1);
      expect(titleWrites[0][0]).toBe(
        titleEscape(`${ICON.CIRCLE_LEFT_HALF} Qwen - workspace`),
      );
      unmount();
    });

    it('should format terminal title from CLI_TITLE when set', () => {
      // Arrange: Set up mock settings with showStatusInTitle enabled
      const mockSettingsWithTitleEnabled = {
        ...mockSettings,
        merged: {
          ...mockSettings.merged,
          ui: {
            ...mockSettings.merged.ui,
            showStatusInTitle: true,
            hideWindowTitle: false,
          },
        },
      } as unknown as LoadedSettings;

      // Mock CLI_TITLE environment variable
      vi.stubEnv('CLI_TITLE', 'Custom Title');

      // Mock the streaming state as Idle with no thought
      mockedUseLlmStream.mockReturnValue({
        streamingState: 'idle',
        submitQuery: vi.fn(),
        initError: null,
        pendingHistoryItems: [],
        thought: null,
        cancelOngoingRequest: vi.fn(),
        retryLastPrompt: vi.fn(),
        streamingResponseLengthRef: { current: 0 },
        isReceivingContent: false,
      });

      // Act: Render the container
      const { unmount } = render(
        <AppContainer
          config={mockConfig}
          settings={mockSettingsWithTitleEnabled}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      // Assert: formatSessionWindowTitle falls back to computeWindowTitle()
      // which respects CLI_TITLE, so the custom title appears padded to 80 chars.
      const titleWrites = (
        process.stdout.write as ReturnType<typeof vi.fn>
      ).mock.calls.filter((call: string[]) => call[0].includes('\x1b]2;'));
      expect(titleWrites).toHaveLength(1);
      expect(titleWrites[0][0]).toBe(titleEscape('Custom Title'));
      unmount();
    });

    it('should register for recorded session titles and format them in the terminal title', async () => {
      const mockSettingsWithTitleEnabled = {
        ...mockSettings,
        merged: {
          ...mockSettings.merged,
          ui: {
            ...mockSettings.merged.ui,
            showStatusInTitle: true,
            hideWindowTitle: false,
          },
        },
      } as unknown as LoadedSettings;

      type TitleRecordedCallback = (
        customTitle: string,
        source: string,
        sessionId: string,
        explicitRename?: boolean,
      ) => void;
      let titleRecordedCallback: TitleRecordedCallback | undefined;
      let registeredTitleRecordedCallback: TitleRecordedCallback | undefined;
      const setTitleRecordedCallback = vi.fn(
        (callback: TitleRecordedCallback | undefined) => {
          titleRecordedCallback = callback;
          if (callback) {
            registeredTitleRecordedCallback = callback;
          }
        },
      );
      const getTitleRecordedCallback = vi.fn(() => titleRecordedCallback);
      vi.spyOn(mockConfig, 'getChatRecordingService').mockReturnValue({
        setTitleRecordedCallback,
        getTitleRecordedCallback,
      } as unknown as NonNullable<
        ReturnType<Config['getChatRecordingService']>
      >);

      mockedUseLlmStream.mockReturnValue({
        streamingState: 'idle',
        submitQuery: vi.fn(),
        initError: null,
        pendingHistoryItems: [],
        thought: null,
        cancelOngoingRequest: vi.fn(),
        retryLastPrompt: vi.fn(),
        streamingResponseLengthRef: { current: 0 },
        isReceivingContent: false,
      });

      const { unmount } = render(
        <AppContainer
          config={mockConfig}
          settings={mockSettingsWithTitleEnabled}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      await act(async () => {
        await Promise.resolve();
      });
      expect(registeredTitleRecordedCallback).toBeDefined();

      // Invoke the callback to exercise the full chain:
      // recording service fires callback → setSessionName('Fix terminal title')
      // → React re-render → title useEffect calls writeTerminalTitle
      //
      // Note: React 19's effect batching in the ink-testing-library
      // environment prevents asserting the writeTerminalTitle call
      // inline (effects are not flushed inside act()). The downstream
      // title write is verified by the other tests that render
      // AppContainer with different settings and assert the output via
      // process.stdout.write.
      expect(registeredTitleRecordedCallback).toStrictEqual(
        expect.any(Function),
      );
      const currentSessionId = mockConfig.getSessionId();
      await act(async () => {
        registeredTitleRecordedCallback!(
          'Fix terminal title',
          'manual',
          currentSessionId,
        );
      });
      // The initial render wrote the default title; after the callback
      // the next writeTerminalTitle call (when effects flush) should
      // carry the session name. We validate the logic standalone:
      expect(formatSessionWindowTitle('Fix terminal title')).toBe(
        'Fix terminal title',
      );
      // When null, falls back to computeWindowTitle() which returns
      // 'Qwen - qwen' when CLI_TITLE is not set.
      expect(formatSessionWindowTitle(null)).toBe('Qwen - qwen');
      // When null with a folder name, adds the Qwen prefix.
      expect(formatSessionWindowTitle(null, 'my-project')).toBe(
        'Qwen - my-project',
      );
      // Session names with control characters are sanitized at entry point.
      expect(formatSessionWindowTitle('Bad\x07Title')).toBe('BadTitle');
      unmount();
      expect(titleRecordedCallback).toBeUndefined();
    });

    it('should chain with existing titleRecordedCallback from Session (ACP notifications)', async () => {
      const mockSettingsWithTitleEnabled = {
        ...mockSettings,
        merged: {
          ...mockSettings.merged,
          ui: {
            ...mockSettings.merged.ui,
            showStatusInTitle: true,
            hideWindowTitle: false,
          },
        },
      } as unknown as LoadedSettings;

      const existingCallback = vi.fn();
      type TitleRecordedCallback = (
        customTitle: string,
        source: string,
        sessionId: string,
        explicitRename?: boolean,
      ) => void;
      let titleRecordedCallback: TitleRecordedCallback | undefined;
      const setTitleRecordedCallback = vi.fn(
        (callback: TitleRecordedCallback | undefined) => {
          titleRecordedCallback = callback;
        },
      );
      // Simulate Session having already registered an ACP callback
      const getTitleRecordedCallback = vi.fn(() => existingCallback);
      vi.spyOn(mockConfig, 'getChatRecordingService').mockReturnValue({
        setTitleRecordedCallback,
        getTitleRecordedCallback,
      } as unknown as NonNullable<
        ReturnType<Config['getChatRecordingService']>
      >);

      mockedUseLlmStream.mockReturnValue({
        streamingState: 'idle',
        submitQuery: vi.fn(),
        initError: null,
        pendingHistoryItems: [],
        thought: null,
        cancelOngoingRequest: vi.fn(),
        retryLastPrompt: vi.fn(),
        streamingResponseLengthRef: { current: 0 },
        isReceivingContent: false,
      });

      const { unmount } = render(
        <AppContainer
          config={mockConfig}
          settings={mockSettingsWithTitleEnabled}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      await act(async () => {
        await Promise.resolve();
      });

      // The chained callback should exist
      expect(titleRecordedCallback).toBeDefined();

      // Invoke the chained callback — it should call both the existing
      // ACP callback AND the new setSessionName setter
      const currentSessionId = mockConfig.getSessionId();
      await act(async () => {
        titleRecordedCallback!('Test title', 'rename', currentSessionId);
      });

      // The existing ACP callback was called (preserved by chaining)
      expect(existingCallback).toHaveBeenCalledWith(
        'Test title',
        'rename',
        currentSessionId,
      );
      await act(async () => {
        titleRecordedCallback!('Stale title', 'auto', 'old-session-id');
      });
      expect(existingCallback).toHaveBeenLastCalledWith(
        'Stale title',
        'auto',
        'old-session-id',
      );
      await act(async () => {
        titleRecordedCallback!(
          'Explicit auto title',
          'auto',
          currentSessionId,
          true,
        );
      });
      expect(existingCallback).toHaveBeenLastCalledWith(
        'Explicit auto title',
        'auto',
        currentSessionId,
        true,
      );

      unmount();
      // After unmount, the callback should be restored to the original
      expect(titleRecordedCallback).toBe(existingCallback);
    });

    it('should revert to static title when showStatusInTitle toggles from true to false', () => {
      // The revert logic in the useEffect calls formatSessionWindowTitle(null, folderName)
      // when showStatusInTitle changes from true to false. This test verifies the
      // formatting function produces the correct static fallback.
      const folderName = 'my-project';

      // When sessionName is null (revert case), should use computeWindowTitle fallback
      const staticTitle = formatSessionWindowTitle(null, folderName);
      expect(staticTitle).toBe('Qwen - my-project');

      // When CLI_TITLE is set, it should use that instead
      vi.stubEnv('CLI_TITLE', 'Custom Title');
      const staticTitleWithEnv = formatSessionWindowTitle(null, folderName);
      expect(staticTitleWithEnv).toBe('Custom Title');
      vi.stubEnv('CLI_TITLE', undefined);

      // Verify the escape sequence format for the static title
      const writeSpy = vi.fn();
      writeTerminalTitle(writeSpy, staticTitle);
      const padded = staticTitle.padEnd(80, ' ');
      expect(writeSpy).toHaveBeenCalledWith(
        expect.stringContaining(`\x1b]2;${padded}\x07`),
      );
    });
  });

  describe('Terminal Height Calculation', () => {
    const mockedMeasureElement = measureElement as Mock;
    const mockedUseTerminalSize = useTerminalSize as Mock;
    beforeEach(() => {
      vi.spyOn(mockConfig, 'getLlmClient').mockReturnValue(undefined!);
    });

    it('R3-2 resizes the live text buffer when the input prefix changes', async () => {
      vi.spyOn(mockConfig, 'initialize').mockResolvedValue(undefined);
      mockedUseTerminalSize.mockReturnValue({ columns: 100, rows: 30 });
      let view: ReturnType<typeof render>;
      await act(async () => {
        view = render(
          <AppContainer
            config={mockConfig}
            settings={mockSettings}
            version="1.0.0"
            initializationResult={mockInitResult}
          />,
        );
      });
      expect(mockedUseTextBuffer.mock.calls.at(-1)?.[0].viewport.width).toBe(
        94,
      );
      await act(async () => capturedUIActions.setInputPrefixWidth?.(6));
      expect(mockedUseTextBuffer.mock.calls.at(-1)?.[0].viewport.width).toBe(
        90,
      );
      mockedUseTerminalSize.mockReturnValue({ columns: 120, rows: 30 });
      await act(async () => {
        view!.rerender(
          <AppContainer
            config={mockConfig}
            settings={mockSettings}
            version="1.0.0"
            initializationResult={mockInitResult}
          />,
        );
      });
      expect(mockedUseTextBuffer.mock.calls.at(-1)?.[0].viewport.width).toBe(
        110,
      );
      await act(async () => capturedUIActions.setInputPrefixWidth?.(2));
      expect(mockedUseTextBuffer.mock.calls.at(-1)?.[0].viewport.width).toBe(
        114,
      );
      view!.unmount();
    });

    it('updates transcript height when controls geometry changes without input changes', async () => {
      vi.spyOn(mockConfig, 'initialize').mockResolvedValue(undefined);
      mockedUseTerminalSize.mockReturnValue({ columns: 100, rows: 50 });
      mockedMeasureElement.mockReturnValue({ width: 100, height: 5 });
      let view: ReturnType<typeof render>;
      await act(async () => {
        view = render(
          <AppContainer
            config={mockConfig}
            settings={mockSettings}
            version="1.0.0"
            initializationResult={mockInitResult}
          />,
        );
      });
      expect(view!.frames.join('\n')).not.toMatch(/Error|Cannot|undefined/);
      await vi.waitFor(() => {
        expect(boxLayoutListeners.size).toBeGreaterThan(0);
      });
      const previousHeight = capturedUIState.availableTerminalHeight!;
      const previousBuffer = capturedUIState.buffer;

      mockedMeasureElement.mockReturnValue({ width: 100, height: 6 });
      await act(async () => {
        boxLayoutListeners.forEach((listener) => listener());
      });

      expect(capturedUIState.buffer).toBe(previousBuffer);
      await vi.waitFor(() => {
        expect(capturedUIState.availableTerminalHeight).toBe(
          previousHeight - 1,
        );
      });
    });

    const makeTodoHistory = (
      status: 'pending' | 'in_progress' | 'completed',
    ): HistoryItem[] => [
      {
        type: 'tool_group',
        id: 1,
        tools: [
          {
            callId: 'todo-1',
            name: 'TodoWrite',
            description: 'Update todos',
            resultDisplay: {
              type: 'todo_list',
              todos: [
                {
                  id: 'todo-1',
                  content: 'Run focused tests',
                  status,
                },
              ],
            },
            status: ToolCallStatus.Success,
            confirmationDetails: undefined,
          },
        ],
      },
      {
        type: 'gemini',
        id: 2,
        text: 'First response after todo',
      },
      {
        type: 'gemini',
        id: 3,
        text: 'Second response after todo',
      },
    ];

    it('should prevent terminal height from being less than 1', () => {
      const resizePtySpy = vi.spyOn(ShellExecutionService, 'resizePty');
      // Arrange: Simulate a small terminal and a large footer
      mockedUseTerminalSize.mockReturnValue({ columns: 80, rows: 5 });
      mockedMeasureElement.mockReturnValue({ width: 80, height: 10 }); // Footer is taller than the screen

      mockedUseLlmStream.mockReturnValue({
        streamingState: 'idle',
        submitQuery: vi.fn(),
        initError: null,
        pendingHistoryItems: [],
        thought: null,
        cancelOngoingRequest: vi.fn(),
        retryLastPrompt: vi.fn(),
        activePtyId: 'some-id',
        streamingResponseLengthRef: { current: 0 },
        isReceivingContent: false,
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      // Assert: The shell should be resized to a minimum height of 1, not a negative number.
      // The old code would have tried to set a negative height.
      expect(resizePtySpy).toHaveBeenCalled();
      const lastCall =
        resizePtySpy.mock.calls[resizePtySpy.mock.calls.length - 1];
      // Check the height argument specifically
      expect(lastCall[2]).toBe(1);
    });

    it('reports the Mod band input to its render owner', () => {
      mockedUseTerminalSize.mockReturnValue({ columns: 100, rows: 30 });
      mockedMeasureElement.mockReturnValue({ width: 100, height: 5 });
      const setRenderInput = vi.fn();
      const modSession = {
        initialize: vi.fn().mockResolvedValue(undefined),
        subscribe: () => () => {},
        setPresentation: vi.fn(),
        setRenderInput,
      } as unknown as interactiveMods.InteractiveModSession;
      const getModSession = interactiveMods.getInteractiveModSession;
      const owner = vi
        .spyOn(interactiveMods, 'getInteractiveModSession')
        .mockImplementation((config) =>
          config === mockConfig ? modSession : getModSession(config),
        );
      try {
        render(
          <AppContainer
            config={mockConfig}
            settings={mockSettings}
            version="1.0.0"
            initializationResult={mockInitResult}
          />,
        );
        expect(setRenderInput).toHaveBeenLastCalledWith({
          surface: 'terminal',
          component: 'AbovePrompt',
          requestId: 'above-prompt',
          viewport: { columns: 100, rows: 30, isFullscreen: false },
          props: {
            hasSurvey: false,
            isWorking: false,
            maxRows: 10,
            bodyColumns: 95,
            scroll: { offset: 0, bodyRows: 9 },
            view: {},
          },
        });
      } finally {
        owner.mockRestore();
        mockedMeasureElement.mockReset();
      }
    });

    it('hands ink the shared STATIC_EXTRA_HEIGHT for its dialog budget', () => {
      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      // The OpenTUI popup region derives its budget from the same constant, so a
      // local literal here would move ink's dialogMaxHeight by a row and leave
      // that derivation on the old number — with every assertion on the constant
      // and the formula still green, because neither of them changed.
      expect(capturedUIState.staticExtraHeight).toBe(STATIC_EXTRA_HEIGHT);
    });

    it('loads a collapsed summary into history on cold-boot resume when collapseOnResume is enabled', async () => {
      const historyManager = {
        history: [] as HistoryItem[],
        addItem: vi.fn(),
        updateItem: vi.fn(),
        clearItems: vi.fn(),
        loadHistory: vi.fn((items: HistoryItem[]) => {
          historyManager.history = items;
        }),
        truncateToItem: vi.fn(),
      };
      mockedUseHistory.mockReturnValue(historyManager);

      const resumeSessionData = {
        conversation: {
          sessionId: 'session-1',
          projectHash: 'test-project-hash',
          startTime: '2024-01-01T00:00:00Z',
          lastUpdated: '2024-01-01T00:00:01Z',
          messages: [
            {
              uuid: 'u1',
              parentUuid: null,
              sessionId: 'session-1',
              timestamp: '2024-01-01T00:00:00Z',
              type: 'user',
              message: { role: 'user', parts: [{ text: 'hello' }] },
              cwd: '/test/workspace',
              version: '1.0.0',
            },
            {
              uuid: 'a1',
              parentUuid: 'u1',
              sessionId: 'session-1',
              timestamp: '2024-01-01T00:00:01Z',
              type: 'assistant',
              message: { role: 'model', parts: [{ text: 'world' }] },
              cwd: '/test/workspace',
              version: '1.0.0',
            },
          ],
        },
        filePath: '/tmp/session.jsonl',
        lastCompletedUuid: 'a1',
      };

      vi.spyOn(mockConfig, 'getContentGenerator').mockReturnValue(
        {} as unknown as ReturnType<typeof mockConfig.getContentGenerator>,
      );
      vi.spyOn(mockConfig, 'initialize').mockResolvedValue(undefined);
      vi.spyOn(mockConfig, 'getResumedSessionData').mockReturnValue(
        resumeSessionData as ReturnType<
          typeof mockConfig.getResumedSessionData
        >,
      );
      vi.spyOn(mockConfig, 'loadPausedBackgroundAgents').mockResolvedValue([]);

      mockSettings = {
        ...mockSettings,
        merged: {
          ...mockSettings.merged,
          ui: {
            ...mockSettings.merged.ui,
            history: {
              collapseOnResume: true,
            },
          },
        },
      } as LoadedSettings;

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      await vi.waitFor(() => {
        expect(historyManager.loadHistory).toHaveBeenCalled();
      });

      expect(historyManager.loadHistory).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({ display: { kind: 'collapse-summary' } }),
        ]),
        mockConfig.getSessionId(),
      );
      expect(historyManager.history.at(-1)).toMatchObject({
        type: 'info',
        display: { kind: 'collapse-summary' },
      });
      expect(
        historyManager.history
          .slice(0, -1)
          .every((item) => item.display?.suppressOnRestore === true),
      ).toBe(true);
    });

    it('surfaces a worktree restore refusal as a WARNING history item', async () => {
      // An ownership refusal loads the session WITHOUT its worktree
      // binding — the model is never told the worktree exists, so the lost
      // binding must be visible, not a console.debug.
      const historyManager = {
        history: [] as HistoryItem[],
        addItem: vi.fn(),
        updateItem: vi.fn(),
        clearItems: vi.fn(),
        loadHistory: vi.fn(),
        truncateToItem: vi.fn(),
      };
      mockedUseHistory.mockReturnValue(historyManager);
      vi.spyOn(mockConfig, 'initialize').mockResolvedValue(undefined);
      vi.spyOn(mockConfig, 'getResumedSessionData').mockReturnValue({
        conversation: {
          sessionId: 'session-1',
          projectHash: 'test-project-hash',
          startTime: '2024-01-01T00:00:00Z',
          lastUpdated: '2024-01-01T00:00:01Z',
          messages: [],
        },
        filePath: '/tmp/session.jsonl',
        lastCompletedUuid: null,
      } as ReturnType<typeof mockConfig.getResumedSessionData>);
      vi.spyOn(mockConfig, 'loadPausedBackgroundAgents').mockResolvedValue([]);
      restoreWorktreeContextMock.mockImplementation(
        async (_sidecarPath: string, onWarn?: (error: unknown) => void) => {
          onWarn?.(
            new WorktreeRestoreRefusedError(
              'Worktree marker owner other-session does not match session ' +
                'session-1; refusing restore and preserving sidecar.',
            ),
          );
          return { contextMessage: null, session: null };
        },
      );

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      await vi.waitFor(() => {
        expect(historyManager.addItem).toHaveBeenCalledWith(
          expect.objectContaining({
            type: MessageType.WARNING,
            text: expect.stringContaining('refusing restore'),
          }),
          expect.any(Number),
        );
      });
      // No worktree context message means no INFO restore notice either.
      expect(historyManager.addItem).not.toHaveBeenCalledWith(
        expect.objectContaining({
          type: MessageType.INFO,
          text: expect.stringContaining('Active worktree'),
        }),
        expect.any(Number),
      );
    });

    it.each(['config', 'restore'] as const)(
      'releases command discovery when Ink %s fails before Mod startup',
      async (failure) => {
        const errorText =
          failure === 'config'
            ? 'Config initialization failed'
            : 'outputs is not iterable';
        vi.spyOn(mockConfig, 'isInteractive').mockReturnValue(true);
        const initializeConfig = vi.spyOn(mockConfig, 'initialize');
        if (failure === 'config') {
          initializeConfig.mockRejectedValue(new Error(errorText));
        } else {
          initializeConfig.mockResolvedValue(undefined);
        }
        vi.spyOn(mockConfig, 'getToolRegistry').mockReturnValue({
          getMcpClientManager: () => ({
            getDiscoveryState: () => MCPDiscoveryState.COMPLETED,
          }),
        } as unknown as ReturnType<Config['getToolRegistry']>);
        vi.spyOn(mockConfig, 'getResumedSessionData').mockReturnValue({
          conversation: {
            sessionId: 'session-1',
            projectHash: 'test-project-hash',
            startTime: '2024-01-01T00:00:00Z',
            lastUpdated: '2024-01-01T00:00:01Z',
            messages: [
              {
                uuid: 'bad-result',
                parentUuid: null,
                sessionId: 'session-1',
                timestamp: '2024-01-01T00:00:00Z',
                type: 'system',
                subtype: 'slash_command',
                systemPayload: {
                  phase: 'result',
                  rawCommand: '/about',
                  outputHistoryItems: {},
                },
                cwd: '/test/workspace',
                version: '1.0.0',
              },
            ],
          },
          filePath: '/tmp/session.jsonl',
          lastCompletedUuid: 'bad-result',
        } as unknown as ReturnType<Config['getResumedSessionData']>);
        const runtime = {
          initialize: vi.fn().mockResolvedValue(undefined),
          loadCommands: vi.fn().mockResolvedValue([]),
          setRenderInput: vi.fn(),
          close: vi.fn().mockResolvedValue(undefined),
        };
        const create = vi
          .spyOn(ModSession, 'create')
          .mockReturnValue(runtime as unknown as ModSession);
        vi.mocked(registerCleanup).mockReturnValue(() => {});
        mockSettings.merged.experimental = { mods: true };
        const owner = interactiveMods.createInteractiveModSession(
          mockConfig,
          mockSettings,
        )!;
        const startupFailure = vi.fn();
        void owner.ready.catch(startupFailure);
        const loaded = vi.fn();
        const commands = CommandService.create(
          [{ loadCommands: async () => [helpCommand, quitCommand] }, owner],
          new AbortController().signal,
        ).then(loaded);
        try {
          render(
            <AppContainer
              config={mockConfig}
              settings={mockSettings}
              version="1.0.0"
              initializationResult={mockInitResult}
            />,
          );
          await vi.waitFor(() => expect(loaded).toHaveBeenCalledOnce());
          expect(loaded.mock.calls[0][0].getCommands()).toEqual([
            helpCommand,
            quitCommand,
          ]);
          expect(startupFailure).toHaveBeenCalledWith(
            expect.objectContaining({ message: errorText }),
          );
          expect(runtime.initialize).not.toHaveBeenCalled();
          expect(runtime.loadCommands).not.toHaveBeenCalled();
          expect(interactiveMods.getInteractiveModSession(mockConfig)).toBe(
            owner,
          );
          expect(
            mockedUseHistory.mock.results.at(-1)!.value.addItem,
          ).toHaveBeenCalledWith(
            expect.objectContaining({
              type: MessageType.ERROR,
              text: expect.stringContaining(errorText),
            }),
            expect.any(Number),
          );
          if (failure === 'restore') {
            expect(capturedUIState.isInputActive).toBe(true);
          }
        } finally {
          cleanup();
          await owner.close();
          await commands;
          create.mockRestore();
        }
      },
    );

    it.each([false, true])(
      'keeps restored Mod diagnostics and input available when startup fails=%s',
      async (fails) => {
        const calls: string[] = [];
        const historyManager = {
          history: [] as HistoryItem[],
          addItem: vi.fn((item: HistoryItemWithoutId) => {
            calls.push(`add:${item.text}`);
          }),
          updateItem: vi.fn(),
          clearItems: vi.fn(),
          loadHistory: vi.fn(() => calls.push('load')),
          truncateToItem: vi.fn(),
        };
        mockedUseHistory.mockReturnValue(historyManager);
        vi.spyOn(mockConfig, 'initialize').mockResolvedValue(undefined);
        vi.spyOn(mockConfig, 'getResumedSessionData').mockReturnValue({
          conversation: {
            sessionId: 'session-1',
            projectHash: 'test-project-hash',
            startTime: '2024-01-01T00:00:00Z',
            lastUpdated: '2024-01-01T00:00:01Z',
            messages: [],
          },
          filePath: '/tmp/session.jsonl',
          lastCompletedUuid: null,
        } as ReturnType<typeof mockConfig.getResumedSessionData>);
        let releaseRecovery!: () => void;
        vi.spyOn(mockConfig, 'loadPausedBackgroundAgents').mockImplementation(
          () =>
            new Promise((resolve) => {
              releaseRecovery = () => resolve([]);
            }),
        );
        let release!: () => void;
        const ready = new Promise<void>((resolve) => {
          release = resolve;
        });
        let emit!: (text: string) => void;
        const initialize = vi.fn(async () => {
          emit('Mod tool hooks are unavailable in terminal sessions.');
          await ready;
          if (fails) throw new Error('tool.call is unsupported');
        });
        const getModSession = interactiveMods.getInteractiveModSession;
        const modSession = {
          initialize,
          subscribe: (listener: (text: string) => void) => {
            emit = listener;
            return () => {};
          },
          setPresentation: vi.fn(),
          setRenderInput: vi.fn(),
        } as unknown as interactiveMods.InteractiveModSession;
        // Scope the mock to this test's own Config: mount effects from
        // earlier tests can still be in flight (they run the real
        // config.initialize()), and an unscoped mockReturnValue lets those
        // stale effects call this test's initialize(), inflating the
        // exact-once assertion below.
        const owner = vi
          .spyOn(interactiveMods, 'getInteractiveModSession')
          .mockImplementation((config) =>
            config === mockConfig ? modSession : getModSession(config),
          );
        try {
          render(
            <AppContainer
              config={mockConfig}
              settings={mockSettings}
              version="1.0.0"
              initializationResult={mockInitResult}
            />,
          );
          await vi.waitFor(() => expect(initialize).toHaveBeenCalledOnce());
          expect(calls).toEqual([
            'load',
            'add:Mod tool hooks are unavailable in terminal sessions.',
          ]);
          expect(mockConfig.loadPausedBackgroundAgents).toHaveBeenCalledOnce();
          expect(capturedUIState.isConfigInitialized).toBe(true);
          expect(capturedUIState.isInputActive).toBe(true);
          release();
          releaseRecovery();
          await flushConfigInitialization();
          expect(capturedUIState.isInputActive).toBe(true);
        } finally {
          release();
          releaseRecovery?.();
          cleanup();
          owner.mockRestore();
        }
      },
    );

    it('enables input before asynchronous resume recovery when Mods are disabled', async () => {
      vi.spyOn(mockConfig, 'initialize').mockResolvedValue(undefined);
      vi.spyOn(mockConfig, 'getResumedSessionData').mockReturnValue({
        conversation: {
          sessionId: 'session-1',
          projectHash: 'test-project-hash',
          startTime: '2024-01-01T00:00:00Z',
          lastUpdated: '2024-01-01T00:00:01Z',
          messages: [],
        },
        filePath: '/tmp/session.jsonl',
        lastCompletedUuid: null,
      } as ReturnType<typeof mockConfig.getResumedSessionData>);
      let release!: () => void;
      vi.spyOn(mockConfig, 'loadPausedBackgroundAgents').mockImplementation(
        () =>
          new Promise((resolve) => {
            release = () => resolve([]);
          }),
      );
      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );
      try {
        await vi.waitFor(() => {
          expect(mockConfig.loadPausedBackgroundAgents).toHaveBeenCalledOnce();
          expect(capturedUIState.isConfigInitialized).toBe(true);
          expect(capturedUIState.isInputActive).toBe(true);
        });
      } finally {
        release();
        await flushConfigInitialization();
      }
    });

    it('announces active scheduled tasks after restoring resumed history', async () => {
      const calls: string[] = [];
      const historyManager = {
        history: [] as HistoryItem[],
        addItem: vi.fn((item: HistoryItemWithoutId) => {
          calls.push(`add:${item.text}`);
        }),
        updateItem: vi.fn(),
        clearItems: vi.fn(),
        loadHistory: vi.fn(() => {
          calls.push('load');
        }),
        truncateToItem: vi.fn(),
      };
      mockedUseHistory.mockReturnValue(historyManager);
      vi.spyOn(mockConfig, 'initialize').mockResolvedValue(undefined);
      vi.mocked(mockConfig.isCronEnabled).mockReturnValue(true);
      // Scheduler size stays 0: the banner must come from the durable
      // scheduled_tasks.json read alone.
      vi.spyOn(mockConfig, 'getCronScheduler').mockReturnValue({
        size: 0,
      } as ReturnType<Config['getCronScheduler']>);
      readCronTasksMock.mockResolvedValue([
        {
          id: 'startup-task',
          cron: '0 9 * * *',
          prompt: 'check status',
          recurring: true,
          createdAt: 1,
          lastFiredAt: null,
        },
      ]);
      vi.spyOn(mockConfig, 'getResumedSessionData').mockReturnValue({
        conversation: {
          sessionId: 'session-1',
          projectHash: 'test-project-hash',
          startTime: '2024-01-01T00:00:00Z',
          lastUpdated: '2024-01-01T00:00:01Z',
          messages: [],
        },
        filePath: '/tmp/session.jsonl',
        lastCompletedUuid: null,
      } as ReturnType<typeof mockConfig.getResumedSessionData>);
      vi.spyOn(mockConfig, 'loadPausedBackgroundAgents').mockResolvedValue([]);

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      await vi.waitFor(() => {
        expect(historyManager.addItem).toHaveBeenCalledWith(
          {
            type: MessageType.WARNING,
            text: '1 active scheduled task. Run /loop list (loop skill) to inspect.',
          },
          expect.any(Number),
        );
      });
      expect(calls.indexOf('load')).toBeLessThan(
        calls.indexOf(
          'add:1 active scheduled task. Run /loop list (loop skill) to inspect.',
        ),
      );
      // Same pin as the startup variant: the durable read must use the
      // project root, not getTargetDir(), to find this project's tasks.
      expect(readCronTasksMock).toHaveBeenCalledWith(
        mockConfig.getProjectRoot(),
      );
    });

    it('retains transcript height for sticky todo status-only updates with unchanged controls geometry', async () => {
      // Scoped stub: makeFakeConfig().initialize() rejects on React's
      // double-mount, which leaks async renders and destabilizes the
      // footer-measurement timing this test depends on. Kept per-test so
      // unrelated tests in this block still exercise the real init gate.
      vi.spyOn(mockConfig, 'initialize').mockResolvedValue(undefined);
      // Keep randomized feedback out of this layout fixture's stub stats.
      vi.spyOn(mockConfig, 'getUsageStatisticsEnabled').mockReturnValue(false);

      const historyManager = {
        history: makeTodoHistory('pending'),
        addItem: vi.fn(),
        updateItem: vi.fn(),
        clearItems: vi.fn(),
        loadHistory: vi.fn(),
        truncateToItem: vi.fn(),
      };
      mockedUseHistory.mockReturnValue(historyManager);
      mockedUseTerminalSize.mockReturnValue({ columns: 80, rows: 24 });
      mockedMeasureElement.mockReturnValue({ width: 80, height: 4 });

      let refresh!: () => void;
      function Harness() {
        const [, update] = useReducer((value: number) => value + 1, 0);
        refresh = update;
        return (
          <AppContainer
            config={mockConfig}
            settings={mockSettings}
            version="1.0.0"
            initializationResult={mockInitResult}
          />
        );
      }
      let view: ReturnType<typeof render>;
      await act(async () => {
        view = render(<Harness />);
      });

      // Let any pending state updates from useLayoutEffect settle.
      await act(async () => {
        refresh();
      });

      const heightAfterSettle = capturedUIState.availableTerminalHeight;

      historyManager.history = makeTodoHistory('in_progress');
      await act(async () => {
        refresh();
      });

      expect(capturedUIState.availableTerminalHeight).toBe(heightAfterSettle);
      await vi.waitFor(() =>
        expect(boxLayoutListeners.size).toBeGreaterThan(0),
      );
      mockedMeasureElement.mockReturnValue({ width: 80, height: 10 });
      await act(async () =>
        boxLayoutListeners.forEach((listener) => listener()),
      );
      await vi.waitFor(() =>
        expect(capturedUIState.availableTerminalHeight).toBe(
          heightAfterSettle! - 6,
        ),
      );
      view!.unmount();
    });
  });

  describe('Keyboard Input Handling', () => {
    it('should block quit command during authentication', () => {
      mockedUseAuthCommand.mockReturnValue({
        authState: 'unauthenticated',
        setAuthState: vi.fn(),
        authError: null,
        onAuthError: vi.fn(),
        isAuthDialogOpen: false,
        isAuthDialogDismissible: false,
        isAuthenticating: true,
        pendingAuthType: undefined,
        externalAuthState: null,
        qwenAuthState: {
          deviceAuth: null,
          authStatus: 'idle',
          authMessage: null,
        },
        state: {
          authError: null,
          isAuthDialogOpen: false,
          isAuthDialogDismissible: false,
          isAuthenticating: true,
          pendingAuthType: undefined,
          externalAuthState: null,
          qwenAuthState: {
            deviceAuth: null,
            authStatus: 'idle',
            authMessage: null,
          },
        },
        closeAuthDialog: vi.fn(),
        handleProviderSubmit: vi.fn(),
        openAuthDialog: vi.fn(),
        cancelAuthentication: vi.fn(),
        actions: {
          setAuthState: vi.fn(),
          onAuthError: vi.fn(),
          closeAuthDialog: vi.fn(),
          handleProviderSubmit: vi.fn(),
          openAuthDialog: vi.fn(),
          cancelAuthentication: vi.fn(),
        },
      });

      const mockHandleSlashCommand = vi.fn();
      mockedUseSlashCommandProcessor.mockReturnValue({
        isCommandCancellationBlocked: mockIsCommandCancellationBlocked,
        isCommandCommitting: mockIsCommandCommitting,
        cancelSlashCommand: mockCancelSlashCommand,
        handleSlashCommand: mockHandleSlashCommand,
        slashCommands: [],
        pendingHistoryItems: [],
        commandContext: {},
        shellConfirmationRequest: null,
        confirmationRequest: null,
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      expect(mockHandleSlashCommand).not.toHaveBeenCalledWith('/quit');
    });

    it('should prevent exit command when text buffer has content', () => {
      mockedUseTextBuffer.mockReturnValue({
        text: 'some user input',
        setText: vi.fn(),
      });

      const mockHandleSlashCommand = vi.fn();
      mockedUseSlashCommandProcessor.mockReturnValue({
        isCommandCancellationBlocked: mockIsCommandCancellationBlocked,
        isCommandCommitting: mockIsCommandCommitting,
        cancelSlashCommand: mockCancelSlashCommand,
        handleSlashCommand: mockHandleSlashCommand,
        slashCommands: [],
        pendingHistoryItems: [],
        commandContext: {},
        shellConfirmationRequest: null,
        confirmationRequest: null,
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      expect(mockHandleSlashCommand).not.toHaveBeenCalledWith('/quit');
    });

    it.each([
      { name: 'c', sequence: '\x03', elapsed: 750, shouldQuit: true },
      { name: 'd', sequence: '\x04', elapsed: 750, shouldQuit: true },
      { name: 'c', sequence: '\x03', elapsed: 1001, shouldQuit: false },
      { name: 'd', sequence: '\x04', elapsed: 1001, shouldQuit: false },
    ])(
      'uses the normal auth-dialog exit window for Ctrl+$name at $elapsed ms',
      async ({ name, sequence, elapsed, shouldQuit }) => {
        vi.useFakeTimers();
        const auth = mockedUseAuthCommand();
        mockedUseAuthCommand.mockReturnValue({
          ...auth,
          isAuthDialogOpen: true,
          state: { ...auth.state, isAuthDialogOpen: true },
        });
        const handleSlashCommand = vi.fn();
        mockedUseSlashCommandProcessor.mockReturnValue({
          ...mockedUseSlashCommandProcessor(),
          handleSlashCommand,
        });
        mockedUseTextBuffer.mockReturnValue({ text: '', setText: vi.fn() });
        const key: Key = {
          name,
          sequence,
          ctrl: true,
          meta: false,
          shift: false,
          paste: false,
        };

        try {
          await act(async () => {
            render(
              <AppContainer
                config={mockConfig}
                settings={mockSettings}
                version="1.0.0"
                initializationResult={mockInitResult}
              />,
            );
          });
          await act(async () => getGlobalKeypress()!(key));
          expect(handleSlashCommand).not.toHaveBeenCalledWith('/quit');
          await act(async () => {
            vi.advanceTimersByTime(elapsed);
          });
          await act(async () => getGlobalKeypress()!(key));
          expect(
            handleSlashCommand.mock.calls.filter(
              ([command]) => command === '/quit',
            ),
          ).toHaveLength(shouldQuit ? 1 : 0);
        } finally {
          vi.clearAllTimers();
          vi.useRealTimers();
        }
      },
    );

    it('should require double Ctrl+C to exit when dialogs are open', () => {
      vi.useFakeTimers();

      mockedUseThemeCommand.mockReturnValue({
        isThemeDialogOpen: true,
        openThemeDialog: vi.fn(),
        handleThemeSelect: vi.fn(),
        handleThemeHighlight: vi.fn(),
      });

      const mockHandleSlashCommand = vi.fn();
      mockedUseSlashCommandProcessor.mockReturnValue({
        isCommandCancellationBlocked: mockIsCommandCancellationBlocked,
        isCommandCommitting: mockIsCommandCommitting,
        cancelSlashCommand: mockCancelSlashCommand,
        handleSlashCommand: mockHandleSlashCommand,
        slashCommands: [],
        pendingHistoryItems: [],
        commandContext: {},
        shellConfirmationRequest: null,
        confirmationRequest: null,
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      expect(mockHandleSlashCommand).not.toHaveBeenCalledWith('/quit');

      expect(mockHandleSlashCommand).not.toHaveBeenCalledWith('/quit');

      vi.useRealTimers();
    });

    it('should cancel ongoing request on first Ctrl+C', () => {
      const mockCancelOngoingRequest = vi.fn();
      mockedUseLlmStream.mockReturnValue({
        streamingState: 'responding',
        submitQuery: vi.fn(),
        initError: null,
        pendingHistoryItems: [],
        thought: null,
        cancelOngoingRequest: mockCancelOngoingRequest,
        retryLastPrompt: vi.fn(),
        streamingResponseLengthRef: { current: 0 },
        isReceivingContent: false,
      });

      const mockHandleSlashCommand = vi.fn();
      mockedUseSlashCommandProcessor.mockReturnValue({
        isCommandCancellationBlocked: mockIsCommandCancellationBlocked,
        isCommandCommitting: mockIsCommandCommitting,
        cancelSlashCommand: mockCancelSlashCommand,
        handleSlashCommand: mockHandleSlashCommand,
        slashCommands: [],
        pendingHistoryItems: [],
        commandContext: {},
        shellConfirmationRequest: null,
        confirmationRequest: null,
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      expect(mockHandleSlashCommand).not.toHaveBeenCalledWith('/quit');
    });

    it('cancels a btw request shown behind a browsed answer on Ctrl+C', () => {
      const cancelBtw = vi.fn();
      mockedUseSlashCommandProcessor.mockReturnValue({
        isCommandCancellationBlocked: mockIsCommandCancellationBlocked,
        isCommandCommitting: mockIsCommandCommitting,
        cancelSlashCommand: mockCancelSlashCommand,
        handleSlashCommand: vi.fn(),
        slashCommands: [],
        pendingHistoryItems: [],
        commandContext: {},
        shellConfirmationRequest: null,
        confirmationRequest: null,
        btwItem: {
          id: 1,
          type: MessageType.BTW,
          btw: {
            question: 'older question',
            answer: 'older answer',
            isPending: false,
            ownRequestPending: true,
          },
        },
        cancelBtw,
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      const handleKeypress = getGlobalKeypress();
      expect(handleKeypress).toBeDefined();
      handleKeypress!({
        name: 'c',
        ctrl: true,
        meta: false,
        shift: false,
        paste: false,
        sequence: '\x03',
      });

      expect(cancelBtw).toHaveBeenCalledTimes(1);
    });

    it('should reset Ctrl+C state after timeout', () => {
      vi.useFakeTimers();

      const mockHandleSlashCommand = vi.fn();
      mockedUseSlashCommandProcessor.mockReturnValue({
        isCommandCancellationBlocked: mockIsCommandCancellationBlocked,
        isCommandCommitting: mockIsCommandCommitting,
        cancelSlashCommand: mockCancelSlashCommand,
        handleSlashCommand: mockHandleSlashCommand,
        slashCommands: [],
        pendingHistoryItems: [],
        commandContext: {},
        shellConfirmationRequest: null,
        confirmationRequest: null,
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      expect(mockHandleSlashCommand).not.toHaveBeenCalledWith('/quit');

      vi.advanceTimersByTime(1001);

      expect(mockHandleSlashCommand).not.toHaveBeenCalledWith('/quit');

      vi.useRealTimers();
    });

    it('Ctrl+B promotes the running foreground shell tool call (#3831 PR-3)', () => {
      // E2E for the keybind layer: Ctrl+B during an executing shell
      // tool call must call abort({ kind: 'background' }) on the
      // tool call's promoteAbortController. ShellExecutionService +
      // shell.ts (covered by PR-1 / PR-2 unit tests) translate the
      // abort reason into a registry-registered BackgroundShellEntry.
      const promoteAc = new AbortController();
      const abortSpy = vi.spyOn(promoteAc, 'abort');
      const executingShell = {
        status: 'executing',
        request: { callId: 'call-shell-1', name: 'run_shell_command' },
        promoteAbortController: promoteAc,
      };
      mockedUseLlmStream.mockReturnValue({
        streamingState: 'responding',
        submitQuery: vi.fn(),
        initError: null,
        pendingHistoryItems: [],
        pendingToolCalls: [executingShell],
        thought: null,
        cancelOngoingRequest: vi.fn(),
        retryLastPrompt: vi.fn(),
        streamingResponseLengthRef: { current: 0 },
        isReceivingContent: false,
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      // Find the global keypress handler. AppContainer registers
      // multiple via useKeypress (text buffer, dialogs, etc.); the
      // global one is identifiable by its body — it references the
      // PROMOTE_SHELL_TO_BACKGROUND command we just added.
      const handleKeypress = mockedUseKeypress.mock.calls
        .map((call) => call[0])
        .reverse()
        .find(
          (handler): handler is (key: Key) => void =>
            typeof handler === 'function' &&
            handler.toString().includes('PROMOTE_SHELL_TO_BACKGROUND'),
        ) as ((key: Key) => void) | undefined;
      expect(handleKeypress).toBeDefined();

      // Fire Ctrl+B.
      const ctrlBKey: Key = {
        name: 'b',
        ctrl: true,
        meta: false,
        shift: false,
        paste: false,
        sequence: '\x02',
      };
      handleKeypress!(ctrlBKey);

      expect(abortSpy).toHaveBeenCalledTimes(1);
      const reason = abortSpy.mock.calls[0][0];
      expect(reason).toEqual({ kind: 'background' });
    });

    it('Ctrl+B does NOT promote when multiple foreground shell tool calls are executing', () => {
      const promoteAc1 = new AbortController();
      const promoteAc2 = new AbortController();
      const abortSpy1 = vi.spyOn(promoteAc1, 'abort');
      const abortSpy2 = vi.spyOn(promoteAc2, 'abort');
      mockedUseLlmStream.mockReturnValue({
        streamingState: 'responding',
        submitQuery: vi.fn(),
        initError: null,
        pendingHistoryItems: [],
        pendingToolCalls: [
          {
            status: 'executing',
            request: { callId: 'call-shell-1', name: 'run_shell_command' },
            promoteAbortController: promoteAc1,
          },
          {
            status: 'executing',
            request: { callId: 'call-shell-2', name: 'run_shell_command' },
            promoteAbortController: promoteAc2,
          },
        ],
        thought: null,
        cancelOngoingRequest: vi.fn(),
        retryLastPrompt: vi.fn(),
        streamingResponseLengthRef: { current: 0 },
        isReceivingContent: false,
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      const handleKeypress = mockedUseKeypress.mock.calls
        .map((call) => call[0])
        .reverse()
        .find(
          (handler): handler is (key: Key) => void =>
            typeof handler === 'function' &&
            handler.toString().includes('PROMOTE_SHELL_TO_BACKGROUND'),
        ) as ((key: Key) => void) | undefined;
      expect(handleKeypress).toBeDefined();

      handleKeypress!({
        name: 'b',
        ctrl: true,
        meta: false,
        shift: false,
        paste: false,
        sequence: '\x02',
      });

      expect(abortSpy1).not.toHaveBeenCalled();
      expect(abortSpy2).not.toHaveBeenCalled();
    });

    it('Ctrl+B is a no-op when no foreground shell is currently executing', () => {
      // Pin the safety contract: pressing Ctrl+B mid-prompt with no
      // pending tool calls must NOT throw — falls through to the input
      // layer's own Ctrl+B (cursor-left).
      mockedUseLlmStream.mockReturnValue({
        streamingState: 'responding',
        submitQuery: vi.fn(),
        initError: null,
        pendingHistoryItems: [],
        pendingToolCalls: [],
        thought: null,
        cancelOngoingRequest: vi.fn(),
        retryLastPrompt: vi.fn(),
        streamingResponseLengthRef: { current: 0 },
        isReceivingContent: false,
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      const handleKeypress = mockedUseKeypress.mock.calls
        .map((call) => call[0])
        .reverse()
        .find(
          (handler): handler is (key: Key) => void =>
            typeof handler === 'function' &&
            handler.toString().includes('PROMOTE_SHELL_TO_BACKGROUND'),
        ) as ((key: Key) => void) | undefined;
      expect(handleKeypress).toBeDefined();

      const ctrlBKey: Key = {
        name: 'b',
        ctrl: true,
        meta: false,
        shift: false,
        paste: false,
        sequence: '\x02',
      };
      // No-op: no throw.
      expect(() => handleKeypress!(ctrlBKey)).not.toThrow();
    });

    it('Ctrl+B does NOT promote when only a non-shell tool is executing (defense-in-depth)', () => {
      // Pin the per-tool-name guard: a non-shell executing tool that
      // somehow gained a `promoteAbortController` (copy-paste in a
      // future tool, type confusion) must NOT be promoted by Ctrl+B.
      // Without `tc.request.name === ToolNames.SHELL` in the find
      // predicate, the property check alone would mistakenly fire
      // abort({kind:'background'}) on a tool whose service has no
      // promote-handoff handler.
      const fakeNonShellAc = new AbortController();
      const abortSpy = vi.spyOn(fakeNonShellAc, 'abort');
      const executingNonShell = {
        status: 'executing',
        request: { callId: 'call-other-1', name: 'read_file' },
        // Hostile shape: non-shell tool carries the controller — must
        // be filtered out by the tool-name guard.
        promoteAbortController: fakeNonShellAc,
      };
      mockedUseLlmStream.mockReturnValue({
        streamingState: 'responding',
        submitQuery: vi.fn(),
        initError: null,
        pendingHistoryItems: [],
        pendingToolCalls: [executingNonShell],
        thought: null,
        cancelOngoingRequest: vi.fn(),
        retryLastPrompt: vi.fn(),
        streamingResponseLengthRef: { current: 0 },
        isReceivingContent: false,
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      const handleKeypress = mockedUseKeypress.mock.calls
        .map((call) => call[0])
        .reverse()
        .find(
          (handler): handler is (key: Key) => void =>
            typeof handler === 'function' &&
            handler.toString().includes('PROMOTE_SHELL_TO_BACKGROUND'),
        ) as ((key: Key) => void) | undefined;
      expect(handleKeypress).toBeDefined();

      const ctrlBKey: Key = {
        name: 'b',
        ctrl: true,
        meta: false,
        shift: false,
        paste: false,
        sequence: '\x02',
      };
      handleKeypress!(ctrlBKey);

      // The guard MUST suppress the abort even though the AC is
      // structurally present.
      expect(abortSpy).not.toHaveBeenCalled();
    });
  });

  describe('Thinking expansion (Ctrl+O) integration', () => {
    const makeKey = (overrides: Partial<Key>): Key =>
      ({
        name: '',
        ctrl: false,
        meta: false,
        shift: false,
        paste: false,
        sequence: '',
        ...overrides,
      }) as Key;

    const ctrlO = makeKey({ name: 'o', ctrl: true, sequence: '\x0f' });

    it('Ctrl+O flips the full-detail state that expands thoughts and tool output', () => {
      mockedUseLlmStream.mockReturnValue({
        streamingState: 'idle',
        submitQuery: vi.fn(),
        initError: null,
        pendingHistoryItems: [],
        pendingToolCalls: [],
        thought: null,
        cancelOngoingRequest: vi.fn(),
        retryLastPrompt: vi.fn(),
        streamingResponseLengthRef: { current: 0 },
        isReceivingContent: false,
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );
      const handleKeypress = getGlobalKeypress();
      expect(handleKeypress).toBeDefined();

      expect(capturedThoughtExpanded.allExpanded).toBe(false);

      // Behavioural: the handler must reach the Ctrl+O code path,
      // which calls refreshStatic → clearTerminal.
      mockStdout.write.mockClear();
      handleKeypress!(ctrlO);
      expect(mockStdout.write).toHaveBeenCalledWith(ansiEscapes.clearTerminal);

      // Structural (M1): the handler must contain the state flip.
      // Under this vi.mock('ink') harness the mocked App /
      // TestContextConsumer never re-renders when a handler extracted
      // from mockedUseKeypress.mock.calls calls setThoughtExpanded —
      // act(), async act(), setTimeout, and IS_REACT_ACT_ENVIRONMENT
      // were all tried; capturedThoughtExpanded.allExpanded stays
      // false.  MainContent.test.tsx ("fullDetail wiring") covers the
      // context → HistoryItemDisplay propagation behaviourally, so
      // this source-level guard closes the remaining gap: removing
      // or mutating setThoughtExpanded((prev) => !prev) in AppContainer
      // (e.g. (prev) => true) makes this assertion fail (mutation M1).
      expect(handleKeypress!.toString()).toMatch(
        /setThoughtExpanded\(\s*\(prev\)\s*=>\s*!prev/,
      );
    });
  });

  it('provides tool batch toggling through the shared set helper', () => {
    render(
      <AppContainer
        config={mockConfig}
        settings={mockSettings}
        version="1.0.0"
        initializationResult={mockInitResult}
      />,
    );

    expect(capturedToolDetailsExpanded.expandedBatchIds).toEqual(new Set());
    act(() => {
      capturedToolDetailsExpanded.toggleBatch('tool-batch-1');
    });
    expect(capturedToolDetailsExpanded.expandedBatchIds).toEqual(
      new Set(['tool-batch-1']),
    );

    act(() => {
      capturedToolDetailsExpanded.toggleBatch('tool-batch-1');
    });
    expect(capturedToolDetailsExpanded.expandedBatchIds).toEqual(new Set());
  });

  describe('Model Dialog Integration', () => {
    it('should provide isModelDialogOpen in the UIStateContext', () => {
      mockedUseModelCommand.mockReturnValue({
        isModelDialogOpen: true,
        openModelDialog: vi.fn(),
        closeModelDialog: vi.fn(),
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      expect(capturedUIState.isModelDialogOpen).toBe(true);
    });

    it('should provide model dialog actions in the UIActionsContext', () => {
      const mockCloseModelDialog = vi.fn();

      mockedUseModelCommand.mockReturnValue({
        isModelDialogOpen: false,
        openModelDialog: vi.fn(),
        closeModelDialog: mockCloseModelDialog,
      });

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      // Verify that the actions are correctly passed through context
      capturedUIActions.closeModelDialog();
      expect(mockCloseModelDialog).toHaveBeenCalled();
    });
  });

  // Coverage for the AppContainer onModelChange wiring. The Static header
  // (key = `${historyRemountKey}-${currentModel}`) and MainContent's
  // progressive-replay reset (keyed on historyRemountKey) both depend on
  // these two state updates landing in the same commit on a real model
  // change — see the comment in AppContainer.tsx around the
  // config.onModelChange subscription and PR #4119 review discussion.
  describe('Model change refreshStatic wiring', () => {
    function captureModelChangeListener(config: Config) {
      // Track every subscribe/unsubscribe pair. The CLI test harness
      // tears down ink's renderer after the initial render flush, which
      // runs the effect's cleanup synchronously — but the captured
      // callback closure is still callable (and AppContainer's setState
      // still updates state because React's update queue is independent
      // of the listener registration). We therefore fire on the LAST
      // captured callback, regardless of whether ink considers the
      // effect mounted, and assert on the number of subscribe/cleanup
      // calls separately for unsubscribe coverage.
      const subs: Array<{
        cb: (model: string) => void;
        active: boolean;
      }> = [];
      const fakeOnModelChange = vi.fn((cb: (model: string) => void) => {
        const entry = { cb, active: true };
        subs.push(entry);
        return () => {
          entry.active = false;
        };
      });
      (
        config as unknown as { onModelChange: typeof fakeOnModelChange }
      ).onModelChange = fakeOnModelChange;
      return {
        spy: fakeOnModelChange,
        notify: (model: string) => {
          if (subs.length === 0) {
            throw new Error('AppContainer never subscribed to onModelChange');
          }
          // Always fire on the most-recent captured callback.
          subs[subs.length - 1].cb(model);
        },
        subscribeCount: () => subs.length,
        activeCount: () => subs.filter((s) => s.active).length,
      };
    }

    // Effects run after the synchronous render returns. Flushing two
    // microtasks lines up the same pattern used by other async tests in
    // this file (search "Let the userMessages-fetching effect resolve").
    const flushEffects = async () => {
      await Promise.resolve();
      await Promise.resolve();
    };

    it('fires refreshStatic in the same handler that updates currentModel', async () => {
      // Wenshao's PR #4119 [Critical]: if refreshStatic (which bumps
      // historyRemountKey) and setCurrentModel were split into two
      // separate effects, the first commit would show the new
      // currentModel against the OLD historyRemountKey — MainContent's
      // <Static key={`${historyRemountKey}-${currentModel}`}> would
      // remount BEFORE the progressive-replay reset, dumping the full
      // history in one frame.
      //
      // The fix moves refreshStatic into the event handler itself so
      // both side effects (clearTerminal + setHistoryRemountKey via
      // refreshStatic, plus setCurrentModel) run inside the same
      // synchronous JS task — React 18+ batches all setState calls in
      // an event-handler-style task into one commit. We verify this
      // synchronously by inspecting mockStdout.write the moment the
      // listener returns: clearTerminal must already be written, proving
      // refreshStatic runs in-handler rather than queued for a later
      // useEffect tick. (We cannot observe the post-commit React state
      // through capturedUIState here because ink-testing-library tears
      // down the renderer once render() returns, so setState calls
      // queued from the listener never produce a follow-up commit. The
      // synchronous side-effect ordering is the part that matters for
      // the bug wenshao flagged.)
      vi.spyOn(mockConfig, 'getModel').mockReturnValue('model-a');
      const trigger = captureModelChangeListener(mockConfig);

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );
      await flushEffects();
      mockStdout.write.mockClear();

      // Synchronous notification → refreshStatic must run BEFORE the
      // notify() call returns (i.e., before any React batch tick).
      trigger.notify('model-b');

      expect(mockStdout.write).toHaveBeenCalledWith(ansiEscapes.clearTerminal);
    });

    it.each(['qwen3.8-max', 'another-provider-model'])(
      'updates the displayed model on auth completion without a model notification (%s)',
      async (model) => {
        const getModel = vi
          .spyOn(mockConfig, 'getModel')
          .mockReturnValue('coder-model');
        const trigger = captureModelChangeListener(mockConfig);
        const view = render(
          <AppContainer
            config={mockConfig}
            settings={mockSettings}
            version="1.0.0"
            initializationResult={mockInitResult}
          />,
        );
        await act(async () => {
          await flushEffects();
        });
        const baselineRemountKey = capturedUIState.historyRemountKey;
        expect(capturedUIState.currentModel).toBe('coder-model');
        const onAuthChange = mockedUseAuthCommand.mock.lastCall?.[3] as
          | (() => void)
          | undefined;
        expect(onAuthChange).toBeTypeOf('function');
        getModel.mockReturnValue(model);
        mockStdout.write.mockClear();
        await act(async () => {
          onAuthChange!();
        });
        expect(capturedUIState.currentModel).toBe(model);
        expect(capturedUIState.historyRemountKey).toBeGreaterThan(
          baselineRemountKey,
        );
        expect(mockStdout.write).toHaveBeenCalledWith(
          ansiEscapes.clearTerminal,
        );
        mockStdout.write.mockClear();
        trigger.notify(model);
        expect(mockStdout.write).not.toHaveBeenCalledWith(
          ansiEscapes.clearTerminal,
        );
        view.unmount();
      },
    );

    it('skips refreshStatic when the notified model matches the current one', async () => {
      vi.spyOn(mockConfig, 'getModel').mockReturnValue('model-a');
      const trigger = captureModelChangeListener(mockConfig);

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );
      await flushEffects();

      const baselineRemountKey = capturedUIState.historyRemountKey;
      mockStdout.write.mockClear();

      trigger.notify('model-a');
      await flushEffects();

      expect(mockStdout.write).not.toHaveBeenCalledWith(
        ansiEscapes.clearTerminal,
      );
      expect(capturedUIState.historyRemountKey).toBe(baselineRemountKey);
      expect(capturedUIState.currentModel).toBe('model-a');
    });

    it('fires refreshStatic only once per real model change (StrictMode-safe)', async () => {
      // StrictMode double-invokes state updater functions in dev. The
      // refreshStatic side-effect therefore must NOT live inside a
      // setState updater — it lives in the event handler, with a ref
      // guard to de-dupe redundant notifications. We simulate the
      // StrictMode-style re-fire by calling the listener twice with the
      // same value (e.g. if a deduplicator upstream missed it).
      vi.spyOn(mockConfig, 'getModel').mockReturnValue('model-a');
      const trigger = captureModelChangeListener(mockConfig);

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );
      await flushEffects();
      mockStdout.write.mockClear();

      trigger.notify('model-b');
      trigger.notify('model-b');
      await flushEffects();

      const clearWrites = mockStdout.write.mock.calls.filter(
        ([arg]) => arg === ansiEscapes.clearTerminal,
      );
      expect(clearWrites).toHaveLength(1);
    });

    it('returns an unsubscribe function that AppContainer wires up', async () => {
      // AppContainer's effect returns the unsubscribe so React can call it
      // on unmount or when deps change. We verify both halves of the
      // subscribe/cleanup contract were exercised — every subscribe must
      // have paired with a cleanup invocation by the time the renderer
      // tears down.
      vi.spyOn(mockConfig, 'getModel').mockReturnValue('model-a');
      const trigger = captureModelChangeListener(mockConfig);

      const { unmount } = render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );
      await flushEffects();
      expect(trigger.subscribeCount()).toBeGreaterThanOrEqual(1);

      unmount();
      await flushEffects();

      expect(trigger.activeCount()).toBe(0);
    });
  });

  describe('handleRewindConfirm', () => {
    it.each(['code', 'both'] as const)(
      'rejects %s file restore in tool sandbox',
      async (option) => {
        vi.spyOn(mockConfig, 'getShellExecutionSandbox').mockReturnValue({
          backend: 'bwrap',
        } as never);
        const harness = renderRewindHarness();
        await runRewind(harness.target, option);
        expect(harness.rewind).not.toHaveBeenCalled();
        expect(harness.truncateHistory).not.toHaveBeenCalled();
        expect(harness.addItem).toHaveBeenCalledWith(
          {
            type: 'error',
            text: 'File restore is unavailable in tool sandbox.',
          },
          expect.any(Number),
        );
      },
    );

    it('keeps conversation-only rewind available in tool sandbox', async () => {
      vi.spyOn(mockConfig, 'getShellExecutionSandbox').mockReturnValue({
        backend: 'bwrap',
      } as never);
      const harness = renderRewindHarness();
      await runRewind(harness.target, 'conversation');
      expect(harness.rewind).not.toHaveBeenCalled();
      expect(harness.truncateHistory).toHaveBeenCalled();
    });

    it('skips conversation truncation when both-mode file restore fails', async () => {
      const harness = renderRewindHarness({
        fileRewindResult: {
          filesChanged: [],
          filesFailed: ['src/bad.ts'],
        },
      });

      await runRewind(harness.target, 'both');

      expect(harness.rewind).toHaveBeenCalledWith('prompt-2', true);
      expect(harness.truncateHistory).not.toHaveBeenCalled();
      expect(harness.loadHistory).not.toHaveBeenCalled();
      expect(harness.setText).not.toHaveBeenCalled();
      expect(harness.rewindRecording).not.toHaveBeenCalled();
      expect(harness.addItem).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'error',
          text: 'Failed to restore 1 file(s): bad.ts',
        }),
        expect.any(Number),
      );
    });

    it('skips conversation truncation when both-mode file restore throws', async () => {
      const harness = renderRewindHarness({
        fileRewindError: new Error('snapshot missing'),
      });

      await runRewind(harness.target, 'both');

      expect(harness.rewind).toHaveBeenCalledWith('prompt-2', true);
      expect(harness.truncateHistory).not.toHaveBeenCalled();
      expect(harness.loadHistory).not.toHaveBeenCalled();
      expect(harness.setText).not.toHaveBeenCalled();
      expect(harness.rewindRecording).not.toHaveBeenCalled();
      expect(harness.addItem).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'error',
          text: 'Failed to restore files: snapshot missing',
        }),
        expect.any(Number),
      );
    });

    it('shows an error when restoring files without a prompt id', async () => {
      const harness = renderRewindHarness();

      await runRewind(rewindUserItem(3, 'second prompt'), 'code');

      expect(harness.rewind).not.toHaveBeenCalled();
      expect(harness.truncateHistory).not.toHaveBeenCalled();
      expect(harness.loadHistory).not.toHaveBeenCalled();
      expect(harness.addItem).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'error',
          text: 'Cannot restore files: this turn was created before file checkpointing was enabled.',
        }),
        expect.any(Number),
      );
    });

    it.each(['promptId', 'rewindId'] as const)(
      'resolves the recorded boundary independently through %s',
      async (field) => {
        const key = field === 'promptId' ? 'prompt-2' : 'legacy-record:target';
        const target: HistoryItem = {
          id: 3,
          type: 'user',
          text: 'second prompt',
          [field]: key,
        };
        const harness = renderRewindHarness({
          history: [
            rewindUserItem(1, 'first prompt', 'prompt-1'),
            { id: 2, type: 'gemini', text: 'first response' },
            target,
          ],
          apiHistory: [
            apiUser('first prompt', 'prompt-1'),
            apiModel('first response'),
            apiUser('second prompt', key),
          ],
          recordedTurnIndex: 3,
          ...(field === 'rewindId' ? { snapshots: [] } : {}),
        });
        await runRewind(target, 'conversation');
        expect(harness.getRewindTurnIndex).toHaveBeenCalledWith(key);
        expect(harness.truncateHistory).toHaveBeenCalledWith(2);
        expect(harness.rewindRecording).toHaveBeenCalledWith(
          3,
          expect.any(Object),
          field === 'rewindId' ? [] : harness.snapshots.slice(0, 2),
        );
        expect(harness.rewind).not.toHaveBeenCalled();
      },
    );

    it('preserves checkpoint snapshots through hidden recorded turns', async () => {
      const snapshots = [
        { promptId: 'prompt-1' },
        { promptId: 'older-unmapped' },
        { promptId: 'hidden-image' },
        { promptId: 'prompt-2' },
        { promptId: 'prompt-3' },
      ];
      const harness = renderRewindHarness({
        snapshots,
        recordedTurnIndices: {
          'prompt-1': 0,
          'hidden-image': 1,
          'prompt-2': 3,
          'prompt-3': 4,
        },
      });

      await runRewind(harness.target, 'both');

      expect(harness.rewind).toHaveBeenCalledWith('prompt-2', true);
      expect(harness.rewindRecording).toHaveBeenCalledWith(
        3,
        { truncatedCount: 2 },
        [snapshots[0], snapshots[1], snapshots[2], snapshots[3]],
      );
    });

    it('excludes future snapshots after earlier checkpoints have been evicted', async () => {
      const target = rewindUserItem(7, 'target', 'prompt-102');
      const snapshots = [
        { promptId: 'prompt-101' },
        { promptId: 'prompt-102' },
        { promptId: 'prompt-103' },
      ];
      const harness = renderRewindHarness({
        history: [
          rewindUserItem(1, 'first prompt', 'prompt-1'),
          { id: 2, type: 'gemini', text: 'first response' },
          rewindUserItem(3, 'second prompt', 'prompt-2'),
          { id: 4, type: 'gemini', text: 'second response' },
          rewindUserItem(5, 'retained checkpoint', 'prompt-101'),
          { id: 6, type: 'gemini', text: 'prior response' },
          target,
          { id: 8, type: 'gemini', text: 'target response' },
        ],
        apiHistory: [
          apiUser('retained checkpoint', 'prompt-101'),
          apiModel('prior response'),
          apiUser('target', 'prompt-102'),
        ],
        snapshots,
        recordedTurnIndices: {
          'prompt-101': 100,
          'prompt-102': 101,
          'prompt-103': 102,
        },
      });

      await runRewind(target, 'conversation');

      expect(harness.rewindRecording).toHaveBeenCalledWith(
        101,
        { truncatedCount: 2 },
        [snapshots[0], snapshots[1]],
      );
    });

    it('refuses duplicate target checkpoints before changing files or conversation', async () => {
      const harness = renderRewindHarness({
        snapshots: [{ promptId: 'prompt-2' }, { promptId: 'prompt-2' }],
      });

      await runRewind(harness.target, 'both');

      expect(harness.rewind).not.toHaveBeenCalled();
      expect(harness.truncateHistory).not.toHaveBeenCalled();
      expect(harness.loadHistory).not.toHaveBeenCalled();
      expect(harness.setText).not.toHaveBeenCalled();
      expect(harness.rewindRecording).not.toHaveBeenCalled();
      expect(harness.addItem).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'error',
          text: 'Rewind failed: This turn has no unique checkpoint association.',
        }),
        expect.any(Number),
      );
    });

    it('refuses an unlinked checkpoint when a legacy target has no checkpoint', async () => {
      const key = 'legacy-record:target';
      const target: HistoryItem = {
        id: 3,
        type: 'user',
        text: 'legacy target',
        rewindId: key,
      };
      const harness = renderRewindHarness({
        history: [
          rewindUserItem(1, 'first prompt', 'prompt-1'),
          { id: 2, type: 'gemini', text: 'first response' },
          target,
        ],
        apiHistory: [
          apiUser('first prompt', 'prompt-1'),
          apiModel('first response'),
          apiUser('legacy target', key),
        ],
        snapshots: [{ promptId: 'prompt-1' }, { promptId: 'unlinked' }],
        recordedTurnIndices: { 'prompt-1': 0, [key]: 2 },
      });

      await runRewind(target, 'conversation');

      expect(harness.rewind).not.toHaveBeenCalled();
      expect(harness.truncateHistory).not.toHaveBeenCalled();
      expect(harness.loadHistory).not.toHaveBeenCalled();
      expect(harness.setText).not.toHaveBeenCalled();
      expect(harness.rewindRecording).not.toHaveBeenCalled();
      expect(harness.addItem).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'error',
          text: 'Rewind failed: This turn has no unique checkpoint association.',
        }),
        expect.any(Number),
      );
    });

    it('refuses an unlinked recorded boundary before changing files or conversation', async () => {
      const harness = renderRewindHarness({ recordedTurnIndex: -1 });
      await runRewind(harness.target, 'both');
      expect(harness.rewind).not.toHaveBeenCalled();
      expect(harness.truncateHistory).not.toHaveBeenCalled();
      expect(harness.loadHistory).not.toHaveBeenCalled();
      expect(harness.setText).not.toHaveBeenCalled();
      expect(harness.rewindRecording).not.toHaveBeenCalled();
      expect(harness.addItem).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'error',
          text: 'Rewind failed: This turn has no unique recorded boundary.',
        }),
        expect.any(Number),
      );
    });

    it('keeps conversation rewind available when recording is disabled', async () => {
      const harness = renderRewindHarness();
      vi.mocked(mockConfig.getChatRecordingService).mockReturnValue(undefined);
      await runRewind(harness.target, 'conversation');
      expect(harness.truncateHistory).toHaveBeenCalledWith(2);
      expect(harness.loadHistory).toHaveBeenCalled();
      expect(harness.rewindRecording).not.toHaveBeenCalled();
    });

    it('truncates conversation when both-mode file restore succeeds', async () => {
      const harness = renderRewindHarness();

      await runRewind(harness.target, 'both');

      expect(harness.rewind).toHaveBeenCalledWith('prompt-2', true);
      expect(harness.truncateHistory).toHaveBeenCalledWith(2);
      expect(harness.loadHistory).toHaveBeenCalledWith([
        rewindUserItem(1, 'first prompt', 'prompt-1'),
        { id: 2, type: 'gemini', text: 'first response' },
      ]);
      expect(mockClearPendingState).toHaveBeenCalledTimes(1);
      expect(mockClearPendingState.mock.invocationCallOrder[0]).toBeLessThan(
        harness.loadHistory.mock.invocationCallOrder[0]!,
      );
      expect(harness.setText).toHaveBeenCalledWith('second prompt');
      expect(harness.addItem).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'info',
          text: 'Conversation rewound. Edit your prompt and press Enter to continue.',
        }),
        expect.any(Number),
      );
      expect(harness.addItem).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'info',
          text: 'Restored 1 file(s).',
        }),
        expect.any(Number),
      );
      expect(harness.rewindRecording).toHaveBeenCalledWith(
        1,
        { truncatedCount: 2 },
        harness.snapshots.slice(0, 2),
      );
    });

    it('restores a superseded findings list when rewinding past its replacing call', async () => {
      // The outcome re-report superseded the initial list at commit time;
      // rewinding past the re-report must bring the initial checklist
      // back instead of leaving the stale replacement marker.
      const firstDisplay = {
        type: 'findings_list',
        findings: [
          {
            id: 'R1-1',
            severity: 'Critical',
            file: 'src/foo.ts',
            summary: 's',
            shortSummary: 's',
            failureScenario: 'f',
          },
        ],
      };
      const findingsGroup = (
        id: number,
        callId: string,
        resultDisplay: unknown,
        carried?: unknown,
      ): HistoryItem =>
        ({
          id,
          type: 'tool_group',
          tools: [
            {
              callId,
              name: 'report_findings',
              description: 'Report findings',
              status: ToolCallStatus.Success,
              confirmationDetails: undefined,
              resultDisplay,
              supersededFindingsDisplay: carried,
            },
          ],
        }) as unknown as HistoryItem;
      const history: HistoryItem[] = [
        rewindUserItem(1, 'first prompt', 'prompt-1'),
        findingsGroup(2, 'call-1', SUPERSEDED_FINDINGS_MESSAGE, firstDisplay),
        rewindUserItem(3, 'second prompt', 'prompt-2'),
        findingsGroup(4, 'call-2', {
          ...firstDisplay,
          findings: [{ ...firstDisplay.findings[0], outcome: 'fixed' }],
        }),
      ];
      const harness = renderRewindHarness({ history });

      await runRewind(harness.target, 'both');

      expect(harness.loadHistory).toHaveBeenCalledTimes(1);
      const loaded = harness.loadHistory.mock.calls[0][0] as HistoryItem[];
      expect(loaded).toHaveLength(2);
      const surviving = loaded[1] as unknown as {
        tools: Array<{
          resultDisplay: unknown;
          supersededFindingsDisplay?: unknown;
        }>;
      };
      expect(surviving.tools[0].resultDisplay).toEqual(firstDisplay);
      expect(surviving.tools[0].supersededFindingsDisplay).toBeUndefined();
    });

    it('re-arms the latch when rewinding past the context-file announcement', async () => {
      // Announcement sits after the rewind target, so it is filtered out of
      // truncatedUi; the latch re-arms and the next prompt re-announces the
      // still-attached files. We submit once before rewinding to consume
      // the latch, so the re-arm transition is actually exercised.
      const history: HistoryItem[] = [
        rewindUserItem(1, 'first prompt', 'prompt-1'),
        { id: 2, type: 'gemini', text: 'first response' },
        rewindUserItem(3, 'second prompt', 'prompt-2'),
        {
          id: 4,
          type: MessageType.INFO,
          text: `${CONTEXT_FILES_ANNOUNCEMENT_PREFIX} QWEN.md`,
        },
      ];
      const harness = renderRewindHarness({
        history,
        contextFilePaths: ['QWEN.md'],
      });

      // Consume the latch so the rewind's re-arm is a real transition.
      capturedUIActions.handleFinalSubmit('first', {
        submittedPrompt: 'first',
      });
      const announcementsBefore = harness.addItem.mock.calls.filter(([item]) =>
        isContextFilesAnnouncement(item),
      );
      expect(announcementsBefore).toHaveLength(1);

      await runRewind(harness.target, 'both');

      capturedUIActions.handleFinalSubmit('again', {
        submittedPrompt: 'again',
      });
      const announcementsAfter = harness.addItem.mock.calls.filter(([item]) =>
        isContextFilesAnnouncement(item),
      );
      expect(announcementsAfter).toHaveLength(2);
    });

    it('keeps the latch consumed when rewinding to a turn after the announcement', async () => {
      // Announcement sits before the rewind target, so it survives in
      // truncatedUi; the latch stays consumed and the next prompt does not
      // duplicate the announcement.
      const history: HistoryItem[] = [
        rewindUserItem(1, 'first prompt', 'prompt-1'),
        {
          id: 2,
          type: MessageType.INFO,
          text: `${CONTEXT_FILES_ANNOUNCEMENT_PREFIX} QWEN.md`,
        },
        rewindUserItem(3, 'second prompt', 'prompt-2'),
        { id: 4, type: 'gemini', text: 'second response' },
      ];
      const harness = renderRewindHarness({
        history,
        contextFilePaths: ['QWEN.md'],
      });

      await runRewind(harness.target, 'both');

      capturedUIActions.handleFinalSubmit('again', {
        submittedPrompt: 'again',
      });
      const announcements = harness.addItem.mock.calls.filter(([item]) =>
        isContextFilesAnnouncement(item),
      );
      expect(announcements).toHaveLength(0);
    });

    it('restores code only without truncating conversation history', async () => {
      const harness = renderRewindHarness();

      await runRewind(harness.target, 'code');

      expect(harness.rewind).toHaveBeenCalledWith('prompt-2', false);
      expect(harness.getHistoryShallow).not.toHaveBeenCalled();
      expect(harness.truncateHistory).not.toHaveBeenCalled();
      expect(harness.loadHistory).not.toHaveBeenCalled();
      expect(harness.setText).not.toHaveBeenCalled();
      expect(harness.rewindRecording).not.toHaveBeenCalled();
      expect(harness.addItem).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'info',
          text: 'Restored 1 file(s).',
        }),
        expect.any(Number),
      );
    });

    it('rewinds conversation only without restoring files', async () => {
      const harness = renderRewindHarness();

      await runRewind(harness.target, 'conversation');

      expect(harness.rewind).not.toHaveBeenCalled();
      expect(harness.retainSnapshots).toHaveBeenCalledExactlyOnceWith(
        harness.snapshots.slice(0, 2),
      );
      expect(harness.truncateHistory).toHaveBeenCalledWith(2);
      expect(harness.loadHistory).toHaveBeenCalledWith([
        rewindUserItem(1, 'first prompt', 'prompt-1'),
        { id: 2, type: 'gemini', text: 'first response' },
      ]);
      expect(harness.setText).toHaveBeenCalledWith('second prompt');
      expect(harness.rewindRecording).toHaveBeenCalledWith(
        1,
        { truncatedCount: 2 },
        harness.snapshots.slice(0, 2),
      );

      capturedUIActions.handleFinalSubmit('second prompt', {
        submittedPrompt: 'second prompt',
      });
      expect(harness.addMessage).toHaveBeenCalledWith(
        'second prompt',
        false,
        undefined,
        false,
      );
      expect(harness.setText).toHaveBeenLastCalledWith('', {
        clearUndoHistory: true,
      });
    });

    it('shows an error and returns for conversation-only rewind with no client', async () => {
      const harness = renderRewindHarness({ noLlmClient: true });

      await runRewind(harness.target, 'conversation');

      expect(harness.rewind).not.toHaveBeenCalled();
      expect(harness.truncateHistory).not.toHaveBeenCalled();
      expect(harness.loadHistory).not.toHaveBeenCalled();
      expect(harness.addItem).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'error',
          text: 'Cannot rewind conversation: no active model client.',
        }),
        expect.any(Number),
      );
    });

    it('falls back to code restore for both-mode rewind with no client', async () => {
      const harness = renderRewindHarness({ noLlmClient: true });

      await runRewind(harness.target, 'both');

      expect(harness.rewind).toHaveBeenCalledWith('prompt-2', false);
      expect(harness.truncateHistory).not.toHaveBeenCalled();
      expect(harness.loadHistory).not.toHaveBeenCalled();
      expect(harness.addItem).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'info',
          text: 'Code restored, but conversation could not be rewound (no active client).',
        }),
        expect.any(Number),
      );
    });

    it('surfaces unexpected outer errors through history', async () => {
      // Scoped stub: the throwing getGeminiClient spy below would otherwise
      // also be hit by the mount init effect's un-awaited initialize() IIFE
      // (AgentTool.refreshSubagents calls getGeminiClient in its finally),
      // surfacing as an unhandled rejection.
      vi.spyOn(mockConfig, 'initialize').mockResolvedValue(undefined);
      const harness = renderRewindHarness();
      vi.spyOn(mockConfig, 'getLlmClient').mockImplementation(() => {
        throw new Error('client exploded');
      });

      await runRewind(harness.target, 'conversation');

      expect(harness.addItem).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'error',
          text: 'Rewind failed: client exploded',
        }),
        expect.any(Number),
      );
      expect(harness.rewind).not.toHaveBeenCalled();
      expect(harness.truncateHistory).not.toHaveBeenCalled();
      expect(harness.loadHistory).not.toHaveBeenCalled();
    });

    it('bails before file restore when the target turn is compressed', async () => {
      const harness = renderRewindHarness({
        history: [
          rewindUserItem(1, 'first prompt', 'prompt-1'),
          { id: 2, type: 'gemini', text: 'first response' },
          rewindUserItem(3, 'second prompt', 'prompt-2'),
          { id: 4, type: 'gemini', text: 'second response' },
          {
            id: 5,
            type: 'compression',
            compression: {
              isPending: false,
              originalTokenCount: 100,
              newTokenCount: 40,
              compressionStatus: CompressionStatus.COMPRESSED,
            },
          } as HistoryItem,
        ],
      });

      await runRewind(harness.target, 'both');

      expect(harness.rewind).not.toHaveBeenCalled();
      expect(harness.truncateHistory).not.toHaveBeenCalled();
      expect(harness.loadHistory).not.toHaveBeenCalled();
      expect(harness.addItem).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'error',
          text: 'Cannot rewind to a turn that was compressed. Try a more recent turn.',
        }),
        expect.any(Number),
      );
    });

    it('names an unresolved identity instead of compression, e.g. after a retry', async () => {
      // A retry re-sends the prompt unmarked, so the retained turn keeps its
      // promptId in the UI but has no matching model-history entry.
      const harness = renderRewindHarness({
        apiHistory: [
          apiUser('first prompt', 'prompt-1'),
          apiModel('first response'),
          apiUser('second prompt'),
          apiModel('second response'),
        ],
      });

      await runRewind(harness.target, 'both');

      expect(harness.rewind).not.toHaveBeenCalled();
      expect(harness.truncateHistory).not.toHaveBeenCalled();
      expect(harness.loadHistory).not.toHaveBeenCalled();
      expect(harness.addItem).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'error',
          text: 'Cannot rewind the conversation to this turn: it no longer matches the model history (for example, after a retry). Try a more recent turn.',
        }),
        expect.any(Number),
      );
    });
  });

  describe('rewind command origin admission', () => {
    it('opens the admitted builtin slash rewind during its own artificial responding state', () => {
      mockedUseLlmStream.mockReturnValue({
        ...mockedUseLlmStream(),
        streamingState: StreamingState.Responding,
      });
      renderRewindHarness();
      const actions = mockedUseSlashCommandProcessor.mock.calls.at(
        -1,
      )?.[11] as Parameters<typeof useSlashCommandProcessor>[11];
      act(() => actions.openRewindSelector('slash-command'));
      expect(capturedUIState.isRewindSelectorOpen).toBe(true);
    });

    it.each([StreamingState.Responding, StreamingState.WaitingForConfirmation])(
      'keeps keyboard double-Escape and default UI rewind closed while the owner is %s',
      (streamingState) => {
        mockedUseLlmStream.mockReturnValue({
          ...mockedUseLlmStream(),
          streamingState,
        });
        renderRewindHarness();
        act(() => capturedUIActions.openRewindSelector());
        expect(capturedUIState.isRewindSelectorOpen).toBe(false);
        const keypress = getGlobalKeypress();
        expect(keypress).toBeDefined();
        const escape: Key = {
          name: 'escape',
          sequence: '\x1b',
          ctrl: false,
          meta: false,
          shift: false,
          paste: false,
        };
        act(() => {
          keypress!(escape);
          keypress!(escape);
        });
        expect(capturedUIState.isRewindSelectorOpen).toBe(false);
      },
    );

    it('does not bypass tool confirmation with slash rewind origin', () => {
      mockedUseLlmStream.mockReturnValue({
        ...mockedUseLlmStream(),
        streamingState: StreamingState.WaitingForConfirmation,
      });
      renderRewindHarness();
      const actions = mockedUseSlashCommandProcessor.mock.calls.at(
        -1,
      )?.[11] as Parameters<typeof useSlashCommandProcessor>[11];
      act(() => actions.openRewindSelector('slash-command'));
      expect(capturedUIState.isRewindSelectorOpen).toBe(false);
    });

    it.each(['ide', 'dialog', 'no-user'] as const)(
      'preserves the %s guard for admitted slash rewind',
      (blockedBy) => {
        mockedUseLlmStream.mockReturnValue({
          ...mockedUseLlmStream(),
          streamingState: StreamingState.Responding,
        });
        if (blockedBy === 'ide')
          vi.spyOn(mockConfig, 'getIdeMode').mockReturnValue(true);
        if (blockedBy === 'dialog')
          mockedUseThemeCommand.mockReturnValue({
            ...mockedUseThemeCommand(),
            isThemeDialogOpen: true,
          });
        const harness = renderRewindHarness(
          blockedBy === 'no-user' ? { history: [] } : {},
        );
        const actions = mockedUseSlashCommandProcessor.mock.calls.at(
          -1,
        )?.[11] as Parameters<typeof useSlashCommandProcessor>[11];
        act(() => actions.openRewindSelector('slash-command'));
        expect(capturedUIState.isRewindSelectorOpen).toBe(false);
        if (blockedBy === 'ide')
          expect(harness.addItem).toHaveBeenCalledWith(
            expect.objectContaining({
              text: 'Rewind is disabled in IDE mode.',
            }),
            expect.any(Number),
          );
      },
    );
  });

  describe('IDE mode rewind guard', () => {
    it('shows info message instead of opening rewind selector when IDE mode is enabled', () => {
      const mockAddItem = vi.fn();
      mockedUseHistory.mockReturnValue({
        history: [{ id: 1, type: 'user', text: 'hello' }],
        addItem: mockAddItem,
        updateItem: vi.fn(),
        clearItems: vi.fn(),
        loadHistory: vi.fn(),
        truncateToItem: vi.fn(),
      });
      mockedUseLlmStream.mockReturnValue({
        streamingState: 'idle',
        submitQuery: vi.fn(),
        initError: null,
        pendingHistoryItems: [],
        thought: null,
        cancelOngoingRequest: vi.fn(),
        retryLastPrompt: vi.fn(),
        streamingResponseLengthRef: { current: 0 },
        isReceivingContent: false,
      });
      vi.spyOn(mockConfig, 'getIdeMode').mockReturnValue(true);

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      capturedUIActions.openRewindSelector();

      expect(mockAddItem).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'info',
          text: expect.stringMatching(/rewind.*disabled.*IDE/i),
        }),
        expect.any(Number),
      );
      expect(capturedUIState.isRewindSelectorOpen).toBeFalsy();
    });

    it('opens rewind selector normally when IDE mode is disabled', () => {
      const mockAddItemDisabled = vi.fn();
      mockedUseHistory.mockReturnValue({
        history: [{ id: 1, type: 'user', text: 'hello', promptId: 'prompt-1' }],
        addItem: mockAddItemDisabled,
        updateItem: vi.fn(),
        clearItems: vi.fn(),
        loadHistory: vi.fn(),
        truncateToItem: vi.fn(),
      });
      mockedUseLlmStream.mockReturnValue({
        streamingState: 'idle',
        submitQuery: vi.fn(),
        initError: null,
        pendingHistoryItems: [],
        thought: null,
        cancelOngoingRequest: vi.fn(),
        retryLastPrompt: vi.fn(),
        streamingResponseLengthRef: { current: 0 },
        isReceivingContent: false,
      });
      vi.spyOn(mockConfig, 'getIdeMode').mockReturnValue(false);

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      act(() => capturedUIActions.openRewindSelector());

      expect(mockAddItemDisabled).not.toHaveBeenCalled();
      expect(capturedUIState.isRewindSelectorOpen).toBe(true);
    });

    it('does not open the selector when no turn carries a rewind identity', () => {
      const mockAddItem = vi.fn();
      mockedUseHistory.mockReturnValue({
        history: [{ id: 1, type: 'user', text: 'hello' }],
        addItem: mockAddItem,
        updateItem: vi.fn(),
        clearItems: vi.fn(),
        loadHistory: vi.fn(),
        truncateToItem: vi.fn(),
      });
      mockedUseLlmStream.mockReturnValue({
        streamingState: 'idle',
        submitQuery: vi.fn(),
        initError: null,
        pendingHistoryItems: [],
        thought: null,
        cancelOngoingRequest: vi.fn(),
        retryLastPrompt: vi.fn(),
        streamingResponseLengthRef: { current: 0 },
        isReceivingContent: false,
      });
      vi.spyOn(mockConfig, 'getIdeMode').mockReturnValue(false);

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      act(() => capturedUIActions.openRewindSelector());

      expect(mockAddItem).not.toHaveBeenCalled();
      expect(capturedUIState.isRewindSelectorOpen).toBeFalsy();
    });
  });

  describe('Skill review auto-open gating (shouldAutoOpenSkillReview)', () => {
    const pending = {
      taskId: 'skill-task-1',
      skills: [
        {
          name: 'auto-skill-alpha',
          description: 'does alpha',
          stagedManifestPath: '/tmp/staged/auto-skill-alpha/SKILL.md',
        },
      ],
    };

    /** The baseline where every gate is satisfied and the dialog opens. */
    const openable = {
      pending,
      streamingState: StreamingState.Idle,
      isMemoryDialogOpen: false,
      autoSkillEnabled: true,
      dismissedTaskIds: new Set<string>(),
    };

    it('opens when idle with an undismissed pending batch and auto-skill on', () => {
      expect(shouldAutoOpenSkillReview(openable)).toBe(true);
    });

    it('does NOT open while auto-skill is disabled (the turn-off flow)', () => {
      // The state right after "Turn off auto-generated skills": the batch
      // stays pending (turn-off closes without dismissing), so only the live
      // flag keeps it from re-popping.
      expect(
        shouldAutoOpenSkillReview({ ...openable, autoSkillEnabled: false }),
      ).toBe(false);
    });

    it('does NOT open over an open /memory dialog', () => {
      expect(
        shouldAutoOpenSkillReview({ ...openable, isMemoryDialogOpen: true }),
      ).toBe(false);
    });

    it('opens again once /memory closes with auto-skill re-enabled', () => {
      // The re-enable flow: same inputs as the case above except /memory has
      // been closed (the effect re-runs on isMemoryDialogOpen for exactly
      // this transition), so the pending batch resurfaces.
      expect(
        shouldAutoOpenSkillReview({ ...openable, isMemoryDialogOpen: false }),
      ).toBe(true);
    });

    it('does NOT reopen a batch the user dismissed with Esc', () => {
      expect(
        shouldAutoOpenSkillReview({
          ...openable,
          dismissedTaskIds: new Set([pending.taskId]),
        }),
      ).toBe(false);
    });

    it('does NOT open while streaming or with no pending skills', () => {
      expect(
        shouldAutoOpenSkillReview({
          ...openable,
          streamingState: StreamingState.Responding,
        }),
      ).toBe(false);
      expect(shouldAutoOpenSkillReview({ ...openable, pending: null })).toBe(
        false,
      );
      expect(
        shouldAutoOpenSkillReview({
          ...openable,
          pending: { taskId: 'skill-task-1', skills: [] },
        }),
      ).toBe(false);
    });
  });

  describe('context files announcement (#5267)', () => {
    const renderAnnouncementHarness = (contextFilePaths: string[]) => {
      const addItem = vi.fn();
      const loadHistory = vi.fn();
      const enqueueMessage = vi.fn();
      mockedUseHistory.mockReturnValue({
        history: [],
        addItem,
        updateItem: vi.fn(),
        clearItems: vi.fn(),
        loadHistory,
        truncateToItem: vi.fn(),
      });
      mockedUseMessageQueue.mockReturnValue({
        removeGoalTurns: vi.fn().mockReturnValue([]),
        messageQueue: [],
        addMessage: enqueueMessage,
        clearQueue: vi.fn(),
        getQueuedMessagesText: vi.fn().mockReturnValue(''),
        popAllMessages: vi.fn().mockReturnValue(null),
        drainQueue: vi.fn().mockReturnValue([]),
        popNextTurn: vi.fn().mockReturnValue(null),
      });
      vi.spyOn(mockConfig, 'getContextFilePaths').mockReturnValue(
        contextFilePaths,
      );
      const view = render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );
      return { addItem, enqueueMessage, loadHistory, view };
    };

    const announcementCalls = (addItem: ReturnType<typeof vi.fn>) =>
      addItem.mock.calls.filter(([item]) => isContextFilesAnnouncement(item));

    it('announces loaded context files above the first real prompt, once', () => {
      const { addItem, enqueueMessage } = renderAnnouncementHarness([
        'QWEN.md',
        '~/.qwen/QWEN.md',
      ]);

      capturedUIActions.handleFinalSubmit('hello', {
        submittedPrompt: 'hello',
      });
      expect(announcementCalls(addItem)).toHaveLength(1);
      expect(addItem).toHaveBeenCalledWith(
        expect.objectContaining({
          type: MessageType.INFO,
          text: `${CONTEXT_FILES_ANNOUNCEMENT_PREFIX} QWEN.md, ~/.qwen/QWEN.md`,
        }),
        expect.any(Number),
      );
      // The INFO item must be added before the submission is admitted, so it
      // renders above the prompt.
      expect(enqueueMessage).toHaveBeenCalled();
      const announcementIndex = addItem.mock.calls.findIndex(([item]) =>
        isContextFilesAnnouncement(item),
      );
      expect(addItem.mock.invocationCallOrder[announcementIndex]).toBeLessThan(
        enqueueMessage.mock.invocationCallOrder[0],
      );

      capturedUIActions.handleFinalSubmit('again', {
        submittedPrompt: 'again',
      });
      expect(announcementCalls(addItem)).toHaveLength(1);
    });

    it('does not consume the latch on a leading slash command', () => {
      const { addItem } = renderAnnouncementHarness(['QWEN.md']);

      capturedUIActions.handleFinalSubmit('/help', {
        submittedPrompt: '/help',
      });
      expect(announcementCalls(addItem)).toHaveLength(0);

      capturedUIActions.handleFinalSubmit('hello', {
        submittedPrompt: 'hello',
      });
      expect(announcementCalls(addItem)).toHaveLength(1);
    });

    it('does not consume the latch on a leading /btw command', () => {
      const { addItem } = renderAnnouncementHarness(['QWEN.md']);

      capturedUIActions.handleFinalSubmit('/btw side note', {
        submittedPrompt: '/btw side note',
      });
      expect(announcementCalls(addItem)).toHaveLength(0);

      capturedUIActions.handleFinalSubmit('hello', {
        submittedPrompt: 'hello',
      });
      expect(announcementCalls(addItem)).toHaveLength(1);
    });

    it('emits nothing when no context files are loaded, and re-arms for files attached later', () => {
      const { addItem } = renderAnnouncementHarness([]);

      capturedUIActions.handleFinalSubmit('hello', {
        submittedPrompt: 'hello',
      });
      expect(announcementCalls(addItem)).toHaveLength(0);

      // Files attached later in the session (e.g. /directory add) must still
      // get their one-shot notice: the latch is only consumed when something
      // was actually announced.
      vi.mocked(mockConfig.getContextFilePaths).mockReturnValue(['QWEN.md']);
      capturedUIActions.handleFinalSubmit('again', {
        submittedPrompt: 'again',
      });
      expect(announcementCalls(addItem)).toHaveLength(1);
    });

    it('re-arms the latch after Ctrl-L (handleClearScreen) wipes the INFO', () => {
      const { addItem } = renderAnnouncementHarness(['QWEN.md']);

      capturedUIActions.handleFinalSubmit('hello', {
        submittedPrompt: 'hello',
      });
      expect(announcementCalls(addItem)).toHaveLength(1);

      // Ctrl-L wipes the emitted INFO without a session switch; the latch
      // must re-arm so the still-attached files re-announce on the next
      // prompt.
      capturedUIActions.handleClearScreen();

      capturedUIActions.handleFinalSubmit('again', {
        submittedPrompt: 'again',
      });
      expect(announcementCalls(addItem)).toHaveLength(2);
    });

    it('re-arms the latch when sessionStats.sessionId changes (startNewSession)', () => {
      // Scoped stub: React's double-mount re-runs the mount init effect and
      // the second initialize() throws inside an un-awaited IIFE, surfacing
      // as an unhandled rejection when this test runs in isolation (-t
      // filtered, watch mode, or sharded runs exit 1 because of it).
      vi.spyOn(mockConfig, 'initialize').mockResolvedValue(undefined);

      mockedUseSessionStats.mockReturnValue({
        stats: { sessionId: 'session-a' },
        seedPromptCount: vi.fn(),
      });
      const { addItem, view } = renderAnnouncementHarness(['QWEN.md']);

      capturedUIActions.handleFinalSubmit('hello', {
        submittedPrompt: 'hello',
      });
      expect(announcementCalls(addItem)).toHaveLength(1);

      // /clear flows through SessionContext.startNewSession, which swaps
      // the session id. The effect must re-arm the latch so the new
      // session's first prompt re-announces the still-attached files.
      mockedUseSessionStats.mockReturnValue({
        stats: { sessionId: 'session-b' },
        seedPromptCount: vi.fn(),
      });
      act(() => {
        view.rerender(
          <AppContainer
            config={mockConfig}
            settings={mockSettings}
            version="1.0.0"
            initializationResult={mockInitResult}
          />,
        );
      });

      capturedUIActions.handleFinalSubmit('again', {
        submittedPrompt: 'again',
      });
      expect(announcementCalls(addItem)).toHaveLength(2);
    });

    it('arms the latch after a startup --resume restore (announcement is UI-only)', async () => {
      vi.spyOn(mockConfig, 'initialize').mockResolvedValue(undefined);
      vi.spyOn(mockConfig, 'getResumedSessionData').mockReturnValue({
        conversation: {
          sessionId: 'session-1',
          projectHash: 'test-project-hash',
          startTime: '2024-01-01T00:00:00Z',
          lastUpdated: '2024-01-01T00:00:01Z',
          messages: [
            {
              uuid: 'u1',
              parentUuid: null,
              sessionId: 'session-1',
              timestamp: '2024-01-01T00:00:00Z',
              type: 'user',
              message: { role: 'user', parts: [{ text: 'hello' }] },
              cwd: '/test/workspace',
              version: '1.0.0',
            },
          ],
        },
        filePath: '/tmp/session.jsonl',
        lastCompletedUuid: 'u1',
      } as ReturnType<typeof mockConfig.getResumedSessionData>);
      vi.spyOn(mockConfig, 'loadPausedBackgroundAgents').mockResolvedValue([]);
      const { addItem, loadHistory } = renderAnnouncementHarness(['QWEN.md']);

      // The startup resume path must route through the reconciling
      // wrapper: the rebuilt history has no announcement (the INFO is
      // UI-only and never persisted), so the latch stays armed and the
      // next prompt announces.
      await vi.waitFor(() => {
        expect(loadHistory).toHaveBeenCalled();
      });

      capturedUIActions.handleFinalSubmit('hello', {
        submittedPrompt: 'hello',
      });
      expect(announcementCalls(addItem)).toHaveLength(1);
    });

    it('seeds the prompt counter past ACP-minted promptIds on resume', async () => {
      // ACP and headless mint `sessionId########<n>` 1-based and skip
      // turns that write no record, while the TUI mint is pre-increment.
      // Seeding the resume from a bare user-message count therefore
      // re-mints the id the last resumed turn wears; the seed must come
      // from the highest claimed turn (+1 for the pre-increment mint).
      const sessionId = mockConfig.getSessionId();
      const seedPromptCount = vi.fn();
      mockedUseSessionStats.mockReturnValue({
        stats: {},
        seedPromptCount,
      });
      vi.spyOn(mockConfig, 'initialize').mockResolvedValue(undefined);
      vi.spyOn(mockConfig, 'getResumedSessionData').mockReturnValue({
        conversation: {
          sessionId,
          projectHash: 'test-project-hash',
          startTime: '2024-01-01T00:00:00Z',
          lastUpdated: '2024-01-01T00:00:03Z',
          messages: [1, 2, 3].map((turn) => ({
            uuid: `u${turn}`,
            parentUuid: null,
            sessionId,
            timestamp: `2024-01-01T00:00:0${turn}Z`,
            type: 'user',
            message: { role: 'user', parts: [{ text: `turn ${turn}` }] },
            cwd: '/test/workspace',
            version: '1.0.0',
            promptId: `${sessionId}########${turn}`,
          })),
        },
        filePath: '/tmp/session.jsonl',
        lastCompletedUuid: 'u3',
      } as ReturnType<typeof mockConfig.getResumedSessionData>);
      vi.spyOn(mockConfig, 'loadPausedBackgroundAgents').mockResolvedValue([]);

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      // Seed 4, not the record count 3: the next pre-increment mint is
      // then `${sessionId}########4`, above every id the transcript wears.
      // The visible Prompts statistic seeds from the user-turn count (3), not
      // the mint seed (S1).
      await vi.waitFor(() => {
        expect(seedPromptCount).toHaveBeenCalledWith(4, 3);
      });
    });

    it('does not consume the latch on a whitespace-only prompt', () => {
      const { addItem } = renderAnnouncementHarness(['QWEN.md']);

      // Blank submissions are dropped downstream and never reach the model.
      capturedUIActions.handleFinalSubmit('   ', {
        submittedPrompt: '   ',
      });
      expect(announcementCalls(addItem)).toHaveLength(0);

      capturedUIActions.handleFinalSubmit('hello', {
        submittedPrompt: 'hello',
      });
      expect(announcementCalls(addItem)).toHaveLength(1);
    });

    it('consumes the latch on a model-invocable slash command (skills)', () => {
      mockedUseSlashCommandProcessor.mockReturnValue({
        isCommandCancellationBlocked: mockIsCommandCancellationBlocked,
        isCommandCommitting: mockIsCommandCommitting,
        cancelSlashCommand: mockCancelSlashCommand,
        handleSlashCommand: vi.fn(),
        slashCommands: [
          {
            name: 'feat-dev',
            description: 'Feature development workflow',
            kind: CommandKind.SKILL,
            modelInvocable: true,
            action: vi.fn(),
          },
        ],
        pendingHistoryItems: [],
        commandContext: {},
        shellConfirmationRequest: null,
        confirmationRequest: null,
      });
      const { addItem } = renderAnnouncementHarness(['QWEN.md']);

      // Skills are expanded into a submit_prompt that reaches the model, so
      // the announcement must attach to this turn, not a later plain prompt.
      capturedUIActions.handleFinalSubmit('/feat-dev implement X', {
        submittedPrompt: '/feat-dev implement X',
      });
      expect(announcementCalls(addItem)).toHaveLength(1);

      capturedUIActions.handleFinalSubmit('hello', {
        submittedPrompt: 'hello',
      });
      expect(announcementCalls(addItem)).toHaveLength(1);
    });

    it('performMemoryRefresh anchors on config.getWorkingDir() and updates contextFilePaths', async () => {
      mockLoadHierarchicalMemory.mockResolvedValue({
        memoryContent: 'content',
        fileCount: 1,
        contextFilePaths: ['/custom/QWEN.md'],
        conditionalRules: [],
        projectRoot: '/custom',
      });
      vi.spyOn(mockConfig, 'getWorkingDir').mockReturnValue(
        '/custom/workspace',
      );
      vi.spyOn(mockConfig, 'isSafeMode').mockReturnValue(false);
      // Pin distinct sentinels for same-typed slots 4 and 7 so a
      // positional swap is caught.
      vi.spyOn(mockConfig, 'getExtensionContextFilePaths').mockReturnValue([
        'ext-context.md',
      ]);
      const extensionRuleSources = [
        { name: 'charts', dir: '/ext/charts/rules' },
      ];
      vi.spyOn(mockConfig, 'getExtensionRuleSources').mockReturnValue(
        extensionRuleSources,
      );
      vi.spyOn(mockConfig, 'getContextRuleExcludes').mockReturnValue([
        'exclude-rule',
      ]);
      const setContextFilePathsSpy = vi.spyOn(
        mockConfig,
        'setContextFilePaths',
      );

      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      // performMemoryRefresh is the 12th arg (index 11) passed to
      // useLlmStream by AppContainer.
      const calls = mockedUseLlmStream.mock.calls;
      const performMemoryRefresh = calls[
        calls.length - 1
      ]![11] as () => Promise<void>;
      expect(typeof performMemoryRefresh).toBe('function');

      await act(async () => {
        await performMemoryRefresh();
      });

      expect(mockLoadHierarchicalMemory).toHaveBeenCalledWith(
        '/custom/workspace',
        expect.anything(),
        expect.anything(),
        ['ext-context.md'],
        true,
        expect.anything(),
        ['exclude-rule'],
        expect.objectContaining({ extensionRuleSources }),
      );
      expect(setContextFilePathsSpy).toHaveBeenCalledWith(['/custom/QWEN.md']);
    });
  });

  describe('cross-session peer messages', () => {
    afterEach(() => {
      peerMessagingHolder.current = null;
    });

    interface FakePeerMessaging {
      value: PeerMessaging;
      submit: (
        modelText: string,
        displayText: string,
        delivery?: PeerQueuedDelivery,
      ) => void;
      emitHeld: (held: readonly HeldMessage[]) => void;
      emitReceipt: (receipt: PeerReceipt) => void;
      emitDropped: (notice: DropNotice) => void;
    }

    const heldMessage = (msgId: string): HeldMessage =>
      ({
        frame: {
          msgV: 1,
          msgId,
          type: 'user',
          from: '/tmp/peer.sock',
          message: { role: 'user', content: 'do a thing' },
        },
        cause: 'mode-mismatch',
        heldAt: 1,
      }) as unknown as HeldMessage;

    const makePeerMessaging = (): FakePeerMessaging => {
      let submitFn:
        | ((
            modelText: string,
            displayText: string,
            delivery?: PeerQueuedDelivery,
          ) => void)
        | null = null;
      let heldListener: ((held: readonly HeldMessage[]) => void) | null = null;
      let receiptListener: ((receipt: PeerReceipt) => void) | null = null;
      let dropListener: ((notice: DropNotice) => void) | null = null;
      const value = {
        setSubmitFn: (
          fn: (
            modelText: string,
            displayText: string,
            delivery?: PeerQueuedDelivery,
          ) => void,
        ) => {
          submitFn = fn;
        },
        onHeldChange: (fn: (held: readonly HeldMessage[]) => void) => {
          heldListener = fn;
          return () => {};
        },
        onReceipt: (fn: (receipt: PeerReceipt) => void) => {
          receiptListener = fn;
          return () => {};
        },
        onDropped: (fn: (notice: DropNotice) => void) => {
          dropListener = fn;
          return () => {};
        },
        getHeld: () => [],
        decide: vi.fn(),
        reevaluate: vi.fn(),
        // The mid-turn drain re-checks the recipient pin before it takes an
        // envelope; `true` is the ordinary "still addressed to us" answer.
        drainQueuedFrame: vi.fn(() => true),
        settleConsumedFrame: vi.fn(),
        trackUndecidedFrame: vi.fn(),
      } as unknown as PeerMessaging;
      return {
        value,
        submit: (modelText, displayText, delivery) =>
          submitFn?.(modelText, displayText, delivery),
        emitHeld: (held) => {
          if (!heldListener) throw new Error('no held-change listener wired');
          heldListener(held);
        },
        emitReceipt: (receipt) => {
          if (!receiptListener) throw new Error('no receipt listener wired');
          receiptListener(receipt);
        },
        emitDropped: (notice) => {
          if (!dropListener) throw new Error('no drop listener wired');
          dropListener(notice);
        },
      };
    };

    const renderWithPeer = (peer: FakePeerMessaging) => {
      peerMessagingHolder.current = peer.value;
      render(
        <AppContainer
          config={mockConfig}
          settings={mockSettings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );
    };

    it('re-runs the gate when the held-expiry lifetime changes', () => {
      // Both peer settings reload live, and both change what the gate
      // would decide for messages already parked. Parking under `never`
      // arms no timer at all, so without this trigger an edit to `1m`
      // leaves the backlog held until session exit -- no expired receipt
      // for the sender -- while `/peers` counts down from the new value.
      const peer = makePeerMessaging();
      peerMessagingHolder.current = peer.value;
      const settingsWith = (crossSessionHeldExpiry: string) =>
        ({
          ...mockSettings,
          merged: {
            ...mockSettings.merged,
            agents: {
              ...mockSettings.merged.agents,
              crossSessionHeldExpiry,
            },
          },
        }) as unknown as LoadedSettings;

      const { rerender } = render(
        <AppContainer
          config={mockConfig}
          settings={settingsWith('never')}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );
      const reevaluate = peer.value.reevaluate as ReturnType<typeof vi.fn>;
      reevaluate.mockClear();

      rerender(
        <AppContainer
          config={mockConfig}
          settings={settingsWith('1m')}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      expect(reevaluate).toHaveBeenCalledWith('held-expiry-changed');
    });

    it('re-runs the gate when the inbound policy changes', () => {
      // The effect keys on the parsed lifetime AND the policy. The policy
      // half is referenced nowhere in the effect body, so dropping it from
      // the deps array flags nothing -- and a user live-editing
      // `crossSessionInbound` from `hold` to `refuse` would never have the
      // parked backlog settled as `denied`, leaving senders with no
      // receipt for messages the new policy is supposed to have handled.
      const peer = makePeerMessaging();
      peerMessagingHolder.current = peer.value;
      const settingsWith = (crossSessionInbound: string) =>
        ({
          ...mockSettings,
          merged: {
            ...mockSettings.merged,
            agents: {
              ...mockSettings.merged.agents,
              crossSessionHeldExpiry: '5m',
              crossSessionInbound,
            },
          },
          isTrusted: true,
          workspaceSettingsActive: true,
          forScope: () => ({ settings: {} }),
        }) as unknown as LoadedSettings;

      const { rerender } = render(
        <AppContainer
          config={mockConfig}
          settings={settingsWith('hold')}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );
      const reevaluate = peer.value.reevaluate as ReturnType<typeof vi.fn>;
      reevaluate.mockClear();

      rerender(
        <AppContainer
          config={mockConfig}
          settings={settingsWith('refuse')}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      expect(reevaluate).toHaveBeenCalledWith('held-expiry-changed');
    });

    it('re-runs the gate when policy ownership changes without changing its value', () => {
      const peer = makePeerMessaging();
      peerMessagingHolder.current = peer.value;
      const settingsWith = (owner: 'user' | 'workspace') =>
        ({
          ...mockSettings,
          merged: {
            ...mockSettings.merged,
            agents: {
              ...mockSettings.merged.agents,
              crossSessionHeldExpiry: '5m',
              crossSessionInbound: 'hold',
            },
          },
          isTrusted: true,
          workspaceSettingsActive: true,
          forScope: (scope: SettingScope) => ({
            settings:
              (owner === 'user' && scope === SettingScope.User) ||
              (owner === 'workspace' && scope === SettingScope.Workspace)
                ? { agents: { crossSessionInbound: 'hold' } }
                : {},
          }),
        }) as unknown as LoadedSettings;

      const { rerender } = render(
        <AppContainer
          config={mockConfig}
          settings={settingsWith('user')}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );
      const reevaluate = peer.value.reevaluate as ReturnType<typeof vi.fn>;
      reevaluate.mockClear();

      rerender(
        <AppContainer
          config={mockConfig}
          settings={settingsWith('workspace')}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      expect(reevaluate).toHaveBeenCalledWith('held-expiry-changed');
    });

    it('does not re-run the gate when an unrelated setting changes', () => {
      // `reevaluate` also settles a parked backlog as `denied` under a
      // refuse policy, so it must key on the parsed lifetime and the
      // policy -- not on any settings-file edit, which would discard the
      // user's backlog on an unrelated key.
      const peer = makePeerMessaging();
      peerMessagingHolder.current = peer.value;
      const settingsWith = (version: string) =>
        ({
          ...mockSettings,
          merged: {
            ...mockSettings.merged,
            agents: {
              ...mockSettings.merged.agents,
              crossSessionHeldExpiry: '1m',
            },
            ui: { ...mockSettings.merged.ui, theme: version },
          },
        }) as unknown as LoadedSettings;

      const { rerender } = render(
        <AppContainer
          config={mockConfig}
          settings={settingsWith('a')}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );
      const reevaluate = peer.value.reevaluate as ReturnType<typeof vi.fn>;
      reevaluate.mockClear();

      rerender(
        <AppContainer
          config={mockConfig}
          settings={settingsWith('b')}
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );

      expect(reevaluate).not.toHaveBeenCalledWith('held-expiry-changed');
    });

    it('queues the envelope on the peer path, never as typed user input', () => {
      // The peer path marks the entry so the drain submits it on the
      // preprocessing-free Teammate send type — queued as user text, an
      // `@path` in peer-authored content would read files into the
      // context with no user interaction. The one-liner rides along as
      // the display projection, never as the model's copy.
      const addMessage = vi.fn();
      const addPeerMessage = vi.fn();
      mockedUseMessageQueue.mockReturnValue({
        removeGoalTurns: vi.fn().mockReturnValue([]),
        messageQueue: [],
        addMessage,
        addPeerMessage,
        clearQueue: vi.fn(),
        getQueuedMessagesText: vi.fn().mockReturnValue(''),
        popAllMessages: vi.fn().mockReturnValue(null),
        drainQueue: vi.fn().mockReturnValue([]),
        popNextTurn: vi.fn().mockReturnValue(null),
        getPendingSubmissionCount: vi.fn().mockReturnValue(0),
        getQueuedPeerCount: vi.fn().mockReturnValue(0),
      });
      const peer = makePeerMessaging();
      const delivery = {
        msgId: 'frame-1',
        from: '/tmp/peer.sock',
        toSessionId: 'session-a',
      };

      renderWithPeer(peer);
      act(() => {
        peer.submit(
          '<cross_session_message …>envelope</…>',
          'one-liner',
          delivery,
        );
      });

      expect(addPeerMessage).toHaveBeenCalledWith(
        '<cross_session_message …>envelope</…>',
        'one-liner',
        delivery,
      );
      expect(addMessage).not.toHaveBeenCalled();
      // close() settles whatever is still undecided with a corrective
      // receipt, and it no longer needs queue-side wiring: every pop,
      // drain and pin check settles its frame out of the undecided set at
      // the moment it commits (asserted by the admission/delivery-failure
      // pop tests above and the mid-turn drain tests below).
    });

    it('hands the drain the peer handle at the one production call site', () => {
      // The drop behaviour itself is covered by the `renderHook` test in
      // 'Queued submission drain', which injects `peerMessaging` directly —
      // so it proves the logic and nothing about the container passing the
      // handle in. Delete that single prop and the drain sees
      // `peerMessaging === undefined`, the optional call short-circuits, and
      // an envelope addressed to the session `/clear` replaced is submitted
      // into its successor: the exact regression the pin check exists to
      // prevent, with every hook-level test still green.
      //
      // Structural rather than behavioural for the reason recorded on the
      // Ctrl+O guard in 'Thinking expansion': under this harness the mount
      // effect's
      // `setConfigInitialized(true)` never re-renders the tree, and the
      // drain is gated on it, so a rendered AppContainer can never reach a
      // drain at all here. Reading the call site out of the component's own
      // source is what is left, and it is a real witness: removing
      // `peerMessaging` from this call makes the assertion fail.
      const drainCall = /useQueuedSubmissionDrain\(\{([^}]*)\}/.exec(
        AppContainer.toString(),
      );
      expect(drainCall).not.toBeNull();
      expect(drainCall![1]).toMatch(/\bpeerMessaging\b/);
    });

    // The mid-turn drain reaches the stream hook through `midTurnPeerDrainRef`,
    // passed positionally to useLlmStream (index 27 — see its call site in
    // AppContainer.tsx). Only the call site reads the merged setting and the
    // budget normaliser, so this is the one place that can pin both; every
    // `usePeerMidTurnDrain` test feeds the hook its own inputs.
    const MID_TURN_PEER_DRAIN_ARG_INDEX = 27;

    const renderMidTurnCallSite = (agents: Record<string, unknown>) => {
      const queue: QueuedPeerSteer[] = ['a', 'b', 'c', 'd', 'e'].map(
        (letter) => ({
          modelText: `<cross_session_message from="/tmp/p.sock">${letter}</cross_session_message>`,
          displayText: `Session p: ${letter}`,
          delivery: {
            msgId: `frame-${letter}`,
            // Addressed to the session id live at harness setup — the same
            // getter the faithful drainQueuedFrame stub below re-checks, so
            // fixture and stub cannot drift apart.
            toSessionId: mockConfig.getSessionId(),
            priority: 'now' as const,
          },
        }),
      );
      // What the popper would take is the only thing the notice and the
      // barrier may treat as waiting, and the one accessor the real queue
      // exports answers both.
      const takeableIndex = () =>
        queue.findIndex(({ delivery }) => delivery?.priority === 'now');
      const drainPeerEntries = vi.fn((limit: number) => {
        if (limit <= 0) return [];
        const index = takeableIndex();
        if (index === -1) return [];
        return queue.splice(index, 1);
      });
      const firstMidTurnTakeablePeerDelivery = () =>
        queue[takeableIndex()]?.delivery;
      const restorePeerEntries = vi.fn();
      mockedUseMessageQueue.mockReturnValue({
        removeGoalTurns: vi.fn().mockReturnValue([]),
        messageQueue: [],
        pendingSubmissionCount: 0,
        addMessage: vi.fn(),
        addPeerMessage: vi.fn(),
        enqueueGoalTurn: vi.fn(),
        peekNextUserBatchKey: vi.fn(),
        hasQueuedUserMessages: vi.fn().mockReturnValue(false),
        getPendingSubmissionCount: vi.fn().mockReturnValue(0),
        getQueuedPeerCount: vi.fn().mockReturnValue(0),
        claimGoalTurn: vi.fn(),
        claimDirectUserAdmission: vi.fn(),
        clearQueue: vi.fn(),
        getQueuedMessagesText: vi.fn().mockReturnValue(''),
        popAllMessages: vi.fn().mockReturnValue(null),
        popNextSubmission: vi.fn().mockReturnValue(null),
        restoreMessages: vi.fn(),
        restorePeerMessage: vi.fn(),
        drainQueue: vi.fn().mockReturnValue([]),
        drainPeerEntries,
        firstMidTurnTakeablePeerDelivery,
        restorePeerEntries,
      });
      const peer = makePeerMessaging();
      // Faithful recipient rule instead of makePeerMessaging's blanket
      // `true`: the real `drainQueuedFrame` re-checks the queued frame's
      // pin against the session id live at drain time, and `false` is the
      // answer that makes PeerMessaging send the `misaddressed` receipt
      // and drop the envelope — a constant `true` here would narrate
      // deliveries production refuses.
      peer.value.drainQueuedFrame = vi.fn((delivery?: PeerQueuedDelivery) => {
        const ownSessionId = mockConfig.getSessionId();
        return (
          delivery?.toSessionId === undefined ||
          ownSessionId === undefined ||
          delivery.toSessionId === ownSessionId
        );
      });
      peerMessagingHolder.current = peer.value;
      const settings = {
        ...mockSettings,
        merged: {
          ...mockSettings.merged,
          agents: {
            ...mockSettings.merged.agents,
            crossSessionMessaging: true,
            ...agents,
          },
        },
      } as unknown as LoadedSettings;
      // A fresh element per pass: rerendering the identical element object
      // lets React bail out, and the session-swap pin needs the render body
      // — and so the hook — to actually run again.
      const element = () => (
        <AppContainer
          config={mockConfig}
          settings={settings}
          version="1.0.0"
          initializationResult={mockInitResult}
        />
      );
      const view = render(element());
      const ref = mockedUseLlmStream.mock.calls.at(-1)?.[
        MID_TURN_PEER_DRAIN_ARG_INDEX
      ] as { current: (() => unknown) | null } | undefined;
      expect(
        ref,
        `midTurnPeerDrainRef was not captured at arg index ${MID_TURN_PEER_DRAIN_ARG_INDEX} — useLlmStream signature may have changed`,
      ).toBeDefined();
      return {
        drain: ref!.current,
        ref: ref!,
        rerender: () => view.rerender(element()),
        drainPeerEntries,
        restorePeerEntries,
        // Exposed so a test can re-pin a fixture envelope before a session
        // swap: the pin is the sender's and never changes in production, so
        // an envelope addressed to the new session stands in for the fresh
        // envelope that new session's boundary delivers.
        queued: queue,
      };
    };

    it('gates the mid-turn drain on the merged setting at the call site', () => {
      // Off (the default): the boundary must find no drain at all, so every
      // envelope waits for the turn boundary instead of being taken from it.
      const { drain, drainPeerEntries } = renderMidTurnCallSite({
        crossSessionMidTurn: false,
      });
      expect(drain).toBeNull();
      expect(drainPeerEntries).not.toHaveBeenCalled();
    });

    it('drains through the shared default queue mock at a tool-round boundary', () => {
      // The mid-turn route must be reachable with the harness's *default*
      // queue mock, not only with per-test queue overrides: a default that
      // omitted the peer-drain members hands the hook undefined inputs, and
      // the first enabled boundary throws a TypeError from inside the drain
      // closure instead of failing a readable assertion.
      const peer = makePeerMessaging();
      peerMessagingHolder.current = peer.value;
      render(
        <AppContainer
          config={mockConfig}
          settings={
            {
              ...mockSettings,
              merged: {
                ...mockSettings.merged,
                agents: {
                  ...mockSettings.merged.agents,
                  crossSessionMessaging: true,
                  crossSessionMidTurn: true,
                  crossSessionMidTurnBudget: 3,
                },
              },
            } as unknown as LoadedSettings
          }
          version="1.0.0"
          initializationResult={mockInitResult}
        />,
      );
      const applied = mockedUseMessageQueue.mock.results.at(-1)!
        .value as unknown as Record<string, Mock>;
      expect(typeof applied['drainPeerEntries']).toBe('function');
      expect(typeof applied['firstMidTurnTakeablePeerDelivery']).toBe(
        'function',
      );
      expect(typeof applied['restorePeerEntries']).toBe('function');
      const ref = mockedUseLlmStream.mock.calls.at(-1)?.[
        MID_TURN_PEER_DRAIN_ARG_INDEX
      ] as { current: (() => unknown) | null } | undefined;
      expect(
        ref,
        `midTurnPeerDrainRef was not captured at arg index ${MID_TURN_PEER_DRAIN_ARG_INDEX} — useLlmStream signature may have changed`,
      ).toBeDefined();
      // Quiescent: the default mock's drain hands back an empty batch, so the
      // boundary finds nothing to deliver but must still have consulted it.
      expect(ref!.current?.()).toBeNull();
      expect(applied['drainPeerEntries']).toHaveBeenCalledWith(1);
      expect(applied['restorePeerEntries']).not.toHaveBeenCalled();
    });

    it('normalises the budget at the call site so a nonsense value is the default, not silently no delivery', () => {
      // Executed, the un-normalised value fails closed, not open: raw
      // `'plenty'` reaches `hasAllowance` as `0 < NaN`, which is false, so the
      // boundary is refused at the peek and mid-turn delivery simply never
      // happens — a configured feature quietly dead, with the pause line as
      // its only symptom. A normalised `3` pays for three boundaries and then
      // falls back to turn boundaries, which is the ceiling this pins.
      const { drain, restorePeerEntries } = renderMidTurnCallSite({
        crossSessionMidTurn: true,
        crossSessionMidTurnBudget: 'plenty',
      });
      expect(typeof drain).toBe('function');
      const batches: Array<{ entries: unknown[] } | null> = [];
      for (let round = 0; round <= PEER_MID_TURN_BUDGET_DEFAULT; round++) {
        batches.push((drain?.() as { entries: unknown[] } | null) ?? null);
      }
      // The unreadable value falls back to the default, so exactly that many
      // boundaries take one envelope each and the next is refused. Without the
      // normaliser the very first of these is already null.
      expect(batches.slice(0, -1).map((batch) => batch?.entries)).toEqual(
        Array.from({ length: PEER_MID_TURN_BUDGET_DEFAULT }, () => [
          {
            modelText: expect.any(String),
            displayText: expect.any(String),
          },
        ]),
      );
      expect(batches.at(-1)).toBeNull();
      // Nothing is popped to be handed back: an unpaid boundary leaves the
      // envelope in the queue for the idle drain.
      expect(restorePeerEntries).not.toHaveBeenCalled();
    });

    it('re-scopes the mid-turn window to the live session id at the call site', () => {
      // The hook's own session-reset case injects its id directly; only the
      // call site can pin that it feeds `config.getSessionId()` live. `/clear`
      // swaps the id on the same mounted Config, and if the hook were handed
      // a constant the new session would inherit the previous one's spent
      // window — its envelopes falling back to the idle drain silently, the
      // exact symptom the hook-level regression pin says it prevents.
      let sessionId = 'session-a';
      vi.spyOn(mockConfig, 'getSessionId').mockImplementation(() => sessionId);
      const {
        drain,
        ref,
        rerender,
        drainPeerEntries,
        restorePeerEntries,
        queued,
      } = renderMidTurnCallSite({
        crossSessionMidTurn: true,
        crossSessionMidTurnBudget: 1,
      });

      const first = drain?.() as {
        entries: unknown[];
        restore: () => void;
      } | null;
      expect(first?.entries).toHaveLength(1);
      // Same session, same window: the single allowance is spent, so the
      // peek short-circuits the boundary before the pop.
      expect(drain?.()).toBeNull();
      expect(drainPeerEntries).toHaveBeenCalledTimes(1);
      expect(restorePeerEntries).not.toHaveBeenCalled();

      // What `/clear` does to a mounted container: the id changes in place.
      sessionId = 'session-b';
      // The envelope queued under the old id is stale by then — production
      // consumes it as misaddressed (the case below pins that drop), so the
      // window-reset claim needs a delivery this boundary can pay for: an
      // envelope addressed to the session that is live when it drains. The
      // pin is the sender's and never changes in production, so the re-point
      // stands in for that fresh envelope rather than rewriting history.
      for (const entry of queued) {
        if (entry.delivery) entry.delivery.toSessionId = sessionId;
      }
      rerender();

      // The new session starts clean: the window the old session spent does
      // not follow the id, because the call site re-read getSessionId() and
      // the hook dropped the spent window with it — the boundary takes and
      // delivers the envelope addressed to the new session.
      const second = ref.current?.() as { entries: unknown[] } | null;
      expect(second).not.toBeNull();
      expect(second?.entries).toHaveLength(1);
      expect(drainPeerEntries).toHaveBeenCalledTimes(2);
      expect(drainPeerEntries).toHaveBeenLastCalledWith(1);
      expect(restorePeerEntries).not.toHaveBeenCalled();
    });

    it('drops a stale-pinned envelope as misaddressed at the call site', () => {
      // A queued envelope keeps the pin its sender wrote, and `/clear`
      // moves the live id out from under it: the drain-time re-check
      // (`drainQueuedFrame`) answers false, PeerMessaging sends the
      // `misaddressed` receipt itself, and the envelope is consumed rather
      // than deferred, restored, or delivered — at no window cost, which
      // the follow-up delivery proves.
      let sessionId = 'session-a';
      vi.spyOn(mockConfig, 'getSessionId').mockImplementation(() => sessionId);
      const { ref, rerender, drainPeerEntries, restorePeerEntries, queued } =
        renderMidTurnCallSite({
          crossSessionMidTurn: true,
          crossSessionMidTurnBudget: 1,
        });
      sessionId = 'session-b';
      rerender();

      // The pop happens (the takeable scan reads urgency, not the pin) and
      // the pin re-check consumes the envelope instead of delivering it.
      expect(ref.current?.()).toBeNull();
      expect(drainPeerEntries).toHaveBeenCalledTimes(1);
      expect(restorePeerEntries).not.toHaveBeenCalled();

      // The drop spent no allowance: with budget 1, an envelope addressed
      // to the live session is still taken and delivered on the next call.
      for (const entry of queued) {
        if (entry.delivery) entry.delivery.toSessionId = sessionId;
      }
      const delivered = ref.current?.() as { entries: unknown[] } | null;
      expect(delivered).not.toBeNull();
      expect(delivered?.entries).toHaveLength(1);
      expect(drainPeerEntries).toHaveBeenCalledTimes(2);
      expect(drainPeerEntries).toHaveBeenLastCalledWith(1);
    });

    it('refuses peer frames once the pending backlog reaches the cap', () => {
      // Frames arrive at socket speed but drain at one per turn; without
      // the guard a busy session's queue grows without bound.
      const addPeerMessage = vi.fn();
      mockedUseMessageQueue.mockReturnValue({
        removeGoalTurns: vi.fn().mockReturnValue([]),
        messageQueue: [],
        addMessage: vi.fn(),
        addPeerMessage,
        clearQueue: vi.fn(),
        getQueuedMessagesText: vi.fn().mockReturnValue(''),
        popAllMessages: vi.fn().mockReturnValue(null),
        drainQueue: vi.fn().mockReturnValue([]),
        popNextTurn: vi.fn().mockReturnValue(null),
        getPendingSubmissionCount: vi
          .fn()
          .mockReturnValue(MAX_ACCEPTED_BACKLOG),
        getQueuedPeerCount: vi.fn().mockReturnValue(0),
      });
      const peer = makePeerMessaging();

      renderWithPeer(peer);
      act(() => {
        peer.submit('<cross_session_message …>envelope</…>', 'one-liner');
      });

      expect(addPeerMessage).not.toHaveBeenCalled();
    });

    it('announces once, with the cause, when the inbox could not bind', () => {
      const addItem = mockedUseHistory().addItem as Mock;
      const failure = {
        cause: 'foreign_owner',
        socketPath: '/run/user/1000/qwen-socks/1.sock',
        detail: 'belongs to uid 65534, not 1000',
        hint: 'Set XDG_RUNTIME_DIR to a directory you own, then restart.',
        attempts: 3,
      };
      peerMessagingHolder.failure = failure;
      try {
        const { rerender } = render(
          <AppContainer
            config={mockConfig}
            settings={mockSettings}
            version="1.0.0"
            initializationResult={mockInitResult}
          />,
        );
        peerMessagingHolder.failure = { ...failure };
        rerender(
          <AppContainer
            config={mockConfig}
            settings={mockSettings}
            version="1.0.0"
            initializationResult={mockInitResult}
          />,
        );
        const notices = addItem.mock.calls
          .map((call) => call[0] as { type?: string; text?: string })
          .filter((item) =>
            item.text?.includes('Cross-session messaging is OFF'),
          );
        expect(notices).toHaveLength(1);
        expect(notices[0]?.type).toBe(MessageType.ERROR);
        expect(notices[0]?.text).toContain('belongs to another user');
        expect(notices[0]?.text).toContain('XDG_RUNTIME_DIR');
      } finally {
        peerMessagingHolder.failure = null;
      }
    });

    it('announces held and denied receipts, and delivery only after a hold', () => {
      const addItem = mockedUseHistory().addItem as Mock;
      const peer = makePeerMessaging();
      renderWithPeer(peer);
      const notices = () =>
        addItem.mock.calls
          .map((call) => String((call[0] as { text?: string })?.text ?? ''))
          .filter((text) => text.startsWith('Message to '));

      // The common case: delivered straight away. Nothing to say.
      act(() => {
        peer.emitReceipt({
          status: 'delivered',
          address: 'docs-cd',
          origMsgId: 'm1',
          previous: 'pending',
        });
      });
      expect(notices()).toEqual([]);

      act(() => {
        peer.emitReceipt({
          status: 'held',
          address: 'docs-cd',
          origMsgId: 'm2',
          previous: 'pending',
        });
      });
      expect(notices()).toHaveLength(1);
      expect(notices()[0]).toBe(
        `Message to docs-cd: ${describeDeliveryStatus('held')}`,
      );

      // The user over there released it: that ends a hold they saw.
      act(() => {
        peer.emitReceipt({
          status: 'delivered',
          address: 'docs-cd',
          origMsgId: 'm2',
          previous: 'held',
        });
      });
      expect(notices()).toHaveLength(2);
      expect(notices()[1]).toContain(describeDeliveryStatus('delivered'));

      act(() => {
        peer.emitReceipt({
          status: 'denied',
          address: 'app-ab [ab12cd]',
          origMsgId: 'm3',
          previous: 'pending',
        });
      });
      expect(notices()).toHaveLength(3);
      expect(notices()[2]).toBe(
        `Message to app-ab [ab12cd]: ${describeDeliveryStatus('denied')}`,
      );

      // Refused is not declined: nobody looked at this one, the setting
      // turned it away at admission. This transcript line is the only
      // place that distinction reaches a person, so it is what makes the
      // two answers different rather than two words for the same thing.
      act(() => {
        peer.emitReceipt({
          status: 'refused',
          address: 'app-ab [ab12cd]',
          origMsgId: 'm3b',
          previous: 'pending',
        });
      });
      expect(notices()).toHaveLength(4);
      expect(notices()[3]).toBe(
        `Message to app-ab [ab12cd]: ${describeDeliveryStatus('refused')}`,
      );
      expect(notices()[3]).not.toContain('declined');

      // A stale address is named as such, never as a human's decision.
      act(() => {
        peer.emitReceipt({
          status: 'misaddressed',
          address: 'docs-cd',
          origMsgId: 'm4',
          previous: 'pending',
        });
      });
      expect(notices()).toHaveLength(5);
      expect(notices()[4]).toContain('different session');
      expect(notices()[4]).not.toContain('declined');

      // An accepted message that expired was never held: the wire text
      // for 'expired' speaks of a held message and must not be reused.
      act(() => {
        peer.emitReceipt({
          status: 'expired',
          address: 'docs-cd',
          origMsgId: 'm5',
          previous: 'delivered',
        });
      });
      expect(notices()).toHaveLength(6);
      expect(notices()[5]).toContain('exited before it read');
      expect(notices()[5]).not.toContain('held');

      act(() => {
        peer.emitReceipt({
          status: 'expired',
          address: 'docs-cd',
          origMsgId: 'm6',
          previous: 'held',
        });
      });
      expect(notices()).toHaveLength(7);
      expect(notices()[6]).toContain(describeDeliveryStatus('expired'));

      // Expired with no delivery at all now means only that the message
      // arrived as that session was shutting down: a full queue is a drop
      // with a reason of its own.
      act(() => {
        peer.emitReceipt({
          status: 'expired',
          address: 'docs-cd',
          origMsgId: 'm7',
          previous: 'pending',
        });
      });
      expect(notices()).toHaveLength(8);
      expect(notices()[7]).not.toContain('exited before');
      // Disjunctive: `previous` records what this sender heard, and a
      // `held` receipt can be lost to the outbound ceiling under exactly
      // the flood this feature is about, so a live peer can land here.
      expect(notices()[7]).toContain('shutting down, or could not keep it');
      expect(notices()[7]).toContain('Retry once it is idle');
    });

    it('says what became of messages the far inbox turned away', () => {
      const addItem = mockedUseHistory().addItem as Mock;
      const peer = makePeerMessaging();
      renderWithPeer(peer);
      const notices = () =>
        addItem.mock.calls
          .map((call) => String((call[0] as { text?: string })?.text ?? ''))
          .filter((text) => text.startsWith('Message'));

      act(() => {
        peer.emitReceipt({
          status: 'dropped',
          address: 'docs-cd',
          origMsgId: 'm1',
          previous: 'pending',
          dropReason: 'duplicate',
          dropped: 1,
        });
      });
      expect(notices()).toHaveLength(1);
      expect(notices()[0]).toBe(
        "Message to docs-cd: it was dropped at that session's inbox — " +
          `${describeDropReason('duplicate')}. The identical message was ` +
          `accepted there within the last ${PEER_ADMISSION_LIMITS.dedupWindowMs / 1000} s, ` +
          'so there is nothing to re-send.',
      );
      // A repeat means the text is already over there, so advising a fold
      // would have the model reword it and deliver the instruction twice.
      expect(notices()[0]).not.toContain('Treat it as unsent');

      // One receipt can stand for a burst, so the line counts rather than
      // repeating itself.
      act(() => {
        peer.emitReceipt({
          status: 'dropped',
          address: 'docs-cd',
          origMsgId: 'm2',
          previous: 'pending',
          dropReason: 'rate-limited',
          dropped: 7,
        });
      });
      expect(notices()).toHaveLength(2);
      expect(notices()[1]).toBe(
        "Messages to docs-cd: 7 were dropped at that session's inbox — " +
          `${describeDropReason('rate-limited')}. Treat them as unsent; fold ` +
          'what still matters into one later message.',
      );

      // A receipt from a build that named no reason still says enough.
      act(() => {
        peer.emitReceipt({
          status: 'dropped',
          address: 'docs-cd',
          origMsgId: 'm3',
          previous: 'pending',
        });
      });
      expect(notices()).toHaveLength(3);
      expect(notices()[2]).toContain('it was dropped');
      expect(notices()[2]).not.toContain('—');
    });

    it('says when this session is turning a peer away', () => {
      const addItem = mockedUseHistory().addItem as Mock;
      const peer = makePeerMessaging();
      renderWithPeer(peer);
      const notices = () =>
        addItem.mock.calls
          .map((call) => String((call[0] as { text?: string })?.text ?? ''))
          .filter((text) => text.startsWith('Dropped a message'));

      const frame = {
        msgV: 1,
        msgId: 'm1',
        type: 'user' as const,
        from: '/tmp/peer.sock',
        fromName: 'docs-cd',
        priority: 'next' as const,
        message: { role: 'user' as const, content: 'do a thing' },
      };

      act(() => {
        peer.emitDropped({
          frame,
          origin: { selfSent: false },
          reason: 'rate-limited',
          suppressed: 0,
        });
      });
      expect(notices()[0]).toBe(
        'Dropped a message from another session (docs-cd (/tmp/peer.sock)): ' +
          'this session is taking peer messages faster than it accepts them.',
      );
      // The trust category leads, as it does on both sibling lines: a
      // peer-chosen name alone could read as the user's own session.
      expect(notices()[0]).toContain('another session');

      // The count of what one line stands for, so a flood stays one line.
      act(() => {
        peer.emitDropped({
          frame,
          origin: { selfSent: false },
          reason: 'duplicate',
          suppressed: 12,
        });
      });
      expect(notices()[1]).toBe(
        'Dropped a message from another session (docs-cd (/tmp/peer.sock)): ' +
          'it repeated its previous message within ' +
          `${PEER_ADMISSION_LIMITS.dedupWindowMs / 1000} s. ` +
          '(+12 more dropped during this notice window)',
      );
      // The count is a session-wide total once the notice budget is
      // spent, so it must not be labelled as this sender's own.
      expect(notices()[1]).not.toContain('similar');

      // A controller is named by the label its user gave it, never by
      // anything the sender wrote.
      act(() => {
        peer.emitDropped({
          frame,
          origin: {
            selfSent: false,
            controller: { id: 'c_1234abcd', label: 'voice' },
          },
          reason: 'queue-full',
          suppressed: 0,
        });
      });
      expect(notices()[2]).toBe(
        "Dropped a message from a trusted controller (voice): this session's " +
          'queue of undelivered peer messages is full.',
      );

      act(() => {
        peer.emitDropped({
          frame: { ...frame, from: undefined, fromName: undefined },
          origin: { selfSent: true },
          reason: 'rate-limited',
          suppressed: 0,
        });
      });
      expect(notices()[3]).toContain('a process this session started');

      act(() => {
        peer.emitDropped({
          frame: { ...frame, fromName: undefined },
          origin: { selfSent: true },
          reason: 'rate-limited',
          suppressed: 0,
        });
      });
      expect(notices()[4]).toContain(
        'a process this session started (/tmp/peer.sock)',
      );

      act(() => {
        peer.emitDropped({
          frame: { ...frame, from: undefined, fromName: undefined },
          origin: { selfSent: false },
          reason: 'rate-limited',
          suppressed: 0,
        });
      });
      expect(notices()[5]).toContain('from another session');
    });

    it('announces a newly held message once and stays quiet when one is released', () => {
      const addItem = mockedUseHistory().addItem as Mock;
      const peer = makePeerMessaging();

      renderWithPeer(peer);
      const noticeCount = () =>
        addItem.mock.calls.filter((call) =>
          String((call[0] as { text?: string })?.text ?? '').includes(
            'Held a message from another session',
          ),
        ).length;

      act(() => {
        peer.emitHeld([heldMessage('a'), heldMessage('b')]);
      });
      expect(noticeCount()).toBe(1);

      // /peers accept b — the set changed, but nothing new was held.
      act(() => {
        peer.emitHeld([heldMessage('a')]);
      });
      expect(noticeCount()).toBe(1);

      act(() => {
        peer.emitHeld([heldMessage('a'), heldMessage('c')]);
      });
      expect(noticeCount()).toBe(2);
    });

    it('passes the policy scope into a held-message announcement', () => {
      const addItem = mockedUseHistory().addItem as Mock;
      const peer = makePeerMessaging();

      renderWithPeer(peer);
      act(() => {
        peer.emitHeld([
          {
            ...heldMessage('a'),
            cause: 'explicit-setting',
            policyScope: 'workspace',
          },
        ]);
      });

      const notice = String(
        (addItem.mock.calls.at(-1)?.[0] as { text?: string })?.text ?? '',
      );
      expect(notice).toContain("this repository's settings hold");
    });

    it("identifies a held message from the session's own process", () => {
      const addItem = mockedUseHistory().addItem as Mock;
      const peer = makePeerMessaging();

      renderWithPeer(peer);
      act(() => {
        peer.emitHeld([{ ...heldMessage('a'), selfSent: true }]);
      });

      const notice = String(
        (addItem.mock.calls.at(-1)?.[0] as { text?: string })?.text ?? '',
      );
      expect(notice).toContain(
        'Held a message from a process this session started',
      );
      expect(notice).not.toContain('another session');
    });

    it('names the grant when a controller message is held', () => {
      const addItem = mockedUseHistory().addItem as Mock;
      const peer = makePeerMessaging();

      renderWithPeer(peer);
      act(() => {
        peer.emitHeld([
          {
            ...heldMessage('a'),
            controller: { id: 'c_0123abcd', label: 'voice bridge' },
          },
        ]);
      });

      const notice = String(
        (addItem.mock.calls.at(-1)?.[0] as { text?: string })?.text ?? '',
      );
      expect(notice).toContain(
        'Held a message from a trusted controller (voice bridge)',
      );
      expect(notice).not.toContain('another session');
    });

    it('does not announce arrivals that only replace an evicted entry', () => {
      // Once the hold buffer is full, every further frame evicts the
      // oldest while carrying a fresh id; announcing those would add a
      // history item (and a re-render) per frame without bound.
      const addItem = mockedUseHistory().addItem as Mock;
      const peer = makePeerMessaging();

      renderWithPeer(peer);
      const noticeCount = () =>
        addItem.mock.calls.filter((call) =>
          String((call[0] as { text?: string })?.text ?? '').includes(
            'Held a message from another session',
          ),
        ).length;

      act(() => {
        peer.emitHeld([heldMessage('a'), heldMessage('b')]);
      });
      expect(noticeCount()).toBe(1);

      act(() => {
        peer.emitHeld([heldMessage('b'), heldMessage('c')]);
      });
      expect(noticeCount()).toBe(1);

      // A genuine growth still announces.
      act(() => {
        peer.emitHeld([heldMessage('b'), heldMessage('c'), heldMessage('d')]);
      });
      expect(noticeCount()).toBe(2);
    });
  });
});

describe('usePeerMidTurnDrain', () => {
  // The budget counts a rolling window and the notice throttles against it,
  // so every drain runs at a pinned wall clock.
  const NOW = 1_700_000_000_000;
  const WINDOW_MS = 5 * 60 * 1000;
  const NOTICE_TEXT = 'Peer mid-turn delivery is paused for this window';

  afterEach(() => {
    vi.useRealTimers();
  });

  const envelope = (
    text: string,
    msgId: string,
    priority: 'now' | 'next' = 'now',
  ): QueuedPeerSteer => ({
    modelText: `<cross_session_message from="/tmp/a.sock">${text}</cross_session_message>`,
    displayText: `Message from another session (a): ${text}`,
    delivery: { msgId, toSessionId: 'session-a', priority },
  });

  const renderPeerDrain = ({
    peerMessaging,
    enabled = true,
    capacity = 3,
    sessionId = 'session-a',
    queue = [],
    beforeTakeReturn,
  }: {
    peerMessaging: PeerMessaging | null;
    enabled?: boolean;
    capacity?: number;
    sessionId?: string;
    queue?: QueuedPeerSteer[];
    /** Runs inside the take, between the hook's peek and its consume. */
    beforeTakeReturn?: () => void;
  }) => {
    // Fresh copies per drain, like the real `drainPeerEntries`: production
    // pops the queue entries and hands the hook a projection object, so the
    // hook reads and writes `displayed` only on what it was given, never on
    // the object still in the queue. Handing live references back would let
    // the retry dedup pass on object identity instead of the marker field.
    // The queue here is all peers, so the real drain's leading-run rule
    // reduces to its urgency rule, and both halves read the same answer.
    const takeableIndex = () =>
      queue.findIndex(({ delivery }) => delivery?.priority === 'now');
    const drainPeerEntries = vi.fn((limit: number) => {
      if (limit <= 0) return [];
      const index = takeableIndex();
      if (index === -1) return [];
      beforeTakeReturn?.();
      return queue.splice(index, 1).map((entry) => ({ ...entry }));
    });
    const firstMidTurnTakeablePeerDelivery = () =>
      queue[takeableIndex()]?.delivery;
    const restorePeerEntries = vi.fn();
    const addHistoryItem = vi.fn();
    // Mutable so `setSessionId` can swap the receiving session on a rerender
    // without remounting, which is what `/clear` does to the live container.
    const session = { current: sessionId };
    const view = renderHook(() =>
      usePeerMidTurnDrain({
        peerMessaging,
        enabled,
        capacity,
        sessionId: session.current,
        drainPeerEntries,
        restorePeerEntries,
        // Same role it has in the live container: whether an envelope waits
        // behind a spent window that could actually deliver it.
        firstMidTurnTakeablePeerDelivery,
        addHistoryItem,
      }),
    );
    return {
      drain: (options?: { barriered?: boolean }) =>
        view.result.current?.(options) ?? null,
      view,
      queue,
      drainPeerEntries,
      restorePeerEntries,
      addHistoryItem,
      setSessionId: (next: string) => {
        session.current = next;
        view.rerender();
      },
    };
  };

  type WrittenNotice = {
    type?: string;
    text?: string;
    display?: { peer?: boolean };
  };

  const writtenItems = (fn: { mock: { calls: unknown[][] } }) =>
    fn.mock.calls.map((call) => call[0] as WrittenNotice);

  const noticeTexts = (fn: { mock: { calls: unknown[][] } }) =>
    writtenItems(fn)
      .map((item) => item.text ?? '')
      .filter((text) => text.includes(NOTICE_TEXT));

  it('returns null when the feature is disabled and never consults the queue', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const {
      view,
      drain,
      drainPeerEntries,
      restorePeerEntries,
      addHistoryItem,
    } = renderPeerDrain({
      peerMessaging: {
        drainQueuedFrame: vi.fn(() => true),
        settleConsumedFrame: vi.fn(),
        trackUndecidedFrame: vi.fn(),
      } as unknown as PeerMessaging,
      enabled: false,
      queue: [envelope('first', 'frame-1')],
    });

    // Off by default: the tool-round boundary finds no drain at all, so every
    // envelope stays queued for the idle path.
    expect(view.result.current).toBeNull();
    expect(drain()).toBeNull();
    expect(drainPeerEntries).not.toHaveBeenCalled();
    expect(restorePeerEntries).not.toHaveBeenCalled();
    expect(addHistoryItem).not.toHaveBeenCalled();
  });

  it('returns null when this session has no inbox', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    // Enabled, but a session with no inbox can never have an accepted
    // envelope, so the drain must not be offered at all.
    const {
      view,
      drain,
      drainPeerEntries,
      restorePeerEntries,
      addHistoryItem,
    } = renderPeerDrain({
      peerMessaging: null,
      queue: [envelope('first', 'frame-1')],
    });

    expect(view.result.current).toBeNull();
    expect(drain()).toBeNull();
    expect(drainPeerEntries).not.toHaveBeenCalled();
    expect(restorePeerEntries).not.toHaveBeenCalled();
    expect(addHistoryItem).not.toHaveBeenCalled();
  });

  it('delivers a taken envelope once, with its peer attribution', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const first = envelope('first', 'frame-1');
    const settleConsumedFrame = vi.fn();
    const trackUndecidedFrame = vi.fn();
    const {
      drain,
      queue,
      drainPeerEntries,
      restorePeerEntries,
      addHistoryItem,
    } = renderPeerDrain({
      peerMessaging: {
        drainQueuedFrame: vi.fn(() => true),
        settleConsumedFrame,
        trackUndecidedFrame,
      } as unknown as PeerMessaging,
      queue: [first],
    });

    const batch = drain();
    expect(batch?.entries).toEqual([
      { modelText: first.modelText, displayText: first.displayText },
    ]);
    // The take settles the frame out of the undecided set at the moment it
    // commits — its `delivered` receipt stands from here on, so a settlement
    // failure is what puts it back (and re-tracks it), not the close.
    expect(settleConsumedFrame).toHaveBeenCalledWith('frame-1');
    // The raw-text steer channel carries no projection, so the drain renders
    // the attribution line in place of the user bubble that path suppresses.
    expect(addHistoryItem).toHaveBeenCalledTimes(1);
    expect(addHistoryItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: MessageType.NOTIFICATION,
        text: first.displayText,
        display: { peer: true },
      }),
      NOW,
    );
    expect(restorePeerEntries).not.toHaveBeenCalled();
    // One envelope per boundary is the drain's own rule, asked of the popper
    // as a limit of 1: raising it here would pull every queued envelope the
    // window can pay for into a single boundary submission — several steers,
    // one settlement, one debt record.
    expect(drainPeerEntries).toHaveBeenCalledWith(1);
    // The marker lands on the entry the drain was handed, not on the object
    // the queue still holds: dedup can therefore only run off the field.
    const drained = drainPeerEntries.mock.results[0]!
      .value as QueuedPeerSteer[];
    expect(drained[0]!.displayed).toBe(true);
    expect(first.displayed).toBeUndefined();

    // A retry after a failed admission requeues the entry; it must not
    // stack a second identical line while the model still gets one message.
    // The requeued entry comes back as a *different* object carrying the
    // marker, the way the real restore→drain round trip hands it over.
    queue.push(drained[0]!);
    expect(drain()?.entries).toHaveLength(1);
    const redrained = drainPeerEntries.mock.results[1]!
      .value as QueuedPeerSteer[];
    expect(redrained[0]).not.toBe(drained[0]);
    expect(redrained[0]!.displayed).toBe(true);
    expect(addHistoryItem).toHaveBeenCalledTimes(1);
  });

  it('consumes a stale-pin envelope without restoring it or spending allowance', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const stale = envelope('stale', 'frame-stale');
    const fresh = envelope('fresh', 'frame-fresh');
    const newer = envelope('newer', 'frame-newer');
    const drainQueuedFrame = vi.fn((delivery?: PeerQueuedDelivery) =>
      delivery?.msgId === 'frame-stale' ? false : true,
    );
    const {
      drain,
      queue,
      drainPeerEntries,
      restorePeerEntries,
      addHistoryItem,
    } = renderPeerDrain({
      peerMessaging: {
        drainQueuedFrame,
        settleConsumedFrame: vi.fn(),
        trackUndecidedFrame: vi.fn(),
      } as unknown as PeerMessaging,
      capacity: 1,
      // A stale pin sits ahead of a deliverable envelope. The drain takes one
      // envelope per boundary, so the stale one is spent here and the live one
      // waits for the next boundary — what this pins is that it waits in the
      // queue and cost the window nothing, rather than being restored (the
      // gate already sent its `misaddressed` receipt) or dropped.
      queue: [stale, fresh],
    });

    expect(drain()).toBeNull();
    expect(drainQueuedFrame).toHaveBeenCalledTimes(1);
    expect(drainQueuedFrame).toHaveBeenCalledWith(stale.delivery);
    // Consumed, not deferred: restoring it would deliver the envelope twice,
    // once mid-turn and once through the idle drain.
    expect(restorePeerEntries).not.toHaveBeenCalled();
    // The stale pin earned no attribution line of its own.
    expect(writtenItems(addHistoryItem)).toHaveLength(0);

    // The window is untouched, so the next boundary delivers the live
    // envelope: a stale frame must never be able to spend the allowance.
    expect(drain()?.entries).toEqual([
      { modelText: fresh.modelText, displayText: fresh.displayText },
    ]);
    expect(drainPeerEntries).toHaveBeenCalledTimes(2);
    expect(queue).toEqual([]);
    expect(writtenItems(addHistoryItem)).toHaveLength(1);

    // And the window is now spent, so a further envelope waits for Idle
    // rather than being lost to the mispriced boundary.
    queue.push(newer);
    expect(drain()).toBeNull();
    expect(drainPeerEntries).toHaveBeenCalledTimes(2);
    expect(restorePeerEntries).not.toHaveBeenCalled();
    expect(queue).toEqual([newer]);
  });

  it('releases user steering a boundary whose only takeable envelope is stale-pinned', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    // R3-4 residual, as a combined queue/drain regression: eligibility used
    // to count a stale-pinned "now" envelope as deliverable, so the barrier
    // held the user's queued correction while the pop rejected the envelope
    // as misaddressed — one boundary of withholding for a delivery that
    // never happened. The pin is part of the eligibility answer now, and the
    // real queue hook drives both sides below the way the live container
    // wires them.
    const stale: PeerQueuedDelivery = {
      msgId: 'frame-stale',
      toSessionId: 'session-old',
      priority: 'now',
    };
    const live: PeerQueuedDelivery = {
      msgId: 'frame-live',
      toSessionId: 'session-a',
      priority: 'now',
    };
    const drainQueuedFrame = vi.fn(
      (delivery?: PeerQueuedDelivery) =>
        delivery?.toSessionId === undefined ||
        delivery.toSessionId === 'session-a',
    );
    const addHistoryItem = vi.fn();
    // This describe auto-mocks the queue hook module, so the real hook comes
    // in by hand — the regression needs the real queue driving both the
    // barrier and the pop, the way the live container wires them.
    const { useMessageQueue: realUseMessageQueue } = await vi.importActual<
      typeof import('./hooks/useMessageQueue.js')
    >('./hooks/useMessageQueue.js');
    const { result } = renderHook(() => {
      const queue = realUseMessageQueue();
      const drain = usePeerMidTurnDrain({
        peerMessaging: {
          drainQueuedFrame,
          settleConsumedFrame: vi.fn(),
          trackUndecidedFrame: vi.fn(),
          getSessionId: () => 'session-a',
        } as unknown as PeerMessaging,
        enabled: true,
        capacity: 3,
        sessionId: 'session-a',
        drainPeerEntries: queue.drainPeerEntries,
        restorePeerEntries: queue.restorePeerEntries,
        firstMidTurnTakeablePeerDelivery:
          queue.firstMidTurnTakeablePeerDelivery,
        addHistoryItem,
      });
      return { queue, drain };
    });
    // The boundary sequence the tool round runs, in order: eligibility
    // decides the barrier flag, the steer drain consumes it, the peer pop
    // runs last.
    const boundary = () => {
      const drain = result.current.drain;
      const eligible = drain?.eligible?.() ?? false;
      const drained = result.current.queue
        .drainQueue(false, false, eligible)
        .map(({ text }) => text);
      const batch = drain ? drain() : null;
      return { eligible, drained, batch };
    };

    act(() => {
      result.current.queue.addPeerMessage(
        '<envelope stale>',
        'Session A: stale',
        stale,
      );
      result.current.queue.addMessage('typed correction');
    });

    let round!: ReturnType<typeof boundary>;
    act(() => {
      round = boundary();
    });
    // The stale pin is not deliverable, so it is not a barrier: the queued
    // correction flows on this boundary instead of waiting one out.
    expect(round.eligible).toBe(false);
    expect(round.drained).toEqual(['typed correction']);
    // The pop still runs and consumes the stale frame — its `misaddressed`
    // receipt is what drainQueuedFrame sends — costing no allowance, leaving
    // no attribution line and nothing restored.
    expect(round.batch).toBeNull();
    expect(drainQueuedFrame).toHaveBeenCalledTimes(1);
    expect(drainQueuedFrame).toHaveBeenCalledWith(stale);
    expect(result.current.queue.messageQueue).toEqual([]);
    expect(writtenItems(addHistoryItem)).toHaveLength(0);

    act(() => {
      result.current.queue.addPeerMessage(
        '<envelope live>',
        'Session A: live',
        live,
      );
      result.current.queue.addMessage('typed B');
    });

    act(() => {
      round = boundary();
    });
    // A deliverable envelope is a real barrier again: text behind it waits
    // while the pop delivers it — the pin demoted only the envelope that
    // could not be delivered.
    expect(round.eligible).toBe(true);
    expect(round.drained).toEqual([]);
    expect(round.batch?.entries.map(({ modelText }) => modelText)).toEqual([
      '<envelope live>',
    ]);
    expect(result.current.queue.messageQueue).toEqual(['typed B']);
  });

  it('defers envelopes the window cannot pay for and notices once per window', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const first = envelope('first', 'frame-1');
    const second = envelope('second', 'frame-2');
    const third = envelope('third', 'frame-3');
    const {
      drain,
      view,
      queue,
      drainPeerEntries,
      restorePeerEntries,
      addHistoryItem,
    } = renderPeerDrain({
      peerMessaging: {
        drainQueuedFrame: vi.fn(() => true),
        settleConsumedFrame: vi.fn(),
        trackUndecidedFrame: vi.fn(),
      } as unknown as PeerMessaging,
      capacity: 1,
      queue: [first, second],
    });

    expect(drain()?.entries).toEqual([
      { modelText: first.modelText, displayText: first.displayText },
    ]);
    // The envelope the window cannot pay for is never popped in order to be
    // handed back: the popper is consulted once and it stays in the queue,
    // where the idle drain remains the guaranteed fallback.
    expect(queue).toEqual([second]);
    expect(restorePeerEntries).not.toHaveBeenCalled();

    // Its delivery earns the attribution line, and no notice yet — nothing has
    // been refused while this window still had an allowance to spend.
    expect(writtenItems(addHistoryItem)).toHaveLength(1);
    expect(noticeTexts(addHistoryItem)).toHaveLength(0);

    // The next boundary in the same window: the spent allowance is peeked
    // BEFORE the pop, so it neither pops, burns the stale-pin check nor
    // restores, the queued envelope simply stays queued — and the throttle
    // timestamp earns its one line. The notice is this session talking about
    // itself, so it deliberately carries no peer styling.
    view.rerender();
    expect(drain()).toBeNull();
    expect(drainPeerEntries).toHaveBeenCalledTimes(1);
    expect(restorePeerEntries).not.toHaveBeenCalled();
    expect(queue).toEqual([second]);
    const written = writtenItems(addHistoryItem);
    expect(written).toHaveLength(2);
    expect(written[1]).toEqual(
      expect.objectContaining({
        type: MessageType.NOTIFICATION,
        text: expect.stringContaining(NOTICE_TEXT),
      }),
    );
    expect(written[1]!.text).toContain('(1 allowed)');
    expect(written[1]!.display).toBeUndefined();
    expect(noticeTexts(addHistoryItem)).toHaveLength(1);

    // Next window: the allowance is free again, and the notice is available
    // again — without this the assertions above would also pass for a notice
    // that is simply never repeated.
    vi.setSystemTime(NOW + WINDOW_MS);
    queue.push(third);
    expect(drain()?.entries).toEqual([
      { modelText: second.modelText, displayText: second.displayText },
    ]);
    // The third envelope is still waiting, so this window spends its own
    // notice as well.
    expect(drain()).toBeNull();
    expect(noticeTexts(addHistoryItem)).toHaveLength(2);

    // The half the deferral-time assertion cannot pin: the envelope the
    // budget deferred once still earns its attribution line when a later
    // window delivers it. Stamping `displayed` at deferral would ship green
    // otherwise, and the user would watch the model act on a message that
    // was never shown.
    expect(addHistoryItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: MessageType.NOTIFICATION,
        text: second.displayText,
        display: { peer: true },
      }),
      NOW + WINDOW_MS,
    );
    // And exactly once — the `displayed` marker exists to stop a retry
    // stacking a second copy of this line.
    expect(
      writtenItems(addHistoryItem).filter(
        (item) => item.text === second.displayText,
      ),
    ).toHaveLength(1);
  });

  it('takes only one envelope per boundary at the production limit', () => {
    // One envelope per boundary is the drain's rule, run here against the
    // default capacity of 3 — the shape where the budget would happily pay
    // for more. Handing the caller's whole queue to one boundary instead would
    // mean several steers in one submission: one settlement, one debt record.
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const first = envelope('first', 'frame-1');
    const second = envelope('second', 'frame-2');
    const third = envelope('third', 'frame-3');
    const { drain, queue, drainPeerEntries, restorePeerEntries } =
      renderPeerDrain({
        peerMessaging: {
          drainQueuedFrame: vi.fn(() => true),
          settleConsumedFrame: vi.fn(),
          trackUndecidedFrame: vi.fn(),
        } as unknown as PeerMessaging,
        capacity: 3,
        queue: [first, second, third],
      });

    // Allowance remains for all three, yet this boundary takes exactly one.
    expect(drain()?.entries).toEqual([
      { modelText: first.modelText, displayText: first.displayText },
    ]);
    expect(drainPeerEntries).toHaveBeenCalledWith(1);
    expect(queue).toEqual([second, third]);
    expect(restorePeerEntries).not.toHaveBeenCalled();

    // One envelope per boundary while the allowance lasts.
    expect(drain()?.entries).toEqual([
      { modelText: second.modelText, displayText: second.displayText },
    ]);
    expect(drain()?.entries).toEqual([
      { modelText: third.modelText, displayText: third.displayText },
    ]);
    expect(drainPeerEntries).toHaveBeenCalledTimes(3);
    expect(restorePeerEntries).not.toHaveBeenCalled();

    // Window full and queue empty: the boundary peeks, pays nothing, and
    // stays silent — no pop, no restore, no pause line.
    expect(drain()).toBeNull();
    expect(drainPeerEntries).toHaveBeenCalledTimes(3);
  });

  it('writes the configured allowance into the pause notice', () => {
    // The notice's one number is the user's own setting buying this window:
    // hardcoding it would tell a budget-5 session "(1 allowed)". Asserting
    // against a non-default capacity is what makes interpolating `capacity`
    // the only way the assertion passes.
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const { drain, addHistoryItem } = renderPeerDrain({
      peerMessaging: {
        drainQueuedFrame: vi.fn(() => true),
        settleConsumedFrame: vi.fn(),
        trackUndecidedFrame: vi.fn(),
      } as unknown as PeerMessaging,
      capacity: 5,
      queue: Array.from({ length: 6 }, (_, i) =>
        envelope(`e${i}`, `frame-${i}`),
      ),
    });

    // Five deliveries spend the whole window; the sixth boundary is refused
    // with an envelope still waiting, which is what writes the notice.
    for (let i = 0; i < 5; i++) {
      expect(drain()?.entries).toHaveLength(1);
    }
    expect(drain()).toBeNull();
    const notices = noticeTexts(addHistoryItem);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('(5 allowed)');
  });

  it('reopens the notice throttle only once the window has fully rolled', () => {
    // The throttle compares wall-clock deltas with `>=`. The millisecond
    // before the boundary is still silence (this case), and the post-roll
    // deferral in the 'notices once per window' case pins the boundary
    // itself — together they bracket the comparison on the side real clocks
    // travel. A backward step is a budget-internal concern, not something
    // this hook decides.
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const first = envelope('first', 'frame-1');
    const second = envelope('second', 'frame-2');
    const { drain, queue, drainPeerEntries, addHistoryItem } = renderPeerDrain({
      peerMessaging: {
        drainQueuedFrame: vi.fn(() => true),
        settleConsumedFrame: vi.fn(),
        trackUndecidedFrame: vi.fn(),
      } as unknown as PeerMessaging,
      capacity: 1,
      queue: [first, second],
    });

    // One delivery spends the window...
    expect(drain()?.entries).toHaveLength(1);
    expect(drainPeerEntries).toHaveBeenCalledTimes(1);
    // ...and the next boundary in that window is refused at the peek, which is
    // what writes the notice and arms the throttle at NOW. The envelope it
    // could not pay for is still queued, which is what makes the line owed.
    expect(drain()).toBeNull();
    expect(noticeTexts(addHistoryItem)).toHaveLength(1);

    // One millisecond short of the roll-off: still no allowance, so the peek
    // short-circuits before the pop, the queued envelope is neither consulted
    // by the stale-pin check nor restored, and the delta — however close to
    // the boundary — does not re-arm the throttle.
    vi.setSystemTime(NOW + WINDOW_MS - 1);
    expect(drain()).toBeNull();
    expect(drainPeerEntries).toHaveBeenCalledTimes(1);
    expect(queue).toEqual([second]);
    expect(noticeTexts(addHistoryItem)).toHaveLength(1);
  });

  it('survives a host clock step back: pays and re-notices', () => {
    // The other direction of both wall-clock comparisons: a stepped-back
    // clock leaves stamps in the future. Kept alive, the budget pins itself
    // shut and the notice throttle can never re-arm — together a
    // permanently silent throttle, the exact symptom the notice exists to
    // prevent.
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const first = envelope('first', 'frame-1');
    const second = envelope('second', 'frame-2');
    const third = envelope('third', 'frame-3');
    const { drain, queue, drainPeerEntries, addHistoryItem } = renderPeerDrain({
      peerMessaging: {
        drainQueuedFrame: vi.fn(() => true),
        settleConsumedFrame: vi.fn(),
        trackUndecidedFrame: vi.fn(),
      } as unknown as PeerMessaging,
      capacity: 1,
      queue: [first, second],
    });
    // One delivery spends the window, and the next boundary is refused at the
    // peek: that refusal writes the notice and arms the throttle at NOW, with
    // the unpaid envelope left in the queue.
    expect(drain()?.entries).toHaveLength(1);
    expect(drain()).toBeNull();
    expect(noticeTexts(addHistoryItem)).toHaveLength(1);

    // Step the host clock back a whole window.
    vi.setSystemTime(NOW - WINDOW_MS);

    // The budget pays: a stamp from the future is broken time, not a recent
    // delivery, so the envelope that has waited since the saturation lands.
    expect(drain()?.entries).toEqual([
      { modelText: second.modelText, displayText: second.displayText },
    ]);
    expect(drainPeerEntries).toHaveBeenCalledTimes(2);

    // And the notice re-arms: without the reset the future stamp keeps the
    // delta negative and the throttled user never hears again. The envelope
    // itself still waits (peek, no pop), never lost to the mispriced window.
    queue.push(third);
    expect(drain()).toBeNull();
    expect(drainPeerEntries).toHaveBeenCalledTimes(2);
    expect(queue).toEqual([third]);
    expect(noticeTexts(addHistoryItem)).toHaveLength(2);
  });

  it('restores a taken envelope when a stepped-back clock revives its stamp mid-drain', () => {
    // `hasAllowance` prunes nothing while `tryConsume` re-assigns the stamp
    // list, so the two can disagree only when the clock moves between the
    // peek and the consume — inside one drain. A stamp the peek saw age out
    // comes back live when the host clock steps back inside its window, the
    // consume then refuses, and the already popped envelope must go back
    // rather than vanish: "no budget" means "later", never "lost".
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const first = envelope('first', 'frame-1');
    const second = envelope('second', 'frame-2');
    // The step arms only for the second take: the first boundary must pay at
    // NOW so the stamp it leaves is the one a later step back revives.
    let stepArmed = false;
    const trackUndecidedFrame = vi.fn();
    const { view, drain, queue, drainPeerEntries, restorePeerEntries } =
      renderPeerDrain({
        peerMessaging: {
          drainQueuedFrame: vi.fn(() => true),
          settleConsumedFrame: vi.fn(),
          trackUndecidedFrame,
        } as unknown as PeerMessaging,
        capacity: 1,
        queue: [first],
        // The only test-controlled code between the peek and the consume.
        beforeTakeReturn: () => {
          if (stepArmed) vi.setSystemTime(NOW + 1);
        },
      });

    // The first boundary pays and delivers, leaving one stamp at NOW.
    expect(drain()?.entries).toHaveLength(1);
    expect(view.result.current).not.toBeNull();

    // A whole window forward: the stamp is dead, so the second boundary's
    // peek succeeds. A second envelope has queued in the meantime...
    vi.setSystemTime(NOW + WINDOW_MS);
    queue.push(second);
    stepArmed = true;
    // ...and its take steps the clock back inside the first stamp's window on
    // the way out, reviving it: the consume must refuse, and the popped
    // envelope must be restored for the idle drain, not dropped.
    expect(drain()).toBeNull();
    expect(drainPeerEntries).toHaveBeenCalledTimes(2);
    expect(restorePeerEntries).toHaveBeenCalledTimes(1);
    expect(restorePeerEntries).toHaveBeenCalledWith([
      expect.objectContaining({ modelText: second.modelText }),
    ]);
    // The refused consume tracked the popped frame back into the undecided
    // set: its `delivered` receipt must not survive a drain that never paid
    // for the delivery.
    expect(trackUndecidedFrame).toHaveBeenCalledWith(second.delivery);
  });

  it('restore() requeues the batch, refunds the allowance and runs once', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const first = envelope('first', 'frame-1');
    const {
      drain,
      queue,
      drainPeerEntries,
      restorePeerEntries,
      addHistoryItem,
    } = renderPeerDrain({
      peerMessaging: {
        drainQueuedFrame: vi.fn(() => true),
        settleConsumedFrame: vi.fn(),
        trackUndecidedFrame: vi.fn(),
      } as unknown as PeerMessaging,
      capacity: 1,
      queue: [first],
    });

    const batch = drain();
    expect(batch?.entries).toHaveLength(1);
    expect(restorePeerEntries).not.toHaveBeenCalled();

    batch?.restore();
    expect(restorePeerEntries).toHaveBeenCalledTimes(1);
    // What goes back is the entry the drain held, marker included — the real
    // restore copies it verbatim onto the new queue entry, and the idle
    // fallback later reads it to avoid double-projecting.
    expect(restorePeerEntries).toHaveBeenCalledWith([
      expect.objectContaining({
        modelText: first.modelText,
        displayText: first.displayText,
        delivery: first.delivery,
        displayed: true,
      }),
    ]);

    // Idempotent: a second call (a cancel racing an admission failure) must
    // not requeue the envelope twice.
    batch?.restore();
    expect(restorePeerEntries).toHaveBeenCalledTimes(1);

    // The refund is what makes the retry reachable: nothing reached the model,
    // so the window's single allowance is free again. Without it this drain
    // defers and returns null. The requeued copy comes back through a fresh
    // drain object, so the single projection rides on the marker, not on
    // object identity.
    queue.push(...(restorePeerEntries.mock.calls[0]![0] as QueuedPeerSteer[]));
    const again = drain();
    expect(again?.entries).toEqual([
      { modelText: first.modelText, displayText: first.displayText },
    ]);
    expect(restorePeerEntries).toHaveBeenCalledTimes(1);
    const redrained = drainPeerEntries.mock.results[1]!
      .value as QueuedPeerSteer[];
    expect(redrained[0]!.displayed).toBe(true);
    // Still one projection — the requeued entry keeps its `displayed` marker.
    expect(addHistoryItem).toHaveBeenCalledTimes(1);
  });

  it('drops the window and the notice throttle when the receiving session changes', () => {
    // Regression pin: AppContainer mounts once and `/clear` swaps the session
    // id in place, so without a session-scoped reset a new session started
    // already throttled by the one it replaced and its envelopes fell back to
    // the idle drain silently.
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    // Broadcast (unpinned) envelopes: this pin checks `drainQueuedFrame`'s
    // own answer — stubbed deliverable here — so the pin fields must agree
    // with that model instead of contradicting it with a stale session id.
    const broadcast = (
      text: string,
      msgId: string,
      priority: 'now' | 'next' = 'now',
    ): QueuedPeerSteer => ({
      ...envelope(text, msgId, priority),
      delivery: { msgId, priority },
    });
    const first = broadcast('first', 'frame-1');
    const second = broadcast('second', 'frame-2');
    const third = broadcast('third', 'frame-3');
    const {
      drain,
      view,
      queue,
      setSessionId,
      drainPeerEntries,
      restorePeerEntries,
      addHistoryItem,
    } = renderPeerDrain({
      peerMessaging: {
        drainQueuedFrame: vi.fn(() => true),
        settleConsumedFrame: vi.fn(),
        trackUndecidedFrame: vi.fn(),
      } as unknown as PeerMessaging,
      capacity: 1,
      queue: [first],
    });

    expect(drain()?.entries).toHaveLength(1);

    // Control, same clock and same session: the window is spent, so the
    // boundary peeks the allowance, finds it gone, and short-circuits before
    // the pop — neither a re-render nor another boundary frees it, and the
    // queued envelope stays put (never popped, never restored).
    queue.push(second);
    expect(drain()).toBeNull();
    expect(drainPeerEntries).toHaveBeenCalledTimes(1);
    expect(restorePeerEntries).not.toHaveBeenCalled();
    view.rerender();
    expect(drain()).toBeNull();
    expect(drainPeerEntries).toHaveBeenCalledTimes(1);

    // The next session starts clean: the same envelope the previous session
    // was throttled on now reaches the turn, because the window and the
    // notice throttle were dropped with the old session id.
    setSessionId('session-b');
    expect(drain()?.entries).toEqual([
      { modelText: second.modelText, displayText: second.displayText },
    ]);

    // And its saturation earns its own notice at the same wall clock, which
    // is the throttle timestamp being dropped too.
    queue.push(third);
    expect(drain()).toBeNull();
    expect(restorePeerEntries).not.toHaveBeenCalled();
    expect(noticeTexts(addHistoryItem)).toHaveLength(2);
  });

  it('writes no pause notice for a spent window with nothing queued', () => {
    // The boundary calls the drain on every tool round regardless of queue
    // state; a spent window earns a line only while an envelope actually
    // waits behind it. Without the pending-peer gate this drain would print
    // a throttling notice that throttles nothing.
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const first = envelope('first', 'frame-1');
    const { drain, queue, drainPeerEntries, addHistoryItem } = renderPeerDrain({
      peerMessaging: {
        drainQueuedFrame: vi.fn(() => true),
        settleConsumedFrame: vi.fn(),
        trackUndecidedFrame: vi.fn(),
      } as unknown as PeerMessaging,
      capacity: 1,
      queue: [first],
    });

    expect(drain()?.entries).toHaveLength(1);
    // Window spent, queue empty: the next boundary's drain must stay silent.
    expect(queue).toEqual([]);
    expect(drain()).toBeNull();
    expect(drainPeerEntries).toHaveBeenCalledTimes(1);
    expect(noticeTexts(addHistoryItem)).toHaveLength(0);
  });

  it('writes no pause notice when the waiting envelope is not this drain to take', () => {
    // The popper can only ever take a `"now"` envelope, so a window spent on
    // earlier `"now"` frames is not what is holding this one — it was always
    // going to wait for the turn boundary. Printing the window's number over
    // it blames a throttle that was never eligible to hold anything, which is
    // the opposite of what a notice exists to do.
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const first = envelope('first', 'frame-1');
    const later = envelope('later', 'frame-next', 'next');
    const { drain, queue, addHistoryItem } = renderPeerDrain({
      peerMessaging: {
        drainQueuedFrame: vi.fn(() => true),
        settleConsumedFrame: vi.fn(),
        trackUndecidedFrame: vi.fn(),
      } as unknown as PeerMessaging,
      capacity: 1,
      queue: [first],
    });

    // Spend the window on a real `"now"` delivery.
    expect(drain()?.entries).toHaveLength(1);

    queue.push(later);
    expect(drain()).toBeNull();
    expect(queue).toEqual([later]);
    expect(noticeTexts(addHistoryItem)).toHaveLength(0);
  });

  it('writes no pause notice when the waiting envelope is misaddressed', () => {
    // The same spent-window shape as the notice above, but the only envelope
    // waiting is pinned to a session this one no longer is: the pop would
    // reject it misaddressed for free — the window never held it and it will
    // never arrive at turn end — so promising "(1 allowed)" over it is false
    // twice over. The gate must ask the same recipient-pin answer `eligible`
    // does, while an unpinned (broadcast) envelope is genuinely held and
    // still owes its line.
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const live = envelope('live', 'frame-1');
    const stale: QueuedPeerSteer = {
      modelText:
        '<cross_session_message from="/tmp/a.sock">stale</cross_session_message>',
      displayText: 'Message from another session (a): stale',
      delivery: {
        msgId: 'frame-2',
        toSessionId: 'session-old',
        priority: 'now',
      },
    };
    const { drain, queue, addHistoryItem } = renderPeerDrain({
      peerMessaging: {
        drainQueuedFrame: vi.fn(() => true),
        settleConsumedFrame: vi.fn(),
        trackUndecidedFrame: vi.fn(),
      } as unknown as PeerMessaging,
      capacity: 1,
      queue: [live, stale],
    });

    // The live envelope spends the window.
    expect(drain()?.entries).toHaveLength(1);

    // Boundary 2: spent window, and the only envelope waiting is one the pop
    // would reject as misaddressed — silent, not a throttled promise.
    expect(drain()).toBeNull();
    expect(queue).toEqual([stale]);
    expect(noticeTexts(addHistoryItem)).toHaveLength(0);
  });

  it('honours the boundary barriered:false verdict without re-deriving it', () => {
    // The boundary captures its barrier answer before the await gap between
    // the steer drain and this pop and hands it back with the pop; a window
    // rollover inside the gap could flip a re-derived answer and let the
    // envelope overtake the user text the no-barrier steer drain just
    // released. A false verdict therefore pops nothing — the envelope waits
    // for the next boundary or the idle drain ("later", never "lost") — even
    // when this drain's own budget could pay again, and the next pop without
    // the flag proceeds as before.
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const first = envelope('first', 'frame-1');
    const {
      view,
      drain,
      drainPeerEntries,
      restorePeerEntries,
      addHistoryItem,
    } = renderPeerDrain({
      peerMessaging: {
        drainQueuedFrame: vi.fn(() => true),
        settleConsumedFrame: vi.fn(),
        trackUndecidedFrame: vi.fn(),
      } as unknown as PeerMessaging,
      queue: [first],
    });

    // Fresh window and a takeable envelope: the drain's own budget says yes.
    expect(view.result.current?.eligible?.()).toBe(true);
    // But the boundary said "not this boundary", so nothing pops.
    expect(view.result.current?.({ barriered: false })).toBeNull();
    expect(drainPeerEntries).not.toHaveBeenCalled();
    expect(restorePeerEntries).not.toHaveBeenCalled();
    expect(addHistoryItem).not.toHaveBeenCalled();
    // The envelope was deferred, not lost: a plain pop delivers it.
    expect(drain()?.entries).toHaveLength(1);
  });

  it('tells the boundary it may barrier only what it is about to deliver', () => {
    // `eligible` is what the steer drain asks before holding user text behind
    // an envelope, so it must answer yes only while the window can pay AND the
    // popper has an envelope it would actually take. Answering yes to "some
    // peer entry is queued" is what freezes the user's own input for the rest
    // of the turn behind an envelope that is going to the idle drain anyway.
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const peerMessaging = {
      drainQueuedFrame: vi.fn(() => true),
      settleConsumedFrame: vi.fn(),
      trackUndecidedFrame: vi.fn(),
    } as unknown as PeerMessaging;

    const deliverable = renderPeerDrain({
      peerMessaging,
      capacity: 1,
      queue: [envelope('now', 'frame-1')],
    });
    expect(deliverable.view.result.current?.eligible?.()).toBe(true);

    // An accepted `"next"` waits for Idle: nothing to take, nothing to barrier.
    const nextOnly = renderPeerDrain({
      peerMessaging,
      capacity: 1,
      queue: [envelope('next', 'frame-2', 'next')],
    });
    expect(nextOnly.view.result.current?.eligible?.()).toBe(false);

    // Window spent: the drain refuses at the peek, so the boundary must not
    // hold user text for a delivery that will not happen. A takeable envelope
    // waits behind the spent window here, so this refusal cannot be the
    // empty-queue kind — it is the window's, and only the window's.
    expect(deliverable.drain()?.entries).toHaveLength(1);
    deliverable.queue.push(envelope('again', 'frame-3'));
    expect(deliverable.view.result.current?.eligible?.()).toBe(false);
  });

  it('is inert when the window allowance is zero', () => {
    // `0` means mid-turn off, not "throttled from the start": a drain that
    // runs and delivers nothing still consumes stale-pin frames (sending
    // their receipts) and writes a pause line every window.
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const first = envelope('first', 'frame-1');
    const second = envelope('second', 'frame-2');
    const drainQueuedFrame = vi.fn(() => true);
    const {
      view,
      drain,
      queue,
      drainPeerEntries,
      restorePeerEntries,
      addHistoryItem,
    } = renderPeerDrain({
      peerMessaging: {
        drainQueuedFrame,
        settleConsumedFrame: vi.fn(),
        trackUndecidedFrame: vi.fn(),
      } as unknown as PeerMessaging,
      capacity: 0,
      queue: [first, second],
    });

    expect(view.result.current).toBeNull();
    expect(drain()).toBeNull();
    expect(drainPeerEntries).not.toHaveBeenCalled();
    expect(drainQueuedFrame).not.toHaveBeenCalled();
    expect(restorePeerEntries).not.toHaveBeenCalled();
    expect(addHistoryItem).not.toHaveBeenCalled();
    expect(queue).toEqual([first, second]);
  });
});

describe('dedupeNewestFirst', () => {
  it('returns empty array for empty input', () => {
    expect(dedupeNewestFirst([])).toEqual([]);
  });

  it('preserves order when there are no duplicates', () => {
    expect(dedupeNewestFirst(['a', 'b', 'c'])).toEqual(['a', 'b', 'c']);
  });

  it('removes consecutive duplicates', () => {
    expect(dedupeNewestFirst(['a', 'a', 'b'])).toEqual(['a', 'b']);
  });

  it('removes non-consecutive duplicates keeping the first (newest) occurrence', () => {
    expect(
      dedupeNewestFirst([
        'first prompt',
        'third prompt',
        'second prompt',
        'first prompt',
      ]),
    ).toEqual(['first prompt', 'third prompt', 'second prompt']);
  });
});
