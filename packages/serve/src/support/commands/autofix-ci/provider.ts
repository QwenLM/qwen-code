/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { stripVTControlCharacters } from 'node:util';
import {
  GH_NOT_AUTHENTICATED_MESSAGE,
  isGhAuthError,
} from '../review/lib/gh-auth-error.js';
import { HOSTNAME_RE } from '../review/lib/gh-hostname.js';
import type { CiOpenPr, CiRunJob, CiWorkflowRun } from './types.js';

function tailJob(name: string, log: string, limit: number): string[] {
  const parts: string[] = [];
  let lines = log.split('\n').filter((line) => line !== '');
  const lastError = lines.findLastIndex((line) => line.includes('##[error]'));
  const later = lastError === -1 ? 0 : lines.length - lastError - 1;
  if (later > 0) lines = lines.slice(0, lastError + 1);
  const dropped = lines.length - limit;
  if (dropped > 0) parts.push(`${name}\t… ${dropped} earlier lines omitted`);
  for (const line of lines.slice(-limit)) parts.push(`${name}\t${line}`);
  if (later > 0) parts.push(`${name}\t… ${later} later lines omitted`);
  return parts;
}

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
  listTipRuns?(repo: {
    host: string;
    owner: string;
    repo: string;
    branch: string;
    headSha: string;
  }): Promise<{ runs: CiWorkflowRun[]; complete: boolean }>;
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
  getPullRequest?(repo: {
    host: string;
    owner: string;
    repo: string;
    prNumber: number;
  }): Promise<CiOpenPr | null>;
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
  options: {
    host: string;
    input?: string;
    retry?: boolean;
    env?: Readonly<NodeJS.ProcessEnv>;
  },
) => Promise<string>;

const GH_MAX_RETRIES = 2;
const GH_RETRY_BASE_MS = 1_500;
const GH_TIMEOUT_MS = 60_000;
const GH_MAX_STDOUT_BYTES = 64 * 1024 * 1024;
const TRANSIENT_GH_RE =
  /HTTP 5\d\d|502 Bad Gateway|503 Service Unavailable|504 Gateway|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up/i;

function envForHost(
  host: string,
  baseEnv?: Readonly<NodeJS.ProcessEnv>,
): NodeJS.ProcessEnv {
  const trimmed = host.trim();
  if (!trimmed || !HOSTNAME_RE.test(trimmed)) {
    throw new TypeError(`Invalid GitHub host: ${JSON.stringify(host)}`);
  }
  const env: NodeJS.ProcessEnv = {
    ...(baseEnv ?? process.env),
    CLICOLOR_FORCE: '0',
    GH_HOST: trimmed,
  };
  delete env['GH_FORCE_TTY'];
  return env;
}

