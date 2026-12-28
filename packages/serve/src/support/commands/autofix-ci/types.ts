/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const AUTOFIX_CI_MARKER_VERSION = 'v1';
export const AUTOFIX_CI_BRANCH_PREFIX = 'autofix-ci/';

export type CiGuardMode = 'triage_only' | 'draft_pr' | 'draft_pr_and_watch';
export type CiGuardFixStrategy = 'fix_or_revert' | 'fix_only' | 'revert_only';

export interface CiGuardConfig {
  enabled: boolean;
  branch: string;
  workflows: string[];
  ignoreWorkflows: string[];
  pollIntervalMinutes: number;
  mode: CiGuardMode;
  fixStrategy: CiGuardFixStrategy;
  maxOpenFixPrs: number;
  maxChangedFiles: number;
  maxNetLines: number;
  protectedPaths: string[];
  autoRerunInfra: boolean;
  infraFailurePatterns: string[];
  pushRemote: string;
  closeStaleDraftOnGreen: boolean;
}

export const DEFAULT_PROTECTED_PATHS: readonly string[] = [
  '.github/workflows/**',
];

export const DEFAULT_CI_GUARD_CONFIG: CiGuardConfig = {
  enabled: false,
  branch: '',
  workflows: [],
  ignoreWorkflows: [],
  pollIntervalMinutes: 10,
  mode: 'draft_pr',
  fixStrategy: 'fix_or_revert',
  maxOpenFixPrs: 1,
  maxChangedFiles: 10,
  maxNetLines: 300,
  protectedPaths: [...DEFAULT_PROTECTED_PATHS],
  autoRerunInfra: true,
  infraFailurePatterns: [],
  pushRemote: 'auto',
  closeStaleDraftOnGreen: true,
};

export const CI_GUARD_LIMITS = {
  minPollIntervalMinutes: 5,
  maxPollIntervalMinutes: 1440,
  minMaxOpenFixPrs: 1,
  maxMaxOpenFixPrs: 3,
  minMaxChangedFiles: 1,
  maxMaxChangedFiles: 50,
  minMaxNetLines: 20,
  maxMaxNetLines: 2000,
  maxAttemptsPerSignature: 2,
  signatureCooldownMs: 60 * 60 * 1000,
  maxSuspectCommits: 20,
} as const;

export interface CiWorkflowRun {
  id: number;
  name: string;
  workflowId?: number;
  workflowPath?: string;
  headSha: string;
  headBranch: string;
  event: string;
  status: string;
  conclusion: string | null;
  runAttempt: number;
  htmlUrl: string;
  createdAt: string;
  updatedAt: string;
}

export interface CiRunStep {
  name: string;
  status: string;
  conclusion: string | null;
  number: number;
}

export interface CiRunJob {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  htmlUrl: string;
  steps: CiRunStep[];
}

export interface CiOpenPr {
  number: number;
  title: string;
  url: string;
  isDraft: boolean;
  headRefName: string;
  baseRefName: string;
  headRefOid: string;
  body: string;
  authorLogin?: string;
  authorAssociation?: string;
}

export interface CiFailureSummary {
  runId: number;
  runAttempt: number;
  runUrl: string;
  workflowName: string;
  workflowId?: number;
  workflowPath?: string;
  headSha: string;
  failedJobs: Array<{
    id: number;
    name: string;
    conclusion: string;
    failedStep: string;
    htmlUrl: string;
    infraMatched: boolean;
    infraPatterns: string[];
    locus: string;
  }>;
  signatureKey: string;
  sig12: string;
  allInfra: boolean;
}

export type ProbeAction =
  | 'healthy'
  | 'waiting'
  | 'superseded'
  | 'rerun_infra'
  | 'deduped_remote_pr'
  | 'deduped_max_open_prs'
  | 'deduped_cooldown'
  | 'fix'
  | 'reconcile';

export interface ProbeResult {
  action: ProbeAction;
  actionable: boolean;
  host: string;
  owner: string;
  repo: string;
  branch: string;
  tipSha: string;
  lastGreenSha: string | null;
  checkedAt: string;
  reason: string;
  failure?: CiFailureSummary;
  rerunApplied?: boolean;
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

export interface RecordedAttempt {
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

export interface RecordedOpenFixPr {
  number: number;
  url: string;
  headRefName: string;
  sig12: string;
  runId: number;
  baseSha: string;
  createdAt: string;
  strategy: 'fix' | 'revert';
  workflowName?: string;
  workflowId?: number;
  workflowPath?: string;
}

export interface AutofixCiState {
  version: 1;
  host: string;
  owner: string;
  repo: string;
  branch: string;
  remote: string;
  lastProbe?: ProbeResult;
  /** Latest active worktree prepared by `prepare` for a signature. */
  activeWorktree?: {
    path: string;
    sig12: string;
    signatureKey: string;
    runId: number;
    runUrl: string;
    workflowName: string;
    workflowId?: number;
    workflowPath?: string;
    baseSha: string;
    lastGreenSha: string | null;
    briefPath: string;
    logPath: string;
    preparedAt: string;
    gitUserConfigFingerprint?: string;
    verification?: {
      baseSha: string;
      headSha: string;
      reproCommand: string;
      verifyCommand: string;
      verifiedAt: string;
    };
  };
  /** Run ids already re-run once for infrastructure failures. */
  rerunRunIds: number[];
  /** Signature attempt history (capped to recent entries). */
  attempts: RecordedAttempt[];
  /** Draft PRs opened by this guard. */
  openFixPrs: RecordedOpenFixPr[];
}

export interface PrepareResult {
  branch: string;
  host: string;
  owner: string;
  repo: string;
  sig12: string;
  signatureKey: string;
  runId: number;
  runUrl: string;
  workflowName: string;
  baseSha: string;
  lastGreenSha: string | null;
  worktreePath: string;
  briefPath: string;
  logPath: string;
  suspectCommits: Array<{ sha: string; subject: string }>;
}

export interface PublishResult {
  published: true;
  prNumber: number;
  prUrl: string;
  draft: true;
  branchName: string;
  pushRemote: string;
  sig12: string;
  strategy: 'fix' | 'revert';
  changedFiles: number;
  netLines: number;
  handoffCommand?: string;
}

export interface ReconcileResult {
  branch: string;
  tipSha: string;
  closedPrs: Array<{ number: number; url: string; headRefName: string }>;
  skippedPrs: Array<{ number: number; url: string; reason: string }>;
}

export interface CiGuardStatusResult {
  host: string;
  owner: string;
  repo: string;
  branch: string;
  config: CiGuardConfig;
  stateExists: boolean;
  health: 'unknown' | 'healthy' | 'failing' | 'fixing' | 'waiting';
  lastProbe: ProbeResult | null;
  activeWorktree: AutofixCiState['activeWorktree'] | null;
  openFixPrs: RecordedOpenFixPr[];
  recentAttempts: RecordedAttempt[];
}
