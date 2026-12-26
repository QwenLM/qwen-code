/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonTextTranscriptBlock,
  DaemonToolTranscriptBlock,
  DaemonTranscriptBlock,
  DaemonTranscriptTimingMeta,
  DaemonTranscriptToolPhaseBreakdown,
  DaemonTurnUsage,
} from '@qwen-code/sdk/daemon';

/**
 * One item of a trajectory window in wire order: either a materialized
 * transcript block or a timing frame sitting where the telemetry record that
 * produced it was written.
 *
 * Timing frames are kept out of the block stream on purpose. Paged replay emits
 * one per telemetry record with no pairing of its own, precisely so a page
 * boundary cannot separate a request from its timing; pairing happens here,
 * over a window that is contiguous by construction.
 */
export type TrajectoryEntry =
  | { kind: 'block'; block: DaemonTranscriptBlock; ambiguousCallId?: true }
  | {
      kind: 'timing';
      timing: DaemonTranscriptTimingMeta;
      /** Persisted record uuid of the telemetry record, when stamped. */
      recordId?: string;
    }
  /**
   * One round's token counts, kept at the position the daemon reported them.
   *
   * The reducer folds these onto the round's assistant block, and a round that
   * produced only a thought and tool calls has no assistant block of its own —
   * its counts sum into the previous round's. Reading the frame where it
   * arrived is what keeps each round's tokens on the round that spent them.
   */
  | {
      kind: 'usage';
      usage: DaemonTurnUsage;
      missingUsage?: 'input' | 'output' | 'both';
    }
  /**
   * Turn-level coarse/fine lifecycle phase timings and optional traceId
   * (Managed Agent). Kept out of the block stream so ordinary transcript
   * consumers ignore it.
   */
  | {
      kind: 'turnPhase';
      turnId?: string;
      phaseTimings?: TrajectoryTurnPhaseTimings;
      traceId?: string;
    }
  /**
   * Tool-level sanitized phase breakdown / traceId carried separately when
   * executor-measured `executionDurationMs` is absent, so missing measurements
   * are never fabricated into `durationMs`.
   */
  | {
      kind: 'toolPhase';
      callId: string;
      toolName?: string;
      phaseBreakdown?: DaemonTranscriptToolPhaseBreakdown;
      traceId?: string;
    };

export type TrajectoryEnvironmentStatus = 'ready' | 'failed';

/**
 * Turn-level lifecycle phase timings derived from recorded lifecycle timestamps
 * (P0) and sanitized backend turn-timing diagnostics (P1). Only recorded
 * non-negative measurements appear here; missing fields mean "not recorded",
 * never zero.
 */
export interface TrajectoryTurnPhaseTimings {
  wallMs?: number;
  dispatchWaitMs?: number;
  environmentProvisionMs?: number;
  environmentStartedAt?: number;
  environmentStatus?: TrajectoryEnvironmentStatus;
  claimWaitMs?: number;
  harnessQueueWaitMs?: number;
  harnessExecutionMs?: number;
  dispatchAttempts?: number;
}

/**
 * Recorded span of one row. Only values the daemon actually measured appear
 * here — a missing field means "not recorded", never "zero".
 */
export interface TrajectoryTiming {
  durationMs: number;
  /**
   * Epoch ms. Requests have one whenever their end was recorded; tool calls
   * only when the session recorded the call's start, which older sessions did
   * not.
   */
  startedAt?: number;
  /** Requests only: dispatch to first user-visible content. */
  ttftMs?: number;
  /** Requests only: request start to first user-visible content. */
  firstVisibleOffsetMs?: number;
}

/** What a subagent spent, rolled up onto the tool call that spawned it. */
export interface TrajectorySubagentSummary {
  requests: number;
  tools: number;
  /** Summed request durations; 0 when none were recorded. */
  requestMs: number;
}

