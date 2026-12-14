/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export interface DaemonSessionTurnChapter {
  start: number;
  endExclusive: number;
  firstTurnId: string;
  lastTurnId: string;
  startTime?: string;
  endTime?: string;
  closed: boolean;
}

export interface DaemonSessionTurnChapterTitleRequest {
  firstTurnId: string;
  lastTurnId: string;
  chapterTimeZone: string;
}

export interface DaemonSessionTurnIndexPageOptions {
  snapshot?: string;
  start?: number;
  limit?: number;
  clientId?: string;
  chapterTimeZone?: string;
}

export interface DaemonSessionTurnIndexEntry {
  ordinal: number;
  turnId: string;
  kind: 'prompt' | 'realtime' | 'scheduled';
  promptId?: string;
  /** Canonical persisted identity for per-turn history queries. */
  historyPromptId?: string;
  timestamp?: string;
  label: string;
  detail?: string;
}

export interface DaemonSessionTurnIndexPage {
  v: 1;
  sessionId: string;
  snapshot: string;
  totalTurns: number;
  start: number;
  turns: DaemonSessionTurnIndexEntry[];
  chapters?: DaemonSessionTurnChapter[];
  startTime?: string;
  lastUpdated?: string;
}
