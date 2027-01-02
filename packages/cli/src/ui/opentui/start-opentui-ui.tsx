/* eslint-disable react/no-unknown-property */
/** @jsxImportSource @opentui/react */
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * OpenTUI entry wiring (Batch 6) — the opentui-side peer of
 * `startInteractiveUI.tsx`. llm.tsx calls this only after
 * `selectTuiRenderer()` picked opentui; returning `false` here (the renderer
 * failed to initialize) falls back to ink, which stays the default renderer.
 *
 * Owns everything the shell names as entry seams: the native renderer
 * lifecycle, the runtime sidecar, the live model turn, tool/shell/action
 * confirmation delivery, the two-press exit guard, the update-notification
 * wiring, startup-warning and resume replay, and the exit-echo cleanup chain
 * (render-error echo + resume hint, ink parity).
 */

import { stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { modsWanted } from '../../services/display-translation-mod.js';
import {
  createElement,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
// Must evaluate before '@opentui/core': the asset-root side effect has to be
// in place before @opentui/core's module evaluation resolves the native
// library path.
import './opentui-assets-init.js';
import {
  createCliRenderer,
  type CliRenderer,
  type KeyEvent,
} from '@opentui/core';
import {
  createRoot,
  useKeyboard,
  useTerminalDimensions,
  useRenderer,
} from '@opentui/react';
import './stable-markdown.js';
import { getInteractiveModSession } from '../../services/interactive-mod-session.js';
import { modBandInput } from '../utils/mod-band-tree.js';
import type { PartListUnion } from '@google/genai';
import type { Config } from '@qwen-code/qwen-code-core';
import { SessionEndReason } from '@qwen-code/qwen-code-core/hooks/types.js';
import { registerSession } from '@qwen-code/qwen-code-core/services/session-registry.js';
import { ToolConfirmationOutcome } from '@qwen-code/qwen-code-core/tools/tools.js';
import {
  createDebugLogger,
  isDebugLogFileEnabled,
} from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { prepareFileWatchersForProcessExit } from '@qwen-code/qwen-code-core/utils/file-watcher-cleanup.js';
import { initParser as initShellAstParser } from '@qwen-code/qwen-code-core/utils/shellAstParser.js';
import type { LoadedSettings } from '../../config/settings.js';
import {
  VimModeProvider,
  useVimModeActions,
  useVimModeState,
} from '../contexts/VimModeContext.js';
import { isValidSessionId } from '../../config/config.js';
import type { InitializationResult } from '../../core/initializer.js';
import type { ExtensionRefreshState } from '../../config/extension-refresh-state.js';
import { registerCleanup } from '../../utils/cleanup.js';
import { writeStderrLine, writeStdoutLine } from '../../utils/stdioHelpers.js';
import { profileCheckpoint } from '../../utils/startupProfiler.js';
import { startPostRenderPrefetches } from '../../startup/startup-prefetch.js';
import {
  computeWindowTitle,
  writeTerminalTitle,
} from '../utils/windowTitle.js';
import { getCliVersion } from '../../utils/version.js';
import { sanitizeTerminalText } from '../utils/textUtils.js';
import { t } from '../../i18n/index.js';
import {
  SessionStatsProvider,
  useSessionStats,
} from '../contexts/SessionContext.js';
import {
  MessageType,
  type HistoryItem,
  type HistoryItemWithoutId,
} from '../types.js';
import { useUpdateNoticeFlush } from './use-update-notice-flush.js';
import { applyOpenTuiTheme } from './theme.js';
import {
  ScreenReaderOutputWriter,
  resolveScreenReaderPolicy,
  screenReaderRendererOptions,
} from './a11y-screen-reader.js';
import { ScreenReaderPresentation } from './screen-reader-presentation.js';
import { getActiveOpenTuiTheme } from './theme-parity.js';
import { useLogger } from '../hooks/useLogger.js';
import { useVim, type VimBuffer } from '../hooks/vim.js';
import { createVimBuffer } from './vim-buffer.js';
import { useAwaySummary } from '../hooks/useAwaySummary.js';
import type { UpdateObject } from '../utils/updateCheck.js';
import { OpenTuiApp } from './opentui-app-shell.js';
import { useAgentApprovals } from './agent-approvals.js';
import { useFollowupSuggestionGeneration } from './followup-generation.js';
import { useTerminalFocus } from './focus-tracking.js';
import type { OpenTuiDialogRequest } from './commands-registry.js';
import { OpenTuiRuntime } from './opentui-runtime.js';
import { OpenTuiTranscriptView } from './transcript-view.js';
import {
  foldBatch,
  useOpenTuiLiveTurn,
  type OpenTuiSubmitOptions,
  type ForegroundShellOwner,
} from './live-turn.js';
import type { LiveHistoryItem } from './live-session-model.js';
import type { OpenTuiStreamEvent } from './event-adapter.js';
import {
  ensureConfigInitialized,
  type WaitingCallInfo,
} from './live-session.js';
import { consumeLastRenderError } from './opentui-error-boundary.js';
import { createExitGuard, exitGuardHint } from './exit-guard.js';
import { exitSession } from './exit-lifecycle.js';
import { OpenTuiSlashGateway } from './slash-gateway.js';
import { Command, matchesCommand } from './key-map.js';
import {
  returnToComposer,
  type OpenTuiComposerSlot,
} from './input-submission.js';
import { buildUiHistoryItems } from './session-switch.js';
import { projectHistoryToStreamEvents } from './item-projection.js';
import {
  armCapturedInputInjection,
  drainCapturedInputAsText,
} from './early-input.js';

const debugLogger = createDebugLogger('OPEN_TUI_START');

export interface StartOpenTuiUIOptions {
  postRenderConnectIde?: boolean;
  postRenderInitializeTelemetry?: boolean;
  extensionRefreshState?: ExtensionRefreshState;
}

interface OpenTuiEntryAppProps {
  config: Config;
  settings: LoadedSettings;
  runtime: OpenTuiRuntime;
  startupWarnings: readonly string[];
  startupHistory: HistoryItem[];
  extensionRefreshState?: ExtensionRefreshState;
  /** Decoded early-captured keystrokes; injected into the composer once. */
  capturedText: string;
  /** Boot-computed auth auto-open request (U-6); null when none. */
  initialDialog: OpenTuiDialogRequest | null;
  screenReaderPresentation?: ScreenReaderPresentation;
}

function OpenTuiEntryApp({
  config,
  settings,
  runtime,
  startupWarnings,
  startupHistory,
  extensionRefreshState,
  capturedText,
  initialDialog,
  screenReaderPresentation,
}: OpenTuiEntryAppProps) {
  const { width, height } = useTerminalDimensions();
  const { toggleVimEnabled } = useVimModeActions();
  const { vimEnabled, vimMode } = useVimModeState();
  const renderer = useRenderer();
  useEffect(() => {
    getInteractiveModSession(config)?.setPresentation({
      isFullscreen: renderer.screenMode === 'alternate-screen',
      columns: width,
    });
  }, [config, renderer, width]);
  const { stats, startNewSession } = useSessionStats();
  const logger = useLogger(config.storage, config.getSessionId());
  // A prompt handed back while a dialog has the composer unmounted waits in
  // the slot's `returned`.
  const composerHandle: OpenTuiComposerSlot =
    useRef<OpenTuiComposerSlot['current']>(null);
  const live = useOpenTuiLiveTurn({
    config,
    logger,
    dualOutput: runtime.dualOutputBridge,
    onPromptReturned: (submission) =>
      returnToComposer(composerHandle, submission),
  });
  const {
    applyEvent,
    submit,
    interrupt,
    resetTranscript: resetLiveTranscript,
    settleWaitingCall: settleLiveCall,
  } = live;
  const liveItemsRef = useRef(live.items);
  liveItemsRef.current = live.items;
  const appendTranscript = useCallback(
    (event: OpenTuiStreamEvent) => {
      const items = applyEvent(event);
      if (items) liveItemsRef.current = items;
      return items;
    },
    [applyEvent],
  );
  // The transcript changes sessions after the core adopts the new session.
  const [transcriptSessionId, setTranscriptSessionId] = useState(() =>
    config.getSessionId(),
  );
  const resetTranscript = useCallback(
    (events: OpenTuiStreamEvent[]) => {
      resetLiveTranscript(events);
      setTranscriptSessionId(config.getSessionId());
    },
    [config, resetLiveTranscript],
  );
  const [foregroundShellFocused, setForegroundShellFocused] = useState(false);
  const { agentCalls, settleAgentCall } = useAgentApprovals({
    config,
    sessionId: transcriptSessionId,
    composer: composerHandle,
    foregroundShellFocused,
    notify: useCallback(
      (text) => void applyEvent({ type: 'info', text }),
      [applyEvent],
    ),
  });
  const agentToolCall = agentCalls[0];
  const liveToolCall = live.waitingCalls[0];
  const visibleAgentToolCallRef = useRef<WaitingCallInfo | null>(null);
  const onAgentToolCallVisible = useCallback((call: WaitingCallInfo | null) => {
    visibleAgentToolCallRef.current = call;
  }, []);
  const settleWaitingCall = useCallback(
    (callId: string) => {
      settleLiveCall(callId);
      settleAgentCall(callId);
    },
    [settleLiveCall, settleAgentCall],
  );
  // The Mods' band above the prompt. OpenTUI has no session survey.
  useEffect(() => {
    getInteractiveModSession(config)?.setRenderInput(
      modBandInput({
        columns: width,
        rows: height,
        isFullscreen: renderer.screenMode === 'alternate-screen',
        hasSurvey: false,
        isWorking: live.streaming,
      }),
    );
  }, [config, renderer, width, height, live.streaming]);

  const userMessagesRef = useRef<readonly string[]>([]);
  const userMessages = useMemo(() => {
    const next = live.items.flatMap((item) =>
      item.kind === 'user' &&
      item.sentToModel !== false &&
      (item.recallText ?? item.text).trim()
        ? [item.recallText ?? item.text]
        : [],
    );
    if (
      next.length !== userMessagesRef.current.length ||
      next.some((text, index) => text !== userMessagesRef.current[index])
    ) {
      userMessagesRef.current = next;
    }
    return userMessagesRef.current;
  }, [live.items]);

  // U-7: generate follow-up suggestions on the streaming→idle edge — the
  // entry owns that edge, the shell stays stream-state-free.
  const { promptSuggestion, abortPromptSuggestion, dismissPromptSuggestion } =
    useFollowupSuggestionGeneration({
      config,
      settings,
      streaming: live.streaming,
      items: live.items,
      waitingCalls: live.waitingCalls,
    });

  // --- away recap (ink AppContainer's useAwaySummary parity) ----------------
  // The entry owns the live transcript and the streaming→idle edge, so the
  // hook mounts here rather than in the shell. The gate reads only
  // {type, sentToModel}, which the live rows carry under `kind`.
  const isFocused = useTerminalFocus();
  const recapActivity = useMemo(
    () =>
      live.items.flatMap((item) =>
        item.kind === 'user'
          ? [{ type: 'user', sentToModel: item.sentToModel }]
          : item.kind === 'away-recap'
            ? [{ type: 'away_recap' }]
            : [],
      ),
    [live.items],
  );
  const addRecapItem = useCallback(
    (item: HistoryItemWithoutId) => {
      if (item.type === 'away_recap') {
        applyEvent({ type: 'away-recap', text: item.text });
      }
      return 0;
    },
    [applyEvent],
  );
  useAwaySummary({
    enabled: settings.merged.general?.showSessionRecap ?? false,
    config,
    isFocused,
    isIdle: !live.streaming,
    addItem: addRecapItem,
    history: recapActivity,
    awayThresholdMinutes:
      settings.merged.general?.sessionRecapAwayThresholdMinutes,
  });

  const statsRef = useRef(stats);
  useEffect(() => {
    statsRef.current = stats;
  }, [stats]);
  const getSessionStats = useCallback(() => statsRef.current, []);

  // --- early-input injection (ink initialCapturedInput parity) -------------
  const vimComposerBuffer = useRef<VimBuffer | null>(null);
  const vimBuffer = useMemo(
    () => createVimBuffer(() => vimComposerBuffer.current!),
    [],
  );
  const { handleInput: handleVimInput } = useVim(
    vimBuffer,
    (text) => {
      void composerHandle.current?.submitDraft?.(text);
    },
    () => composerHandle.current?.invalidateImportedInput?.(),
  );
  useEffect(
    () => armCapturedInputInjection(() => composerHandle.current, capturedText),
    [capturedText],
  );

  // --- startup warnings + resume replay --------------------------------------
  useEffect(() => {
    let active = true;
    const emitted = new Set(startupWarnings);
    if (startupHistory.length) {
      resetTranscript(projectHistoryToStreamEvents(startupHistory, { config }));
    }
    for (const warning of startupWarnings) {
      applyEvent({
        type: 'warning',
        text: warning,
        presentation: 'startup-warning',
      });
    }
    void ensureConfigInitialized(config).then(
      () => {
        if (!active) return;
        const warnings =
          typeof config.getWarnings === 'function' ? config.getWarnings() : [];
        for (const warning of warnings) {
          if (emitted.has(warning)) continue;
          emitted.add(warning);
          applyEvent({
            type: 'warning',
            text: warning,
            presentation: 'startup-warning',
          });
        }
      },
      () => undefined,
    );
    const unsubscribe = getInteractiveModSession(config)?.subscribe((text) => {
      applyEvent({ type: 'info', text });
    });
    return () => {
      active = false;
      unsubscribe?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // --- update-notification wiring (ink AppContainer parity) -----------------
  const [updateNotice, setUpdateNotice] = useState<string | null>(null);
  const isIdleRef = useRef(true);
  useEffect(() => {
    isIdleRef.current = !live.streaming;
  }, [live.streaming]);
  const addUpdateItem = useCallback(
    (item: HistoryItemWithoutId) => {
      if (item.type === MessageType.INFO) {
        applyEvent({ type: 'info', text: item.text });
      } else if (item.type === MessageType.WARNING) {
        applyEvent({ type: 'warning', text: item.text });
      } else if (item.type === MessageType.ERROR) {
        applyEvent({ type: 'error', text: item.text });
      }
    },
    [applyEvent],
  );
  const setUpdateInfo = useCallback((info: UpdateObject | null) => {
    setUpdateNotice(info?.message ?? null);
  }, []);
  useUpdateNoticeFlush(addUpdateItem, setUpdateInfo, isIdleRef, live.streaming);

  // --- two-press exit guard (ink useDoublePress parity) ---------------------
  const slashGateway = useMemo(() => new OpenTuiSlashGateway(), []);
  const [exitHint, setExitHint] = useState<string | null>(null);
  const exitGuard = useMemo(
    () => createExitGuard({ onWindowExpired: () => setExitHint(null) }),
    [],
  );
  useEffect(() => () => exitGuard.dispose(), [exitGuard]);
  const streamingRef = useRef(live.streaming);
  useEffect(() => {
    streamingRef.current = live.streaming;
  }, [live.streaming]);
  const liveToolCallRef = useRef(liveToolCall);
  useLayoutEffect(() => {
    liveToolCallRef.current = liveToolCall;
  }, [liveToolCall]);
  // ink AppContainer's ctrl+O / alt+T toggle: one app-wide flag that forces
  // every committed thought open. It lives here rather than in the transcript
  // so the keystroke still lands while a dialog or a confirmation owns the
  // screen, the way ink's app-level handler does.
  const [thoughtsExpanded, setThoughtsExpanded] = useState(false);
  useKeyboard((key: KeyEvent) => {
    if (!matchesCommand(Command.TOGGLE_THINKING_EXPANDED, key)) return;
    key.preventDefault();
    setThoughtsExpanded((prev) => !prev);
  });
  useKeyboard((key: KeyEvent) => {
    if (
      key.eventType === 'release' ||
      (!matchesCommand(Command.QUIT, key) && !matchesCommand(Command.EXIT, key))
    )
      return;
    if (slashGateway.isCommitInProgress()) return;
    if (key.name === 'd' && composerHandle.current?.getText()) return;
    const guardKey = key.name === 'd' ? 'ctrl-d' : 'ctrl-c';
    const parked = visibleAgentToolCallRef.current ?? liveToolCallRef.current;
    // Ink pre-arms C before cleanup; D only arms at an idle/confirmation boundary.
    if (key.name === 'c' || parked || !streamingRef.current) {
      if (exitGuard.press(guardKey) === 'exit') {
        if (slashGateway.isBusy()) slashGateway.cancel();
        void exitSession(config, 0);
        return;
      }
      setExitHint(exitGuardHint(guardKey));
    }
    if (parked) {
      if (key.name === 'c') {
        void parked.confirmationDetails
          .onConfirm(ToolConfirmationOutcome.Cancel)
          .catch(() => {});
        settleWaitingCall(parked.callId);
      }
      return;
    }
    if (streamingRef.current) {
      if (composerHandle.current?.cancelTurn)
        composerHandle.current.cancelTurn();
      else interrupt();
    }
  });

  // --- seams handed to the shell ---------------------------------------------
  const modsEnabled = modsWanted(settings);
  const modRows = useMemo(
    () =>
      modsEnabled ? { config, sessionId: transcriptSessionId } : undefined,
    [config, modsEnabled, transcriptSessionId],
  );
  // The quit summary shares this seam: the screen-reader reseed matches
  // spoken rows by rendered text, so divergent display options would
  // re-announce the whole window before exit.
  const renderTranscript = useCallback(
    (
      items: readonly LiveHistoryItem[],
      shell?: { owner: ForegroundShellOwner | null; focused: boolean },
      awaitingCallId?: string,
      onRunCommand?: (command: string) => void,
    ) => (
      <box id="screen-reader-history" flexDirection="column">
        {/* The transcript box carries two columns of margin on each side, so
            its content budget is 4 short of the terminal width. */}
        <OpenTuiTranscriptView
          screenReader={Boolean(screenReaderPresentation)}
          items={items}
          modRows={modRows}
          availableWidth={Math.max(0, width - 4)}
          availableTerminalHeight={height}
          thoughtsExpanded={thoughtsExpanded}
          showToolCallArgs={settings.merged.ui?.showToolCallArgs === true}
          showTimestamps={settings.merged.output?.showTimestamps === true}
          showToolCallDetails={
            settings.merged.ui?.showToolCallDetails !== false
          }
          mouseTracking={settings.merged.ui?.mouseTracking !== false}
          awaitingCallId={awaitingCallId}
          activeShellCallId={shell?.owner?.callId}
          focusedShellCallId={shell?.focused ? shell.owner?.callId : undefined}
          workingDirectory={config.getTargetDir()}
          onRunCommand={onRunCommand}
          bannerContextFiles={
            !config.getScreenReader() && !settings.merged.ui?.hideBanner
              ? (config.getContextFilePaths?.() ?? [])
              : undefined
          }
        />
      </box>
    ),
    [
      config,
      width,
      height,
      thoughtsExpanded,
      settings,
      modRows,
      screenReaderPresentation,
    ],
  );
  const renderMain = useCallback(
    (
      shell?: { owner: ForegroundShellOwner | null; focused: boolean },
      awaitingCallId = liveToolCall?.callId,
      onRunCommand?: (command: string) => void,
    ) => renderTranscript(live.items, shell, awaitingCallId, onRunCommand),
    [renderTranscript, live.items, liveToolCall],
  );

  const handleRenderError = useCallback(
    (error: Error) => {
      debugLogger.error(
        `[FATAL_RENDER_ERROR] ${error.message}\n${error.stack ?? ''}`,
      );
      // ink parity: the fallback unmounted the composer and Ctrl+C handling;
      // schedule a graceful exit so the session cannot hang.
      setTimeout(() => {
        void exitSession(config, 1);
      }, 5000);
    },
    [config],
  );

  const handleStartNewSession = useCallback(
    (sessionId: string) => startNewSession(sessionId),
    [startNewSession],
  );

  const handleSubmitPrompt = useCallback(
    (
      content: PartListUnion,
      imagePaths?: readonly string[],
      options?: OpenTuiSubmitOptions,
    ) => submit(content, imagePaths, options),
    [submit],
  );

  const [quittingItems, setQuittingItems] = useState<
    readonly LiveHistoryItem[] | null
  >(null);
  const screenReaderOwner = useMemo(
    () => [config, transcriptSessionId],
    [config, transcriptSessionId],
  );
  useLayoutEffect(() => {
    screenReaderPresentation?.setHistory(
      screenReaderOwner,
      quittingItems ?? live.items,
      quittingItems !== null,
    );
  }, [screenReaderPresentation, screenReaderOwner, live.items, quittingItems]);

  const quitRequested = useRef(false);
  const handleQuit = useCallback(
    (messages: readonly HistoryItem[], invocationItemId?: number) => {
      if (quitRequested.current) return;
      quitRequested.current = true;
      if (!messages.length) {
        void exitSession(config, 0);
        return;
      }
      let items = foldBatch(
        projectHistoryToStreamEvents(messages, {
          config,
          stats: getSessionStats(),
        }),
      );
      if (screenReaderPresentation && invocationItemId !== undefined) {
        const invocation = liveItemsRef.current.find(
          (item) =>
            item.kind === 'user' &&
            (item.canonicalHistoryItem?.id ?? item.historyId) ===
              invocationItemId,
        );
        const closingUser = messages[0];
        if (invocation && closingUser?.type === 'user') {
          items = items.map((item) =>
            item.kind === 'user' && item.historyId === closingUser.id
              ? invocation
              : item,
          );
        }
      }
      // The summary can unmount watchers before the delayed exitSession runs.
      prepareFileWatchersForProcessExit();
      setQuittingItems(items);
      config.getLlmClient()?.requestShutdown();
    },
    [config, getSessionStats, screenReaderPresentation],
  );
  useEffect(() => {
    if (quittingItems === null) return;
    const timer = setTimeout(() => {
      void exitSession(config, 0);
    }, 100);
    return () => clearTimeout(timer);
  }, [config, quittingItems]);

  if (quittingItems !== null) {
    return renderTranscript(
      quittingItems,
      undefined,
      visibleAgentToolCallRef.current?.callId ?? liveToolCall?.callId,
    );
  }

  return (
    <OpenTuiApp
      screenReader={Boolean(screenReaderPresentation)}
      config={config}
      settings={settings}
      logger={logger}
      startupHistory={startupHistory}
      getSessionStats={getSessionStats}
      sessionStats={stats}
      runtime={runtime}
      slashGateway={slashGateway}
      extensionRefreshState={extensionRefreshState}
      initialDialog={initialDialog}
      renderMain={renderMain}
      onSubmitPrompt={handleSubmitPrompt}
      onScheduleTool={live.scheduleTool}
      onRunModPrompt={live.runModPrompt}
      onRetryPrompt={live.retryLastPrompt}
      onInputProcessed={live.notifyInputProcessed}
      onQuit={handleQuit}
      onToggleVim={toggleVimEnabled}
      vimMode={vimEnabled ? vimMode : undefined}
      onTranscriptReset={resetTranscript}
      onTranscriptEvent={appendTranscript}
      onStartNewSession={handleStartNewSession}
      updateNotice={updateNotice}
      exitHint={exitHint}
      streaming={live.streaming}
      streamingCharsRef={live.streamingCharsRef}
      isReceivingContent={live.isReceivingContent}
      onInterrupt={interrupt}
      userMessages={userMessages}
      historyItems={live.items}
      isCurrentHistory={live.isCurrentHistory}
      onRewindTranscript={live.rewindTranscript}
      approvalMode={config.getApprovalMode()}
      messageQueue={live.messageQueue}
      onPopQueue={live.popQueue}
      foregroundShellControl={live}
      onForegroundShellFocusChange={setForegroundShellFocused}
      waitingToolCalls={live.waitingCalls}
      agentToolCall={agentToolCall}
      onAgentToolCallVisible={onAgentToolCallVisible}
      onToolCallSettled={settleWaitingCall}
      onRenderError={handleRenderError}
      composerHandle={composerHandle}
      vim={{
        buffer: vimComposerBuffer,
        handleInput: (key) =>
          Boolean(vimComposerBuffer.current) && handleVimInput(key),
        enabled: vimEnabled,
      }}
      promptSuggestion={promptSuggestion}
      onPromptSuggestionDismiss={dismissPromptSuggestion}
      onPromptSuggestionAbort={abortPromptSuggestion}
    />
  );
}

/**
 * Boots the OpenTUI backend. Returns `false` when the OpenTUI boot cannot
 * complete (renderer creation, runtime sidecar, or first render) so the
 * caller falls back to ink — startup must never die here.
 */
export async function startOpenTuiUI(
  config: Config,
  settings: LoadedSettings,
  startupWarnings: string[],
  workspaceRoot: string = process.cwd(),
  initializationResult: InitializationResult,
  options: StartOpenTuiUIOptions = {},
): Promise<boolean> {
  // The renderer's constructor installs a bare `globalThis.window` to hang its
  // requestAnimationFrame shim on. web-tree-sitter's UMD wrapper probes
  // `window.document.currentScript` when it is first evaluated, so evaluating
  // it after that point throws — and the parser latches that failure
  // permanently, silently downgrading permission rules, read-only detection
  // and command-safety classification to their fallbacks for the whole
  // session. Warm it while `window` is still undefined.
  await initShellAstParser().catch((err) => {
    debugLogger.warn('Shell AST parser warm-up failed:', err);
  });

  const screenReader = config.getScreenReader();
  let renderer: CliRenderer;
  try {
    renderer = await createCliRenderer({
      exitOnCtrlC: false,
      // The shared SIGINT handler confirms exit before running renderer cleanup.
      // Preserve the other OpenTUI 0.5.10 defaults.
      exitSignals: [
        'SIGTERM',
        'SIGQUIT',
        'SIGABRT',
        'SIGHUP',
        'SIGPIPE',
        'SIGBREAK',
        'SIGBUS',
      ],
      // ink's ui.mouseTracking gate: off means no SGR mouse mode, so the
      // terminal keeps native right-click menus and OSC 8 link clicks.
      useMouse: !screenReader && settings.merged.ui?.mouseTracking !== false,
      ...(screenReader
        ? {
            ...screenReaderRendererOptions(
              resolveScreenReaderPolicy({ screenReader }),
            ),
            bufferedOutput: 'memory' as const,
            externalOutputMode: 'passthrough' as const,
            consoleMode: 'disabled' as const,
            clearOnShutdown: false,
          }
        : {}),
    });
  } catch (err) {
    debugLogger.error('OpenTUI renderer initialization failed:', err);
    writeStderrLine(
      `Warning: OpenTUI renderer unavailable — ${err instanceof Error ? err.message : String(err)} (falling back to ink)`,
    );
    return false;
  }

  // llm.tsx drained the deferred auto-theme probe before dispatching here, so
  // the active ink theme is final; mapping it once is enough for first paint.
  applyOpenTuiTheme(getActiveOpenTuiTheme());

  // Everything past renderer creation is also fallible (sidecar I/O, render,
  // prefetch wiring); a rejection must tear the renderer down and fall back
  // to ink instead of crashing the process (B2).
  const root = createRoot(renderer);
  let runtime: OpenTuiRuntime | null = null;
  const presentation = screenReader
    ? new ScreenReaderPresentation(
        new ScreenReaderOutputWriter(
          (text) => {
            process.stdout.write(text);
          },
          () => process.stdout.columns ?? 80,
        ),
      )
    : undefined;
  const detachScreenReader = presentation?.observeFrames(
    renderer,
    () => renderer.root,
  );
  try {
    // Start the one shared initialization flight before anything can load
    // commands or submit; the turn path and the registry loader both await
    // (or join) this same flight via ensureConfigInitialized.
    const initialization = ensureConfigInitialized(config);
    const version = await getCliVersion();
    if (
      !screenReader &&
      !settings.merged.ui?.hideWindowTitle &&
      settings.merged.ui?.showStatusInTitle !== false
    ) {
      writeTerminalTitle(
        (value) => process.stdout.write(value),
        computeWindowTitle(basename(workspaceRoot)),
      );
    }

    runtime = OpenTuiRuntime.create({ config, version });
    await runtime.writeRuntimeSidecar();
    runtime.startPressureMonitor();

    let resumedSession = config.getResumedSessionData();
    if (resumedSession) {
      await initialization;
      resumedSession = config.getResumedSessionData();
    }

    // Drain the early-captured input exactly once, before the renderer takes
    // over stdin; the decoded text is injected into the composer after mount.
    const capturedText = drainCapturedInputAsText();

    const initialDialog: OpenTuiDialogRequest | null =
      !initializationResult.skipStartupAuthDialog &&
      (initializationResult.authError || config.getAuthType() === undefined)
        ? {
            dialog: 'auth',
            initialError: initializationResult.authError ?? undefined,
          }
        : null;

    const startupHistory = resumedSession
      ? buildUiHistoryItems(resumedSession, { config, settings })
      : [];

    root.render(
      // children must sit in the props object: the provider declares it as a
      // required prop, which createElement's rest-children overloads can't fill.
      // eslint-disable-next-line react/no-children-prop
      createElement(SessionStatsProvider, {
        sessionId: config.getSessionId(),
        children: (
          <VimModeProvider settings={settings}>
            <OpenTuiEntryApp
              config={config}
              settings={settings}
              runtime={runtime}
              startupWarnings={startupWarnings}
              startupHistory={startupHistory}
              extensionRefreshState={options.extensionRefreshState}
              capturedText={capturedText}
              initialDialog={initialDialog}
              screenReaderPresentation={presentation}
            />
          </VimModeProvider>
        ),
      }),
    );
    profileCheckpoint('first_paint');

    startPostRenderPrefetches(config, settings, {
      connectIde: options.postRenderConnectIde ?? false,
      initializeTelemetry:
        options.postRenderInitializeTelemetry ??
        config.isTelemetryInitializationDeferred(),
    });

    registerCleanup(async () => {
      runtime!.dualOutputBridge?.finalizeAssistantMessage();
      detachScreenReader?.();
      presentation?.dispose();
      root.unmount();
      renderer.destroy();
      await runtime!.shutdown();
      // If the error boundary caught a render crash, echo it now that the
      // renderer is torn down (ink startInteractiveUI parity).
      const renderError = consumeLastRenderError();
      if (renderError) {
        const loggedHint = isDebugLogFileEnabled()
          ? ' (logged to debug file)'
          : '';
        writeStderrLine(
          `\nRendering error${loggedHint}: ${sanitizeTerminalText(renderError.message)}`,
        );
      }
      // The resume hint survives exit only on the main screen; the alt-screen
      // transcript is discarded with the renderer. Mirrors the ink echo,
      // including the sessionId-shape and non-empty-transcript gates.
      try {
        if (process.stdout.isTTY && config.getChatRecordingService()) {
          const sessionId = config.getSessionId();
          const sessionFile = config.getTranscriptPath();
          if (
            isValidSessionId(sessionId) &&
            (await stat(sessionFile)).size > 0
          ) {
            writeStdoutLine(
              `\n${t('To continue this session, run')}\nqwen --resume ${sessionId}`,
            );
          }
        }
      } catch {
        // Best-effort: a hint must never block or break exit.
      }
    });

    // SessionEnd hook parity (ink AppContainer registers the same cleanup):
    // user-configured SessionEnd hooks must fire on exit from this entry too.
    registerCleanup(async () => {
      try {
        await config
          .getHookSystem()
          ?.fireSessionEndEvent(SessionEndReason.PromptInputExit);
      } catch (err) {
        debugLogger.error(`SessionEnd hook failed: ${err}`);
      }
    });

    // Announce this session only after the teardown cleanup above is armed
    // (ink startInteractiveUI ordering).
    const storageProjectRoot = config.storage?.getProjectRoot?.();
    config.trackSessionRegistration(
      registerSession({
        sessionId: config.getSessionId(),
        cwd: config.getTargetDir(),
        ...(storageProjectRoot ? { projectRoot: storageProjectRoot } : {}),
        qwenVersion: version,
        kind: 'tui',
      }),
    );
    registerCleanup(() => config.unregisterSessionRegistry());

    return true;
  } catch (err) {
    debugLogger.error('OpenTUI startup failed; falling back to ink:', err);
    writeStderrLine(
      `Warning: OpenTUI startup failed — ${err instanceof Error ? err.message : String(err)} (falling back to ink)`,
    );
    try {
      runtime?.dualOutputBridge?.finalizeAssistantMessage();
      detachScreenReader?.();
      presentation?.dispose();
      root.unmount();
      renderer.destroy();
      if (runtime) await runtime.shutdown();
    } catch {
      // Best-effort teardown; ink takes over from here.
    }
    return false;
  }
}
