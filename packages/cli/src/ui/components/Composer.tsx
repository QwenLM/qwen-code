/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { Box, Text, useIsScreenReaderEnabled, type DOMElement } from 'ink';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type RefObject,
} from 'react';
import { LoadingIndicator } from './LoadingIndicator.js';
import { InputPrompt } from './InputPrompt.js';
import { Footer } from './Footer.js';
import { QueuedMessageDisplay } from './QueuedMessageDisplay.js';
import { KeyboardShortcuts } from './KeyboardShortcuts.js';
import { useUIState } from '../contexts/UIStateContext.js';
import { useUIActions } from '../contexts/UIActionsContext.js';
import { useVimModeState } from '../contexts/VimModeContext.js';
import { useConfig } from '../contexts/ConfigContext.js';
import { theme } from '../semantic-colors.js';
import { StreamingState } from '../types.js';
import { FeedbackDialog } from '../FeedbackDialog.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { useModBand } from '../hooks/use-mod-band.js';
import { ModBand } from './ModBand.js';
import { modBandMaxRows } from '../utils/mod-band-tree.js';
import { t } from '../../i18n/index.js';

interface ComposerProps {
  footerRef?: RefObject<DOMElement | null>;
  /** Keeps the composer and footer visible (unfocused) beneath a floating modal. */
  isBackgrounded?: boolean;
  /** Reports whether autocomplete suggestions are currently floating above the input. */
  onSuggestionsOverlayChange?: (open: boolean) => void;
}

