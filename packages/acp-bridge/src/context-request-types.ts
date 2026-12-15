/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type ServeSafeRequestProtocol =
  | 'openai'
  | 'openai_responses'
  | 'anthropic'
  | 'gemini'
  | 'unknown';

export type ServeSafeModelRequestOutcome =
  | 'in_flight'
  | 'success'
  | 'error'
  | 'cancelled';

export type ServeSafeRequestEntryKind =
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

export type ServeSafeRequestEntryRole =
  | 'system'
  | 'user'
  | 'assistant'
  | 'tool';

export type ServeSafeRequestEntryVisibility =
  | 'safe_excerpt'
  | 'metadata_only'
  | 'omitted';

export type ServeSafeRequestOmittedReason =
  | 'internal_instruction'
  | 'hidden_reasoning'
  | 'raw_tool_payload'
  | 'binary_media'
  | 'unclassified_part';

export interface ServeSafeRequestEntry {
  readonly order: number;
  readonly kind: ServeSafeRequestEntryKind;
  readonly role: ServeSafeRequestEntryRole;
  readonly visibility: ServeSafeRequestEntryVisibility;
  readonly omittedReason?: ServeSafeRequestOmittedReason;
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

export interface ServeSafeReportedRequestUsage {
  readonly promptTokens?: number;
  readonly cachedTokens?: number;
  readonly outputTokens?: number;
  readonly thoughtsTokens?: number;
}

export interface ServeSafeModelRequestSnapshot {
  readonly seq: number;
  readonly timestamp: number;
  readonly promptId: string;
  readonly model: string;
  readonly protocol: ServeSafeRequestProtocol;
  readonly outcome: ServeSafeModelRequestOutcome;
  readonly reportedUsage?: ServeSafeReportedRequestUsage;
  readonly estimatedTotalTokens: number;
  readonly totalEntryCount: number;
  readonly omittedEntryCount: number;
  readonly redactedEntryCount: number;
  readonly entriesTruncated: boolean;
  readonly entries: readonly ServeSafeRequestEntry[];
}

export type ServeCompressionEvidenceStatus =
  | 'ready'
  | 'awaiting_after_request'
  | 'missing_before_request'
  | 'before_evicted'
  | 'after_evicted';

export type ServeCompactionTriggerReason =
  | 'token_limit'
  | 'image_overflow'
  | 'payload_overflow'
  | 'manual';

export interface ServeSafeCompressionEvidenceRecord {
  readonly id: number;
  readonly timestamp: number;
  readonly triggerReason?: ServeCompactionTriggerReason;
  readonly originalTokenCount: number;
  readonly newTokenCount: number;
  readonly originalTokenCountIsEstimated?: boolean;
  readonly newTokenCountIsEstimated?: boolean;
  readonly beforeRequestSeq: number | null;
  readonly afterRequestSeq: number | null;
  readonly evidenceStatus: ServeCompressionEvidenceStatus;
}

export type ServeContextRequestsCaptureAction = 'enable' | 'disable' | 'clear';

export interface ServeSessionContextRequestsStatus {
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
  readonly requests: readonly ServeSafeModelRequestSnapshot[];
  readonly compressions: readonly ServeSafeCompressionEvidenceRecord[];
}
