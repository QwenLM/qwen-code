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
