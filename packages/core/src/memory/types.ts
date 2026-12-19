/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

export const AUTO_MEMORY_TYPES = [
  'user',
  'feedback',
  'project',
  'reference',
] as const;

export type AutoMemoryType = (typeof AUTO_MEMORY_TYPES)[number];

export const AUTO_MEMORY_SCOPES = ['project', 'user', 'team'] as const;

export type AutoMemoryScope = (typeof AUTO_MEMORY_SCOPES)[number];

export const AUTO_MEMORY_TREE_CATEGORIES = [
  'basic_information',
  'hobbies',
  'communication_preference',
  'behavior_habit',
  'project_introduction',
  'tech_stack',
  'build_configuration',
  'dependency_configuration',
  'ide_configuration',
  'scm_configuration',
  'environment_configuration',
  'code_standard',
  'practice_standard',
  'testing_standard',
  'comment_standard',
  'tool_experience',
  'mcp_experience',
  'common_pitfall',
  'important_decision',
  'task_summary',
] as const;

export const AUTO_MEMORY_UNCATEGORIZED = 'uncategorized' as const;

export type AutoMemoryTreeCategory =
  (typeof AUTO_MEMORY_TREE_CATEGORIES)[number];

export type AutoMemoryTreeCategoryKey =
  | AutoMemoryTreeCategory
  | typeof AUTO_MEMORY_UNCATEGORIZED;

export const AUTO_MEMORY_SCHEMA_VERSION = 1;

export interface AutoMemorySourceRef {
  sessionId?: string;
  recordedAt: string;
  messageIds?: string[];
}

export interface AutoMemoryMetadata {
  version: typeof AUTO_MEMORY_SCHEMA_VERSION;
  createdAt: string;
  updatedAt: string;
  lastExtractionAt?: string;
  lastExtractionSessionId?: string;
  lastExtractionTouchedTopics?: AutoMemoryType[];
  lastExtractionStatus?: 'updated' | 'noop';
  lastDreamAt?: string;
  lastDreamSessionId?: string;
  lastDreamTouchedTopics?: AutoMemoryType[];
  lastDreamStatus?: 'updated' | 'noop';
  lastDreamLibraryFingerprint?: string;
  lastDreamActiveTopicCount?: number;
  lastDreamAttemptAt?: string;
  consecutiveDreamFailures?: number;
  lastDreamFailedFingerprint?: string;
  recentSessionIdsSinceDream?: string[];
  /**
   * Outcome of the one-time import from the pre-injective (`sanitizeCwd`) key.
   * Recorded for both outcomes so a later read never re-imports a shared
   * legacy directory; a timestamp cannot stand in for this because the
   * scaffold writes `meta.json` and the cursor from the same instant.
   */
  legacyMemoryImport?: 'imported' | 'empty';
  /**
   * High-water ISO timestamp recorded when the one-time legacy import (or a
   * later `/memory migrate-worktree` reconciliation of the legacy directory)
   * completed. Used to detect subsequent writes to the legacy directory (e.g.
   * after a CLI rollback or mixed-version session) without false positives.
   */
  legacyMemoryImportedAt?: string;
}

export type UserAutoMemoryDreamStatus =
  | 'idle'
  | 'pending'
  | 'running'
  | 'updated'
  | 'noop'
  | 'failed'
  | 'cancelled';

export type UserAutoMemoryPendingReason = 'dirty_mutations' | 'document_limit';

export type UserAutoMemoryCompactionReason =
  | 'oversized_bodies'
  | 'index_omissions'
  | 'topic_growth';

export type UserAutoMemorySchedulingReason =
  | UserAutoMemoryPendingReason
  | UserAutoMemoryCompactionReason;

export interface UserAutoMemoryMetadata {
  version: typeof AUTO_MEMORY_SCHEMA_VERSION;
  createdAt: string;
  updatedAt: string;
  lastDreamAt?: string;
  lastAttemptAt?: string;
  lastDreamLibraryFingerprint?: string;
  lastDreamActiveTopicCount?: number;
  consecutiveFailures?: number;
  lastFailedFingerprint?: string;
  dirtyMutations: number;
  status: UserAutoMemoryDreamStatus;
  /**
   * Legacy pending reason strictly validated by older releases
   * (`dirty_mutations` | `document_limit`). Compaction-pressure reasons live
   * in `compactionReason` so older instances reading the shared
   * `user-memory-meta.json` never treat it as corrupted and reset it.
   */
  pendingReason?: UserAutoMemoryPendingReason;
  compactionReason?: UserAutoMemoryCompactionReason;
}

export interface AutoMemoryExtractCursor {
  sessionId?: string;
  processedOffset?: number;
  projectIndexRebuildPending?: true;
  sessions?: Record<string, { processedOffset?: number; updatedAt: string }>;
  updatedAt: string;
}
