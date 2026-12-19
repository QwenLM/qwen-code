/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { stripVTControlCharacters } from 'node:util';
import {
  ensureLocalAuth,
  gh,
  ghApi,
  ghAsync,
  ghWithInput,
  setGhHost,
} from '../review/lib/gh.js';
import { tailJob } from '../autofix-pr/ci-log.js';
import type { CiOpenPr, CiRunJob, CiWorkflowRun } from './types.js';

export interface CiGuardProvider {
  getDefaultBranch(repo: {
    host: string;
    owner: string;
    repo: string;
  }): Promise<string>;
  getBranchTipSha(repo: {
    host: string;
    owner: string;
    repo: string;
    branch: string;
  }): Promise<string>;
  listBranchRuns(repo: {
    host: string;
    owner: string;
    repo: string;
    branch: string;
    perPage?: number;
  }): Promise<CiWorkflowRun[]>;
  listRunJobs(repo: {
    host: string;
    owner: string;
    repo: string;
    runId: number;
  }): Promise<CiRunJob[]>;
  fetchJobLog(repo: {
    host: string;
    owner: string;
    repo: string;
    jobId: number;
    jobName: string;
    maxLines?: number;
  }): Promise<string>;
  listOpenPrs(repo: {
    host: string;
    owner: string;
    repo: string;
    baseBranch: string;
  }): Promise<CiOpenPr[]>;
  rerunFailedJobs(repo: {
    host: string;
    owner: string;
    repo: string;
    runId: number;
  }): Promise<void>;
  createDraftPr(input: {
    host: string;
    owner: string;
    repo: string;
    baseBranch: string;
    headRef: string;
    title: string;
    body: string;
  }): Promise<{ number: number; url: string }>;
  commentAndClosePr(input: {
    host: string;
    owner: string;
    repo: string;
    prNumber: number;
    comment: string;
  }): Promise<void>;
}

function asString(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}

function asNumber(v: unknown, fallback = 0): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

export class GitHubActionsCiProvider implements CiGuardProvider {
  private prepare(host: string): void {
    setGhHost(host);
    ensureLocalAuth();
  }

  async getDefaultBranch(repo: {
    host: string;
    owner: string;
    repo: string;
  }): Promise<string> {
    this.prepare(repo.host);
    const out = gh(
      'api',
      `repos/${repo.owner}/${repo.repo}`,
      '--jq',
      '.default_branch',
    );
    return out.trim() || 'main';
  }

  async getBranchTipSha(repo: {
    host: string;
    owner: string;
    repo: string;
    branch: string;
  }): Promise<string> {
    this.prepare(repo.host);
    const encoded = encodeURIComponent(repo.branch);
    const out = gh(
      'api',
      `repos/${repo.owner}/${repo.repo}/branches/${encoded}`,
      '--jq',
      '.commit.sha',
    );
    return out.trim();
  }

  async listBranchRuns(repo: {
    host: string;
    owner: string;
    repo: string;
    branch: string;
    perPage?: number;
  }): Promise<CiWorkflowRun[]> {
    this.prepare(repo.host);
    const perPage = Math.max(1, Math.min(100, repo.perPage ?? 30));
    const encodedBranch = encodeURIComponent(repo.branch);
    const data = ghApi(
      `repos/${repo.owner}/${repo.repo}/actions/runs?branch=${encodedBranch}&event=push&per_page=${perPage}`,
    ) as { workflow_runs?: unknown[] } | null;
    const rawRuns = Array.isArray(data?.workflow_runs)
      ? data.workflow_runs
      : [];
    return rawRuns
      .filter((r): r is Record<string, unknown> => !!r && typeof r === 'object')
      .map((r) => ({
        id: asNumber(r['id']),
        name: asString(r['name'], 'workflow'),
        headSha: asString(r['head_sha']),
        headBranch: asString(r['head_branch']),
        event: asString(r['event']),
        status: asString(r['status']),
        conclusion:
          typeof r['conclusion'] === 'string' ? r['conclusion'] : null,
        runAttempt: Math.max(1, asNumber(r['run_attempt'], 1)),
        htmlUrl: asString(r['html_url']),
        createdAt: asString(r['created_at']),
        updatedAt: asString(r['updated_at']),
      }))
      .filter((r) => r.id > 0 && r.headSha.length > 0);
  }

