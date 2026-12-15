/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type DaemonSafeRequestProtocol =
  | 'openai'
  | 'openai_responses'
  | 'anthropic'
  | 'gemini'
  | 'unknown';

export type DaemonSafeModelRequestOutcome =
  | 'in_flight'
  | 'success'
  | 'error'
  | 'cancelled';

export type DaemonSafeRequestEntryKind =
  | 'system_instruction'
  | 'tool_declarations'
  | 'system_context'
  | 'compaction_summary'
  | 'compaction_bridge'
  | 'user_message'
  | 'assistant_message'
  | 'hidden_reasoning'
  | 'tool_call'
  | 'tool_result'
  | 'media_attachment'
  | 'other_omitted';

export type DaemonSafeRequestEntryRole =
  | 'system'
  | 'user'
  | 'assistant'
  | 'tool';

export type DaemonSafeRequestEntryVisibility =
  | 'safe_excerpt'
  | 'metadata_only'
  | 'omitted';

export type DaemonSafeRequestOmittedReason =
  | 'internal_instruction'
  | 'hidden_reasoning'
  | 'raw_tool_payload'
  | 'binary_media'
  | 'unclassified_part';

export interface DaemonSafeRequestEntry {
  readonly order: number;
  readonly kind: DaemonSafeRequestEntryKind;
  readonly role: DaemonSafeRequestEntryRole;
  readonly visibility: DaemonSafeRequestEntryVisibility;
  readonly omittedReason?: DaemonSafeRequestOmittedReason;
  readonly estimatedTokens: number;
  readonly fingerprint: string;
  readonly excerpt?: string;
  readonly charCount?: number;
  readonly truncated?: boolean;
  readonly redacted?: boolean;
  readonly toolName?: string;
  readonly toolCount?: number;
  readonly toolNames?: readonly string[];
  readonly argKeys?: readonly string[];
  readonly toolOutcome?: 'ok' | 'error' | 'unknown';
  readonly mimeType?: string;
}

export interface DaemonSafeReportedRequestUsage {
  readonly promptTokens?: number;
  readonly cachedTokens?: number;
  readonly outputTokens?: number;
  readonly thoughtsTokens?: number;
}

export interface DaemonSafeModelRequestSnapshot {
  readonly seq: number;
  readonly timestamp: number;
  readonly promptId: string;
  readonly model: string;
  readonly protocol: DaemonSafeRequestProtocol;
  readonly outcome: DaemonSafeModelRequestOutcome;
  readonly reportedUsage?: DaemonSafeReportedRequestUsage;
  readonly estimatedTotalTokens: number;
  readonly totalEntryCount: number;
  readonly omittedEntryCount: number;
  readonly redactedEntryCount: number;
  readonly entriesTruncated: boolean;
  readonly entries: readonly DaemonSafeRequestEntry[];
}

export type DaemonCompressionEvidenceStatus =
  | 'ready'
  | 'awaiting_after_request'
  | 'missing_before_request'
  | 'before_evicted'
  | 'after_evicted';

export type DaemonCompactionTriggerReason =
  | 'token_limit'
  | 'image_overflow'
  | 'payload_overflow'
  | 'manual';

export interface DaemonSafeCompressionEvidenceRecord {
  readonly id: number;
  readonly timestamp: number;
  readonly triggerReason?: DaemonCompactionTriggerReason;
  readonly originalTokenCount: number;
  readonly newTokenCount: number;
  readonly originalTokenCountIsEstimated?: boolean;
  readonly newTokenCountIsEstimated?: boolean;
  readonly beforeRequestSeq: number | null;
  readonly afterRequestSeq: number | null;
  readonly evidenceStatus: DaemonCompressionEvidenceStatus;
}

export type DaemonContextRequestsCaptureAction = 'enable' | 'disable' | 'clear';

export interface DaemonSessionContextRequestsStatus {
  readonly v: 1;
  readonly sessionId: string;
  readonly available: boolean;
  readonly unavailableReason?: 'unsupported_backend' | 'session_closed';
  readonly enabled: boolean;
  readonly enabledAt?: number;
  readonly captureBoundary: 'pre_provider_adapter';
  readonly limits: {
    readonly maxRequests: number;
    readonly maxEntriesPerRequest: number;
    readonly maxPreviewChars: number;
    readonly maxSessionBytes: number;
  };
  readonly truncated: boolean;
  readonly estimatedMemoryBytes: number;
  readonly requests: readonly DaemonSafeModelRequestSnapshot[];
  readonly compressions: readonly DaemonSafeCompressionEvidenceRecord[];
}
