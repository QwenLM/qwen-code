/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { CommandModule } from 'yargs';
import { atomicWriteFileSync } from '@qwen-code/qwen-code-core/utils/atomicFileWrite.js';
import { writeStdoutLine } from '../../utils/stdioHelpers.js';
import {
  AutofixCiRefusal,
  ciRefusalLine,
  withCiRefusalHandler,
  type CiRefusalCode,
} from './refusal.js';
import {
  classifyInfraFailure,
  computeFailureSignature,
  extractFailureLocus,
  extractSigFromPr,
  isTrustedAutofixCiPr,
  parseAutofixCiMarker,
  prMatchesSignature,
} from './signature.js';
import {
  assertValidGitRefName,
  autofixCiPaths,
  detectLocalDefaultBranch,
  detectPersistedStateBranch,
  loadCiGuardConfig,
  readCiStateForRepoOrRefuse,
  resolveGitHubRepo,
  resolveWorkspaceRoot,
  withCiGuardLock,
  writeCiState,
} from './state.js';
import { GitHubActionsCiProvider, type CiGuardProvider } from './provider.js';
import {
  CI_GUARD_LIMITS,
  type AutofixCiState,
  type CiFailureSummary,
  type CiGuardConfig,
  type CiOpenPr,
  type CiRunJob,
  type CiWorkflowRun,
  type ProbeResult,
  type RecordedOpenFixPr,
} from './types.js';

const FAILED_CONCLUSIONS = new Set(['failure', 'timed_out', 'startup_failure']);
const GREEN_CONCLUSIONS = new Set(['success', 'neutral', 'skipped']);
const LOG_FETCH_CONCURRENCY = 4;
const GATE_TRANSIENT_REFUSALS = new Set<CiRefusalCode>(['busy']);

export interface ProbeOptions {
  cwd?: string;
  repo?: string;
  host?: string;
  branch?: string;
  applyRerun?: boolean;
  force?: boolean;
  respectPollInterval?: boolean;
  provider?: CiGuardProvider;
  env?: Readonly<NodeJS.ProcessEnv>;
}

export function matchesWorkflowFilter(
  workflowName: string,
  allowlist: readonly string[],
  denylist: readonly string[],
): boolean {
  const lower = workflowName.trim().toLowerCase();
  if (denylist.some((entry) => entry.trim().toLowerCase() === lower)) {
    return false;
  }
  if (allowlist.length === 0) return true;
  return allowlist.some((entry) => entry.trim().toLowerCase() === lower);
}

export function sortRunsNewestFirst(
  runs: readonly CiWorkflowRun[],
): CiWorkflowRun[] {
  return [...runs].sort((a, b) => {
    const timeDiff = Date.parse(b.createdAt) - Date.parse(a.createdAt);
    if (Number.isFinite(timeDiff) && timeDiff !== 0) return timeDiff;
    return b.id - a.id;
  });
}

export function isSettledGreenRun(run: CiWorkflowRun | undefined): boolean {
  return (
    run !== undefined &&
    run.status === 'completed' &&
    run.conclusion !== null &&
    GREEN_CONCLUSIONS.has(run.conclusion)
  );
}

export function isSettledFailedRun(run: CiWorkflowRun | undefined): boolean {
  return (
    run !== undefined &&
    run.status === 'completed' &&
    run.conclusion !== null &&
    FAILED_CONCLUSIONS.has(run.conclusion)
  );
}

export function workflowGroupKey(
  run: Pick<CiWorkflowRun, 'workflowId' | 'workflowPath' | 'name'>,
): string {
  if (
    typeof run.workflowId === 'number' &&
    Number.isSafeInteger(run.workflowId) &&
    run.workflowId > 0
  ) {
    return `id:${run.workflowId}`;
  }
  const path = run.workflowPath?.trim();
  if (path) {
    return `path:${path.toLowerCase()}`;
  }
  return `name:${run.name}`;
}

export async function fetchTipAndBranchRuns(input: {
  provider: CiGuardProvider;
  host: string;
  owner: string;
  repo: string;
  branch: string;
  tipSha: string;
  perPage?: number;
}): Promise<{ runs: CiWorkflowRun[]; tipComplete: boolean }> {
  const history = await input.provider.listBranchRuns({
    host: input.host,
    owner: input.owner,
    repo: input.repo,
    branch: input.branch,
    perPage: input.perPage ?? 40,
  });
  let tipRuns: CiWorkflowRun[] = [];
  let tipComplete = true;
  const hasTipListing = Boolean(input.provider.listTipRuns);
  if (input.provider.listTipRuns) {
    const res = await input.provider.listTipRuns({
      host: input.host,
      owner: input.owner,
      repo: input.repo,
      branch: input.branch,
      headSha: input.tipSha,
    });
    tipRuns = res.runs;
    tipComplete = res.complete;
  }
  const byId = new Map<number, CiWorkflowRun>();
  for (const run of history) {
    // When a SHA-specific tip listing exists it is the sole source of truth
    // for tip runs; branch-history entries for the tip may be stale or overlap.
    if (hasTipListing && run.headSha === input.tipSha) continue;
    byId.set(run.id, run);
  }
  for (const run of tipRuns) byId.set(run.id, run);
  return { runs: sortRunsNewestFirst([...byId.values()]), tipComplete };
}

export function findMatchingTipRunsForWorkflow(
  runs: readonly CiWorkflowRun[],
  tipSha: string,
  target: string | { name: string; workflowId?: number; workflowPath?: string },
): CiWorkflowRun[] {
  const name = typeof target === 'string' ? target : target.name;
  const workflowId = typeof target === 'string' ? undefined : target.workflowId;
  const workflowPath =
    typeof target === 'string' ? undefined : target.workflowPath?.trim();
  const latestByGroup = new Map<string, CiWorkflowRun>();
  for (const run of sortRunsNewestFirst(runs)) {
    if (run.headSha !== tipSha) continue;
    const key = workflowGroupKey(run);
    if (!latestByGroup.has(key)) latestByGroup.set(key, run);
  }
  const tipEntries = [...latestByGroup.values()];
  if (workflowId !== undefined) {
    const anyHasId = tipEntries.some((r) => r.workflowId !== undefined);
    if (anyHasId) {
      return tipEntries.filter((r) => r.workflowId === workflowId);
    }
  }
  if (workflowPath) {
    const anyHasPath = tipEntries.some((r) => Boolean(r.workflowPath?.trim()));
    if (anyHasPath) {
      const targetPath = workflowPath.toLowerCase();
      return tipEntries.filter(
        (r) => r.workflowPath?.trim().toLowerCase() === targetPath,
      );
    }
  }
  return tipEntries.filter((r) => r.name === name);
}

