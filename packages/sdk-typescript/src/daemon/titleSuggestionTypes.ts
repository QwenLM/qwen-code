/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type DaemonSessionTitleSuggestionReason =
  | 'empty_history'
  | 'no_model'
  | 'no_client'
  | 'empty_result'
  | 'aborted'
  | 'model_error'
  | 'transcript_too_large';

export interface DaemonSessionTitleSuggestionResult {
  sessionId: string;
  title: string | null;
  reason?: DaemonSessionTitleSuggestionReason;
}

export interface DaemonSessionTitleSuggestionOptions {
  signal?: AbortSignal;
  clientId?: string;
}
