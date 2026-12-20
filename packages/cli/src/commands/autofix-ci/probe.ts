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
import { AutofixCiRefusal, withCiRefusalHandler } from './refusal.js';
import {
  classifyInfraFailure,
  computeFailureSignature,
  extractFailureLocus,
  extractSigFromPr,
  isAutofixCiPr,
  parseAutofixCiMarker,
  prMatchesSignature,
} from './signature.js';
import {
  assertValidGitRefName,
  autofixCiPaths,
  detectLocalDefaultBranch,
  loadCiGuardConfig,
  readCiState,
  resolveCloneRoot,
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

const FAILED_CONCLUSIONS = new Set(['failure', 'timed_out']);
const GREEN_CONCLUSIONS = new Set(['success', 'neutral', 'skipped']);
const LOG_FETCH_CONCURRENCY = 4;

export interface ProbeOptions {
  cwd?: string;
  repo?: string;
  host?: string;
  branch?: string;
  applyRerun?: boolean;
  force?: boolean;
  respectPollInterval?: boolean;
  provider?: CiGuardProvider;
  /** Resolve paths/config/state strictly from the selected workspace root. */
  workspaceScoped?: boolean;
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

export function findNewestTipRunForWorkflow(
  runs: readonly CiWorkflowRun[],
  tipSha: string,
  workflowName: string,
): CiWorkflowRun | undefined {
  return sortRunsNewestFirst(runs).find(
    (run) => run.headSha === tipSha && run.name === workflowName,
  );
}

export function resolveDraftOriginatingWorkflow(input: {
  pr: Pick<CiOpenPr, 'number' | 'body'>;
  openFixPrs: readonly RecordedOpenFixPr[];
  runs: readonly CiWorkflowRun[];
}): string | null {
  const stateEntry = input.openFixPrs.find(
    (entry) => entry.number === input.pr.number,
  );
  const fromState = stateEntry?.workflowName?.trim();
  if (fromState) return fromState;
  const marker = parseAutofixCiMarker(input.pr.body);
  const runId = marker?.runId ?? stateEntry?.runId ?? null;
  if (runId !== null) {
    const run = input.runs.find((entry) => entry.id === runId);
    if (run?.name) return run.name;
  }
  return null;
}

export function evaluateDraftRecovery(input: {
  pr: Pick<CiOpenPr, 'number' | 'body'>;
  openFixPrs: readonly RecordedOpenFixPr[];
  runs: readonly CiWorkflowRun[];
  tipSha: string;
}): { ok: true; workflowName: string } | { ok: false; reason: string } {
  const workflowName = resolveDraftOriginatingWorkflow(input);
  if (!workflowName) {
    return {
      ok: false,
      reason:
        'cannot resolve the originating workflow from the marker run id or persisted metadata',
    };
  }
  const shortTip = input.tipSha.slice(0, 12);
  const tipRun = findNewestTipRunForWorkflow(
    input.runs,
    input.tipSha,
    workflowName,
  );
  if (!tipRun) {
    return {
      ok: false,
      reason: `originating workflow "${workflowName}" has no run on tip ${shortTip}`,
    };
  }
  if (tipRun.status !== 'completed') {
    return {
      ok: false,
      reason: `originating workflow "${workflowName}" is still ${tipRun.status} on tip ${shortTip}`,
    };
  }
  if (!isSettledGreenRun(tipRun)) {
    return {
      ok: false,
      reason: `originating workflow "${workflowName}" concluded ${tipRun.conclusion ?? 'unknown'} on tip ${shortTip}`,
    };
  }
  return { ok: true, workflowName };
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
      if (!latestPerWorkflow.has(run.name)) {
        latestPerWorkflow.set(run.name, run);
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

export async function runProbe(
  options: ProbeOptions = {},
): Promise<ProbeResult> {
  const provider = options.provider ?? new GitHubActionsCiProvider();
  const now = () => Date.now();
  const root = options.workspaceScoped
    ? resolveWorkspaceRoot(options.cwd)
    : resolveCloneRoot(options.cwd);
  const repoInfo = resolveGitHubRepo(root, {
    repo: options.repo,
    host: options.host,
  });
  const config = loadCiGuardConfig(root);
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
    const existingState: AutofixCiState = readCiState(paths.statePath) ?? {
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

    if (!config.enabled) {
      return {
        action: 'waiting',
        actionable: false,
        host: repoInfo.host,
        owner: repoInfo.owner,
        repo: repoInfo.repo,
        branch,
        tipSha: existingState.lastProbe?.tipSha ?? '',
        lastGreenSha: existingState.lastProbe?.lastGreenSha ?? null,
        checkedAt,
        reason:
          'Branch CI guard is disabled (ciGuard.enabled=false); skipping probe.',
      };
    }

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
      if (Number.isFinite(last) && age >= 0 && age < intervalMs) {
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
    const allRuns = sortRunsNewestFirst(
      await provider.listBranchRuns({
        host: repoInfo.host,
        owner: repoInfo.owner,
        repo: repoInfo.repo,
        branch,
        perPage: 40,
      }),
    );
    const filteredRuns = allRuns.filter((run) =>
      matchesWorkflowFilter(run.name, config.workflows, config.ignoreWorkflows),
    );
    const lastGreenSha = findLastGreenSha(filteredRuns);

    const openPrs = await provider.listOpenPrs({
      host: repoInfo.host,
      owner: repoInfo.owner,
      repo: repoInfo.repo,
      baseBranch: branch,
    });
    const managedOpenPrs = openPrs.filter(
      (pr) => pr.baseRefName === branch && isAutofixCiPr(pr),
    );

    // Sync state.openFixPrs with remote reality.
    const openNumbers = new Set(managedOpenPrs.map((pr) => pr.number));
    existingState.openFixPrs = existingState.openFixPrs.filter((entry) =>
      openNumbers.has(entry.number),
    );

    const tipRuns = filteredRuns.filter((run) => run.headSha === tipSha);
    // Latest run per workflow on the branch tip.
    const tipByWorkflow = new Map<string, CiWorkflowRun>();
    for (const run of tipRuns) {
      if (!tipByWorkflow.has(run.name)) {
        tipByWorkflow.set(run.name, run);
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
        for (const pr of draftCandidates) {
          const recovery = evaluateDraftRecovery({
            pr,
            openFixPrs: existingState.openFixPrs,
            runs: filteredRuns,
            tipSha,
          });
          if (!recovery.ok) {
            blockedDrafts.push(`#${pr.number} (${recovery.reason})`);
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
        reason: `Watched workflows on ${branch} tip ${tipSha.slice(0, 12)} were cancelled without failure.`,
      });
    }

    // Case 2: One or more watched workflows failed on the branch tip.
    // Inspect failed runs in newest-first order so a deduped/cooldown failure
    // on one workflow cannot starve an actionable failure on another workflow.
    let firstDeduped: ProbeResult | null = null;
    for (const targetRun of tipFailed) {
      const { summary } = await analyzeFailedRun({
        provider,
        host: repoInfo.host,
        owner: repoInfo.owner,
        repo: repoInfo.repo,
        run: targetRun,
        infraFailurePatterns: config.infraFailurePatterns,
      });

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

    return persistAndReturn(firstDeduped!);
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
}): Promise<{ runId: number; logPath: string; jobs: number; sig12: string }> {
  const provider = options.provider ?? new GitHubActionsCiProvider();
  const root = resolveCloneRoot(options.cwd);
  const repoInfo = resolveGitHubRepo(root, {
    repo: options.repo,
    host: options.host,
  });
  const config = loadCiGuardConfig(root);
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
  const run = runs.find((entry) => entry.id === options.runId);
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
  atomicWriteFileSync(paths.logPath, `${combinedLog}\n`);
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
}): Promise<{ rerun: true; runId: number; branch: string }> {
  const provider = options.provider ?? new GitHubActionsCiProvider();
  const root = resolveCloneRoot(options.cwd);
  const repoInfo = resolveGitHubRepo(root, {
    repo: options.repo,
    host: options.host,
  });
  const config = loadCiGuardConfig(root);
  if (!config.enabled) {
    throw new AutofixCiRefusal(
      'invalid_config',
      'Branch CI guard is disabled (ciGuard.enabled=false); refusing to re-run jobs.',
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
    const state = readCiState(paths.statePath);
    if (state?.rerunRunIds.includes(options.runId)) {
      throw new AutofixCiRefusal(
        'rerun_failed',
        `Run ${options.runId} was already re-run once by autofix-ci; treat repeated failure as real.`,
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
  handler: withCiRefusalHandler(async (argv) => {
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
  }),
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