export function findNewestTipRunForWorkflow(
  runs: readonly CiWorkflowRun[],
  tipSha: string,
  target: string | { name: string; workflowId?: number; workflowPath?: string },
): CiWorkflowRun | undefined {
  return findMatchingTipRunsForWorkflow(runs, tipSha, target)[0];
}

export interface WorkflowIdentity {
  name: string;
  workflowId?: number;
  workflowPath?: string;
}

export function resolveDraftOriginatingWorkflow(input: {
  pr: Pick<CiOpenPr, 'number' | 'body'>;
  openFixPrs: readonly RecordedOpenFixPr[];
  runs: readonly CiWorkflowRun[];
  workflowByRunId?: ReadonlyMap<number, WorkflowIdentity>;
}): WorkflowIdentity | null {
  const marker = parseAutofixCiMarker(input.pr.body);
  const stateEntry = input.openFixPrs.find(
    (entry) => entry.number === input.pr.number,
  );
  const runId = marker?.runId ?? stateEntry?.runId ?? null;
  const fromLookup =
    runId !== null ? input.workflowByRunId?.get(runId) : undefined;
  const fromRuns =
    runId !== null ? input.runs.find((entry) => entry.id === runId) : undefined;
  const name =
    marker?.workflowName?.trim() ||
    stateEntry?.workflowName?.trim() ||
    fromLookup?.name?.trim() ||
    fromRuns?.name?.trim() ||
    '';
  if (!name) return null;
  const workflowId =
    marker?.workflowId ??
    stateEntry?.workflowId ??
    fromLookup?.workflowId ??
    fromRuns?.workflowId;
  const workflowPath =
    stateEntry?.workflowPath?.trim() ||
    fromLookup?.workflowPath?.trim() ||
    fromRuns?.workflowPath?.trim() ||
    undefined;
  return {
    name,
    ...(workflowId !== undefined ? { workflowId } : {}),
    ...(workflowPath ? { workflowPath } : {}),
  };
}

/**
 * Resolves originating workflow identities for draft PRs whose runId aged out
 * of the recent branch-run window or needs disambiguation across same-name
 * workflows. Returns a `runId -> WorkflowIdentity` map only so fetched runs
 * can never pollute tip-recovery evaluation.
 */
export async function resolveMissingDraftWorkflowNames(input: {
  prs: ReadonlyArray<Pick<CiOpenPr, 'number' | 'body'>>;
  openFixPrs: readonly RecordedOpenFixPr[];
  runs: readonly CiWorkflowRun[];
  tipSha?: string;
  provider: CiGuardProvider;
  host: string;
  owner: string;
  repo: string;
}): Promise<Map<number, WorkflowIdentity>> {
  const resolved = new Map<number, WorkflowIdentity>();
  if (!input.provider.getWorkflowRun) return resolved;
  const ambiguousNames = new Set<string>();
  if (input.tipSha) {
    const groupsByName = new Map<string, Set<string>>();
    for (const run of input.runs) {
      if (run.headSha !== input.tipSha) continue;
      const set = groupsByName.get(run.name) ?? new Set<string>();
      set.add(workflowGroupKey(run));
      groupsByName.set(run.name, set);
    }
    for (const [name, groups] of groupsByName) {
      if (groups.size > 1) ambiguousNames.add(name);
    }
  }
  const missingIds = new Set<number>();
  for (const pr of input.prs) {
    const identity = resolveDraftOriginatingWorkflow({
      pr,
      openFixPrs: input.openFixPrs,
      runs: input.runs,
    });
    const needsWorkflowLookup =
      identity === null ||
      (identity.workflowId === undefined && !identity.workflowPath?.trim());
    const needsDisambiguation =
      identity !== null &&
      identity.workflowId === undefined &&
      ambiguousNames.has(identity.name);
    if (identity && !needsWorkflowLookup && !needsDisambiguation) continue;
    const stateEntry = input.openFixPrs.find((e) => e.number === pr.number);
    const runId = parseAutofixCiMarker(pr.body)?.runId ?? stateEntry?.runId;
    if (runId && Number.isSafeInteger(runId) && runId > 0) {
      missingIds.add(runId);
    }
  }
  for (const runId of missingIds) {
    try {
      const run = await input.provider.getWorkflowRun({
        host: input.host,
        owner: input.owner,
        repo: input.repo,
        runId,
      });
      if (run?.name) {
        resolved.set(runId, {
          name: run.name,
          ...(run.workflowId !== undefined
            ? { workflowId: run.workflowId }
            : {}),
          ...(run.workflowPath ? { workflowPath: run.workflowPath } : {}),
        });
      }
    } catch {
      // Leave unresolved so caller skips closing unverified drafts.
    }
  }
  return resolved;
}

export function evaluateDraftRecovery(input: {
  pr: Pick<CiOpenPr, 'number' | 'body'>;
  openFixPrs: readonly RecordedOpenFixPr[];
  runs: readonly CiWorkflowRun[];
  tipSha: string;
  workflowByRunId?: ReadonlyMap<number, WorkflowIdentity>;
  runIdLookupAvailable?: boolean;
  workflowFilter?: {
    workflows: readonly string[];
    ignoreWorkflows: readonly string[];
  };
}):
  | { ok: true; workflowName: string; workflowId?: number }
  | { ok: false; reason: string; excluded?: true } {
  const identity = resolveDraftOriginatingWorkflow(input);
  if (!identity) {
    return {
      ok: false,
      reason:
        'cannot resolve the originating workflow from the marker run id or persisted metadata',
    };
  }
  const stateEntry = input.openFixPrs.find(
    (entry) => entry.number === input.pr.number,
  );
  const runId =
    parseAutofixCiMarker(input.pr.body)?.runId ?? stateEntry?.runId ?? null;
  if (
    input.runIdLookupAvailable &&
    runId !== null &&
    identity.workflowId === undefined &&
    !identity.workflowPath?.trim() &&
    !input.workflowByRunId?.get(runId)
  ) {
    return {
      ok: false,
      reason: `could not resolve the originating workflow identity for run ${runId}`,
    };
  }
  const { name: workflowName, workflowId } = identity;
  if (
    input.workflowFilter &&
    !matchesWorkflowFilter(
      workflowName,
      input.workflowFilter.workflows,
      input.workflowFilter.ignoreWorkflows,
    )
  ) {
    return {
      ok: false,
      excluded: true,
      reason: `originating workflow "${workflowName}" is excluded by workflow filters`,
    };
  }
  const shortTip = input.tipSha.slice(0, 12);
  const matchingRuns = findMatchingTipRunsForWorkflow(
    input.runs,
    input.tipSha,
    identity,
  );
  if (matchingRuns.length === 0) {
    return {
      ok: false,
      reason: `originating workflow "${workflowName}" has no run on tip ${shortTip}`,
    };
  }
  const pending = matchingRuns.find((run) => run.status !== 'completed');
  if (pending) {
    return {
      ok: false,
      reason: `originating workflow "${workflowName}" is still ${pending.status} on tip ${shortTip}`,
    };
  }
  const notGreen = matchingRuns.find((run) => !isSettledGreenRun(run));
  if (notGreen) {
    return {
      ok: false,
      reason: `originating workflow "${workflowName}" concluded ${notGreen.conclusion ?? 'unknown'} on tip ${shortTip}`,
    };
  }
  return {
    ok: true,
    workflowName,
    ...(workflowId !== undefined ? { workflowId } : {}),
  };
}

