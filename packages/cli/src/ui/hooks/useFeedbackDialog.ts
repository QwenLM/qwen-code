import { useState, useCallback, useEffect, useRef } from 'react';
import * as fs from 'node:fs';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { logUserFeedback } from '@qwen-code/qwen-code-core/telemetry/loggers.js';
import { UserFeedbackEvent } from '@qwen-code/qwen-code-core/telemetry/types.js';
import type { UserFeedbackRating } from '@qwen-code/qwen-code-core/telemetry/types.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { isNodeError } from '@qwen-code/qwen-code-core/utils/errors.js';
import { StreamingState, MessageType, type HistoryItem } from '../types.js';
import { SettingScope, type LoadedSettings } from '../../config/settings.js';
import type { SessionStatsState } from '../contexts/SessionContext.js';
import { FEEDBACK_OPTIONS } from '../FeedbackDialog.js';
import stripJsonComments from 'strip-json-comments';

const FEEDBACK_SHOW_PROBABILITY = 0.25; // 25% probability of showing feedback dialog
const MIN_TOOL_CALLS = 10; // Minimum tool calls to show feedback dialog
const MIN_USER_MESSAGES = 5; // Minimum user messages to show feedback dialog

// Fatigue mechanism constants
const FEEDBACK_COOLDOWN_HOURS = 24; // Hours to wait before showing feedback dialog again
const debugLogger = createDebugLogger('FEEDBACK_DIALOG');

/**
 * Check if the last message in the conversation history is an AI response
 */
const lastMessageIsAIResponse = (history: HistoryItem[]): boolean =>
  history.length > 0 && history[history.length - 1].type === MessageType.GEMINI;

/**
 * Read feedbackLastShownTimestamp directly from the user settings file
 */
const getFeedbackLastShownTimestampFromFile = (): number => {
  try {
    const userSettingsPath = Storage.getGlobalSettingsPath();
    if (fs.existsSync(userSettingsPath)) {
      const content = fs.readFileSync(userSettingsPath, 'utf-8');
      const settings = JSON.parse(stripJsonComments(content));
      return settings?.ui?.feedbackLastShownTimestamp ?? 0;
    }
  } catch (error) {
    if (isNodeError(error) && error.code !== 'ENOENT') {
      debugLogger.warn(
        'Failed to read feedbackLastShownTimestamp from settings file:',
        error,
      );
    }
  }
  return 0;
};

/**
 * Check if we should show the feedback dialog based on fatigue mechanism
 */
const shouldShowFeedbackBasedOnFatigue = (): boolean => {
  const feedbackLastShownTimestamp = getFeedbackLastShownTimestampFromFile();

  const now = Date.now();
  const timeSinceLastShown = now - feedbackLastShownTimestamp;
  const cooldownMs = FEEDBACK_COOLDOWN_HOURS * 60 * 60 * 1000;

  return timeSinceLastShown >= cooldownMs;
};

/**
 * Check if the session meets the minimum requirements for showing feedback
 * Either tool calls > 10 OR user messages > 5
 */
export const meetsMinimumSessionRequirements = (
  sessionStats: SessionStatsState,
): boolean => {
  const toolCallsCount = sessionStats.metrics.tools.totalCalls;
  const userMessagesCount = sessionStats.userPromptCount;

  return (
    toolCallsCount > MIN_TOOL_CALLS || userMessagesCount > MIN_USER_MESSAGES
  );
};

export interface UseFeedbackDialogProps {
  config: Config;
  settings: LoadedSettings;
  streamingState: StreamingState;
  history: HistoryItem[];
  sessionStats: SessionStatsState;
}

export const useFeedbackDialog = ({
  config,
  settings,
  streamingState,
  history,
  sessionStats,
}: UseFeedbackDialogProps) => {
  // Feedback dialog state
  const [isFeedbackDialogOpen, setIsFeedbackDialogOpen] = useState(false);
  const acceptingFeedback = useRef(false);
  const [isFeedbackDismissedTemporarily, setIsFeedbackDismissedTemporarily] =
    useState(false);

  const openFeedbackDialog = useCallback(() => {
    acceptingFeedback.current = true;
    setIsFeedbackDialogOpen(true);
  }, []);

  const closeFeedbackDialog = useCallback(() => {
    acceptingFeedback.current = false;
    setIsFeedbackDialogOpen(false);
  }, []);

  const temporaryCloseFeedbackDialog = useCallback(() => {
    closeFeedbackDialog();
    setIsFeedbackDismissedTemporarily(true);
  }, [closeFeedbackDialog]);

  const submitFeedback = useCallback(
    (rating: number) => {
      // A click and a number key can arrive before React renders the dismissal.
      if (!acceptingFeedback.current) return;
      closeFeedbackDialog();

      // Only create and log feedback event for ratings 1-3 (GOOD, BAD, FINE)
      // Rating 0 (DISMISS) should not trigger any telemetry
      if (rating >= FEEDBACK_OPTIONS.GOOD && rating <= FEEDBACK_OPTIONS.FINE) {
        const feedbackEvent = new UserFeedbackEvent(
          sessionStats.sessionId,
          rating as UserFeedbackRating,
          config.getModel(),
          config.getApprovalMode(),
        );

        logUserFeedback(config, feedbackEvent);
      }

      // Record the timestamp when feedback dialog is submitted
      settings.setValue(
        SettingScope.User,
        'ui.feedbackLastShownTimestamp',
        Date.now(),
      );
    },
    [closeFeedbackDialog, sessionStats.sessionId, config, settings],
  );

  useEffect(() => {
    const checkAndShowFeedback = () => {
      if (streamingState === StreamingState.Idle && history.length > 0) {
        // Show feedback dialog if:
        // 1. Qwen logger is enabled (required for feedback submission)
        // 2. User feedback is enabled in settings
        // 3. The last message is an AI response
        // 4. Random chance (25% probability)
        // 5. Meets minimum requirements (tool calls > 10 OR user messages > 5)
        // 6. Fatigue mechanism allows showing (not shown recently across sessions)
        // 7. Not temporarily dismissed
        if (
          !config.getUsageStatisticsEnabled() ||
          settings.merged.ui?.enableUserFeedback === false ||
          !lastMessageIsAIResponse(history) ||
          Math.random() > FEEDBACK_SHOW_PROBABILITY ||
          !meetsMinimumSessionRequirements(sessionStats) ||
          isFeedbackDismissedTemporarily
        ) {
          return;
        }

        // Check fatigue mechanism (synchronous)
        if (shouldShowFeedbackBasedOnFatigue()) {
          openFeedbackDialog();
        }
      }
    };

    checkAndShowFeedback();
  }, [
    streamingState,
    history,
    sessionStats,
    isFeedbackDialogOpen,
    isFeedbackDismissedTemporarily,
    openFeedbackDialog,
    settings.merged.ui?.enableUserFeedback,
    config,
  ]);

  // Reset temporary dismissal when a new AI response starts streaming
  useEffect(() => {
    if (
      streamingState === StreamingState.Responding &&
      isFeedbackDismissedTemporarily
    ) {
      setIsFeedbackDismissedTemporarily(false);
    }
  }, [streamingState, isFeedbackDismissedTemporarily]);

  return {
    isFeedbackDialogOpen,
    openFeedbackDialog,
    closeFeedbackDialog,
    temporaryCloseFeedbackDialog,
    submitFeedback,
  };
};