  async listRunJobs(repo: {
    host: string;
    owner: string;
    repo: string;
    runId: number;
  }): Promise<CiRunJob[]> {
    this.prepare(repo.host);
    // Pages of 30 (gh's own page size): GitHub answers a 100-job page of a
    // large re-run run with a 502, and truncates runs past the first page.
    const out = await ghAsync([
      'api',
      '--paginate',
      `repos/${repo.owner}/${repo.repo}/actions/runs/${repo.runId}/jobs?per_page=30`,
      '--jq',
      '.jobs[] | {id, name, status, conclusion, html_url, steps}',
    ]);
    return out
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((j) => !!j && typeof j === 'object')
      .map((j) => {
        const rawSteps = Array.isArray(j['steps']) ? j['steps'] : [];
        return {
          id: asNumber(j['id']),
          name: asString(j['name'], 'job'),
          status: asString(j['status']),
          conclusion:
            typeof j['conclusion'] === 'string' ? j['conclusion'] : null,
          htmlUrl: asString(j['html_url']),
          steps: rawSteps
            .filter(
              (s): s is Record<string, unknown> => !!s && typeof s === 'object',
            )
            .map((s) => ({
              name: asString(s['name']),
              status: asString(s['status']),
              conclusion:
                typeof s['conclusion'] === 'string' ? s['conclusion'] : null,
              number: asNumber(s['number']),
            })),
        };
      })
      .filter((j) => j.id > 0);
  }

  async fetchJobLog(repo: {
    host: string;
    owner: string;
    repo: string;
    jobId: number;
    jobName: string;
    maxLines?: number;
  }): Promise<string> {
    this.prepare(repo.host);
    const rawMax =
      typeof repo.maxLines === 'number' && Number.isFinite(repo.maxLines)
        ? repo.maxLines
        : 150;
    const maxLines = Math.max(20, Math.min(500, rawMax));
    const path = `repos/${repo.owner}/${repo.repo}/actions/jobs/${repo.jobId}/logs`;
    try {
      let raw: string;
      try {
        raw = await ghAsync(['api', '--allow-escape-sequences', path]);
      } catch (err) {
        const detail = `${String(
          (err as { stderr?: unknown } | null)?.stderr ?? '',
        )} ${err instanceof Error ? err.message : ''}`;
        if (!detail.includes('unknown flag')) throw err;
        raw = await ghAsync(['api', path]);
      }
      return tailJob(
        repo.jobName,
        stripVTControlCharacters(raw),
        maxLines,
      ).join('\n');
    } catch {
      return '';
    }
  }

  async listOpenPrs(repo: {
    host: string;
    owner: string;
    repo: string;
    baseBranch: string;
  }): Promise<CiOpenPr[]> {
    this.prepare(repo.host);
    const raw = gh(
      'pr',
      'list',
      `--repo=${repo.owner}/${repo.repo}`,
      '--state=open',
      `--base=${repo.baseBranch}`,
      '--limit=100',
      '--json=number,title,url,isDraft,headRefName,baseRefName,headRefOid,body',
    );
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((p): p is Record<string, unknown> => !!p && typeof p === 'object')
      .map((p) => ({
        number: asNumber(p['number']),
        title: asString(p['title']),
        url: asString(p['url']),
        isDraft: Boolean(p['isDraft']),
        headRefName: asString(p['headRefName']),
        baseRefName: asString(p['baseRefName']),
        headRefOid: asString(p['headRefOid']),
        body: asString(p['body']),
      }))
      .filter((p) => p.number > 0);
  }

  async rerunFailedJobs(repo: {
    host: string;
    owner: string;
    repo: string;
    runId: number;
  }): Promise<void> {
    this.prepare(repo.host);
    // Non-idempotent POST: ghWithInput does not retry transient 5xx, so an
    // ambiguous proxy 502 cannot send the rerun twice.
    ghWithInput(
      '',
      'api',
      '-X',
      'POST',
      `repos/${repo.owner}/${repo.repo}/actions/runs/${repo.runId}/rerun-failed-jobs`,
    );
  }

  async createDraftPr(input: {
    host: string;
    owner: string;
    repo: string;
    baseBranch: string;
    headRef: string;
    title: string;
    body: string;
  }): Promise<{ number: number; url: string }> {
    this.prepare(input.host);
    const out = ghWithInput(
      input.body,
      'pr',
      'create',
      `--repo=${input.owner}/${input.repo}`,
      '--draft',
      `--base=${input.baseBranch}`,
      `--head=${input.headRef}`,
      `--title=${input.title}`,
      '--body-file=-',
    );
    const url = out
      .split('\n')
      .map((line) => line.trim())
      .find((line) => /^https?:\/\//.test(line));
    const numMatch = url ? /\/pull\/(\d+)\b/.exec(url) : null;
    if (!url || !numMatch) {
      throw new Error(`Unexpected gh pr create output: ${out}`);
    }
    return {
      number: Number.parseInt(numMatch[1]!, 10),
      url,
    };
  }

  async commentAndClosePr(input: {
    host: string;
    owner: string;
    repo: string;
    prNumber: number;
    comment: string;
  }): Promise<void> {
    this.prepare(input.host);
    ghWithInput(
      input.comment,
      'pr',
      'comment',
      String(input.prNumber),
      '--repo',
      `${input.owner}/${input.repo}`,
      '--body-file',
      '-',
    );
    gh(
      'pr',
      'close',
      String(input.prNumber),
      '--repo',
      `${input.owner}/${input.repo}`,
    );
  }
}
