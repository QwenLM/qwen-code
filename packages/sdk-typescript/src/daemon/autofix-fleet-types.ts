/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type PrWatchAuditPhase =
  | 'idle'
  | 'queued'
  | 'open_ended'
  | 'adversarial'
  | 'real_verification'
  | 'findings_dispatched'
  | 'clean'
  | 'needs_human'
  | 'error';

export interface AutofixFleetAuditEntry {
  strict?: boolean;
  realEnv?: {
    status: 'passed' | 'failed' | 'blocked' | 'not_applicable' | 'inconclusive';
    evidence: string;
  };
  prKey: string;
  prNumber?: number;
  prUrl?: string;
  sessionId: string;
  workspaceCwd: string;
  phase: PrWatchAuditPhase;
  targetHeadSha?: string;
  auditedHeadSha?: string;
  openEndedCleanRounds: number;
  requiredCleanRounds: number;
  totalRounds: number;
  maxAuditRounds: number;
  /** True when the current audit head completed the configured audit pipeline, including the adversarial stage when enabled. */
  adversarialPassed: boolean;
  auditSessionId?: string;
  modelServiceId?: string;
  reasoningEffort?: 'low' | 'medium' | 'high' | 'max';
  lastVerdict?: 'clean' | 'findings' | 'inconclusive';
  lastFindingsSummary?: string;
  updatedAt: string;
}

export interface AutofixFleetCollisionGroupSummary {
  groupKey: string;
  prKeys: string[];
  sharedFiles: string[];
  activePrKey: string | null;
}

export interface AutofixFleetAuditTriggerResponse {
  ok: true;
  status: 'started' | 'queued' | 'already_running' | 'already_clean';
  auditSessionId?: string;
  prKey: string;
}
