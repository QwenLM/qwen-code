/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type DaemonAutofixCiMode =
  | 'triage_only'
  | 'draft_pr'
  | 'draft_pr_and_watch';

export type DaemonAutofixCiFixStrategy =
  | 'fix_or_revert'
  | 'fix_only'
  | 'revert_only';

export type DaemonAutofixCiHealth =
  | 'unknown'
  | 'healthy'
  | 'failing'
  | 'fixing'
  | 'waiting';

export type DaemonAutofixCiProbeAction =
  | 'healthy'
  | 'waiting'
  | 'superseded'
  | 'rerun_infra'
  | 'deduped_remote_pr'
  | 'deduped_max_open_prs'
  | 'deduped_cooldown'
  | 'fix'
  | 'reconcile';

export interface DaemonAutofixCiConfig {
  enabled: boolean;
  branch: string;
  workflows: string[];
  ignoreWorkflows: string[];
  pollIntervalMinutes: number;
  mode: DaemonAutofixCiMode;
  fixStrategy: DaemonAutofixCiFixStrategy;
  maxOpenFixPrs: number;
  maxChangedFiles: number;
  maxNetLines: number;
  protectedPaths: string[];
  autoRerunInfra: boolean;
  infraFailurePatterns: string[];
  pushRemote: string;
  closeStaleDraftOnGreen: boolean;
}

export interface DaemonAutofixCiConfigPatch {
  enabled?: boolean;
  branch?: string;
  workflows?: string[];
  ignoreWorkflows?: string[];
  pollIntervalMinutes?: number;
  mode?: DaemonAutofixCiMode;
  fixStrategy?: DaemonAutofixCiFixStrategy;
  maxOpenFixPrs?: number;
  maxChangedFiles?: number;
  maxNetLines?: number;
  autoRerunInfra?: boolean;
  infraFailurePatterns?: string[];
  pushRemote?: string;
  closeStaleDraftOnGreen?: boolean;
}

export interface DaemonAutofixCiOpenFixPr {
  number: number;
  url: string;
  headRefName: string;
  sig12: string;
  runId: number;
  baseSha: string;
  createdAt: string;
  strategy: 'fix' | 'revert';
  workflowName?: string;
}

export interface DaemonAutofixCiAttempt {
  sig12: string;
  signatureKey: string;
  headSha: string;
  runId: number;
  status: 'prepared' | 'triage_only' | 'published' | 'rerun_infra' | 'refused';
  at: string;
  prNumber?: number;
  prUrl?: string;
  reason?: string;
}

export interface DaemonAutofixCiProbeSummary {
  action: DaemonAutofixCiProbeAction;
  actionable: boolean;
  branch: string;
  tipSha: string;
  lastGreenSha: string | null;
  checkedAt: string;
  reason: string;
  rerunApplied?: boolean;
  failure?: {
    runId: number;
    runAttempt: number;
    runUrl: string;
    workflowName: string;
    headSha: string;
    signatureKey: string;
    sig12: string;
    allInfra: boolean;
    failedJobs: Array<{
      id: number;
      name: string;
      conclusion: string;
      failedStep: string;
      htmlUrl: string;
      infraMatched: boolean;
      locus: string;
    }>;
  };
  existingPr?: {
    number: number;
    url: string;
    headRefName: string;
    isDraft: boolean;
  };
  staleDraftPrs?: Array<{
    number: number;
    url: string;
    headRefName: string;
    sig12: string | null;
  }>;
}

export interface DaemonAutofixCiStatus {
  v: 1;
  available: boolean;
  reason?:
    | 'not-a-repository'
    | 'unconfigured-remote'
    | 'workspace-not-repo-root';
  host?: string;
  owner?: string;
  repo?: string;
  branch?: string;
  health: DaemonAutofixCiHealth;
  config: DaemonAutofixCiConfig;
  lastProbe: DaemonAutofixCiProbeSummary | null;
  openFixPrs: DaemonAutofixCiOpenFixPr[];
  recentAttempts: DaemonAutofixCiAttempt[];
}

export interface DaemonAutofixCiProbeRequest {
  branch?: string;
  applyRerun?: boolean;
  force?: boolean;
}

export interface DaemonAutofixCiProbeResponse {
  v: 1;
  probe: DaemonAutofixCiProbeSummary;
  status: DaemonAutofixCiStatus;
}
