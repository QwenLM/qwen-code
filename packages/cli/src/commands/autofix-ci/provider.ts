/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { stripVTControlCharacters } from 'node:util';
import {
  GH_NOT_AUTHENTICATED_MESSAGE,
  HOSTNAME_RE,
  isGhAuthError,
} from '../review/lib/gh.js';
import { tailJob } from '../autofix-pr/ci-log.js';
import type { CiOpenPr, CiRunJob, CiWorkflowRun } from './types.js';

export interface CiGuardProvider {
  getAuthenticatedUser?(repo: { host: string }): Promise<string | null>;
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
  getWorkflowRun?(repo: {
    host: string;
    owner: string;
    repo: string;
    runId: number;
  }): Promise<CiWorkflowRun | null>;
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

export type GhExecRunner = (
  args: string[],
  options: { host: string; input?: string; retry?: boolean },
) => Promise<string>;

const GH_MAX_RETRIES = 2;
const GH_RETRY_BASE_MS = 1_500;
const GH_TIMEOUT_MS = 60_000;
const GH_MAX_STDOUT_BYTES = 64 * 1024 * 1024;
const TRANSIENT_GH_RE =
  /HTTP 5\d\d|502 Bad Gateway|503 Service Unavailable|504 Gateway|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up/i;

function envForHost(host: string): NodeJS.ProcessEnv {
  const trimmed = host.trim();
  if (!trimmed || !HOSTNAME_RE.test(trimmed)) {
    throw new TypeError(`Invalid GitHub host: ${JSON.stringify(host)}`);
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CLICOLOR_FORCE: '0',
    GH_HOST: trimmed,
  };
  delete env['GH_FORCE_TTY'];
  return env;
}

function runGhOnceAsync(
  args: string[],
  options: { host: string; input?: string },
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('gh', args, {
      env: envForHost(options.host),
      stdio: [options.input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderr = '';
    let settled = false;
    const finish = (err: Error | null, out?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve((out ?? '').replace(/\r\n/g, '\n').trim());
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(Object.assign(new Error('gh timed out'), { code: 'ETIMEDOUT' }));
    }, GH_TIMEOUT_MS);

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutBytes >= GH_MAX_STDOUT_BYTES) return;
      const keep = chunk.subarray(0, GH_MAX_STDOUT_BYTES - stdoutBytes);
      stdoutChunks.push(keep);
      stdoutBytes += keep.length;
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-32 * 1024);
    });
    child.on('error', (err) => finish(err));
    child.on('close', (code, signal) => {
      if (code === 0) {
        finish(null, Buffer.concat(stdoutChunks).toString('utf8'));
        return;
      }
      const err = Object.assign(
        new Error(
          stderr.trim() ||
            `gh exited with ${signal ? `signal ${signal}` : `code ${code}`}`,
        ),
        { status: code, stderr },
      );
      if (isGhAuthError(err)) {
        finish(new Error(GH_NOT_AUTHENTICATED_MESSAGE));
        return;
      }
      finish(err);
    });
    if (options.input !== undefined && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(options.input);
    }
  });
}

async function defaultGhRunner(
  args: string[],
  options: { host: string; input?: string; retry?: boolean },
): Promise<string> {
  const maxAttempts = options.retry ? GH_MAX_RETRIES + 1 : 1;
  for (let attempt = 0; ; attempt++) {
    try {
      return await runGhOnceAsync(args, options);
    } catch (err) {
      const msg = `${String((err as { stderr?: unknown } | null)?.stderr ?? '')} ${err instanceof Error ? err.message : ''}`;
      if (attempt + 1 < maxAttempts && TRANSIENT_GH_RE.test(msg)) {
        await new Promise((r) =>
          setTimeout(r, GH_RETRY_BASE_MS * (attempt + 1)),
        );
        continue;
      }
      throw err;
    }
  }
}

function asString(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}

function asNumber(v: unknown, fallback = 0): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

const GIT_HEX_SHA_RE = /^[0-9a-f]{4,40}$/i;