interface TrajectoryRowBase {
  /**
   * Identity that survives re-projection and page prepends. Derived from
   * persisted record / call identity, never from array position.
   */
  key: string;
  turnIndex: number;
  /** 0 for the main session, 1 for anything a subagent produced. */
  depth: number;
  /** Main-session request this row belongs to, when one was recorded. */
  requestIndex?: number;
}

export interface TrajectoryUserRow extends TrajectoryRowBase {
  kind: 'user';
  block: DaemonTextTranscriptBlock;
}

export interface TrajectoryRequestRow extends TrajectoryRowBase {
  kind: 'request';
  /** `unknown` when the frame recorded no status. */
  status: 'ok' | 'error' | 'unknown';
  timing: TrajectoryTiming;
  model?: string;
  /** Folded from the round's assistant block; absent when none carried it. */
  usage?: DaemonTurnUsage;
  missingUsage?: 'input' | 'output' | 'both';
  recordId?: string;
  executionId?: string;
  responseId?: string;
  promptId?: string;
  /** Set when a subagent issued the request. */
  subagentId?: string;
  /** Tool call that spawned the subagent, when resolvable. */
  parentToolCallId?: string;
  /** Validated 32-char lowercase hex W3C traceId, when recorded. */
  traceId?: string;
}

export interface TrajectoryMessageRow extends TrajectoryRowBase {
  kind: 'message';
  block: DaemonTextTranscriptBlock;
  thought: boolean;
}

export interface TrajectoryToolRow extends TrajectoryRowBase {
  kind: 'tool';
  block: DaemonToolTranscriptBlock;
  /** The visible starts cannot establish a unique cross-turn origin. */
  ambiguousCallId?: true;
  /** Absent for an in-flight call, or a window with no timing frames. */
  timing?: TrajectoryTiming;
  toolStatus?: 'success' | 'error' | 'cancelled';
  /** Sanitized non-execution tool phase breakdown (ms), when recorded. */
  phaseBreakdown?: DaemonTranscriptToolPhaseBreakdown;
  /** Validated 32-char lowercase hex W3C traceId, when recorded. */
  traceId?: string;
  /** Present on a tool call that spawned a subagent. */
  subagentSummary?: TrajectorySubagentSummary;
}

/** Coarse lifecycle phase span (e.g. Managed environment provisioning). */
export interface TrajectoryPhaseRow extends TrajectoryRowBase {
  kind: 'phase';
  phase: 'environment';
  status: TrajectoryEnvironmentStatus;
  timing: Pick<TrajectoryTiming, 'durationMs'> & { startedAt: number };
  turnId?: string;
}

/** Shell output, permission prompts, status markers — carried, not paired. */
export interface TrajectoryOtherRow extends TrajectoryRowBase {
  kind: 'other';
  block: DaemonTranscriptBlock;
}

export type TrajectoryRow =
  | TrajectoryUserRow
  | TrajectoryRequestRow
  | TrajectoryMessageRow
  | TrajectoryToolRow
  | TrajectoryPhaseRow
  | TrajectoryOtherRow;

export interface TrajectoryTurn {
  /** 1-based within the loaded window; not a session-wide turn number. */
  index: number;
  /** Absent when the window starts inside the turn. */
  userRowKey?: string;
  rowKeys: string[];
  requestCount: number;
  /** Top-level tool rows; subagent tools are in the parent's summary. */
  toolCount: number;
  /** Summed main-session request durations; 0 when none were recorded. */
  requestMs: number;
  /** The window cut this turn's head off. */
  partial: boolean;
  /** Turn-level lifecycle phase timings, when recorded. */
  phaseTimings?: TrajectoryTurnPhaseTimings;
  /** Validated 32-char lowercase hex W3C traceId, when recorded. */
  traceId?: string;
}

export interface Trajectory {
  turns: TrajectoryTurn[];
  rows: TrajectoryRow[];
  rowIndexByKey: Map<string, number>;
}
