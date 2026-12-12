/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  SessionUsageModelMetrics as SummaryMetrics,
  SessionUsageStatsSnapshot,
  SessionUsageTokens,
} from './tokenUsageTotals';

export interface SessionUsageModelMetrics extends SummaryMetrics {
  cacheHitUnknown?: boolean;
  tokensUnknown?: boolean;
  timingSamples?: Array<{
    at: number;
    source?: string;
    ttftMs: number;
    generationMs: number;
    outputTokens: number;
  }>;
  failures?: {
    byKind: Record<string, number>;
    recent: Array<{ at: number; source?: string; kind: string }>;
  };
}

export interface SessionUsageSource {
  id: string;
  name: string;
  type: string;
  tokens: SessionUsageTokens;
  cacheHitUnknown?: boolean;
}

export interface SessionUsageToolStats {
  count: number;
  success: number;
  fail: number;
  durationMs: number;
  /** Absent for daemons measuring every call; zero means no measurements. */
  measuredCount?: number;
  timing?: { attributedMs: number; overlapMs: number };
}

export interface SessionUsageStatsDetailSnapshot
  extends SessionUsageStatsSnapshot {
  models: Record<string, SessionUsageModelMetrics>;
  sources?: SessionUsageSource[];
  mainTokens?: SessionUsageTokens | null;
  tools: {
    totalCalls: number;
    totalSuccess: number;
    totalFail: number;
    totalDurationMs: number;
    byName?: Record<string, SessionUsageToolStats>;
    timingIncomplete?: boolean;
  };
  toolTimeNote?: 'includesApproval' | 'executionOnly';
  notices?: string[];
}
