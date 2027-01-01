/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  CancelNotification,
  ContentBlock,
  StopReason,
} from '@agentclientprotocol/sdk';
import type {
  CHILD_NOTIFICATIONS,
  MID_TURN_GOAL_HANDOFF_METHOD,
  MID_TURN_QUEUE_DRAIN_METHOD,
  MID_TURN_SEND_NOW_METHOD,
  PROMPT_CANCEL_METHOD,
  PUBLISH_VIDEO_ARTIFACT_METHOD,
  RESTRICTED_TURN_METHOD,
  RETRY_STATUS_NOTIFICATION_METHOD,
  SERVE_CONTROL_EXT_METHODS,
  SKIP_RETRY_DELAY_EXT_METHOD,
  START_TURN_METHOD,
  TURN_SKILL_LEASE_METHOD,
} from '../methods.js';

/** What the daemon asks of the child. */
export interface TurnControlRequests {
  /** Ends the wait before the next attempt of a failed model request. */
  [SKIP_RETRY_DELAY_EXT_METHOD]: {
    params: { sessionId: string };
    result: {
      /** False when the session was not waiting. */
      skipped: boolean;
    };
  };
  /**
   * Cancels the running prompt; the answer comes once it has ended.
   * `PROMPT_CANCEL_REASON_META_KEY` in `_meta` says whether the user cancelled
   * it (`user`) or something else did (`interrupted`).
   */
  [PROMPT_CANCEL_METHOD]: {
    params: CancelNotification;
    result: {
      /** False when no prompt was running. */
      cancelled: boolean;
    };
  };
  /** Only says that the child has the request, not what it does about it. */
  [MID_TURN_SEND_NOW_METHOD]: {
    params: { sessionId: string };
    result: Record<string, never>;
  };
  [SERVE_CONTROL_EXT_METHODS.sessionUserMessageAccepted]: {
    params: { sessionId: string; attendanceKeys?: readonly string[] };
    result: Record<string, never>;
  };
  [SERVE_CONTROL_EXT_METHODS.sessionContinue]: {
    params: SessionContinueParams;
    result: SessionContinueResult;
  };
  [RESTRICTED_TURN_METHOD]: {
    params: RestrictedTurnParams;
    result: RestrictedTurnResult;
  };
  [TURN_SKILL_LEASE_METHOD]: {
    params: TurnSkillLeaseParams;
    result: TurnSkillLeaseResult;
  };
  [SERVE_CONTROL_EXT_METHODS.sessionTurnStatus]: {
    params: SessionTurnStatusParams;
    result: SessionTurnStatusResult;
  };
}

/** What the child asks of the daemon. */
export interface TurnControlRequestsToDaemon {
  /**
   * Asks to start a turn for a finished background task. The child keeps the
   * task's result and asks again later when it is refused.
   */
  [START_TURN_METHOD]: {
    params: BackgroundTurnStartParams;
    result: BackgroundTurnStartResult;
  };
  [PUBLISH_VIDEO_ARTIFACT_METHOD]: {
    params: PublishVideoArtifactParams;
    result: PublishVideoArtifactResult;
  };
  [MID_TURN_QUEUE_DRAIN_METHOD]: {
    params: MidTurnQueueDrainParams;
    result: MidTurnQueueDrainResult | MidTurnInputWaitResult;
  };
  [MID_TURN_GOAL_HANDOFF_METHOD]: {
    params: { sessionId: string };
    result: Record<string, never>;
  };
}

export interface TurnControlNotifications {
  /** A Goal turn, which no prompt request started, begins. */
  [START_TURN_METHOD]: { params: GoalTurnStart };
  /** A turn that no prompt request started has ended. */
  [CHILD_NOTIFICATIONS.endTurn]: { params: BackgroundTurnEnd | GoalTurnEnd };
  [CHILD_NOTIFICATIONS.lastUserPrompt]: {
    params: {
      v: 1;
      sessionId: string;
      /** When the user's last prompt was recorded; null when none is left. */
      timestamp: string | null;
    };
  };
  [CHILD_NOTIFICATIONS.promptSuggestion]: { params: PromptSuggestion };
  [CHILD_NOTIFICATIONS.recency]: {
    params: {
      v: 1;
      sessionId: string;
      /** When the last turn started, as `Date.toISOString` writes it. */
      timestamp: string;
    };
  };
  /** The first model request of the prompt goes out. */
  [CHILD_NOTIFICATIONS.llmRequestDispatched]: {
    params: { sessionId: string; promptId: string; dispatchedAtMs: number };
  };
  [RETRY_STATUS_NOTIFICATION_METHOD]: { params: RetryStatusNotification };
  [CHILD_NOTIFICATIONS.terminalSequence]: {
    params: {
      v: 1;
      sessionId: string;
      /** Escape codes from a hook, for the user's terminal. */
      terminalSequence: string;
    };
  };
}