export const Composer = ({
  footerRef,
  isBackgrounded = false,
  onSuggestionsOverlayChange,
}: ComposerProps) => {
  const config = useConfig();
  const isScreenReaderEnabled = useIsScreenReaderEnabled();
  const uiState = useUIState();
  const subscriptionActive =
    config.getAuthType() === AuthType.QWEN_SUBSCRIPTION;
  const uiActions = useUIActions();
  const showInput =
    uiState.isInputActive ||
    uiState.isStatusLineDialogOpen ||
    (isBackgrounded && uiState.isConfigInitialized);
  const { vimEnabled } = useVimModeState();
  const modBand = useModBand(config);

  const {
    showAutoAcceptIndicator,
    streamingResponseLengthRef,
    isReceivingContent,
    responseCandidateTokens,
    taskStartTokens,
    taskStartStreamingChars,
  } = uiState;

  // Real-time token animation is performed inside LoadingIndicator itself, so
  // the 100ms polling only re-renders that one component — keeping InputPrompt
  // and Footer static avoids terminal flicker during streaming.
  const isStreaming =
    uiState.streamingState === StreamingState.Responding ||
    uiState.streamingState === StreamingState.WaitingForConfirmation;
  // `isStreaming` covers Responding|WaitingForConfirmation, but we only
  // suppress during Responding (active token output). A confirmation prompt
  // must remain visible regardless of width. Drop the redundant `isStreaming`
  // guard so future expansions of `isStreaming` don't silently widen suppression.
  const suppressBottomLoadingIndicator =
    uiState.streamingState === StreamingState.Responding &&
    uiState.terminalWidth <= 30;

  // State for keyboard shortcuts display toggle
  const [showShortcuts, setShowShortcuts] = useState(false);
  const handleToggleShortcuts = useCallback(() => {
    setShowShortcuts((prev) => !prev);
  }, []);

  // State for autocomplete-dropdown visibility (narrow signal). Drives the
  // Footer / KeyboardShortcuts hide-when-dropdown-visible logic below; kept
  // local to Composer because nothing outside this component needs the
  // narrow signal.
  const [showSuggestions, setShowSuggestions] = useState(false);
  const [floatingSuggestionsOpen, setFloatingSuggestionsOpen] = useState(false);
  const clipboardUnavailableShownRef = useRef(false);
  const floatSuggestionsAbove =
    uiState.useTerminalBuffer && uiState.terminalHeight >= 16;

  useEffect(() => {
    const active = floatingSuggestionsOpen && showInput;
    onSuggestionsOverlayChange?.(active);
    return () => onSuggestionsOverlayChange?.(false);
  }, [floatingSuggestionsOpen, showInput, onSuggestionsOverlayChange]);

  // Broad signal — any input-area Tab consumer. Forwarded to AppContainer
  // via UIActionsContext so useAutoAcceptIndicator's `shouldBlockTab` can
  // suppress the Windows-only bare-Tab approval-mode fallback. See #4171.
  const handleTabConsumerChange = useCallback(
    (active: boolean) => {
      uiActions.onTabConsumerChange(active);
    },
    [uiActions],
  );

  // Reserve 1 row for LoadingIndicator in VP mode so mounting/unmounting the
  // indicator at turn start/end keeps Composer height constant and prevents
  // the transcript and input box from shifting vertically.
  const reserveLoadingSlot =
    uiState.useTerminalBuffer &&
    !uiState.embeddedShellFocused &&
    !suppressBottomLoadingIndicator &&
    uiState.terminalHeight >= 12;

  return (
    <Box flexDirection="column" marginTop={1}>
      {!uiState.embeddedShellFocused && !suppressBottomLoadingIndicator && (
        <Box
          flexDirection="column"
          minHeight={reserveLoadingSlot ? 1 : undefined}
        >
          <LoadingIndicator
            currentLoadingPhrase={uiState.currentLoadingPhrase}
            elapsedTime={uiState.elapsedTime}
            showCancelHint={!uiState.commandCancellationBlocked}
            candidatesTokens={responseCandidateTokens}
            taskStartTokens={taskStartTokens}
            taskStartStreamingChars={taskStartStreamingChars}
            streamingCharsRef={streamingResponseLengthRef}
            isStreaming={isStreaming}
            showResponseTokensPerSecond={config.getShowResponseTokensPerSecond()}
            isReceivingContent={isReceivingContent}
          />
        </Box>
      )}
      {/*
       * Narrow-terminal fallback: when the full LoadingIndicator is suppressed
       * (≤30 cols, actively Responding) we still surface a minimal `esc to
       * cancel` hint so users on ultra-narrow terminals retain the cancel
       * affordance during long-running calls. The full timer/spinner/phrase
       * UI is still suppressed to avoid layout breakage.
       */}
      {!uiState.embeddedShellFocused &&
        suppressBottomLoadingIndicator &&
        !uiState.commandCancellationBlocked && (
          <Box paddingLeft={2}>
            <Text color={theme.text.secondary}>({t('Esc to cancel')})</Text>
          </Box>
        )}

      {!uiState.isStatusLineDialogOpen && (
        <QueuedMessageDisplay messageQueue={uiState.messageQueue} />
      )}

      {uiState.isFeedbackDialogOpen && (
        <FeedbackDialog onSelect={uiActions.submitFeedback} />
      )}

      {uiState.isInputActive && !uiState.isStatusLineDialogOpen && (
        <ModBand
          band={modBand}
          maxRows={modBandMaxRows(uiState.terminalHeight)}
        />
      )}

      {showInput && (
        <InputPrompt
          buffer={uiState.buffer}
          pendingPastes={uiState.pendingPastes}
          onPendingPastesChange={uiActions.setPendingPastes}
          inputWidth={uiState.inputWidth}
          suggestionsWidth={uiState.suggestionsWidth}
          onSubmit={uiActions.handleFinalSubmit}
          userMessages={uiState.userMessages}
          onClearScreen={uiActions.handleClearScreen}
          config={config}
          slashCommands={uiState.slashCommands}
          commandContext={uiState.commandContext}
          recentSlashCommands={uiState.recentSlashCommands}
          shellModeActive={uiState.shellModeActive}
          setShellModeActive={uiActions.setShellModeActive}
          approvalMode={showAutoAcceptIndicator}
          onEscapePromptChange={uiActions.onEscapePromptChange}
          onToggleShortcuts={handleToggleShortcuts}
          showShortcuts={showShortcuts}
          onSuggestionsVisibilityChange={setShowSuggestions}
          onSuggestionsOverlayChange={setFloatingSuggestionsOpen}
          onTabConsumerChange={handleTabConsumerChange}
          floatSuggestionsAbove={floatSuggestionsAbove}
          focus={!uiState.isStatusLineDialogOpen && !isBackgrounded}
          vimHandleInput={uiActions.vimHandleInput}
          isEmbeddedShellFocused={uiState.embeddedShellFocused}
          placeholder={
            vimEnabled
              ? '  ' + t("Press 'i' for INSERT mode and 'Esc' for NORMAL mode.")
              : '  ' +
                t(
                  subscriptionActive
                    ? 'Type your request, or /usage'
                    : 'Type your message or @path/to/file',
                )
          }
          promptSuggestion={uiState.promptSuggestion}
          onPromptSuggestionDismiss={uiState.abortPromptSuggestion}
          clipboardUnavailableShownRef={clipboardUnavailableShownRef}
          voiceMicWarnedStatusRef={uiState.voiceMicWarnedStatusRef}
        />
      )}

      {/* Exclusive area: only one component visible at a time */}
      {/* Hide footer when a confirmation dialog (e.g. ask_user_question) is active */}
      {/* The footer is the only production consumer of useConfigInitMessage,
          which returns a message exactly while initialization is pending — so
          it has to mount on that window too, or startup shows no progress at
          all. The status-line picker also keeps its inactive input visible. */}
      {(showInput || !uiState.isConfigInitialized) &&
        (!showSuggestions ||
          floatingSuggestionsOpen ||
          uiState.isStatusLineDialogOpen) &&
        (showShortcuts && !uiState.isStatusLineDialogOpen ? (
          <KeyboardShortcuts />
        ) : (
          !isScreenReaderEnabled && <Footer containerRef={footerRef} />
        ))}
    </Box>
  );
};
