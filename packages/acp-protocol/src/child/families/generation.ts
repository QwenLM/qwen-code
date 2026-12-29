/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  CHILD_NOTIFICATIONS,
  SERVE_CONTROL_EXT_METHODS,
} from '../methods.js';
import type { SessionBranchResult } from './history.js';

/**
 * What the daemon asks of the child. A request with a `sessionId` is about a
 * live session, except that a title can also be suggested for a saved one.
 */
export interface GenerationRequests {
  [SERVE_CONTROL_EXT_METHODS.sessionTitle]: {
    params: SessionTitleParams;
    result: SessionTitleResult;
  };
  /**
   * Makes up a title and changes nothing. Refused with `-32002` when there is
   * no such session, and with a `data.errorKind` of `session_conflict` when it
   * is both in the archive and outside of it.
   */
  [SERVE_CONTROL_EXT_METHODS.sessionTitleSuggest]: {
    params: SessionTitleSuggestParams;
    result: BridgeSessionTitleSuggestionResult;
  };
  [SERVE_CONTROL_EXT_METHODS.sessionTitleSuggestCancel]: {
    params: { requestId: string };
    result: { requestId: string; cancelled: boolean };
  };
  /** A title for the part of a conversation that the daemon sends. */
  [SERVE_CONTROL_EXT_METHODS.sessionChapterTitle]: {
    params: SessionChapterTitleParams;
    /** Null when the child has no fast model or the model did not help. */
    result: { title: string | null };
  };
  /** What the user was doing, for when they come back. */
  [SERVE_CONTROL_EXT_METHODS.sessionRecap]: {
    params: SessionRecapParams;
    result: BridgeSessionRecapResult;
  };
  /**
   * A side question: the model knows the conversation, which does not take up
   * the question or the answer. Later side questions do know them.
   */
  [SERVE_CONTROL_EXT_METHODS.sessionBtw]: {
    params: SessionBtwParams;
    /** Null when there is no answer. */
    result: { sessionId: string; answer: string | null };
  };
  /**
   * Answers once the text is complete. The text itself goes out in
   * `sessionGenerationEvent`.
   */
  [SERVE_CONTROL_EXT_METHODS.sessionGenerationStart]: {
    params: SessionGenerationParams;
    result: { sessionId: string; requestId: string } & GenerationOutcome;
  };
  [SERVE_CONTROL_EXT_METHODS.sessionGenerationCancel]: {
    params: { sessionId: string; requestId: string };
    result: { sessionId: string; requestId: string; cancelled: boolean };
  };
  /**
   * The same without a session, with `workspaceGenerationEvent`. Refused with
   * a `data.errorKind` of `fast_model_unavailable` or `reasoning_not_supported`
   * when the child cannot do what `modelPolicy` or `reasoningEffort` ask for.
   */
  [SERVE_CONTROL_EXT_METHODS.workspaceGenerationStart]: {
    params: WorkspaceGenerationParams;
    result: { requestId: string } & GenerationOutcome;
  };
  [SERVE_CONTROL_EXT_METHODS.workspaceGenerationCancel]: {
    params: { requestId: string };
    result: { requestId: string; cancelled: boolean };
  };
  /**
   * Saves a copy of the session as a side task of it and does not open it. A
   * running turn does not matter. Refused with a `data.errorKind` of
   * `session_not_found`.
   */
  [SERVE_CONTROL_EXT_METHODS.sessionSideTask]: {
    params: SessionSideTaskParams;
    result: SessionBranchResult;
  };
  /** What the user thinks of a turn, for the telemetry. */
  [SERVE_CONTROL_EXT_METHODS.sessionFeedback]: {
    params: { sessionId: string } & BridgeSessionFeedbackRequest;
    result: BridgeSessionFeedbackResult;
  };
}

export interface GenerationNotifications {
  /** The daemon drops an event after the result or a cancellation. */
  [CHILD_NOTIFICATIONS.sessionGenerationEvent]: {
    params: SessionGenerationEventParams;
  };
  [CHILD_NOTIFICATIONS.workspaceGenerationEvent]: {
    params: WorkspaceGenerationEventParams;
  };
  /** Not needed for an `initialDisplayName`, where the result says it all. */
  [CHILD_NOTIFICATIONS.titleUpdate]: { params: SessionTitleUpdate };
}

/** `manual` when the user chose the title. */
export type SessionTitleSource = 'manual' | 'auto';

export type SessionTitleParams =
  | {
      sessionId: string;
      /** At most 200 characters, like `initialDisplayName`. */
      displayName: string;
      titleSource: SessionTitleSource;
    }
  | {
      sessionId: string;
      /** An automatic title, only for a session that has none. */
      initialDisplayName: string;
    };