export type SessionContinueParams = {
  sessionId: string;
  /**
   * Continues a turn that the user cancelled. The value is the
   * `cancellationConfirmationId` in the session's recovery status.
   */
  confirmCancellation?: string;
};

export interface SessionContinueResult {
  /** The daemon then sends the prompt that continues the turn. */
  accepted: boolean;
  /**
   * What the last turn left open: a prompt without an answer, or an answer
   * without its end.
   */
  interruption: 'none' | 'interrupted_prompt' | 'interrupted_turn';
}

export type RestrictedToolCeiling = 'deny-all-tools' | 'read-only-workspace';

export type TurnModelOverrideReasoningEffort =
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max';

export interface TurnModelOverride {
  modelServiceId: string;
  reasoningEffort?: TurnModelOverrideReasoningEffort;
}

export interface RestrictedTurnModelRoute {
  model: string;
  contextWindowSize: number;
  apiKey: string;
  baseUrl: string;
  modelServiceId: string;
}

export type RestrictedTurnFailureCode =
  | 'config_invalid'
  | 'quota'
  | 'rate_limit'
  | 'service_unavailable'
  | 'context_incompatible';

/** Refused with `-32602` when a field is missing, unknown or does not match. */
export type RestrictedTurnParams = {
  sessionId: string;
  /** A UUID v4 that the daemon has not used before. */
  promptId: string;
  /** Has to be the session's working directory. */
  cwd: string;
  /** Has to be the directory where the child keeps its sessions. */
  runtimeBaseDir: string;
  text: string;
  /** `deny-all-tools` when it is absent. */
  ceiling?: RestrictedToolCeiling;
  /** Per-turn transient model and optional reasoning effort override. */
  modelOverride?: TurnModelOverride;
  /** Authorized provider route for the isolated worker when overriding the opening model. */
  modelRoute?: RestrictedTurnModelRoute;
};

export interface RestrictedTurnResult {
  sessionId: string;
  promptId: string;
  /** The turn's id in the transcript; always there with `completed`. */
  turnId?: string;
  /** `completed` means that the turn is in the transcript. */
  terminal: 'completed' | 'cancelled' | 'error';
  /** Redacted failure class when `terminal === 'error'`. */
  failureCode?: RestrictedTurnFailureCode;
  /** True only when the failed turn produced no output or tool calls. */
  sideEffectFree?: boolean;
}

export type TurnSkillLeaseParams = {
  sessionId: string;
  /** A UUID v4 that names the lease. */
  key: string;
  action: 'prepareExtensions' | 'release';
  /** The generation to hold; only for `prepareExtensions`, which needs it. */
  expectedExtensionGeneration?: number;
};

/** Empty after a release, and when the child cannot hold that generation. */
export interface TurnSkillLeaseResult {
  /** The generation that is now held. */
  extensionGeneration?: number;
  /** An active extension is of a kind that cannot be held. */
  unsupportedExtensionComponent?: true;
}

export type SessionTurnStatusParams = {
  sessionId: string;
  /** The last turn when it is absent. */
  promptId?: string;
};

export interface SessionTurnStatusResult {
  v: 1;
  sessionId: string;
  /** Null when no such turn has ended. */
  turnResult: TurnResultRecordPayload | null;
}

export type TurnResultCode = 'RESULT_TEXT_TRUNCATED';

export interface TurnResultErrorPayload {
  message: string;
  code?: string;
  messageTruncated?: boolean;
  codeTruncated?: boolean;
}

/** How a prompt ended, from the transcript. Times are the child's, in ms. */
export interface TurnResultRecordPayload {
  promptId: string;
  state: 'completed' | 'cancelled' | 'error';
  /** Absent when the prompt failed. */
  stopReason?: string;
  error?: TurnResultErrorPayload;
  startedAt?: number;
  /** When the child was told to cancel the turn. */
  cancelledAt?: number;
  /** The user cancelled it. Older records have only `cancelledAt`. */
  cancelReason?: 'user';
  endedAt: number;
  promptText?: string;
  promptTextTruncated?: boolean;
  resultText?: string;
  resultTruncated?: boolean;
  resultCode?: TurnResultCode;
  originatorClientId?: string;
}