function runGhOnceAsync(
  args: string[],
  options: {
    host: string;
    input?: string;
    env?: Readonly<NodeJS.ProcessEnv>;
  },
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('gh', args, {
      env: envForHost(options.host, options.env),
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
      stdoutChunks.push(chunk);
      stdoutBytes += chunk.length;
      let excess = stdoutBytes - GH_MAX_STDOUT_BYTES;
      while (excess > 0 && stdoutChunks.length > 0) {
        const first = stdoutChunks[0]!;
        if (first.length <= excess) {
          excess -= first.length;
          stdoutBytes -= first.length;
          stdoutChunks.shift();
        } else {
          stdoutChunks[0] = first.subarray(excess);
          stdoutBytes -= excess;
          excess = 0;
        }
      }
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
  options: {
    host: string;
    input?: string;
    retry?: boolean;
    env?: Readonly<NodeJS.ProcessEnv>;
  },
): Promise<string> {
  const maxAttempts = options.retry ? GH_MAX_RETRIES + 1 : 1;
  for (let attempt = 0; ; attempt++) {
    try {
      return await runGhOnceAsync(args, options);
    } catch (err) {
      const msg = `${String((err as { stderr?: unknown } | null)?.stderr ?? '')} ${String((err as { code?: unknown } | null)?.code ?? '')} ${err instanceof Error ? err.message : ''}`;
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

const GIT_HEX_SHA_RE = /^(?:[0-9a-f]{4,40}|[0-9a-f]{64})$/i;

const MAX_TIP_RUN_PAGES = 10;

function parseWorkflowRun(r: Record<string, unknown>): CiWorkflowRun {
  const rawSha = asString(r['head_sha']);
  const rawWorkflowId = asNumber(r['workflow_id']);
  const workflowId =
    Number.isSafeInteger(rawWorkflowId) && rawWorkflowId > 0
      ? rawWorkflowId
      : undefined;
  const workflowPath = asString(r['path']).trim() || undefined;
  return {
    id: asNumber(r['id']),
    name: asString(r['name'], 'workflow'),
    ...(workflowId !== undefined ? { workflowId } : {}),
    ...(workflowPath ? { workflowPath } : {}),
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
  private readonly execGh: GhExecRunner;

  constructor(
    execGh: GhExecRunner = defaultGhRunner,
    env?: Readonly<NodeJS.ProcessEnv>,
  ) {
    this.execGh = env
      ? (args, options) => execGh(args, { ...options, env })
      : execGh;
  }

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

  async listTipRuns(repo: {
    host: string;
    owner: string;
    repo: string;
    branch: string;
    headSha: string;
  }): Promise<{ runs: CiWorkflowRun[]; complete: boolean }> {
    const encodedBranch = encodeURIComponent(repo.branch);
    const encodedSha = encodeURIComponent(repo.headSha);
    const byId = new Map<number, CiWorkflowRun>();
    let totalCount: number | null = null;
    let seenRaw = 0;
    let complete = false;
    for (let page = 1; page <= MAX_TIP_RUN_PAGES; page++) {
      const pageParam = page > 1 ? `&page=${page}` : '';
      const out = await this.execGh(
        [
          'api',
          `repos/${repo.owner}/${repo.repo}/actions/runs?branch=${encodedBranch}&event=push&head_sha=${encodedSha}&per_page=100${pageParam}`,
        ],
        { host: repo.host, retry: true },
      );
      const data = out
        ? (JSON.parse(out) as {
            total_count?: unknown;
            workflow_runs?: unknown[];
          })
        : null;
      if (
        typeof data?.total_count === 'number' &&
        Number.isFinite(data.total_count) &&
        data.total_count >= 0
      ) {
        totalCount = data.total_count;
      }
      const rawRuns = Array.isArray(data?.workflow_runs)
        ? data.workflow_runs
        : [];
      seenRaw += rawRuns.length;
      let added = 0;
      for (const item of rawRuns) {
        if (!item || typeof item !== 'object') continue;
        const parsed = parseWorkflowRun(item as Record<string, unknown>);
        if (parsed.id > 0 && parsed.headSha.length > 0) {
          if (!byId.has(parsed.id)) added++;
          byId.set(parsed.id, parsed);
        }
      }
      if (rawRuns.length === 0) {
        complete = totalCount === null || byId.size >= totalCount;
        break;
      }
      if (totalCount !== null && seenRaw >= totalCount) {
        complete = byId.size >= totalCount;
        break;
      }
      if (totalCount === null && rawRuns.length < 100) {
        complete = true;
        break;
      }
      if (added === 0) {
        complete = false;
        break;
      }
    }
    return { runs: [...byId.values()], complete };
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

  async getPullRequest(repo: {
    host: string;
    owner: string;
    repo: string;
    prNumber: number;
  }): Promise<CiOpenPr | null> {
    let out: string;
    try {
      out = await this.execGh(
        ['api', `repos/${repo.owner}/${repo.repo}/pulls/${repo.prNumber}`],
        { host: repo.host, retry: true },
      );
    } catch (err) {
      const message = `${String((err as { stderr?: unknown } | null)?.stderr ?? '')} ${err instanceof Error ? err.message : String(err)}`;
      if (/\(HTTP 404\)|\bHTTP 404\b/i.test(message)) return null;
      throw err;
    }
    if (!out) return null;
    const p = JSON.parse(out) as Record<string, unknown>;
    if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
    if (asString(p['state']).toLowerCase() !== 'open') return null;
    const head =
      p['head'] && typeof p['head'] === 'object'
        ? (p['head'] as Record<string, unknown>)
        : {};
    const base =
      p['base'] && typeof p['base'] === 'object'
        ? (p['base'] as Record<string, unknown>)
        : {};
    const user =
      p['user'] && typeof p['user'] === 'object'
        ? (p['user'] as Record<string, unknown>)
        : {};
    const number = asNumber(p['number']);
    if (number <= 0) return null;
    const authorLogin = asString(user['login']);
    const authorAssociation = asString(p['author_association']);
    return {
      number,
      title: asString(p['title']),
      url: asString(p['html_url']),
      isDraft: Boolean(p['draft']),
      headRefName: asString(head['ref']),
      baseRefName: asString(base['ref']),
      headRefOid: asString(head['sha']),
      body: asString(p['body']),
      ...(authorLogin ? { authorLogin } : {}),
      ...(authorAssociation ? { authorAssociation } : {}),
    };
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
        'close',
        String(input.prNumber),
        '--repo',
        `${input.owner}/${input.repo}`,
      ],
      { host: input.host, retry: false },
    );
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
  }
}
