/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { HistoryGap } from '../utils/conversation-chain.js';
import type { ChatRecord } from './chatRecordingService.js';
import type { PersistedTranscriptFileIdentity } from './session-transcript-index-cache.js';

export const SESSION_TRANSCRIPT_CURSOR_VERSION = 1 as const;

export interface SessionTranscriptCursorState {
  v: typeof SESSION_TRANSCRIPT_CURSOR_VERSION;
  sessionId: string;
  fileIdentity: PersistedTranscriptFileIdentity;
  snapshotSize: number;
  position: number;
  /** Omitted for legacy oldest-to-newest cursors. */
  direction?: 'backward';
  leafUuid: string;
  startTime: string;
  lastUpdated: string;
  replay?: unknown;
}

export interface SessionTranscriptReadPageOptions {
  cursor?: string;
  /** Start a forward page containing this navigation turn record. */
  atRecordId?: string;
  /** Freeze an explicit anchor to a turn-index snapshot. */
  snapshot?: string;
  /** Start a newest-to-oldest snapshot immediately before this active record. */
  beforeRecordId?: string;
  /** Start at the persisted tail and page newest-to-oldest. */
  direction?: 'backward';
  limit?: number;
  maxBytes?: number;
  signal?: AbortSignal;
  validateFirstRecord?: (record: ChatRecord) => boolean | Promise<boolean>;
  includeCurrentCursor?: boolean;
}

export interface SessionTranscriptRecordPage {
  sessionId: string;
  filePath: string;
  records: ChatRecord[];
  gaps: HistoryGap[];
  hasMore: boolean;
  direction?: 'backward';
  currentCursorState?: SessionTranscriptCursorState;
  nextCursorState?: SessionTranscriptCursorState;
  replay?: unknown;
  startTime: string;
  lastUpdated: string;
  branchPointsByAssistantUuid?: Readonly<Record<string, string>>;
  targetRecordId?: string;
  hasOlder?: boolean;
}