export interface BackgroundNotificationTurn {
  /** At most 256 characters, like `taskId`. */
  turnId: string;
  taskId: string;
  /**
   * What the turn reports. `peer` is a message from another session rather
   * than a task, and its `taskId` is the id of the message.
   */
  kind:
    | 'agent'
    | 'monitor'
    | 'shell'
    | 'workflow'
    | 'peer'
    | 'video'
    | 'teammate';
  /** The tool call that started the task. */
  toolUseId?: string;
  /** The turn that started the task. */
  sourceTurnId?: string;
  label?: string;
  startedAt: number;
}

export type BackgroundTurnStartParams = {
  sessionId: string;
  source: 'background_notification';
  /** The last prompt that the child has answered. */
  afterPromptId?: string;
} & BackgroundNotificationTurn;

export interface BackgroundTurnStartResult {
  accepted: boolean;
}

export type BackgroundTurnEnd = {
  sessionId: string;
  source: 'background_notification';
  reason: StopReason;
  /** Absent when the turn belonged to a prompt that waited for the task. */
  turnId?: string;
};

export type GoalTurnStart = {
  sessionId: string;
  source: 'goal';
  /** At most 256 characters. */
  turnId: string;
};

export interface SubscriptionQuotaDisplay {
  type: 'subscription_quota';
  memberType?: string;
  /** In seconds. */
  resetAt?: number;
  requestId?: string;
}

export type GoalTurnEnd = {
  sessionId: string;
  source: 'goal';
  reason: StopReason;
  /** The id from the turn's start. */
  turnId: string;
  /** The turn's id in the transcript. */
  promptId: string;
  /** The turn ended because the subscription's quota is used up. */
  subscriptionQuota?: SubscriptionQuotaDisplay;
};

/** A stored file; `type` is the kind of content block that stands for it. */
export interface SessionAttachmentReference {
  type: 'image' | 'resource';
  /** Resolve a stored resource to its daemon path without embedding its bytes. */
  pathOnly?: true;
  attachmentId: string;
  mimeType: string;
  size: number;
}

export type MidTurnQueueDrainParams = {
  sessionId: string;
  /**
   * The prompt or background turn that wants the messages. The daemon gives
   * them to no other than the running one.
   */
  promptId?: string;
  /** Leaves messages with `queueOnly` in the queue. */
  userInputOnly?: boolean;
  /**
   * Takes nothing, and is answered with `MidTurnInputWaitResult` once there is
   * a message from the user, or after 30 seconds. Needs `promptId`.
   */
  waitForUserInput?: boolean;
};

export interface MidTurnQueueItem {
  messageId: string;
  displayText: string;
  /** The text and the attachments, resolved. */
  content: ContentBlock[];
  /** From the daemon rather than the user. */
  queueOnly?: true;
  /** For the transcript, which does not keep the content of attachments. */
  attachmentReferences?: SessionAttachmentReference[];
}

export type MidTurnQueueDrainResult = {
  /** The text of each item, for a child that does not read `items`. */
  messages: string[];
  items: MidTurnQueueItem[];
};

export type MidTurnInputWaitResult = { available: boolean };

export type PublishVideoArtifactParams = {
  sessionId: string;
  turnId: string;
  toolCallId: string;
  /** Under `generated-videos/`, with a name that starts with the task's id. */
  workspacePath: string;
  mimeType: string;
  sizeBytes: number;
  metadata: {
    /** `vid_` and 32 hexadecimal digits. */
    taskId: string;
    role: 'video' | 'lastFrame';
  };
};

export type PublishVideoArtifactResult =
  | { accepted: true; artifactId: string }
  | { accepted: false };

/** One of `suggestion` and `suggestions` is empty. */
export type PromptSuggestion = {
  v: 1;
  sessionId: string;
  /** At most 500 characters, like each of `suggestions`. */
  suggestion: string;
  /** At most three, when the user wants a choice. */
  suggestions: string[];
  /** The turn's id in the transcript. */
  promptId: string;
  /** The daemon's id of the prompt that the turn answered. */
  daemonPromptId?: string;
};

export interface SessionRetryStatus {
  attempt: number;
  maxRetries: number;
  delayMs: number;
  retryAt: number;
  statusCode?: number;
  phase?: 'http' | 'rate_limit';
  errorMessage?: string;
}

/** Sent before each wait, and once when the model answers or the turn ends. */
export type RetryStatusNotification = { v: 1; sessionId: string } & (
  | ({ active: true } & SessionRetryStatus)
  | { active: false }
);