function failedStepNameOf(job: CiRunJob): string {
  const failed = job.steps.find(
    (step) =>
      step.conclusion !== null && FAILED_CONCLUSIONS.has(step.conclusion),
  );
  if (failed?.name) return failed.name;
  return job.name;
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  async function worker(): Promise<void> {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      results[idx] = await fn(items[idx]!);
    }
  }
  const workers = Array.from({ length: Math.min(limit, items.length) }, () =>
    worker(),
  );
  await Promise.all(workers);
  return results;
}

export async function resolveTargetBranch(
  root: string,
  repo: { host: string; owner: string; repo: string; remote: string },
  config: CiGuardConfig,
  provider: CiGuardProvider,
  explicitBranch?: string,
): Promise<string> {
  if (explicitBranch?.trim()) return assertValidGitRefName(explicitBranch);
  if (config.branch.trim()) return assertValidGitRefName(config.branch);
  const local = detectLocalDefaultBranch(root, repo.remote);
  if (local) return assertValidGitRefName(local);
  return assertValidGitRefName(await provider.getDefaultBranch(repo));
}

export async function analyzeFailedRun(input: {
  provider: CiGuardProvider;
  host: string;
  owner: string;
  repo: string;
  run: CiWorkflowRun;
  infraFailurePatterns: readonly string[];
  maxLines?: number;
}): Promise<{ summary: CiFailureSummary; combinedLog: string }> {
  const jobs = await input.provider.listRunJobs({
    host: input.host,
    owner: input.owner,
    repo: input.repo,
    runId: input.run.id,
  });
  const failedJobs = jobs.filter(
    (job) =>
      job.status === 'completed' &&
      job.conclusion !== null &&
      FAILED_CONCLUSIONS.has(job.conclusion),
  );
  if (failedJobs.length === 0) {
    throw new AutofixCiRefusal(
      'no_failed_job',
      `Workflow run ${input.run.id} (${input.run.name}) has no completed failed or timed-out jobs.`,
    );
  }

  const jobLogs = await mapWithConcurrency(
    failedJobs,
    LOG_FETCH_CONCURRENCY,
    async (job) => {
      const log = await input.provider.fetchJobLog({
        host: input.host,
        owner: input.owner,
        repo: input.repo,
        jobId: job.id,
        jobName: job.name,
        maxLines: input.maxLines ?? 150,
      });
      const failedStep = failedStepNameOf(job);
      const infra = classifyInfraFailure(
        `${job.name}\n${failedStep}\n${log}`,
        input.infraFailurePatterns,
      );
      const locus = extractFailureLocus(log, failedStep);
      return {
        job,
        failedStep,
        log,
        infra,
        locus,
      };
    },
  );

  // Deterministic ordering by job name so signature stays stable across API orderings.
  jobLogs.sort((a, b) => a.job.name.localeCompare(b.job.name));
  const primary = jobLogs[0]!;
  const sig = computeFailureSignature({
    workflowName: input.run.name,
    jobName: primary.job.name,
    locus: primary.locus,
  });
  const allInfra = jobLogs.every((entry) => entry.infra.isInfra);

  const combinedLog = jobLogs
    .map((entry) =>
      [
        `=== Job: ${entry.job.name} (id=${entry.job.id}, conclusion=${entry.job.conclusion ?? 'unknown'}, step=${entry.failedStep}) ===`,
        entry.log || '(log unavailable)',
      ].join('\n'),
    )
    .join('\n\n');

  return {
    summary: {
      runId: input.run.id,
      runAttempt: input.run.runAttempt,
      runUrl: input.run.htmlUrl,
      workflowName: input.run.name,
      ...(input.run.workflowId !== undefined
        ? { workflowId: input.run.workflowId }
        : {}),
      ...(input.run.workflowPath
        ? { workflowPath: input.run.workflowPath }
        : {}),
      headSha: input.run.headSha,
      failedJobs: jobLogs.map((entry) => ({
        id: entry.job.id,
        name: entry.job.name,
        conclusion: entry.job.conclusion ?? 'failure',
        failedStep: entry.failedStep,
        htmlUrl: entry.job.htmlUrl,
        infraMatched: entry.infra.isInfra,
        infraPatterns: entry.infra.matchedPatterns,
        locus: entry.locus,
      })),
      signatureKey: sig.signatureKey,
      sig12: sig.sig12,
      allInfra,
    },
    combinedLog,
  };
}

function findLastGreenSha(runs: readonly CiWorkflowRun[]): string | null {
  const bySha = new Map<string, CiWorkflowRun[]>();
  for (const run of runs) {
    const list = bySha.get(run.headSha) ?? [];
    list.push(run);
    bySha.set(run.headSha, list);
  }
  for (const [sha, shaRuns] of bySha) {
    const latestPerWorkflow = new Map<string, CiWorkflowRun>();
    for (const run of sortRunsNewestFirst(shaRuns)) {
      const key = workflowGroupKey(run);
      if (!latestPerWorkflow.has(key)) {
        latestPerWorkflow.set(key, run);
      }
    }
    const entries = [...latestPerWorkflow.values()];
    if (
      entries.length > 0 &&
      entries.every(
        (r) =>
          r.status === 'completed' &&
          r.conclusion !== null &&
          GREEN_CONCLUSIONS.has(r.conclusion),
      )
    ) {
      return sha;
    }
  }
  return null;
}

