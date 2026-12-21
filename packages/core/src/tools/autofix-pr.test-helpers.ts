/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Shared fixture for the `autofix_pr` suites: a real clone with a linked PR
 * worktree, a watch state file and an external trust anchor, all under a
 * temporary root so nothing touches the host's `~/.qwen`.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/approval-mode.js';

export const PREPARED_AT = '2026-10-25T10:00:00.000Z';

export interface WatchFixture {
  tmpRoot: string;
  dir: string;
  anchorDir: string;
  worktree: string;
}

export function cleanGitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  };
}

export function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: cleanGitEnv(),
  }).trim();
}

/**
 * Creates the clone, its linked PR #12 worktree and the anchor store. The
 * caller stubs `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_NOSYSTEM` and
 * `QWEN_AUTOFIX_ANCHOR_DIR` so the code under test reads the same isolation.
 */
export function createWatchFixture(): WatchFixture {
  const tmpRoot = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'autofix-pr-')),
  );
  const dir = path.join(tmpRoot, 'repo');
  const anchorDir = path.join(tmpRoot, 'anchors');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(anchorDir, { recursive: true });
  gitIn(dir, 'init', '-q', '-b', 'main');
  gitIn(dir, 'config', 'user.email', 'test@example.com');
  gitIn(dir, 'config', 'user.name', 'Test');
  gitIn(dir, 'commit', '-q', '--allow-empty', '-m', 'init');
  const worktree = path.join(dir, '.qwen', 'tmp', 'autofix-pr-12');
  fs.mkdirSync(path.dirname(worktree), { recursive: true });
  gitIn(
    dir,
    'worktree',
    'add',
    '-q',
    '-b',
    'qwen-autofix/pr-12',
    worktree,
    'HEAD',
  );
  return { tmpRoot, dir, anchorDir, worktree };
}

export function writeWatchStateIn(
  fx: Pick<WatchFixture, 'worktree'>,
  overrides: Record<string, unknown> = {},
  root: string,
  pr = 12,
): string {
  const statePath = path.join(
    root,
    '.qwen',
    'tmp',
    `autofix-pr-${pr}-state.json`,
  );
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  // Every field the CLI's own reader requires, and no `ended`/`inPlace` key
  // at all: it refuses both when they are present and null/false, so a
  // fixture carrying them would model a state no helper would ever read.
  const payload = {
    version: 1,
    sessionId: 'session-a',
    host: 'github.com',
    owner: 'o',
    repo: 'r',
    prNumber: pr,
    remote: 'origin',
    pushTarget: 'origin',
    headRefName: 'qwen-autofix/pr-12',
    baseRefName: 'main',
    worktreePath: fx.worktree,
    preparedAt: PREPARED_AT,
    lastKnownHeadSha: 'a'.repeat(40),
    pushedShas: [],
    handledCommentIds: [],
    postedCommentIds: [],
    ...overrides,
  };
  fs.writeFileSync(statePath, `${JSON.stringify(payload)}\n`);
  return statePath;
}

export function writeWatchAnchorIn(
  fx: Pick<WatchFixture, 'dir' | 'anchorDir'>,
  overrides: {
    host?: string;
    owner?: string;
    repo?: string;
    trustRoot?: string;
    cloneRoot?: string;
    pr?: number;
  } = {},
): string {
  const host = overrides.host ?? 'github.com';
  const owner = overrides.owner ?? 'o';
  const repo = overrides.repo ?? 'r';
  const pr = overrides.pr ?? 12;
  const cloneRoot = overrides.cloneRoot ?? fx.dir;
  const trustRoot = overrides.trustRoot ?? fx.dir;
  const slug = [
    host
      .toLowerCase()
      .replace(/:0*443$/, '')
      .replace(/\.$/, '')
      .replace(/^www\.github\.com$/, 'github.com')
      .replace(/:/g, '@'),
    normalizeSegment(owner),
    normalizeSegment(repo),
  ]
    .join('+')
    .replace(/[^a-z0-9._@+-]/g, '_');
  const cloneKey = createHash('sha256')
    .update(path.resolve(cloneRoot))
    .digest('hex')
    .slice(0, 16);
  const file = path.join(fx.anchorDir, slug, `${cloneKey}-pr-${pr}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    `${JSON.stringify({ host, owner, repo, trustRoot })}\n`,
  );
  return file;
}

/** Same segment rule the reader and the CLI writer use: lower-case, no `.git`. */
function normalizeSegment(value: string): string {
  const lower = value.toLowerCase();
  return lower.endsWith('.git') ? lower.slice(0, -4) : lower;
}

/**
 * The JSON `qwen autofix-pr status` prints, which the fake CLI echoes back
 * verbatim for `command: 'status'`. Not the state-file payload: the tool
 * annotates `watches[]`, so a state-shaped fixture leaves the assertions
 * without a row to read.
 */
export function statusJsonIn(
  fx: Pick<WatchFixture, 'worktree'>,
  watch: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    now: new Date().toISOString(),
    watches: [
      {
        pr: 12,
        repo: 'o/r',
        host: 'github.com',
        preparedAt: PREPARED_AT,
        thisSession: true,
        ended: null,
        worktreePath: fx.worktree,
        worktreeExists: true,
        gitTrusted: true,
        ...watch,
      },
    ],
  });
}

export function watchConfigFor(
  fx: Pick<WatchFixture, 'dir'>,
  overrides: Partial<Record<string, unknown>> = {},
): Config {
  return {
    getTargetDir: () => fx.dir,
    getSessionId: () => 'session-a',
    getShellExecutionConfig: () => ({}),
    getApprovalMode: () => ApprovalMode.DEFAULT,
    isTrustedFolder: () => true,
    isSessionAgentSession: () => false,
    isInteractive: () => true,
    getExperimentalZedIntegration: () => false,
    getInputFormat: () => 'text',
    ...overrides,
  } as unknown as Config;
}
