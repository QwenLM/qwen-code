/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SessionUsageExecutionSpan } from '../artifacts/tokenUsageTotals';

export type ManagedTurnTimelineAvailability =
  | 'available'
  | 'partial'
  | 'not_recorded';

export type ManagedTurnTimelineSpanKind = 'model' | 'tool' | 'agent' | 'wait';

export type ManagedTurnTimelineSpanCategory =
  | 'model_call'
  | 'model_hook'
  | 'model_compression'
  | 'tool_call'
  | 'child_agent'
  | 'workflow'
  | 'approval_wait'
  | 'setup_or_queue'
  | (string & {});

export interface ManagedTurnTimelineSpan {
  readonly id: string;
  readonly kind: ManagedTurnTimelineSpanKind;
  readonly category?: ManagedTurnTimelineSpanCategory;
  readonly label?: string;
  readonly agentId?: string;
  readonly turnId?: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly inferred?: boolean;
}

export interface ManagedTurnTimelineTurnSummary {
  readonly turnId: string;
  readonly status: string;
  readonly createdAt: number;
  readonly completedAt: number | null;
  readonly wallMs: number | null;
  readonly setupWaitMs: number | null;
  readonly approvalWaitMs: number | null;
  readonly workMs: number | null;
}

export interface ManagedTurnTimelineSnapshot {
  readonly schemaVersion: 1;
  readonly sessionId: string;
  readonly availability: ManagedTurnTimelineAvailability;
  readonly coverageReasons: readonly string[];
  readonly truncated: boolean;
  readonly spans: readonly ManagedTurnTimelineSpan[];
  readonly turns: readonly ManagedTurnTimelineTurnSummary[];
}

export interface ManagedPlatformWaitSummary {
  readonly availability: ManagedTurnTimelineAvailability;
  readonly coverageReasons: readonly string[];
  readonly truncated: boolean;
  readonly turnCount: number;
  readonly completedTurnCount: number;
  readonly totalWallMs: number | null;
  readonly totalSetupWaitMs: number | null;
  readonly totalApprovalWaitMs: number | null;
  readonly totalWorkMs: number | null;
  readonly latestTurn: ManagedTurnTimelineTurnSummary | null;
  readonly turns: readonly ManagedTurnTimelineTurnSummary[];
}

export interface ManagedUsageTimelineProjection {
  readonly executionSpans: readonly SessionUsageExecutionSpan[];
  readonly executionSpansTruncated: boolean;
  readonly platformWaitSummary: ManagedPlatformWaitSummary;
}

export interface ManagedUsageTimelineLabels {
  readonly setupOrQueue?: string;
  readonly approvalWait?: string;
  readonly modelHook?: string;
  readonly modelCompression?: string;
  readonly childAgent?: string;
  readonly workflow?: string;
}