async function confirmGreenBaselineSha(input: {
  provider: CiGuardProvider;
  host: string;
  owner: string;
  repo: string;
  branch: string;
  sha: string;
  workflows: readonly string[];
  ignoreWorkflows: readonly string[];
}): Promise<'confirmed' | 'incomplete' | 'disproved'> {
  if (!input.provider.listTipRuns) return 'confirmed';
  try {
    const res = await input.provider.listTipRuns({
      host: input.host,
      owner: input.owner,
      repo: input.repo,
      branch: input.branch,
      headSha: input.sha,
    });
    if (!res.complete) return 'incomplete';
    const latestPerWorkflow = new Map<string, CiWorkflowRun>();
    for (const run of sortRunsNewestFirst(res.runs)) {
      if (run.headSha !== input.sha) continue;
      if (
        !matchesWorkflowFilter(run.name, input.workflows, input.ignoreWorkflows)
      ) {
        continue;
      }
      const key = workflowGroupKey(run);
      if (!latestPerWorkflow.has(key)) latestPerWorkflow.set(key, run);
    }
    const entries = [...latestPerWorkflow.values()];
    return entries.length > 0 && entries.every(isSettledGreenRun)
      ? 'confirmed'
      : 'disproved';
  } catch {
    return 'incomplete';
  }
}

