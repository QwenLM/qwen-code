/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionSummary } from './types.js';

/** One content-search hit: the matching session plus an excerpt of the match. */
export interface DaemonSessionSearchMatch {
  session: DaemonSessionSummary;
  /** Short single-line excerpt of the first matching message or former title. */
  snippet: string;
  /** Present when the match came from a former title rather than transcript body. */
  matchField?: 'content' | 'title_history';
}

export interface DaemonSessionSearchResult {
  results: DaemonSessionSearchMatch[];
  /** Present when the native scanner hit its deadline and returned partial hits. */
  timedOut?: boolean;
  /** Present when older sessions were skipped by the per-workspace file cap. */
  truncated?: boolean;
}

export interface DaemonSessionSearchOptions {
  /**
   * Maximum matching sessions to return; the server rejects values outside
   * 1–50 with 400 `invalid_search_max_results`.
   */
  maxResults?: number;
  signal?: AbortSignal;
}