export interface SessionTitleResult {
  sessionId: string;
  /** The title from the request, also when it was not taken. */
  displayName: string;
  titleSource: SessionTitleSource;
  /** Whether the title is now that of the saved session. */
  persisted: boolean;
}

export type SessionTitleSuggestParams = {
  sessionId: string;
  /** For `sessionTitleSuggestCancel`. */
  requestId?: string;
  /** Authoritative archive state resolved for a cold/persisted session. */
  archiveState?: 'active' | 'archived';
  /** Underlying storage session id when standalone storage differs. */
  storageSessionId?: string;
};

export type BridgeSessionTitleSuggestionReason =
  | 'empty_history'
  | 'no_model'
  | 'no_client'
  | 'empty_result'
  | 'aborted'
  | 'rate_limited'
  | 'auth_error'
  | 'network_error'
  | 'timeout'
  | 'invalid_response'
  | 'model_error'
  | 'transcript_too_large';

export interface BridgeSessionTitleSuggestionResult {
  sessionId: string;
  title: string | null;
  /** Why there is no title. */
  reason?: BridgeSessionTitleSuggestionReason;
}

export type SessionChapterTitleParams = {
  sessionId: string;
  /** At most 48 KiB. */
  dialogue: string;
};

export type SessionRecapParams = {
  sessionId: string;
  /** Nobody asked for it: the last recap stays if nothing has changed. */
  trigger?: 'automatic';
};

export interface BridgeSessionRecapResult {
  sessionId: string;
  recap: string | null;
  outcome?:
    | 'success'
    | 'insufficient_context'
    | 'model_unavailable'
    | 'generation_failed'
    | 'cancelled';
  /** Changes with the part of the conversation that the recap is about. */
  contentVersion?: string;
}

export type SessionBtwParams = {
  sessionId: string;
  /** At most 4,096 characters. */
  question: string;
};

export type SessionGenerationParams = {
  sessionId: string;
  /** Chosen by the daemon, for the events and for a cancellation. */
  requestId: string;
  /** At most 32 KiB; as a side question at most 4,096 characters. */
  prompt: string;
  /**
   * `btw` makes it a side question, like `sessionBtw`. Without it the model
   * sees nothing but the prompt.
   */
  purpose?: 'btw';
};

export interface BridgeWorkspaceGenerationOptions {
  /** Fails rather than use another model than the fast one. */
  modelPolicy?: 'fast-only';
  reasoningEffort?: 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
}

export type WorkspaceGenerationParams = {
  requestId: string;
  /** At most 32 KiB. */
  prompt: string;
  purpose: 'text';
} & BridgeWorkspaceGenerationOptions;

export type BridgeGenerationModelSource = 'fast' | 'main';

export type GenerationResult = {
  model: string;
  modelSource: BridgeGenerationModelSource;
  inputTokens?: number;
  outputTokens?: number;
};

/** A cancellation is a result and not an error. */
export type GenerationOutcome =
  | (GenerationResult & { cancelled?: never })
  | { cancelled: true };

export type GenerationEvent =
  | { type: 'started'; model: string; modelSource: BridgeGenerationModelSource }
  /** The model thinks before it answers. */
  | { type: 'thinking' }
  /** `seq` counts from 0 and goes on after a reset. The text is not empty. */
  | { type: 'delta'; seq: number; text: string };

/** A reset discards text emitted by an earlier attempt. */
export type BtwGenerationEvent = GenerationEvent | { type: 'reset' };

export type SessionGenerationEventParams = {
  v: 1;
  sessionId: string;
  requestId: string;
  event: BtwGenerationEvent;
};

export type WorkspaceGenerationEventParams = {
  v: 1;
  requestId: string;
  event: GenerationEvent;
};

export type SessionTitleUpdate = {
  v: 1;
  sessionId: string;
  title: string;
  titleSource: SessionTitleSource;
  /**
   * With `auto`: the user asked for the title, so it also replaces one that is
   * `manual`.
   */
  explicitRename?: boolean;
};

export type SessionSideTaskParams = {
  sessionId: string;
  cwd: string;
  /** The child makes the title from it, or from the session's own. */
  name?: string;
};

/** A per-turn satisfied/not-satisfied mark bound for telemetry. */
export interface BridgeSessionFeedbackRequest {
  /** The turn's admitted prompt id — the daemon's per-turn identity. */
  promptId: string;
  rating: 'up' | 'down';
}

export interface BridgeSessionFeedbackResult {
  /**
   * False when the session workspace's `ui.enableUserFeedback` setting
   * suppresses collection; true once the event reached `logUserFeedback`.
   */
  recorded: boolean;
}