function parseWorkflowRun(r: Record<string, unknown>): CiWorkflowRun {
  const rawSha = asString(r['head_sha']);
  return {
    id: asNumber(r['id']),
    name: asString(r['name'], 'workflow'),
    headSha: GIT_HEX_SHA_RE.test(rawSha) ? rawSha : '',
    headBranch: asString(r['head_branch']),
    event: asString(r['event']),
    status: asString(r['status']),
    conclusion: typeof r['conclusion'] === 'string' ? r['conclusion'] : null,
    runAttempt: Math.max(1, asNumber(r['run_attempt'], 1)),
    htmlUrl: asString(r['html_url']),
    createdAt: asString(r['created_at']),
    updatedAt: asString(r['updated_at']),
  };
}

export class GitHubActionsCiProvider implements CiGuardProvider {
  constructor(private readonly execGh: GhExecRunner = defaultGhRunner) {}

  async getAuthenticatedUser(repo: { host: string }): Promise<string | null> {
    try {
      const out = await this.execGh(['api', 'user', '--jq', '.login'], {
        host: repo.host,
        retry: true,
      });
      const login = out.trim();
      return login && /^[a-z0-9](?:[a-z0-9_-]*[a-z0-9])?$/i.test(login)
        ? login
        : null;
    } catch {
      return null;
    }
  }

  async getDefaultBranch(repo: {
    host: string;
    owner: string;
    repo: string;
  }): Promise<string> {
    const out = await this.execGh(
      ['api', `repos/${repo.owner}/${repo.repo}`, '--jq', '.default_branch'],
      { host: repo.host, retry: true },
    );
    return out.trim() || 'main';
  }

  async getBranchTipSha(repo: {
    host: string;
    owner: string;
    repo: string;
    branch: string;
  }): Promise<string> {
    const encoded = encodeURIComponent(repo.branch);
    const out = await this.execGh(
      [
        'api',
        `repos/${repo.owner}/${repo.repo}/branches/${encoded}`,
        '--jq',
        '.commit.sha',
      ],
      { host: repo.host, retry: true },
    );
    const sha = out.trim();
    if (!GIT_HEX_SHA_RE.test(sha)) {
      throw new Error(`Unexpected branch tip SHA from GitHub API: ${sha}`);
    }
    return sha;
  }

  async listBranchRuns(repo: {
    host: string;
    owner: string;
    repo: string;
    branch: string;
    perPage?: number;
  }): Promise<CiWorkflowRun[]> {
    const perPage = Math.max(1, Math.min(100, repo.perPage ?? 30));
    const encodedBranch = encodeURIComponent(repo.branch);
    const out = await this.execGh(
      [
        'api',
        `repos/${repo.owner}/${repo.repo}/actions/runs?branch=${encodedBranch}&event=push&per_page=${perPage}`,
      ],
      { host: repo.host, retry: true },
    );
    const data = out
      ? (JSON.parse(out) as { workflow_runs?: unknown[] })
      : null;
    const rawRuns = Array.isArray(data?.workflow_runs)
      ? data.workflow_runs
      : [];
    return rawRuns
      .filter((r): r is Record<string, unknown> => !!r && typeof r === 'object')
      .map(parseWorkflowRun)
      .filter((r) => r.id > 0 && r.headSha.length > 0);
  }

