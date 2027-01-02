/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SERVE_CONTROL_EXT_METHODS } from '../methods.js';

/**
 * What the daemon asks of the child for a session that the user talks to. The
 * session has tools of its own for that once its source is `default` with an
 * id that starts with `realtime_voice:`.
 */
export interface LiveRequests {
  /** The user has started to talk or has hung up. */
  [SERVE_CONTROL_EXT_METHODS.sessionLiveConversation]: {
    params: { sessionId: string; active: boolean };
    result: { sessionId: string; active: boolean };
  };
  /**
   * Adds what was said to the history, without a turn of the model. Refused
   * unless the user is talking.
   */
  [SERVE_CONTROL_EXT_METHODS.sessionLiveTranscript]: {
    params: SessionLiveTranscriptParams;
    result: {
      sessionId: string;
      /** How many entries. */
      persisted: number;
    };
  };
}

/** What such a session asks of the daemon when the model calls its tools. */
export interface LiveRequestsToDaemon {
  /** What is on the user's screen. */
  [SERVE_CONTROL_EXT_METHODS.liveCaptureScreenContext]: {
    params: LiveScreenContextCaptureInfo;
    result: LiveScreenContextCaptureResult;
  };
  /** The model reads the result as it is. */
  [SERVE_CONTROL_EXT_METHODS.liveTaskTool]: {
    params: LiveTaskToolRequestInfo;
    result: Record<string, unknown>;
  };
  [SERVE_CONTROL_EXT_METHODS.liveSpeakToUser]: {
    params: LiveSpeakToUserInfo;
    result: LiveSpeakToUserResult;
  };
}

export type SessionLiveTranscriptParams = {
  sessionId: string;
  /** At most 128, with 131,072 characters together. */
  entries: ReadonlyArray<{
    role: 'user' | 'assistant';
    /** Not empty, and at most 32,768 characters. */
    text: string;
  }>;
  /** The model that talks, at most 256 characters. */
  model: string;
};

export interface LiveScreenContextCaptureInfo {
  callerSessionId: string;
}

export interface LiveScreenContextCaptureResult {
  appName: string;
  windowTitle?: string;
  /** At most 32,000 characters. */
  accessibilityText: string;
  /**
   * A PNG or JPEG file, in the directory `qwen-live-appshot` of the system's
   * temporary directory. The child deletes it.
   */
  screenshotPath: string;
}

export const LIVE_TASK_TOOL_NAMES = [
  'list_threads',
  'read_thread',
  'wait_threads',
  'send_message_to_thread',
  'create_thread',
] as const;

export type LiveTaskToolName = (typeof LIVE_TASK_TOOL_NAMES)[number];

export interface LiveTaskToolRequestInfo {
  callerSessionId: string;
  name: LiveTaskToolName;
  arguments: Record<string, unknown>;
}

export interface LiveSpeakToUserInfo {
  callerSessionId: string;
  /** Not blank, and at most 32,000 characters. */
  message: string;
}

export type LiveSpeakToUserResult = {
  /** False when the user has hung up. */
  accepted: boolean;
};