export async function runProbe(
  options: ProbeOptions = {},
): Promise<ProbeResult> {
  const provider =
    options.provider ?? new GitHubActionsCiProvider(undefined, options.env);
  const now = () => Date.now();
  const root = resolveWorkspaceRoot(options.cwd);
  const repoInfo = resolveGitHubRepo(root, {
    repo: options.repo,
    host: options.host,
  });
  const config = loadCiGuardConfig(root, {}, options.env);

  if (!config.enabled) {
    const checkedAt = new Date(now()).toISOString();
    const branch = assertValidGitRefName(
      options.branch?.trim() ||
        config.branch.trim() ||
        detectLocalDefaultBranch(root, repoInfo.remote) ||
        detectPersistedStateBranch(root, repoInfo) ||
        'main',
    );
    const paths = autofixCiPaths(root, branch);
    const existing = readCiStateForRepoOrRefuse(
      paths.statePath,
      repoInfo,
      branch,
    );
    return {
      action: 'waiting',
      actionable: false,
      host: repoInfo.host,
      owner: repoInfo.owner,
      repo: repoInfo.repo,
      branch,
      tipSha: existing?.lastProbe?.tipSha ?? '',
      lastGreenSha: existing?.lastProbe?.lastGreenSha ?? null,
      checkedAt,
      reason:
        'Branch CI guard is disabled (ciGuard.enabled=false); skipping probe.',
    };
  }

  const branch = await resolveTargetBranch(
    root,
    repoInfo,
    config,
    provider,
    options.branch,
  );
  const paths = autofixCiPaths(root, branch);

  return withCiGuardLock(paths, async () => {
    const checkedAt = new Date(now()).toISOString();
    const existingState: AutofixCiState = readCiStateForRepoOrRefuse(
      paths.statePath,
      repoInfo,
      branch,
    ) ?? {
      version: 1,
      host: repoInfo.host,
      owner: repoInfo.owner,
      repo: repoInfo.repo,
      branch,
      remote: repoInfo.remote,
      rerunRunIds: [],
      attempts: [],
      openFixPrs: [],
    };

    const persistAndReturn = (result: ProbeResult): ProbeResult => {
      existingState.lastProbe = result;
      writeCiState(paths.statePath, existingState);
      return result;
    };

    const priorProbe = existingState.lastProbe;
    if (
      options.respectPollInterval &&
      !options.force &&
      priorProbe &&
      config.pollIntervalMinutes > 0
    ) {
      const last = Date.parse(priorProbe.checkedAt);
      const age = now() - last;
      const intervalMs = config.pollIntervalMinutes * 60_000;
      // Leave a 30s jitter tolerance so recurring cron ticks scheduled at
      // `pollIntervalMinutes` do not skip every other slot due to sub-second
      // scheduler/startup drift.
      const effectiveIntervalMs = Math.max(0, intervalMs - 30_000);
      if (Number.isFinite(last) && age >= 0 && age < effectiveIntervalMs) {
        return {
          action: 'waiting',
          actionable: false,
          host: repoInfo.host,
          owner: repoInfo.owner,
          repo: repoInfo.repo,
          branch,
          tipSha: priorProbe.tipSha,
          lastGreenSha: priorProbe.lastGreenSha,
          checkedAt: priorProbe.checkedAt,
          reason: `Last probe is within the ${config.pollIntervalMinutes}-minute pollIntervalMinutes window; skipping this scheduled probe.`,
        };
      }
    }

    const tipSha = await provider.getBranchTipSha({
      host: repoInfo.host,
      owner: repoInfo.owner,
      repo: repoInfo.repo,
      branch,
    });
    const { runs: allRuns, tipComplete } = await fetchTipAndBranchRuns({
      provider,
      host: repoInfo.host,
      owner: repoInfo.owner,
      repo: repoInfo.repo,
      branch,
      tipSha,
      perPage: 40,
    });
    const filteredRuns = allRuns.filter((run) =>
      matchesWorkflowFilter(run.name, config.workflows, config.ignoreWorkflows),
    );
    const previousBaseline = existingState.lastProbe?.lastGreenSha ?? null;
    const proposedGreenSha = tipComplete
      ? findLastGreenSha(filteredRuns)
      : findLastGreenSha(filteredRuns.filter((run) => run.headSha !== tipSha));
    let lastGreenSha: string | null;
    if (proposedGreenSha === null) {
      const cached =
        previousBaseline !== null &&
        (!tipComplete || previousBaseline !== tipSha)
          ? previousBaseline
          : null;
      const cachedRuns =
        cached === null
          ? []
          : filteredRuns.filter((run) => run.headSha === cached);
      const cachedLatest = new Map<string, CiWorkflowRun>();
      for (const run of sortRunsNewestFirst(cachedRuns)) {
        const key = workflowGroupKey(run);
        if (!cachedLatest.has(key)) cachedLatest.set(key, run);
      }
      const cachedDisproved =
        cachedLatest.size > 0 &&
        ![...cachedLatest.values()].every(isSettledGreenRun);
      if (cached === null) {
        lastGreenSha = null;
      } else if (!cachedDisproved) {
        // Absent from the history window, or still all-green there.
        lastGreenSha = cached;
      } else if (!provider.listTipRuns) {
        lastGreenSha = null;
      } else {
        const confirmation = await confirmGreenBaselineSha({
          provider,
          host: repoInfo.host,
          owner: repoInfo.owner,
          repo: repoInfo.repo,
          branch,
          sha: cached,
          workflows: config.workflows,
          ignoreWorkflows: config.ignoreWorkflows,
        });
        lastGreenSha = confirmation === 'disproved' ? null : cached;
      }
    } else if (proposedGreenSha === tipSha) {
      lastGreenSha = tipComplete ? proposedGreenSha : previousBaseline;
    } else {
      const confirmation = await confirmGreenBaselineSha({
        provider,
        host: repoInfo.host,
        owner: repoInfo.owner,
        repo: repoInfo.repo,
        branch,
        sha: proposedGreenSha,
        workflows: config.workflows,
        ignoreWorkflows: config.ignoreWorkflows,
      });
      const earlierBaseline =
        previousBaseline !== null &&
        !(tipComplete && previousBaseline === tipSha)
          ? previousBaseline
          : null;
      if (confirmation === 'confirmed') {
        lastGreenSha = proposedGreenSha;
      } else if (confirmation === 'incomplete') {
        lastGreenSha = earlierBaseline;
      } else {
        lastGreenSha =
          earlierBaseline !== null && earlierBaseline !== proposedGreenSha
            ? earlierBaseline
            : null;
      }
    }

    const openPrs = await provider.listOpenPrs({
      host: repoInfo.host,
      owner: repoInfo.owner,
      repo: repoInfo.repo,
      baseBranch: branch,
    });
    const persistedOpenNumbers = new Set(
      existingState.openFixPrs.map((entry) => entry.number),
    );
    const managedOpenPrs = openPrs.filter(
      (pr) =>
        pr.baseRefName === branch &&
        isTrustedAutofixCiPr(pr, persistedOpenNumbers),
    );

    // Sync state.openFixPrs with remote reality.
    const openNumbers = new Set(managedOpenPrs.map((pr) => pr.number));
    existingState.openFixPrs = existingState.openFixPrs.filter((entry) =>
      openNumbers.has(entry.number),
    );

    const tipRuns = filteredRuns.filter((run) => run.headSha === tipSha);
    // Latest run per distinct workflow on the branch tip.
    const tipByWorkflow = new Map<string, CiWorkflowRun>();
    for (const run of tipRuns) {
      const key = workflowGroupKey(run);
      if (!tipByWorkflow.has(key)) {
        tipByWorkflow.set(key, run);
      }
    }

    const tipEntries = [...tipByWorkflow.values()];
    const tipFailed = tipEntries.filter(
      (run) =>
        run.status === 'completed' &&
        run.conclusion !== null &&
        FAILED_CONCLUSIONS.has(run.conclusion),
    );
    const tipPending = tipEntries.filter((run) => run.status !== 'completed');
    const tipGreen = tipEntries.filter(
      (run) =>
        run.status === 'completed' &&
        run.conclusion !== null &&
        GREEN_CONCLUSIONS.has(run.conclusion),
    );

    if (!tipComplete) {
      return persistAndReturn({
        action: 'waiting',
        actionable: false,
        host: repoInfo.host,
        owner: repoInfo.owner,
        repo: repoInfo.repo,
        branch,
        tipSha,
        lastGreenSha,
        checkedAt,
        reason: `Workflow run listing for ${branch} tip ${tipSha.slice(0, 12)} is incomplete; deferring green/recovery/failure decisions.`,
      });
    }

    // Case 1: Tip has no failures yet.
    if (tipFailed.length === 0) {
      if (tipEntries.length === 0) {
        // Check if an older commit failed (now superseded by a newer push whose runs haven't appeared yet).
        const olderFailure = filteredRuns.find(
          (run) =>
            run.headSha !== tipSha &&
            run.status === 'completed' &&
            run.conclusion !== null &&
            FAILED_CONCLUSIONS.has(run.conclusion),
        );
        return persistAndReturn({
          action: olderFailure ? 'superseded' : 'waiting',
          actionable: false,
          host: repoInfo.host,
          owner: repoInfo.owner,
          repo: repoInfo.repo,
          branch,
          tipSha,
          lastGreenSha,
          checkedAt,
          reason: olderFailure
            ? `Earlier failure on ${olderFailure.headSha.slice(0, 12)} is superseded by branch tip ${tipSha.slice(0, 12)}; waiting for tip runs.`
            : `No completed watched workflow runs found yet for ${branch} tip ${tipSha.slice(0, 12)}.`,
        });
      }

      if (tipPending.length > 0) {
        return persistAndReturn({
          action: 'waiting',
          actionable: false,
          host: repoInfo.host,
          owner: repoInfo.owner,
          repo: repoInfo.repo,
          branch,
          tipSha,
          lastGreenSha,
          checkedAt,
          reason: `${tipPending.length} watched workflow(s) still running on ${branch} tip ${tipSha.slice(0, 12)}.`,
        });
      }

      // Every watched workflow on the tip passed (cancelled mixes are handled
      // by the waiting branch below instead of being certified green).
      if (tipGreen.length > 0 && tipGreen.length === tipEntries.length) {
        const draftCandidates = managedOpenPrs.filter((pr) => {
          if (!pr.isDraft) return false;
          const marker = parseAutofixCiMarker(pr.body);
          return marker !== null && marker.branch === branch;
        });
        const staleDraftPrs: Array<{
          number: number;
          url: string;
          headRefName: string;
          sig12: string | null;
        }> = [];
        const blockedDrafts: string[] = [];
        const workflowByRunId = await resolveMissingDraftWorkflowNames({
          prs: draftCandidates,
          openFixPrs: existingState.openFixPrs,
          runs: filteredRuns,
          tipSha,
          provider,
          host: repoInfo.host,
          owner: repoInfo.owner,
          repo: repoInfo.repo,
        });
        for (const pr of draftCandidates) {
          const recovery = evaluateDraftRecovery({
            pr,
            openFixPrs: existingState.openFixPrs,
            runs: filteredRuns,
            tipSha,
            workflowByRunId,
            runIdLookupAvailable: Boolean(provider.getWorkflowRun),
            workflowFilter: {
              workflows: config.workflows,
              ignoreWorkflows: config.ignoreWorkflows,
            },
          });
          if (!recovery.ok) {
            if (!recovery.excluded) {
              blockedDrafts.push(`#${pr.number} (${recovery.reason})`);
            }
            continue;
          }
          staleDraftPrs.push({
            number: pr.number,
            url: pr.url,
            headRefName: pr.headRefName,
            sig12: extractSigFromPr(pr),
          });
        }

        if (config.closeStaleDraftOnGreen && staleDraftPrs.length > 0) {
          return persistAndReturn({
            action: 'reconcile',
            actionable: true,
            host: repoInfo.host,
            owner: repoInfo.owner,
            repo: repoInfo.repo,
            branch,
            tipSha,
            lastGreenSha: tipSha,
            checkedAt,
            reason: `Branch ${branch} is green at ${tipSha.slice(0, 12)} with ${staleDraftPrs.length} stale autofix-ci draft PR(s) ready to close.${blockedDrafts.length > 0 ? ` Left open pending originating workflow recovery: ${blockedDrafts.join('; ')}.` : ''}`,
            staleDraftPrs,
          });
        }

        if (config.closeStaleDraftOnGreen && blockedDrafts.length > 0) {
          return persistAndReturn({
            action: 'waiting',
            actionable: false,
            host: repoInfo.host,
            owner: repoInfo.owner,
            repo: repoInfo.repo,
            branch,
            tipSha,
            lastGreenSha,
            checkedAt,
            reason: `Stale autofix-ci draft PR(s) left open because the originating workflow recovery is unverified on tip ${tipSha.slice(0, 12)}: ${blockedDrafts.join('; ')}.`,
          });
        }

        return persistAndReturn({
          action: 'healthy',
          actionable: false,
          host: repoInfo.host,
          owner: repoInfo.owner,
          repo: repoInfo.repo,
          branch,
          tipSha,
          lastGreenSha: tipSha,
          checkedAt,
          reason: `All ${tipGreen.length} watched workflow(s) passed on ${branch} tip ${tipSha.slice(0, 12)}.`,
        });
      }

      return persistAndReturn({
        action: 'waiting',
        actionable: false,
        host: repoInfo.host,
        owner: repoInfo.owner,
        repo: repoInfo.repo,
        branch,
        tipSha,
        lastGreenSha,
        checkedAt,
        reason: `Watched workflows on ${branch} tip ${tipSha.slice(0, 12)} finished without a pass or actionable failure.`,
      });
    }

    // Case 2: One or more watched workflows failed on the branch tip.
    // Inspect failed runs in newest-first order so a deduped/cooldown/0-job
    // failure on one workflow cannot starve an actionable failure on another.
    let firstDeduped: ProbeResult | null = null;
    let firstNoFailedJob: ProbeResult | null = null;
    for (const targetRun of tipFailed) {
      let summary: CiFailureSummary;
      try {
        ({ summary } = await analyzeFailedRun({
          provider,
          host: repoInfo.host,
          owner: repoInfo.owner,
          repo: repoInfo.repo,
          run: targetRun,
          infraFailurePatterns: config.infraFailurePatterns,
        }));
      } catch (err) {
        if (err instanceof AutofixCiRefusal && err.code === 'no_failed_job') {
          firstNoFailedJob ??= {
            action: 'waiting',
            actionable: false,
            host: repoInfo.host,
            owner: repoInfo.owner,
            repo: repoInfo.repo,
            branch,
            tipSha,
            lastGreenSha,
            checkedAt,
            reason: err.message,
          };
          continue;
        }
        throw err;
      }

      // Stage 3: Infrastructure-only attempt 1 -> rerun without waking LLM or opening a PR.
      if (
        summary.allInfra &&
        config.autoRerunInfra &&
        targetRun.runAttempt === 1 &&
        !existingState.rerunRunIds.includes(targetRun.id)
      ) {
        let rerunApplied = false;
        if (options.applyRerun) {
          try {
            await provider.rerunFailedJobs({
              host: repoInfo.host,
              owner: repoInfo.owner,
              repo: repoInfo.repo,
              runId: targetRun.id,
            });
            rerunApplied = true;
            existingState.rerunRunIds.push(targetRun.id);
            existingState.attempts.push({
              sig12: summary.sig12,
              signatureKey: summary.signatureKey,
              headSha: tipSha,
              runId: targetRun.id,
              status: 'rerun_infra',
              at: checkedAt,
              reason:
                'Auto-reran failed jobs after infrastructure signature match',
            });
          } catch (err) {
            throw new AutofixCiRefusal(
              'rerun_failed',
              `Failed to re-run infrastructure failure run ${targetRun.id}: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
        return persistAndReturn({
          action: 'rerun_infra',
          actionable: !rerunApplied,
          host: repoInfo.host,
          owner: repoInfo.owner,
          repo: repoInfo.repo,
          branch,
          tipSha,
          lastGreenSha,
          checkedAt,
          reason: rerunApplied
            ? `Run ${targetRun.id} matched infrastructure-only failure patterns on attempt 1 and was re-run.`
            : `Run ${targetRun.id} matched infrastructure-only failure patterns on attempt 1; rerun recommended instead of opening a fix PR.`,
          failure: summary,
          rerunApplied,
        });
      }

      // Stage 4a: Remote open PR deduplication by failure signature.
      const duplicatePr = managedOpenPrs.find((pr) =>
        prMatchesSignature(pr, summary.sig12),
      );
      if (duplicatePr) {
        firstDeduped ??= {
          action: 'deduped_remote_pr',
          actionable: false,
          host: repoInfo.host,
          owner: repoInfo.owner,
          repo: repoInfo.repo,
          branch,
          tipSha,
          lastGreenSha,
          checkedAt,
          reason: `Open autofix-ci PR #${duplicatePr.number} already targets signature ${summary.sig12}.`,
          failure: summary,
          existingPr: {
            number: duplicatePr.number,
            url: duplicatePr.url,
            headRefName: duplicatePr.headRefName,
            isDraft: duplicatePr.isDraft,
          },
        };
        continue;
      }

      // Stage 4b: Concurrency cap across open autofix-ci PRs targeting this branch.
      if (managedOpenPrs.length >= config.maxOpenFixPrs) {
        firstDeduped ??= {
          action: 'deduped_max_open_prs',
          actionable: false,
          host: repoInfo.host,
          owner: repoInfo.owner,
          repo: repoInfo.repo,
          branch,
          tipSha,
          lastGreenSha,
          checkedAt,
          reason: `${managedOpenPrs.length} open autofix-ci PR(s) already exist for ${branch} (limit maxOpenFixPrs=${config.maxOpenFixPrs}).`,
          failure: summary,
        };
        continue;
      }

      // Stage 4c: Local signature cooldown / retry cap (bypassable with --force).
      if (!options.force) {
        const nowMs = now();
        const recentForSig = existingState.attempts.filter(
          (attempt) =>
            attempt.sig12 === summary.sig12 && attempt.status !== 'rerun_infra',
        );
        const sameHeadRecent = recentForSig.find(
          (attempt) =>
            attempt.headSha === tipSha &&
            nowMs - Date.parse(attempt.at) <
              CI_GUARD_LIMITS.signatureCooldownMs,
        );
        const within24h = recentForSig.filter(
          (attempt) => nowMs - Date.parse(attempt.at) < 24 * 60 * 60 * 1000,
        );
        if (
          sameHeadRecent ||
          within24h.length >= CI_GUARD_LIMITS.maxAttemptsPerSignature
        ) {
          firstDeduped ??= {
            action: 'deduped_cooldown',
            actionable: false,
            host: repoInfo.host,
            owner: repoInfo.owner,
            repo: repoInfo.repo,
            branch,
            tipSha,
            lastGreenSha,
            checkedAt,
            reason: sameHeadRecent
              ? `Signature ${summary.sig12} on ${tipSha.slice(0, 12)} is in cooldown (last status: ${sameHeadRecent.status}).`
              : `Signature ${summary.sig12} reached ${within24h.length}/${CI_GUARD_LIMITS.maxAttemptsPerSignature} attempts in the last 24h.`,
            failure: summary,
          };
          continue;
        }
      }

      return persistAndReturn({
        action: 'fix',
        actionable: true,
        host: repoInfo.host,
        owner: repoInfo.owner,
        repo: repoInfo.repo,
        branch,
        tipSha,
        lastGreenSha,
        checkedAt,
        reason: `Actionable ${branch} CI failure in "${summary.workflowName}" (run ${summary.runId}, sig ${summary.sig12}).`,
        failure: summary,
      });
    }

    return persistAndReturn(
      firstDeduped ??
        firstNoFailedJob ?? {
          action: 'waiting',
          actionable: false,
          host: repoInfo.host,
          owner: repoInfo.owner,
          repo: repoInfo.repo,
          branch,
          tipSha,
          lastGreenSha,
          checkedAt,
          reason: `Watched workflows on ${branch} tip ${tipSha.slice(0, 12)} finished without an actionable failure.`,
        },
    );
  });
}

export async function runCiLog(options: {
  runId: number;
  cwd?: string;
  repo?: string;
  host?: string;
  branch?: string;
  lines?: number;
  provider?: CiGuardProvider;
  env?: Readonly<NodeJS.ProcessEnv>;
}): Promise<{ runId: number; logPath: string; jobs: number; sig12: string }> {
  const provider =
    options.provider ?? new GitHubActionsCiProvider(undefined, options.env);
  const root = resolveWorkspaceRoot(options.cwd);
  const repoInfo = resolveGitHubRepo(root, {
    repo: options.repo,
    host: options.host,
  });
  const config = loadCiGuardConfig(root, {}, options.env);
  const branch = await resolveTargetBranch(
    root,
    repoInfo,
    config,
    provider,
    options.branch,
  );
  const paths = autofixCiPaths(root, branch);
  const runs = await provider.listBranchRuns({
    host: repoInfo.host,
    owner: repoInfo.owner,
    repo: repoInfo.repo,
    branch,
    perPage: 50,
  });
  let run = runs.find((entry) => entry.id === options.runId);
  if (!run && provider.getWorkflowRun) {
    const fetched = await provider.getWorkflowRun({
      host: repoInfo.host,
      owner: repoInfo.owner,
      repo: repoInfo.repo,
      runId: options.runId,
    });
    if (fetched && fetched.headBranch === branch && fetched.event === 'push') {
      run = fetched;
    }
  }
  if (!run) {
    throw new AutofixCiRefusal(
      'no_failed_job',
      `Workflow run ${options.runId} was not found in the recent push runs for ${branch}.`,
    );
  }
  const maxLines =
    typeof options.lines === 'number' && Number.isFinite(options.lines)
      ? options.lines
      : 150;
  const { summary, combinedLog } = await analyzeFailedRun({
    provider,
    host: repoInfo.host,
    owner: repoInfo.owner,
    repo: repoInfo.repo,
    run,
    infraFailurePatterns: config.infraFailurePatterns,
    maxLines,
  });
  mkdirSync(dirname(paths.logPath), { recursive: true });
  atomicWriteFileSync(paths.logPath, `${combinedLog}\n`, { noFollow: true });
  return {
    runId: options.runId,
    logPath: paths.logPath,
    jobs: summary.failedJobs.length,
    sig12: summary.sig12,
  };
}

export async function runRerunCi(options: {
  runId: number;
  cwd?: string;
  repo?: string;
  host?: string;
  branch?: string;
  provider?: CiGuardProvider;
  env?: Readonly<NodeJS.ProcessEnv>;
}): Promise<{ rerun: true; runId: number; branch: string }> {
  if (!Number.isSafeInteger(options.runId) || options.runId <= 0) {
    throw new AutofixCiRefusal(
      'invalid_config',
      `Invalid run id "${String(options.runId)}"; expected a positive integer.`,
    );
  }
  const provider =
    options.provider ?? new GitHubActionsCiProvider(undefined, options.env);
  const root = resolveWorkspaceRoot(options.cwd);
  const repoInfo = resolveGitHubRepo(root, {
    repo: options.repo,
    host: options.host,
  });
  const config = loadCiGuardConfig(root, {}, options.env);
  if (!config.enabled) {
    throw new AutofixCiRefusal(
      'invalid_config',
      'Branch CI guard is disabled (ciGuard.enabled=false); refusing to re-run jobs.',
    );
  }
  if (!config.autoRerunInfra) {
    throw new AutofixCiRefusal(
      'invalid_config',
      'Automatic infrastructure re-runs are disabled (ciGuard.autoRerunInfra=false); refusing to re-run jobs.',
    );
  }
  const branch = await resolveTargetBranch(
    root,
    repoInfo,
    config,
    provider,
    options.branch,
  );
  const paths = autofixCiPaths(root, branch);
  return withCiGuardLock(paths, async () => {
    const state = readCiStateForRepoOrRefuse(paths.statePath, repoInfo, branch);
    if (state?.rerunRunIds.includes(options.runId)) {
      throw new AutofixCiRefusal(
        'rerun_failed',
        `Run ${options.runId} was already re-run once by autofix-ci; treat repeated failure as real.`,
      );
    }
    const runs = await provider.listBranchRuns({
      host: repoInfo.host,
      owner: repoInfo.owner,
      repo: repoInfo.repo,
      branch,
      perPage: 30,
    });
    const run =
      runs.find((entry) => entry.id === options.runId) ??
      (await provider.getWorkflowRun?.({
        host: repoInfo.host,
        owner: repoInfo.owner,
        repo: repoInfo.repo,
        runId: options.runId,
      })) ??
      null;
    if (!run || run.headBranch !== branch || run.event !== 'push') {
      throw new AutofixCiRefusal(
        'no_failed_job',
        `Run ${options.runId} is not a push workflow run for branch "${branch}".`,
      );
    }
    if (
      run.status !== 'completed' ||
      run.conclusion === null ||
      !FAILED_CONCLUSIONS.has(run.conclusion)
    ) {
      throw new AutofixCiRefusal(
        'no_failed_job',
        `Run ${options.runId} has not concluded with a failure (status=${run.status}, conclusion=${run.conclusion ?? 'none'}).`,
      );
    }
    if (
      !matchesWorkflowFilter(run.name, config.workflows, config.ignoreWorkflows)
    ) {
      throw new AutofixCiRefusal(
        'invalid_config',
        `Run ${options.runId} workflow "${run.name}" is excluded by ciGuard workflow filters.`,
      );
    }
    if (run.runAttempt > 1) {
      throw new AutofixCiRefusal(
        'rerun_failed',
        `Run ${options.runId} is already on attempt ${run.runAttempt}; refusing to re-run more than once.`,
      );
    }
    const { summary } = await analyzeFailedRun({
      provider,
      host: repoInfo.host,
      owner: repoInfo.owner,
      repo: repoInfo.repo,
      run,
      infraFailurePatterns: config.infraFailurePatterns,
    });
    if (!summary.allInfra) {
      throw new AutofixCiRefusal(
        'rerun_failed',
        `Run ${options.runId} did not match infrastructure-only failure patterns; refusing automatic re-run.`,
      );
    }
    try {
      await provider.rerunFailedJobs({
        host: repoInfo.host,
        owner: repoInfo.owner,
        repo: repoInfo.repo,
        runId: options.runId,
      });
    } catch (err) {
      throw new AutofixCiRefusal(
        'rerun_failed',
        `Could not re-run failed jobs of run ${options.runId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const nextState: AutofixCiState = state ?? {
      version: 1,
      host: repoInfo.host,
      owner: repoInfo.owner,
      repo: repoInfo.repo,
      branch,
      remote: repoInfo.remote,
      rerunRunIds: [],
      attempts: [],
      openFixPrs: [],
    };
    nextState.rerunRunIds.push(options.runId);
    const rerunAt = new Date().toISOString();
    const rerunFailure = nextState.lastProbe?.failure;
    if (
      nextState.lastProbe?.action === 'rerun_infra' &&
      rerunFailure?.runId === options.runId
    ) {
      nextState.lastProbe = {
        ...nextState.lastProbe,
        actionable: false,
        rerunApplied: true,
        checkedAt: rerunAt,
        reason: `Run ${options.runId} matched infrastructure-only failure patterns on attempt 1 and was re-run.`,
      };
      nextState.attempts.push({
        sig12: rerunFailure.sig12,
        signatureKey: rerunFailure.signatureKey,
        headSha: rerunFailure.headSha,
        runId: options.runId,
        status: 'rerun_infra',
        at: rerunAt,
        reason: 'Re-ran failed jobs via autofix-ci rerun',
      });
    }
    writeCiState(paths.statePath, nextState);
    return { rerun: true, runId: options.runId, branch };
  });
}

export function shouldEmitProbeOutput(
  gate: boolean | undefined,
  actionable: boolean,
): boolean {
  return !gate || actionable;
}

export const probeCommand: CommandModule<
  object,
  {
    repo?: string;
    host?: string;
    branch?: string;
    gate?: boolean;
    'apply-rerun'?: boolean;
    force?: boolean;
  }
> = {
  command: 'probe',
  describe: 'Probe branch CI health, filter noise, and check deduplication',
  builder: (yargs) =>
    yargs
      .option('repo', { type: 'string', describe: 'owner/repo override' })
      .option('host', { type: 'string', describe: 'GitHub host override' })
      .option('branch', { type: 'string', describe: 'Target branch override' })
      .option('gate', {
        type: 'boolean',
        default: false,
        describe:
          'Quiet cron gate: print JSON only when actionable work exists, otherwise exit 0 silently',
      })
      .option('apply-rerun', {
        type: 'boolean',
        default: false,
        describe:
          'Automatically re-run attempt-1 infrastructure failures during probe',
      })
      .option('force', {
        type: 'boolean',
        default: false,
        describe: 'Ignore local signature cooldown window',
      }),
  handler: async (argv) => {
    const execute = async () => {
      const result = await runProbe({
        repo: argv.repo,
        host: argv.host,
        branch: argv.branch,
        applyRerun: argv['apply-rerun'],
        force: argv.force,
        respectPollInterval: argv.gate,
      });
      if (shouldEmitProbeOutput(argv.gate, result.actionable)) {
        writeStdoutLine(JSON.stringify(result));
      }
    };
    if (argv.gate) {
      try {
        await execute();
      } catch (err) {
        // --gate is a cron probe: stay silent and exit 0 on transient errors,
        // surface permanent refusals, and fail visibly on real helper errors.
        if (err instanceof AutofixCiRefusal) {
          if (!GATE_TRANSIENT_REFUSALS.has(err.code)) {
            writeStdoutLine(JSON.stringify(ciRefusalLine(err)));
          }
          return;
        }
        process.exitCode = 1;
        process.stderr.write(
          `${err instanceof Error ? err.message : String(err)}\n`,
        );
      }
      return;
    }
    await withCiRefusalHandler(execute)(argv);
  },
};

export const ciLogCommand: CommandModule<
  object,
  {
    'run-id': number;
    repo?: string;
    host?: string;
    branch?: string;
    lines?: number;
  }
> = {
  command: 'ci-log <run-id>',
  describe: 'Download bounded failed job logs for a branch CI run',
  builder: (yargs) =>
    yargs
      .positional('run-id', {
        type: 'number',
        demandOption: true,
        describe: 'GitHub Actions workflow run ID',
      })
      .option('repo', { type: 'string', describe: 'owner/repo override' })
      .option('host', { type: 'string', describe: 'GitHub host override' })
      .option('branch', { type: 'string', describe: 'Target branch override' })
      .option('lines', {
        type: 'number',
        default: 150,
        describe: 'Max log lines kept per failed job',
      }),
  handler: withCiRefusalHandler(async (argv) => {
    const result = await runCiLog({
      runId: argv['run-id'],
      repo: argv.repo,
      host: argv.host,
      branch: argv.branch,
      lines: argv.lines,
    });
    writeStdoutLine(JSON.stringify(result));
  }),
};

export const rerunCiCommand: CommandModule<
  object,
  { 'run-id': number; repo?: string; host?: string; branch?: string }
> = {
  command: 'rerun <run-id>',
  describe: 'Re-run failed jobs of an infrastructure-failed branch CI run once',
  builder: (yargs) =>
    yargs
      .positional('run-id', {
        type: 'number',
        demandOption: true,
        describe: 'GitHub Actions workflow run ID',
      })
      .option('repo', { type: 'string', describe: 'owner/repo override' })
      .option('host', { type: 'string', describe: 'GitHub host override' })
      .option('branch', { type: 'string', describe: 'Target branch override' }),
  handler: withCiRefusalHandler(async (argv) => {
    const result = await runRerunCi({
      runId: argv['run-id'],
      repo: argv.repo,
      host: argv.host,
      branch: argv.branch,
    });
    writeStdoutLine(JSON.stringify(result));
  }),
};