  async getWorkflowRun(repo: {
    host: string;
    owner: string;
    repo: string;
    runId: number;
  }): Promise<CiWorkflowRun | null> {
    try {
      const out = await this.execGh(
        ['api', `repos/${repo.owner}/${repo.repo}/actions/runs/${repo.runId}`],
        { host: repo.host, retry: true },
      );
      if (!out) return null;
      const parsed = JSON.parse(out) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return null;
      }
      const run = parseWorkflowRun(parsed as Record<string, unknown>);
      return run.id > 0 && run.headSha.length > 0 ? run : null;
    } catch {
      return null;
    }
  }

  async listRunJobs(repo: {
    host: string;
    owner: string;
    repo: string;
    runId: number;
  }): Promise<CiRunJob[]> {
    // Pages of 30 (gh's own page size): GitHub answers a 100-job page of a
    // large re-run run with a 502, and truncates runs past the first page.
    const out = await this.execGh(
      [
        'api',
        '--paginate',
        `repos/${repo.owner}/${repo.repo}/actions/runs/${repo.runId}/jobs?per_page=30`,
        '--jq',
        '.jobs[] | {id, name, status, conclusion, html_url, steps}',
      ],
      { host: repo.host, retry: true },
    );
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
    const rawMax =
      typeof repo.maxLines === 'number' && Number.isFinite(repo.maxLines)
        ? repo.maxLines
        : 150;
    const maxLines = Math.max(20, Math.min(500, rawMax));
    const path = `repos/${repo.owner}/${repo.repo}/actions/jobs/${repo.jobId}/logs`;
    try {
      let raw: string;
      try {
        raw = await this.execGh(['api', '--allow-escape-sequences', path], {
          host: repo.host,
          retry: true,
        });
      } catch (err) {
        const detail = `${String(
          (err as { stderr?: unknown } | null)?.stderr ?? '',
        )} ${err instanceof Error ? err.message : ''}`;
        if (!detail.includes('unknown flag')) throw err;
        raw = await this.execGh(['api', path], {
          host: repo.host,
          retry: true,
        });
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
    const encodedBase = encodeURIComponent(repo.baseBranch);
    const out = await this.execGh(
      [
        'api',
        '--paginate',
        `repos/${repo.owner}/${repo.repo}/pulls?state=open&base=${encodedBase}&per_page=100`,
        '--jq',
        '.[] | {number, title, url: .html_url, isDraft: .draft, headRefName: .head.ref, baseRefName: .base.ref, headRefOid: .head.sha, body: (.body // ""), authorLogin: (.user.login // ""), authorAssociation: (.author_association // "")}',
      ],
      { host: repo.host, retry: true },
    );
    if (!out) return [];
    return out
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((p) => !!p && typeof p === 'object')
      .map((p) => {
        const authorLogin = asString(p['authorLogin']);
        const authorAssociation = asString(p['authorAssociation']);
        return {
          number: asNumber(p['number']),
          title: asString(p['title']),
          url: asString(p['url']),
          isDraft: Boolean(p['isDraft']),
          headRefName: asString(p['headRefName']),
          baseRefName: asString(p['baseRefName']),
          headRefOid: asString(p['headRefOid']),
          body: asString(p['body']),
          ...(authorLogin ? { authorLogin } : {}),
          ...(authorAssociation ? { authorAssociation } : {}),
        };
      })
      .filter((p) => p.number > 0);
  }

  async rerunFailedJobs(repo: {
    host: string;
    owner: string;
    repo: string;
    runId: number;
  }): Promise<void> {
    // Non-idempotent POST: never retry transient 5xx.
    await this.execGh(
      [
        'api',
        '-X',
        'POST',
        `repos/${repo.owner}/${repo.repo}/actions/runs/${repo.runId}/rerun-failed-jobs`,
      ],
      { host: repo.host, input: '', retry: false },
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
    const out = await this.execGh(
      [
        'pr',
        'create',
        `--repo=${input.owner}/${input.repo}`,
        '--draft',
        `--base=${input.baseBranch}`,
        `--head=${input.headRef}`,
        `--title=${input.title}`,
        '--body-file=-',
      ],
      { host: input.host, input: input.body, retry: false },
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
    await this.execGh(
      [
        'pr',
        'comment',
        String(input.prNumber),
        '--repo',
        `${input.owner}/${input.repo}`,
        '--body-file',
        '-',
      ],
      { host: input.host, input: input.comment, retry: false },
    );
    await this.execGh(
      [
        'pr',
        'close',
        String(input.prNumber),
        '--repo',
        `${input.owner}/${input.repo}`,
      ],
      { host: input.host, retry: false },
    );
  }
}
