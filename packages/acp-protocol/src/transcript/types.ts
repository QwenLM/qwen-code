/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type TranscriptFormat = 'managed' | 'harness' | 'legacy' | 'unknown';

export type ProjectedTitleSource = 'manual' | 'auto';

export interface ProjectedInlineData {
  mimeType: string;
  data: string;
}

export interface ProjectedFunctionCall {
  id?: string;
  name: string;
  args?: Record<string, unknown>;
}

export interface ProjectedFunctionResponse {
  id?: string;
  name: string;
  response?: Record<string, unknown>;
}

export interface ProjectedPart {
  text?: string;
  thought?: boolean;
  inlineData?: ProjectedInlineData;
  functionCall?: ProjectedFunctionCall;
  functionResponse?: ProjectedFunctionResponse;
}

export interface ProjectedContent {
  role: string;
  parts: ProjectedPart[];
}

export interface ProjectedUsageMetadata {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  cachedContentTokenCount?: number;
  totalTokenCount?: number;
}

export interface ProjectedToolCallResult {
  callId: string;
  status: 'success' | 'error';
  resultDisplay?: string;
  fileDiff?: string;
  filePath?: string;
  error?: { message: string };
}

/**
 * Legacy `ChatRecord`-compatible record emitted by the Harness transcript
 * projector. Intentionally free of runtime/kernel dependencies so both
 * `packages/core` and `packages/qwen` can share it.
 */
export interface ProjectedChatRecord {
  uuid: string;
  parentUuid: string | null;
  sessionId: string;
  timestamp: string;
  type: 'user' | 'assistant' | 'tool_result' | 'system';
  subtype?:
    | 'chat_compression'
    | 'slash_command'
    | 'session_approval_mode'
    | 'session_model'
    | 'custom_title';
  cwd: string;
  version: string;
  gitBranch?: string;
  promptId?: string;
  daemonPromptId?: string;
  model?: string;
  isSidechain?: boolean;
  agentId?: string;
  agentName?: string;
  agentColor?: string;
  forkedFrom?: {
    sessionId: string;
    messageUuid: string;
  };
  message?: ProjectedContent;
  usageMetadata?: ProjectedUsageMetadata;
  toolCallResult?: ProjectedToolCallResult;
  systemPayload?: Record<string, unknown>;
}

export interface ProjectedHarnessMetadata {
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly gitBranch?: string;
  readonly startTime?: string;
  readonly firstPrompt?: string;
  readonly lastPrompt?: string;
  readonly lastUserPromptAt?: string;
  readonly title?: string;
  readonly titleSource?: ProjectedTitleSource;
  readonly model?: string;
  readonly leafUuid?: string | null;
}

export interface ProjectedHarnessTranscript {
  readonly records: ProjectedChatRecord[];
  readonly metadata: ProjectedHarnessMetadata;
  readonly complete: boolean;
}

export interface ProjectHarnessTranscriptOptions {
  readonly fallbackSessionId?: string;
  readonly fallbackCwd?: string;
  readonly fallbackTimestampIso?: string;
}
