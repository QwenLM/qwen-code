/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WORKTREE_SESSION_FILE } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import {
  createGitHubPullRequest,
  fetchGitHubPullRequests,
  fetchGitHubPullRequestFiles,
  fetchPullRequestByReference,
  fetchRemoteWebUrl,
  getDefaultBranch,
  readGitHubPullRequestTemplate,
  type FetchGitHubPullRequestFilesResult,
} from '@qwen-code/qwen-code-core/utils/github-prs.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { sendBridgeError } from '../server/error-response.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import { registerWorkspaceQualifiedGitHubPrsRoutes } from './workspace-github-prs.js';

vi.mock(
  '@qwen-code/qwen-code-core/utils/github-prs.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/qwen-code-core/utils/github-prs.js')
    >()),
    createGitHubPullRequest: vi.fn(),
    fetchGitHubPullRequests: vi.fn(),
    fetchGitHubPullRequestFiles: vi.fn(),
    fetchPullRequestByReference: vi.fn(),
    fetchRemoteWebUrl: vi.fn(),
    getDefaultBranch: vi.fn(),
    readGitHubPullRequestTemplate: vi.fn(),
  }),
);

const mockDebugLogger = vi.hoisted(() => ({
  debug: vi.fn(),
  warn: vi.fn(),
}));
vi.mock('@qwen-code/qwen-code-core/utils/debugLogger.js', () => ({
  createDebugLogger: () => mockDebugLogger,
}));

const createGitHubPullRequestMock = vi.mocked(createGitHubPullRequest);
const fetchGitHubPullRequestsMock = vi.mocked(fetchGitHubPullRequests);
const fetchGitHubPullRequestFilesMock = vi.mocked(fetchGitHubPullRequestFiles);
const getDefaultBranchMock = vi.mocked(getDefaultBranch);
const readGitHubPullRequestTemplateMock = vi.mocked(
  readGitHubPullRequestTemplate,
);
const fetchPullRequestByReferenceMock = vi.mocked(fetchPullRequestByReference);
const fetchRemoteWebUrlMock = vi.mocked(fetchRemoteWebUrl);

const passthroughMutate = () =>
  ((_req: unknown, _res: unknown, next: () => void) => next()) as never;

function runtime(
  workspaceId: string,
  workspaceCwd: string,
  trusted: boolean,
  effectiveEnv?: Record<string, string | undefined>,
): WorkspaceRuntime {
  return {
    workspaceId,
    workspaceCwd,
    primary: workspaceId === 'primary',
    trusted,
    env: {
      mode: 'parent-process',
      overlayKeys: [],
      ...(effectiveEnv !== undefined ? { effectiveEnv } : {}),
    },
    bridge: { publishWorkspaceEvent: vi.fn() } as unknown as AcpSessionBridge,
  } as unknown as WorkspaceRuntime;
}

function registry(runtimes: WorkspaceRuntime[]): WorkspaceRegistry {
  return createWorkspaceRegistry(runtimes);
}

function mount(deps: { cacheTtlMs?: number; filesCacheTtlMs?: number } = {}) {
  const app = express();
  registerWorkspaceQualifiedGitHubPrsRoutes(app, {
    workspaceRegistry: registry([runtime('primary', '/work/main', true)]),
    sendBridgeError,
    mutate: passthroughMutate,
    ...deps,
  });
  return app;
}

const PR = {
  number: 42,
  title: 'Add a thing',
  url: 'https://github.com/o/r/pull/42',
  author: 'octocat',
  headRefName: 'feat/thing',
  state: 'open' as const,
  reviewDecision: 'approved' as const,
  checks: 'passing' as const,
  updatedAt: 1_800_000_000,
};

describe('workspace GitHub PR routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('lists pull requests for the selected trusted workspace', async () => {
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [PR],
    });
    const app = express();
    const primary = runtime('primary', '/work/main', true);
    const secondary = runtime('secondary', '/work/secondary', true);
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: registry([primary, secondary]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const response = await request(app).get('/workspaces/secondary/github/prs');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      v: 1,
      workspaceCwd: '/work/secondary',
      available: true,
      pullRequests: [PR],
      fetchedAt: expect.any(Number),
      truncated: false,
      limit: 30,
    });
    expect(fetchGitHubPullRequestsMock).toHaveBeenCalledWith(
      '/work/secondary',
      undefined,
      { state: 'open', limit: 30, signal: expect.any(AbortSignal) },
    );
  });

  it('returns available:false when the workspace is not a git repository', async () => {
    fetchGitHubPullRequestsMock.mockResolvedValue({ kind: 'not_a_repo' });
    const app = express();
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: registry([runtime('primary', '/work/main', true)]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const response = await request(app).get('/workspaces/primary/github/prs');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      v: 1,
      workspaceCwd: '/work/main',
      available: false,
      pullRequests: [],
    });
  });

  it('rejects an untrusted workspace before calling gh', async () => {
    const app = express();
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: registry([
        runtime('primary', '/work/main', true),
        runtime('untrusted', '/work/untrusted', false),
      ]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const response = await request(app).get('/workspaces/untrusted/github/prs');

    expect(response.status).toBe(403);
    expect(response.body.code).toBe('untrusted_workspace');
    expect(fetchGitHubPullRequestsMock).not.toHaveBeenCalled();
  });

  it('rejects an unknown workspace before calling gh', async () => {
    const app = express();
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: registry([runtime('primary', '/work/main', true)]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const response = await request(app).get('/workspaces/missing/github/prs');

    expect(response.status).toBe(400);
    expect(response.body.code).toBe('workspace_mismatch');
    expect(fetchGitHubPullRequestsMock).not.toHaveBeenCalled();
  });

  it('maps a missing gh binary to github_cli_unavailable', async () => {
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'cli_unavailable',
    });
    const app = express();
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: registry([runtime('primary', '/work/main', true)]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const response = await request(app).get('/workspaces/primary/github/prs');

    expect(response.status).toBe(502);
    expect(response.body.code).toBe('github_cli_unavailable');
  });

  it('maps gh failures to github_prs_failed and sanitizes workspace paths', async () => {
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'failed',
      message: 'fatal: /work/main is not a GitHub remote',
      gitRoot: '/work/main',
    });
    const app = express();
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: registry([runtime('primary', '/work/main', true)]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const response = await request(app).get('/workspaces/primary/github/prs');

    expect(response.status).toBe(502);
    expect(response.body).toMatchObject({
      error: 'fatal: <workspace> is not a GitHub remote',
      code: 'github_prs_failed',
    });
    expect(response.body.error).not.toContain('/work/main');
  });

  it('sweeps an absolute gh binary path out of a spawn failure', async () => {
    // The resolver can hand the child an absolute install path; Node embeds
    // it in the spawn error, and this body is what remote clients read. Only
    // a fail-closed absolute-path sweep keeps the host layout out.
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'failed',
      message: 'spawn /Users/alice/.local/bin/gh EACCES',
      gitRoot: '/work/main',
    });
    const app = express();
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: registry([runtime('primary', '/work/main', true)]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const response = await request(app).get('/workspaces/primary/github/prs');

    expect(response.status).toBe(502);
    expect(response.body.code).toBe('github_prs_failed');
    expect(response.body.error).toBe('spawn <path> EACCES');
    expect(response.body.error).not.toContain('/Users/alice');
  });

  it('redacts the resolved fallback binary even when its path has spaces', async () => {
    // A whitespace-bounded token sweep cannot own `/Users/John Smith/...`; the
    // producer's exact value is the only thing that can.
    const binary = '/Users/John Smith/.local/bin/gh';
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'failed',
      message: `spawn ${binary} EACCES`,
      gitRoot: '/work/main',
      binary,
    });
    const app = mount();

    const response = await request(app).get('/workspaces/primary/github/prs');

    expect(response.status).toBe(502);
    expect(response.body.error).toBe('spawn <path> EACCES');
    expect(response.body.error).not.toContain('Smith');
    expect(response.body.error).not.toContain('.local');
  });

  it('sweeps paths glued after = and a backtick', async () => {
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'failed',
      message:
        'open=/Users/alice/.config/gh/hosts.yml; see `/Users/alice/.ssh/config`',
      gitRoot: '/work/main',
    });
    const app = mount();

    const response = await request(app).get('/workspaces/primary/github/prs');

    expect(response.status).toBe(502);
    expect(response.body.error).not.toContain('/Users/alice');
    expect(response.body.error).toContain('<path>');
  });

  it('sweeps drive-letter and UNC paths', async () => {
    // gh's own stderr is the producer here; the Windows shapes the sweep
    // names must not survive on a Windows daemon host.
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'failed',
      message:
        'could not open C:\\Users\\alice\\hosts.yml; spawn \\\\host\\share\\gh EACCES',
      gitRoot: '/work/main',
    });
    const app = mount();

    const response = await request(app).get('/workspaces/primary/github/prs');

    expect(response.status).toBe(502);
    expect(response.body.error).not.toContain('alice');
    expect(response.body.error).not.toContain('share');
    expect(response.body.error).toContain('<path>');
  });

  it('sweeps an absolute path out of a PR create spawn failure', async () => {
    createGitHubPullRequestMock.mockResolvedValue({
      kind: 'failed',
      message: 'spawn /Users/alice/.local/bin/gh EACCES',
      gitRoot: '/work/main',
    });
    const app = express();
    app.use(express.json());
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: registry([runtime('primary', '/work/main', true)]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const response = await request(app)
      .post('/workspaces/primary/github/prs/create')
      .send({ title: 'Add a thing' });

    expect(response.status).toBe(502);
    expect(response.body.error).toBe('spawn <path> EACCES');
    expect(response.body.error).not.toContain('/Users/alice');
  });

  it('logs the raw gh failure server-side while redacting the body', async () => {
    const raw = 'spawn /Users/alice/.local/bin/gh EACCES';
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'failed',
      message: raw,
      gitRoot: '/work/main',
    });
    const app = mount();

    const response = await request(app).get('/workspaces/primary/github/prs');

    expect(mockDebugLogger.debug).toHaveBeenCalledWith(
      'GitHub PR list failed',
      {
        workspaceCwd: '/work/main',
        gitRoot: '/work/main',
        message: raw,
      },
    );
    expect(response.body.error).not.toContain('/Users/alice');
  });

  it('sanitizes a path straddling the display cap before truncating', async () => {
    const gitRoot = '/work/main';
    // Place the git root across the 512-char display boundary; the route must
    // redact it before truncating, not cut it off mid-token.
    const message = 'e'.repeat(505) + gitRoot + ' denied';
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'failed',
      message,
      gitRoot,
    });
    const app = express();
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: registry([runtime('primary', '/work/main', true)]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const response = await request(app).get('/workspaces/primary/github/prs');

    expect(response.status).toBe(502);
    expect(response.body.code).toBe('github_prs_failed');
    expect(response.body.error).not.toContain(gitRoot);
    expect(response.body.error.length).toBeLessThanOrEqual(512);
  });

  it('sanitizes the git root (not just the workspace cwd) on PR create failure', async () => {
    // gh runs at the git root, which may be a parent of the workspace cwd; a
    // failure message can embed that root, so it must be redacted too.
    createGitHubPullRequestMock.mockResolvedValue({
      kind: 'failed',
      message: 'fatal: /work is not a GitHub remote',
      gitRoot: '/work',
    });
    const app = express();
    app.use(express.json());
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: registry([runtime('primary', '/work/main', true)]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const response = await request(app)
      .post('/workspaces/primary/github/prs/create')
      .send({ title: 'Add a thing' });

    expect(response.status).toBe(502);
    expect(response.body).toMatchObject({
      error: 'fatal: <workspace> is not a GitHub remote',
      code: 'github_pr_create_failed',
    });
    expect(response.body.error).not.toContain('/work');
  });

  it('maps a not-a-repo result to 404 on PR create', async () => {
    createGitHubPullRequestMock.mockResolvedValue({ kind: 'not_a_repo' });
    const app = express();
    app.use(express.json());
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: registry([runtime('primary', '/work/main', true)]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const response = await request(app)
      .post('/workspaces/primary/github/prs/create')
      .send({ title: 'Add a thing' });

    expect(response.status).toBe(404);
    expect(response.body).toEqual({ error: 'not_a_git_repository' });
  });

  it('maps a missing gh binary to 502 on PR create', async () => {
    createGitHubPullRequestMock.mockResolvedValue({
      kind: 'cli_unavailable',
    });
    const app = express();
    app.use(express.json());
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: registry([runtime('primary', '/work/main', true)]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const response = await request(app)
      .post('/workspaces/primary/github/prs/create')
      .send({ title: 'Add a thing' });

    expect(response.status).toBe(502);
    expect(response.body.code).toBe('github_cli_unavailable');
  });

  it('falls back to the bridge error mapper on unexpected throws', async () => {
    fetchGitHubPullRequestsMock.mockRejectedValue(new Error('boom'));
    const app = express();
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: registry([runtime('primary', '/work/main', true)]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const response = await request(app).get('/workspaces/primary/github/prs');

    expect(response.status).toBe(500);
    expect(response.body.error).toBe('boom');
  });

  it('returns runtime-unavailable on default-branch when the generation is closed', async () => {
    const generationGuard = createWorkspaceGenerationGuard();
    generationGuard.close();
    const guarded = {
      ...runtime('primary', '/work/main', true),
      generationGuard,
    };
    const app = express();
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: registry([guarded]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const response = await request(app).get(
      '/workspaces/primary/github/default-branch',
    );

    expect(response.status).toBe(503);
    expect(response.body.code).toBe('workspace_runtime_unavailable');
  });

  it('creates a pull request and returns 201 with url and number', async () => {
    createGitHubPullRequestMock.mockResolvedValue({
      kind: 'ok',
      url: 'https://github.com/o/r/pull/43',
      number: 43,
    });
    const app = express();
    app.use(express.json());
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: registry([runtime('primary', '/work/main', true)]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const response = await request(app)
      .post('/workspaces/primary/github/prs/create')
      .send({ title: 'Add a thing' });

    expect(response.status).toBe(201);
    expect(response.body).toEqual({
      url: 'https://github.com/o/r/pull/43',
      number: 43,
    });
    expect(createGitHubPullRequestMock).toHaveBeenCalledWith(
      '/work/main',
      {
        title: 'Add a thing',
        body: undefined,
        base: undefined,
        head: undefined,
      },
      undefined,
    );
  });

  it('forwards draft boolean and rejects non-boolean draft with 400 on PR create', async () => {
    createGitHubPullRequestMock.mockResolvedValue({
      kind: 'ok',
      url: 'https://github.com/o/r/pull/44',
      number: 44,
    });
    const app = express();
    app.use(express.json());
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: registry([runtime('primary', '/work/main', true)]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const bad = await request(app)
      .post('/workspaces/primary/github/prs/create')
      .send({ title: 'Bad draft', draft: 'true' });
    expect(bad.status).toBe(400);
    expect(bad.body).toEqual({ error: 'draft must be a boolean' });
    expect(createGitHubPullRequestMock).not.toHaveBeenCalled();

    const ok = await request(app)
      .post('/workspaces/primary/github/prs/create')
      .send({ title: 'Draft thing', draft: true });
    expect(ok.status).toBe(201);
    expect(createGitHubPullRequestMock).toHaveBeenCalledWith(
      '/work/main',
      {
        title: 'Draft thing',
        body: undefined,
        base: undefined,
        head: undefined,
        draft: true,
      },
      undefined,
    );
  });

  it('returns the repository PR template or null for a trusted workspace and enforces trust/generation gates', async () => {
    readGitHubPullRequestTemplateMock
      .mockResolvedValueOnce('## Summary\n\n## Tests')
      .mockResolvedValueOnce(null);
    const generationGuard = createWorkspaceGenerationGuard();
    const app = express();
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: registry([
        { ...runtime('primary', '/work/main', true), generationGuard },
        runtime('untrusted', '/work/untrusted', false),
      ]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const found = await request(app).get(
      '/workspaces/primary/github/pr-template',
    );
    expect(found.status).toBe(200);
    expect(found.body).toEqual({
      v: 1,
      workspaceCwd: '/work/main',
      template: '## Summary\n\n## Tests',
    });
    expect(readGitHubPullRequestTemplateMock).toHaveBeenCalledWith(
      '/work/main',
    );

    const absent = await request(app).get(
      '/workspaces/primary/github/pr-template',
    );
    expect(absent.status).toBe(200);
    expect(absent.body).toEqual({
      v: 1,
      workspaceCwd: '/work/main',
      template: null,
    });

    const untrusted = await request(app).get(
      '/workspaces/untrusted/github/pr-template',
    );
    expect(untrusted.status).toBe(403);
    expect(untrusted.body.code).toBe('untrusted_workspace');

    const unknown = await request(app).get(
      '/workspaces/missing/github/pr-template',
    );
    expect(unknown.status).toBe(400);
    expect(unknown.body.code).toBe('workspace_mismatch');

    const outside = await request(app)
      .get('/workspaces/primary/github/pr-template')
      .query({ cwd: '/etc' });
    expect(outside.status).toBe(400);
    expect(outside.body.error).toBe('invalid_cwd');

    generationGuard.close();
    const closed = await request(app).get(
      '/workspaces/primary/github/pr-template',
    );
    expect(closed.status).toBe(503);
    expect(closed.body.code).toBe('workspace_runtime_unavailable');
  });

  it('returns 503 if the generation guard closes while the PR template is being read', async () => {
    const generationGuard = createWorkspaceGenerationGuard();
    readGitHubPullRequestTemplateMock.mockImplementationOnce(async () => {
      generationGuard.close();
      return '## Late Template';
    });
    const app = express();
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: registry([
        { ...runtime('primary', '/work/main', true), generationGuard },
      ]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const res = await request(app).get(
      '/workspaces/primary/github/pr-template',
    );

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('workspace_runtime_unavailable');
  });

  it('reads the PR template from an owned managed-worktree cwd instead of the workspace root', async () => {
    const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-template-wt-'));
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-template-home-'));
    const gitEnv = {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    };
    try {
      execFileSync('git', ['init', '-b', 'main'], {
        cwd: wsDir,
        env: gitEnv,
        stdio: 'ignore',
      });
      fs.writeFileSync(path.join(wsDir, 'README.md'), 'hi\n');
      execFileSync('git', ['add', 'README.md'], {
        cwd: wsDir,
        env: gitEnv,
        stdio: 'ignore',
      });
      execFileSync(
        'git',
        ['-c', 'commit.gpgsign=false', 'commit', '-m', 'init'],
        { cwd: wsDir, env: gitEnv, stdio: 'ignore' },
      );
      const wtDir = path.join(wsDir, '.qwen', 'worktrees', 'wt-template');
      fs.mkdirSync(path.dirname(wtDir), { recursive: true });
      execFileSync('git', ['worktree', 'add', '-b', 'wt-template', wtDir], {
        cwd: wsDir,
        env: gitEnv,
        stdio: 'ignore',
      });
      const realWsDir = fs.realpathSync(wsDir);
      const realWtDir = fs.realpathSync(wtDir);
      const wtSessionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const wtRuntimeEnv = {
        ...process.env,
        HOME: tmpHome,
        QWEN_RUNTIME_DIR: tmpHome,
      };
      const wtRuntime = {
        ...runtime('primary', realWsDir, true, wtRuntimeEnv),
        bridge: {
          publishWorkspaceEvent: vi.fn(),
          getSessionExecutionSnapshot: (id: string) =>
            id === wtSessionId
              ? {
                  sessionId: id,
                  workspaceCwd: realWsDir,
                  worktree: { path: realWtDir },
                }
              : { sessionId: id, workspaceCwd: realWsDir },
        } as unknown as AcpSessionBridge,
      } as WorkspaceRuntime;
      const sidecarPath =
        createWorkspaceRuntimeSessionService(wtRuntime).getWorktreeSessionPath(
          wtSessionId,
        );
      fs.mkdirSync(path.dirname(sidecarPath), { recursive: true });
      fs.writeFileSync(
        sidecarPath,
        JSON.stringify({ worktreePath: realWtDir }),
      );
      fs.writeFileSync(
        path.join(realWtDir, WORKTREE_SESSION_FILE),
        `${wtSessionId}\n`,
      );
      readGitHubPullRequestTemplateMock.mockResolvedValueOnce(
        '## Worktree Template',
      );
      const app = express();
      registerWorkspaceQualifiedGitHubPrsRoutes(app, {
        workspaceRegistry: registry([wtRuntime]),
        sendBridgeError,
        mutate: passthroughMutate,
      });

      const res = await request(app)
        .get('/workspaces/primary/github/pr-template')
        .query({ cwd: realWtDir, sessionId: wtSessionId });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        v: 1,
        workspaceCwd: realWsDir,
        template: '## Worktree Template',
      });
      expect(readGitHubPullRequestTemplateMock).toHaveBeenCalledWith(realWtDir);
      expect(readGitHubPullRequestTemplateMock).not.toHaveBeenCalledWith(
        realWsDir,
      );
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
      fs.rmSync(wsDir, { recursive: true, force: true });
    }
  });

  it('returns the default branch for a trusted workspace', async () => {
    getDefaultBranchMock.mockResolvedValue('origin/main');
    const app = express();
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: registry([runtime('primary', '/work/main', true)]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const response = await request(app).get(
      '/workspaces/primary/github/default-branch',
    );

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ branch: 'origin/main' });
    expect(getDefaultBranchMock).toHaveBeenCalledWith('/work/main', undefined);
  });

  it('falls back to origin/main when getDefaultBranch returns null', async () => {
    getDefaultBranchMock.mockResolvedValue(null);
    const app = express();
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: registry([runtime('primary', '/work/main', true)]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const response = await request(app).get(
      '/workspaces/primary/github/default-branch',
    );

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ branch: 'origin/main' });
  });

  it('returns a PR file list and scale for a trusted workspace', async () => {
    fetchGitHubPullRequestFilesMock.mockResolvedValue({
      kind: 'ok',
      files: {
        files: [{ path: 'src/a.ts', additions: 10, deletions: 2 }],
        hiddenCount: 0,
        additions: 10,
        deletions: 2,
        headSha: 'abc1234',
      },
    });
    const app = mount();

    const response = await request(app).get(
      '/workspaces/primary/github/prs/42/files',
    );

    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toContain('no-store');
    expect(response.body).toEqual({
      v: 1,
      workspaceCwd: '/work/main',
      available: true,
      files: [{ path: 'src/a.ts', additions: 10, deletions: 2 }],
      hiddenCount: 0,
      additions: 10,
      deletions: 2,
      headSha: 'abc1234',
      viewedStateStatus: 'unavailable',
    });
    expect(fetchGitHubPullRequestFilesMock).toHaveBeenCalledWith(
      '/work/main',
      42,
      undefined,
      undefined,
    );
  });

  it('keeps concurrent same-number requests in different workspaces separate', async () => {
    // The coalescing key's cwd component: the same PR number in two
    // workspaces is two different probes and two different gh calls.
    const gates: Array<(r: FetchGitHubPullRequestFilesResult) => void> = [];
    fetchGitHubPullRequestFilesMock.mockImplementation(
      () =>
        new Promise<FetchGitHubPullRequestFilesResult>((resolve) => {
          gates.push(resolve);
        }),
    );
    const app = express();
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: registry([
        runtime('primary', '/work/main', true),
        runtime('secondary', '/work/second', true),
      ]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const p1 = request(app)
      .get('/workspaces/primary/github/prs/42/files')
      .then((r) => r);
    const p2 = request(app)
      .get('/workspaces/secondary/github/prs/42/files')
      .then((r) => r);
    await new Promise((r) => setTimeout(r, 50));
    expect(gates).toHaveLength(2);
    gates[0]!({
      kind: 'ok',
      files: {
        files: [{ path: 'main.ts', additions: 1, deletions: 0 }],
        hiddenCount: 0,
        additions: 1,
        deletions: 0,
        headSha: 'mmm',
      },
    });
    gates[1]!({
      kind: 'ok',
      files: {
        files: [{ path: 'second.ts', additions: 2, deletions: 0 }],
        hiddenCount: 0,
        additions: 2,
        deletions: 0,
        headSha: 'sss',
      },
    });
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1.body.files).toEqual([
      { path: 'main.ts', additions: 1, deletions: 0 },
    ]);
    expect(r2.body.files).toEqual([
      { path: 'second.ts', additions: 2, deletions: 0 },
    ]);
    expect(fetchGitHubPullRequestFilesMock).toHaveBeenCalledTimes(2);
    expect(fetchGitHubPullRequestFilesMock).toHaveBeenNthCalledWith(
      1,
      '/work/main',
      42,
      undefined,
      undefined,
    );
    expect(fetchGitHubPullRequestFilesMock).toHaveBeenNthCalledWith(
      2,
      '/work/second',
      42,
      undefined,
      undefined,
    );
  });

  it('forwards the repo query parameter to the core helper', async () => {
    fetchGitHubPullRequestFilesMock.mockResolvedValue({
      kind: 'ok',
      files: {
        files: [],
        hiddenCount: 0,
        additions: 0,
        deletions: 0,
        headSha: '',
      },
    });
    const app = mount();

    const response = await request(app).get(
      '/workspaces/primary/github/prs/42/files?repo=other%2Frepo',
    );

    expect(response.status).toBe(200);
    expect(fetchGitHubPullRequestFilesMock).toHaveBeenCalledWith(
      '/work/main',
      42,
      undefined,
      'other/repo',
    );
  });

  it('rejects a repeated repo query key with 400 before calling gh', async () => {
    // Express's simple parser turns a repeated key into an array; dropping it
    // silently would answer with a same-numbered local PR instead.
    const app = mount();
    const response = await request(app).get(
      '/workspaces/primary/github/prs/42/files?repo=a%2Fb&repo=c%2Fd',
    );
    expect(response.status).toBe(400);
    expect(response.body.errorKind).toBe('parse_error');
    expect(fetchGitHubPullRequestFilesMock).not.toHaveBeenCalled();
  });

  it('rejects an empty repo query value with 400 before calling gh', async () => {
    const app = mount();
    const response = await request(app).get(
      '/workspaces/primary/github/prs/42/files?repo=',
    );
    expect(response.status).toBe(400);
    expect(response.body.errorKind).toBe('parse_error');
    expect(fetchGitHubPullRequestFilesMock).not.toHaveBeenCalled();
  });

  it('maps a malformed repo slug to 400, not a gh failure', async () => {
    // A slug the core validator refuses (three path segments) is a caller
    // error, not a gh failure. (`../..` is NOT such a case: '.' is in the slug
    // charset, so it is valid-format and resolves via gh like any other repo.)
    // The route classifies by the machine-readable reason the core test pins,
    // not the prose — rewording the message must not turn this into a 502.
    fetchGitHubPullRequestFilesMock.mockResolvedValue({
      kind: 'failed',
      message: 'invalid pull request repository',
      reason: 'invalid_repo',
      gitRoot: '/work/main',
    });
    const app = mount();
    const response = await request(app).get(
      '/workspaces/primary/github/prs/42/files?repo=owner%2Frepo%2Fextra',
    );
    expect(response.status).toBe(400);
    expect(response.body.errorKind).toBe('parse_error');
    expect(fetchGitHubPullRequestFilesMock).toHaveBeenCalledWith(
      '/work/main',
      42,
      undefined,
      'owner/repo/extra',
    );
  });

  it('refuses a host-qualified repo slug gh is not configured to serve', async () => {
    // gh presents the credential it holds for whatever host a selector names,
    // and this slug comes straight from the query string. The argv-shape gate
    // accepts it, so the trust gate must refuse before any spawn — including
    // in a workspace with no checkout, which used to answer not_a_repo.
    const app = mount();
    const response = await request(app).get(
      '/workspaces/primary/github/prs/42/files?repo=gitea.internal%2Fo%2Fr',
    );
    expect(response.status).toBe(400);
    expect(response.body.errorKind).toBe('parse_error');
    expect(response.body.code).toBe('invalid_pr_reference');
    expect(fetchGitHubPullRequestFilesMock).not.toHaveBeenCalled();
  });

  it('still serves a github.com-qualified repo slug', async () => {
    fetchGitHubPullRequestFilesMock.mockResolvedValue({
      kind: 'ok',
      files: {
        files: [],
        hiddenCount: 0,
        additions: 0,
        deletions: 0,
        headSha: '',
      },
    });
    const app = mount();
    const response = await request(app).get(
      '/workspaces/primary/github/prs/42/files?repo=github.com%2Fo%2Fr',
    );
    expect(response.status).toBe(200);
    expect(fetchGitHubPullRequestFilesMock).toHaveBeenCalledWith(
      '/work/main',
      42,
      undefined,
      'github.com/o/r',
    );
  });

  it('accepts an explicit default port on a configured host', async () => {
    // The allowed set is built from URL.host, which elides :443. Comparing the
    // raw slug token against it would refuse a spelling the project already
    // treats as the same endpoint, while the resolve route accepts it.
    fetchGitHubPullRequestFilesMock.mockResolvedValue({
      kind: 'ok',
      files: {
        files: [],
        hiddenCount: 0,
        additions: 0,
        deletions: 0,
        headSha: '',
      },
    });
    const app = express();
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: registry([
        runtime('primary', '/work/main', true, {
          GH_HOST: 'ghe.corp.example',
        }),
      ]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const response = await request(app).get(
      '/workspaces/primary/github/prs/42/files?repo=ghe.corp.example%3A443%2Fo%2Fr',
    );

    expect(response.status).toBe(200);
    // gh builds its API base from the selector's host verbatim and answers 422
    // for an explicit :443, so the route hands over the canonical spelling.
    expect(fetchGitHubPullRequestFilesMock).toHaveBeenCalledWith(
      '/work/main',
      42,
      { GH_HOST: 'ghe.corp.example' },
      'ghe.corp.example/o/r',
    );
  });

  it('still refuses a non-default port on an unconfigured host', async () => {
    const app = express();
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: registry([
        runtime('primary', '/work/main', true, {
          GH_HOST: 'ghe.corp.example',
        }),
      ]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const response = await request(app).get(
      '/workspaces/primary/github/prs/42/files?repo=ghe.corp.example%3A8443%2Fo%2Fr',
    );

    expect(response.status).toBe(400);
    expect(response.body.code).toBe('invalid_pr_reference');
    expect(fetchGitHubPullRequestFilesMock).not.toHaveBeenCalled();
  });

  it('refuses a www-prefixed enterprise slug when only the apex is configured, while allowing exact www. match and www.github.com', async () => {
    // Gate and spawn must use the exact same endpoint spelling: apex trust
    // must not authorise a www. enterprise host, and www. trust must not
    // authorise its apex.
    fetchGitHubPullRequestFilesMock.mockResolvedValue({
      kind: 'ok',
      files: {
        files: [],
        hiddenCount: 0,
        additions: 0,
        deletions: 0,
        headSha: '',
      },
    });
    const apexApp = express();
    registerWorkspaceQualifiedGitHubPrsRoutes(apexApp, {
      workspaceRegistry: registry([
        runtime('primary', '/work/main', true, {
          GH_HOST: 'ghe.corp.example',
          GH_ENTERPRISE_TOKEN: 'sekret',
        }),
      ]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const refusedWww = await request(apexApp).get(
      '/workspaces/primary/github/prs/42/files?repo=www.ghe.corp.example%2Fo%2Fr',
    );
    expect(refusedWww.status).toBe(400);
    expect(refusedWww.body.code).toBe('invalid_pr_reference');
    expect(fetchGitHubPullRequestFilesMock).not.toHaveBeenCalled();

    const githubWww = await request(apexApp).get(
      '/workspaces/primary/github/prs/42/files?repo=WWW.GitHub.com%3A443%2Fo%2Fr',
    );
    expect(githubWww.status).toBe(200);
    expect(fetchGitHubPullRequestFilesMock).toHaveBeenCalledWith(
      '/work/main',
      42,
      { GH_HOST: 'ghe.corp.example', GH_ENTERPRISE_TOKEN: 'sekret' },
      'github.com/o/r',
    );

    fetchGitHubPullRequestFilesMock.mockClear();
    const wwwApp = express();
    registerWorkspaceQualifiedGitHubPrsRoutes(wwwApp, {
      workspaceRegistry: registry([
        runtime('primary', '/work/main', true, {
          GH_HOST: 'www.ghe.corp.example',
          GH_ENTERPRISE_TOKEN: 'sekret',
        }),
      ]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const refusedApex = await request(wwwApp).get(
      '/workspaces/primary/github/prs/42/files?repo=ghe.corp.example%2Fo%2Fr',
    );
    expect(refusedApex.status).toBe(400);
    expect(refusedApex.body.code).toBe('invalid_pr_reference');
    expect(fetchGitHubPullRequestFilesMock).not.toHaveBeenCalled();

    const allowedWww = await request(wwwApp).get(
      '/workspaces/primary/github/prs/42/files?repo=www.ghe.corp.example%2Fo%2Fr',
    );
    expect(allowedWww.status).toBe(200);
    expect(fetchGitHubPullRequestFilesMock).toHaveBeenCalledWith(
      '/work/main',
      42,
      { GH_HOST: 'www.ghe.corp.example', GH_ENTERPRISE_TOKEN: 'sekret' },
      'www.ghe.corp.example/o/r',
    );
  });

  it.each(['xn--x.localhost:8443/o/r', 'o.example.com:99999/o/r'])(
    'refuses a slug the argv gate accepts but URL rejects: %s',
    async (slug) => {
      // isSafeGhRepoArg accepts these shapes and `new URL` throws on them. If
      // the host helper answered undefined the route would read it as
      // "hostless", skip the trust gate, and forward the raw host to gh with
      // the credential it holds for that host.
      const app = mount();
      const response = await request(app).get(
        `/workspaces/primary/github/prs/42/files?repo=${encodeURIComponent(slug)}`,
      );
      expect(response.status).toBe(400);
      expect(response.body.code).toBe('invalid_pr_reference');
      expect(fetchGitHubPullRequestFilesMock).not.toHaveBeenCalled();
    },
  );

  it('forwards the workspace effectiveEnv to the PR files helper', async () => {
    // A workspace whose GH_TOKEN comes from its overlay must run gh under that
    // identity, not the daemon host's; pin the env argument is the overlay.
    fetchGitHubPullRequestFilesMock.mockResolvedValue({
      kind: 'ok',
      files: {
        files: [],
        hiddenCount: 0,
        additions: 0,
        deletions: 0,
        headSha: '',
      },
    });
    const overlay = { GH_TOKEN: 'workspace-token' };
    const app = express();
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: registry([
        runtime('primary', '/work/main', true, overlay),
      ]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const response = await request(app).get(
      '/workspaces/primary/github/prs/42/files',
    );

    expect(response.status).toBe(200);
    expect(fetchGitHubPullRequestFilesMock).toHaveBeenCalledWith(
      '/work/main',
      42,
      overlay,
      undefined,
    );
  });

  it('redacts the resolved fallback binary with spaces for PR files', async () => {
    // A whitespace-bounded sweep cannot own `/Users/John Smith/...`; only the
    // producer's exact binary value redacts it whole out of the 502 body.
    const binary = '/Users/John Smith/.local/bin/gh';
    fetchGitHubPullRequestFilesMock.mockResolvedValue({
      kind: 'failed',
      message: `spawn ${binary} EACCES`,
      gitRoot: '/work/main',
      binary,
    });
    const app = mount();

    const response = await request(app).get(
      '/workspaces/primary/github/prs/42/files',
    );

    expect(response.status).toBe(502);
    expect(response.body.error).toBe('spawn <path> EACCES');
    expect(response.body.error).not.toContain('Smith');
    expect(response.body.error).not.toContain('.local');
  });

  it('coalesces concurrent same-PR files requests into one gh call', async () => {
    let resolveLoad: (r: FetchGitHubPullRequestFilesResult) => void = () => {};
    const gate = new Promise<FetchGitHubPullRequestFilesResult>((r) => {
      resolveLoad = r;
    });
    fetchGitHubPullRequestFilesMock.mockImplementation(() => gate);
    const app = mount();

    const p1 = request(app)
      .get('/workspaces/primary/github/prs/42/files')
      .then((r) => r);
    const p2 = request(app)
      .get('/workspaces/primary/github/prs/42/files')
      .then((r) => r);
    await new Promise((r) => setTimeout(r, 50));
    resolveLoad({
      kind: 'ok',
      files: {
        files: [],
        hiddenCount: 0,
        additions: 0,
        deletions: 0,
        headSha: '',
      },
    });
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(fetchGitHubPullRequestFilesMock).toHaveBeenCalledTimes(1);
  });

  it('keeps concurrent requests for different PR numbers separate', async () => {
    // The coalescing key must discriminate on number: collapsing it to cwd
    // would hand the second caller the first PR's files under its own request.
    const gates: Array<(r: FetchGitHubPullRequestFilesResult) => void> = [];
    fetchGitHubPullRequestFilesMock.mockImplementation(
      () =>
        new Promise<FetchGitHubPullRequestFilesResult>((resolve) => {
          gates.push(resolve);
        }),
    );
    const app = mount();

    const p1 = request(app)
      .get('/workspaces/primary/github/prs/42/files')
      .then((r) => r);
    const p2 = request(app)
      .get('/workspaces/primary/github/prs/43/files')
      .then((r) => r);
    await new Promise((r) => setTimeout(r, 50));
    expect(gates).toHaveLength(2);
    gates[0]!({
      kind: 'ok',
      files: {
        files: [{ path: 'a.ts', additions: 1, deletions: 0 }],
        hiddenCount: 0,
        additions: 1,
        deletions: 0,
        headSha: 'aaa',
      },
    });
    gates[1]!({
      kind: 'ok',
      files: {
        files: [{ path: 'b.ts', additions: 2, deletions: 0 }],
        hiddenCount: 0,
        additions: 2,
        deletions: 0,
        headSha: 'bbb',
      },
    });
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1.body.files).toEqual([
      { path: 'a.ts', additions: 1, deletions: 0 },
    ]);
    expect(r2.body.files).toEqual([
      { path: 'b.ts', additions: 2, deletions: 0 },
    ]);
    expect(fetchGitHubPullRequestFilesMock).toHaveBeenCalledTimes(2);
    expect(fetchGitHubPullRequestFilesMock).toHaveBeenNthCalledWith(
      1,
      '/work/main',
      42,
      undefined,
      undefined,
    );
    expect(fetchGitHubPullRequestFilesMock).toHaveBeenNthCalledWith(
      2,
      '/work/main',
      43,
      undefined,
      undefined,
    );
  });

  it('keeps concurrent requests for the same number in different repos separate', async () => {
    // The coalescing key must discriminate on repo: a same-numbered PR in
    // another repository is a different PR with its own files and head.
    const gates: Array<(r: FetchGitHubPullRequestFilesResult) => void> = [];
    fetchGitHubPullRequestFilesMock.mockImplementation(
      () =>
        new Promise<FetchGitHubPullRequestFilesResult>((resolve) => {
          gates.push(resolve);
        }),
    );
    const app = mount();

    const p1 = request(app)
      .get('/workspaces/primary/github/prs/42/files?repo=o%2Fr')
      .then((r) => r);
    const p2 = request(app)
      .get('/workspaces/primary/github/prs/42/files?repo=x%2Fy')
      .then((r) => r);
    await new Promise((r) => setTimeout(r, 50));
    expect(gates).toHaveLength(2);
    gates[0]!({
      kind: 'ok',
      files: {
        files: [{ path: 'r.ts', additions: 1, deletions: 0 }],
        hiddenCount: 0,
        additions: 1,
        deletions: 0,
        headSha: 'rrr',
      },
    });
    gates[1]!({
      kind: 'ok',
      files: {
        files: [{ path: 'y.ts', additions: 2, deletions: 0 }],
        hiddenCount: 0,
        additions: 2,
        deletions: 0,
        headSha: 'yyy',
      },
    });
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1.body.files).toEqual([
      { path: 'r.ts', additions: 1, deletions: 0 },
    ]);
    expect(r2.body.files).toEqual([
      { path: 'y.ts', additions: 2, deletions: 0 },
    ]);
    expect(fetchGitHubPullRequestFilesMock).toHaveBeenCalledTimes(2);
    expect(fetchGitHubPullRequestFilesMock).toHaveBeenNthCalledWith(
      1,
      '/work/main',
      42,
      undefined,
      'o/r',
    );
    expect(fetchGitHubPullRequestFilesMock).toHaveBeenNthCalledWith(
      2,
      '/work/main',
      42,
      undefined,
      'x/y',
    );
  });

  it('re-reads fresh data on a sequential repeat request', async () => {
    // The in-flight entry must clear once settled, or a later open serves a
    // frozen snapshot for the daemon's lifetime. Deleting the clear leaves the
    // second request reusing the settled promise (one call instead of two).
    fetchGitHubPullRequestFilesMock.mockResolvedValue({
      kind: 'ok',
      files: {
        files: [],
        hiddenCount: 0,
        additions: 0,
        deletions: 0,
        headSha: '',
      },
    });
    const app = mount({ filesCacheTtlMs: 0 });
    const first = await request(app).get(
      '/workspaces/primary/github/prs/42/files',
    );
    const second = await request(app).get(
      '/workspaces/primary/github/prs/42/files',
    );
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(fetchGitHubPullRequestFilesMock).toHaveBeenCalledTimes(2);
  });

  it('rejects an invalid cwd query with 400 before calling gh', async () => {
    const app = mount();
    const response = await request(app).get(
      '/workspaces/primary/github/prs/42/files?cwd=%2Fnonexistent-xyz',
    );
    expect(response.status).toBe(400);
    expect(fetchGitHubPullRequestFilesMock).not.toHaveBeenCalled();
  });

  it('returns available:false for a PR files request outside a git repo', async () => {
    fetchGitHubPullRequestFilesMock.mockResolvedValue({ kind: 'not_a_repo' });
    const app = mount();

    const response = await request(app).get(
      '/workspaces/primary/github/prs/42/files',
    );

    expect(response.status).toBe(200);
    expect(response.body.available).toBe(false);
    expect(response.body.files).toEqual([]);
  });

  it('rejects a non-integer PR number before calling gh', async () => {
    const app = mount();

    for (const bad of ['abc', '0', '-3', '1.5']) {
      const response = await request(app).get(
        `/workspaces/primary/github/prs/${bad}/files`,
      );
      expect(response.status).toBe(400);
      expect(response.body.errorKind).toBe('parse_error');
    }
    expect(fetchGitHubPullRequestFilesMock).not.toHaveBeenCalled();
  });

  it('rejects an untrusted workspace before fetching PR files', async () => {
    const app = express();
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: registry([
        runtime('primary', '/work/main', true),
        runtime('untrusted', '/work/untrusted', false),
      ]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const response = await request(app).get(
      '/workspaces/untrusted/github/prs/42/files',
    );

    expect(response.status).toBe(403);
    expect(response.body.code).toBe('untrusted_workspace');
    expect(fetchGitHubPullRequestFilesMock).not.toHaveBeenCalled();
  });

  it('maps a missing gh binary to github_cli_unavailable for PR files', async () => {
    fetchGitHubPullRequestFilesMock.mockResolvedValue({
      kind: 'cli_unavailable',
    });
    const app = mount();

    const response = await request(app).get(
      '/workspaces/primary/github/prs/42/files',
    );

    expect(response.status).toBe(502);
    expect(response.body.code).toBe('github_cli_unavailable');
  });

  it('redacts a gh failure message and logs it server-side', async () => {
    const raw = 'spawn /Users/alice/.local/bin/gh EACCES';
    fetchGitHubPullRequestFilesMock.mockResolvedValue({
      kind: 'failed',
      message: raw,
      gitRoot: '/work/main',
      binary: '/Users/alice/.local/bin/gh',
    });
    const app = mount();

    const response = await request(app).get(
      '/workspaces/primary/github/prs/42/files',
    );

    expect(response.status).toBe(502);
    expect(response.body.code).toBe('github_pr_files_failed');
    expect(response.body.error).not.toContain('/Users/alice');
    expect(mockDebugLogger.debug).toHaveBeenCalledWith(
      'GitHub PR files failed',
      {
        workspaceCwd: '/work/main',
        gitRoot: '/work/main',
        message: raw,
      },
    );
  });
});

describe('workspace GitHub PR routes — caching', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('serves a cached ok result within the TTL without re-running gh', async () => {
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [PR],
    });
    const app = mount({ cacheTtlMs: 60_000 });

    const first = await request(app).get('/workspaces/primary/github/prs');
    const second = await request(app).get('/workspaces/primary/github/prs');

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body.pullRequests).toEqual([PR]);
    expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(1);
  });

  it('reloads on every request when the TTL is 0', async () => {
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [PR],
    });
    const app = mount({ cacheTtlMs: 0 });

    await request(app).get('/workspaces/primary/github/prs');
    await request(app).get('/workspaces/primary/github/prs');

    expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(2);
  });

  it('does not cache a failed result (the next open retries gh)', async () => {
    fetchGitHubPullRequestsMock
      .mockResolvedValueOnce({
        kind: 'failed',
        message: 'gh: not logged in',
        gitRoot: '/work/main',
      })
      .mockResolvedValueOnce({ kind: 'ok', pullRequests: [PR] });
    const app = mount({ cacheTtlMs: 60_000 });

    const first = await request(app).get('/workspaces/primary/github/prs');
    expect(first.status).toBe(502);
    expect(first.body.code).toBe('github_prs_failed');

    const second = await request(app).get('/workspaces/primary/github/prs');
    expect(second.status).toBe(200);
    expect(second.body.pullRequests).toEqual([PR]);
    expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(2);
  });

  it('coalesces concurrent opens onto a single in-flight gh load', async () => {
    let calls = 0;
    let resolveLoad: (r: {
      kind: 'ok';
      pullRequests: Array<typeof PR>;
    }) => void = () => {};
    const gate = new Promise<{ kind: 'ok'; pullRequests: Array<typeof PR> }>(
      (r) => {
        resolveLoad = r;
      },
    );
    fetchGitHubPullRequestsMock.mockImplementation(() => {
      calls++;
      return gate;
    });
    // TTL 0 would normally reload each request; the pending load must still be
    // shared so two concurrent opens spawn gh once. `.then` forces supertest to
    // send now (it is otherwise lazy), so both handlers reach getPullRequests
    // while the single load is still pending.
    const app = mount({ cacheTtlMs: 0 });

    const p1 = request(app)
      .get('/workspaces/primary/github/prs')
      .then((r) => r);
    const p2 = request(app)
      .get('/workspaces/primary/github/prs')
      .then((r) => r);
    await new Promise((r) => setTimeout(r, 50));
    resolveLoad({ kind: 'ok', pullRequests: [PR] });
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(calls).toBe(1);
  });

  describe('GET /workspaces/:workspace/github/prs/resolve', () => {
    beforeEach(() => {
      fetchPullRequestByReferenceMock.mockReset();
      fetchRemoteWebUrlMock.mockReset();
    });

    it('resolves bare numbers (including merged/closed) and #N references', async () => {
      fetchPullRequestByReferenceMock
        .mockResolvedValueOnce({
          status: 'pr',
          number: 16865,
          url: 'https://github.com/o/r/pull/16865',
          state: 'merged',
        })
        .mockResolvedValueOnce({
          status: 'pr',
          number: 42,
          url: 'https://github.com/o/r/pull/42',
          state: 'closed',
        });
      const app = mount();

      const bare = await request(app)
        .get('/workspaces/primary/github/prs/resolve')
        .query({ ref: '16865' });
      expect(bare.status).toBe(200);
      expect(bare.body).toEqual({
        v: 1,
        workspaceCwd: '/work/main',
        status: 'pr',
        number: 16865,
        url: 'https://github.com/o/r/pull/16865',
        state: 'merged',
      });

      const hash = await request(app)
        .get('/workspaces/primary/github/prs/resolve')
        .query({ ref: ' #42 ' });
      expect(hash.status).toBe(200);
      expect(hash.body).toEqual({
        v: 1,
        workspaceCwd: '/work/main',
        status: 'pr',
        number: 42,
        url: 'https://github.com/o/r/pull/42',
        state: 'closed',
      });
      expect(fetchPullRequestByReferenceMock).toHaveBeenNthCalledWith(
        1,
        '/work/main',
        '16865',
        undefined,
      );
      expect(fetchPullRequestByReferenceMock).toHaveBeenNthCalledWith(
        2,
        '/work/main',
        '42',
        undefined,
      );
    });

    it('canonicalizes full PR URLs before calling gh (stripping subpaths, query, credentials)', async () => {
      fetchPullRequestByReferenceMock.mockResolvedValueOnce({
        status: 'pr',
        number: 77,
        url: 'https://github.com/o/r/pull/77',
        state: 'open',
      });
      const app = mount();

      const res = await request(app)
        .get('/workspaces/primary/github/prs/resolve')
        .query({
          ref: 'https://user:secret@github.com/o/r/pull/77/files?w=1#diff',
        });
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('pr');
      expect(fetchPullRequestByReferenceMock).toHaveBeenCalledWith(
        '/work/main',
        'https://github.com/o/r/pull/77',
        undefined,
      );
    });

    it.each([
      ['missing ref', {}],
      ['empty ref', { ref: '   ' }],
      ['flag injection', { ref: '--help' }],
      ['zero', { ref: '0' }],
      ['leading zero', { ref: '0123' }],
      ['hash leading zero', { ref: '#0123' }],
      ['hash beyond safe integer', { ref: '#9007199254740993' }],
      ['uppercase PULL path', { ref: 'https://github.com/o/r/PULL/77' }],
      ['issue URL', { ref: 'https://github.com/o/r/issues/77' }],
      ['non-http scheme', { ref: 'file:///o/r/pull/77' }],
      ['arbitrary text', { ref: 'main' }],
    ])(
      'rejects invalid ref (%s) with 400 before calling gh',
      async (_label, query) => {
        const app = mount();
        const res = await request(app)
          .get('/workspaces/primary/github/prs/resolve')
          .query(query);
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('invalid_pr_reference');
        expect(fetchPullRequestByReferenceMock).not.toHaveBeenCalled();
      },
    );

    it('rejects repeated ref query parameters with 400 before calling gh', async () => {
      const app = mount();
      const res = await request(app).get(
        '/workspaces/primary/github/prs/resolve?ref=1&ref=2',
      );
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_pr_reference');
      expect(fetchPullRequestByReferenceMock).not.toHaveBeenCalled();
    });

    it('returns structured gh errors without raw stderr', async () => {
      fetchPullRequestByReferenceMock
        .mockResolvedValueOnce({ status: 'error', reason: 'unavailable' })
        .mockResolvedValueOnce({ status: 'error', reason: 'timeout' })
        .mockResolvedValueOnce({ status: 'error', reason: 'failed' });
      const app = mount();

      for (const reason of ['unavailable', 'timeout', 'failed'] as const) {
        const res = await request(app)
          .get('/workspaces/primary/github/prs/resolve')
          .query({ ref: '42' });
        expect(res.status).toBe(200);
        expect(res.body).toEqual({
          v: 1,
          workspaceCwd: '/work/main',
          status: 'error',
          reason,
        });
      }
    });

    it('fails closed when gh returns an invalid PR URL', async () => {
      fetchPullRequestByReferenceMock.mockResolvedValueOnce({
        status: 'pr',
        number: 42,
        url: 'javascript:alert(1)',
        state: 'open',
      });
      const app = mount();

      const res = await request(app)
        .get('/workspaces/primary/github/prs/resolve')
        .query({ ref: '42' });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        v: 1,
        workspaceCwd: '/work/main',
        status: 'error',
        reason: 'failed',
      });
    });

    it('forwards workspace effectiveEnv and never falls back to primary for unknown/untrusted workspaces', async () => {
      fetchPullRequestByReferenceMock.mockResolvedValueOnce({
        status: 'pr',
        number: 99,
        url: 'https://github.com/o/r/pull/99',
        state: 'open',
      });
      const env = { GH_TOKEN: 'secondary-token' };
      const app = express();
      registerWorkspaceQualifiedGitHubPrsRoutes(app, {
        workspaceRegistry: registry([
          runtime('primary', '/work/main', true),
          runtime('secondary', '/work/second', true, env),
          runtime('untrusted', '/work/untrusted', false),
        ]),
        sendBridgeError,
        mutate: passthroughMutate,
      });

      const ok = await request(app)
        .get('/workspaces/secondary/github/prs/resolve')
        .query({ ref: '99' });
      expect(ok.status).toBe(200);
      expect(ok.body.workspaceCwd).toBe('/work/second');
      expect(fetchPullRequestByReferenceMock).toHaveBeenCalledWith(
        '/work/second',
        '99',
        env,
      );

      const untrusted = await request(app)
        .get('/workspaces/untrusted/github/prs/resolve')
        .query({ ref: '99' });
      expect(untrusted.status).toBe(403);
      expect(untrusted.body.code).toBe('untrusted_workspace');

      const unknown = await request(app)
        .get('/workspaces/missing/github/prs/resolve')
        .query({ ref: '99' });
      expect(unknown.status).toBe(400);
      expect(unknown.body.code).toBe('workspace_mismatch');
      expect(fetchPullRequestByReferenceMock).toHaveBeenCalledTimes(1);
    });

    it('rejects requests when the workspace generation guard is closed', async () => {
      const generationGuard = createWorkspaceGenerationGuard();
      generationGuard.close();
      const closedRuntime = {
        ...runtime('primary', '/work/main', true),
        generationGuard,
      } as WorkspaceRuntime;
      const app = express();
      registerWorkspaceQualifiedGitHubPrsRoutes(app, {
        workspaceRegistry: registry([closedRuntime]),
        sendBridgeError,
        mutate: passthroughMutate,
      });

      const res = await request(app)
        .get('/workspaces/primary/github/prs/resolve')
        .query({ ref: '42' });
      expect(res.status).toBe(503);
      expect(fetchPullRequestByReferenceMock).not.toHaveBeenCalled();
    });

    it('rejects an invalid cwd query with 400 before calling gh', async () => {
      const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'resolve-ws-out-'));
      const outsideDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'resolve-outside-'),
      );
      try {
        const app = express();
        registerWorkspaceQualifiedGitHubPrsRoutes(app, {
          workspaceRegistry: registry([runtime('primary', wsDir, true)]),
          sendBridgeError,
          mutate: passthroughMutate,
        });
        const res = await request(app)
          .get('/workspaces/primary/github/prs/resolve')
          .query({ ref: '42', cwd: outsideDir });
        expect(res.status).toBe(400);
        expect(res.body.error).toBe('invalid_cwd');
        expect(fetchPullRequestByReferenceMock).not.toHaveBeenCalled();
      } finally {
        fs.rmSync(wsDir, { recursive: true, force: true });
        fs.rmSync(outsideDir, { recursive: true, force: true });
      }
    });

    it('rejects PR URLs on unconfigured hosts or non-default ports before spawning gh', async () => {
      fetchRemoteWebUrlMock.mockResolvedValue(undefined);
      const app = mount();
      for (const badUrl of [
        'http://169.254.169.254/latest/meta-data/pull/1',
        'https://github.com:8443/o/r/pull/42',
      ]) {
        const res = await request(app)
          .get('/workspaces/primary/github/prs/resolve')
          .query({ ref: badUrl });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('invalid_pr_reference');
      }
      expect(fetchPullRequestByReferenceMock).not.toHaveBeenCalled();
    });

    it('allows GitHub Enterprise PR URLs when configured via GH_HOST, hosts.yml, or git remote', async () => {
      const tmpConfigDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'gh-hosts-resolve-'),
      );
      try {
        fs.writeFileSync(
          path.join(tmpConfigDir, 'hosts.yml'),
          'ghe.hosts-file.example:\n    user: alice\nghe.hosts-file.example:8443:\n    user: bob\n',
        );
        fetchPullRequestByReferenceMock
          .mockResolvedValueOnce({
            status: 'pr',
            number: 11,
            url: 'https://ghe.env.example:8443/o/r/pull/11',
            state: 'open',
          })
          .mockResolvedValueOnce({
            status: 'pr',
            number: 12,
            url: 'https://ghe.hosts-file.example/o/r/pull/12',
            state: 'merged',
          })
          .mockResolvedValueOnce({
            status: 'pr',
            number: 14,
            url: 'https://ghe.hosts-file.example:8443/o/r/pull/14',
            state: 'open',
          })
          .mockResolvedValueOnce({
            status: 'pr',
            number: 13,
            url: 'https://ghe.remote.example/o/r/pull/13',
            state: 'closed',
          });
        fetchRemoteWebUrlMock.mockResolvedValue(
          'https://ghe.remote.example/o/r',
        );

        const app = express();
        registerWorkspaceQualifiedGitHubPrsRoutes(app, {
          workspaceRegistry: registry([
            runtime('primary', '/work/main', true, {
              GH_HOST: 'ghe.env.example:8443',
              GH_CONFIG_DIR: tmpConfigDir,
            }),
          ]),
          sendBridgeError,
          mutate: passthroughMutate,
        });

        const viaEnv = await request(app)
          .get('/workspaces/primary/github/prs/resolve')
          .query({ ref: 'https://ghe.env.example:8443/o/r/pull/11' });
        expect(viaEnv.status).toBe(200);
        expect(viaEnv.body.number).toBe(11);

        const viaHostsFile = await request(app)
          .get('/workspaces/primary/github/prs/resolve')
          .query({ ref: 'https://ghe.hosts-file.example/o/r/pull/12' });
        expect(viaHostsFile.status).toBe(200);
        expect(viaHostsFile.body.number).toBe(12);

        const viaHostsPort = await request(app)
          .get('/workspaces/primary/github/prs/resolve')
          .query({ ref: 'https://ghe.hosts-file.example:8443/o/r/pull/14' });
        expect(viaHostsPort.status).toBe(200);
        expect(viaHostsPort.body.number).toBe(14);

        const viaRemote = await request(app)
          .get('/workspaces/primary/github/prs/resolve')
          .query({ ref: 'https://ghe.remote.example/o/r/pull/13' });
        expect(viaRemote.status).toBe(200);
        expect(viaRemote.body.number).toBe(13);
        expect(fetchRemoteWebUrlMock).toHaveBeenCalledWith('/work/main', {
          GH_HOST: 'ghe.env.example:8443',
          GH_CONFIG_DIR: tmpConfigDir,
        });

        for (const badPortUrl of [
          'https://ghe.env.example:9999/o/r/pull/11',
          'https://ghe.hosts-file.example:9999/o/r/pull/14',
          'https://www.ghe.hosts-file.example/o/r/pull/12',
          'https://www.ghe.remote.example/o/r/pull/13',
        ]) {
          const wrongPort = await request(app)
            .get('/workspaces/primary/github/prs/resolve')
            .query({ ref: badPortUrl });
          expect(wrongPort.status).toBe(400);
          expect(wrongPort.body.code).toBe('invalid_pr_reference');
        }
        expect(fetchPullRequestByReferenceMock).toHaveBeenCalledTimes(4);
      } finally {
        fs.rmSync(tmpConfigDir, { recursive: true, force: true });
      }
    });

    it('inherits process.env GH_HOST when runtime.env.effectiveEnv is undefined', async () => {
      const prevGhHost = process.env['GH_HOST'];
      process.env['GH_HOST'] = 'ghe.nohost.example';
      try {
        fetchPullRequestByReferenceMock.mockResolvedValueOnce({
          status: 'pr',
          number: 21,
          url: 'https://ghe.nohost.example/o/r/pull/21',
          state: 'open',
        });
        const app = mount();
        const res = await request(app)
          .get('/workspaces/primary/github/prs/resolve')
          .query({ ref: 'https://ghe.nohost.example/o/r/pull/21' });
        expect(res.status).toBe(200);
        expect(res.body.number).toBe(21);
      } finally {
        if (prevGhHost === undefined) delete process.env['GH_HOST'];
        else process.env['GH_HOST'] = prevGhHost;
      }
    });

    it('forwards a resolved subdirectory/worktree cwd to fetchPullRequestByReference', async () => {
      const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'resolve-ws-'));
      const subDir = path.join(wsDir, 'packages', 'sub');
      fs.mkdirSync(subDir, { recursive: true });
      try {
        fetchPullRequestByReferenceMock.mockResolvedValueOnce({
          status: 'pr',
          number: 55,
          url: 'https://github.com/o/r/pull/55',
          state: 'open',
        });
        const app = express();
        registerWorkspaceQualifiedGitHubPrsRoutes(app, {
          workspaceRegistry: registry([runtime('primary', wsDir, true)]),
          sendBridgeError,
          mutate: passthroughMutate,
        });

        const res = await request(app)
          .get('/workspaces/primary/github/prs/resolve')
          .query({ ref: '55', cwd: subDir });
        expect(res.status).toBe(200);
        expect(res.body.number).toBe(55);
        expect(fetchPullRequestByReferenceMock).toHaveBeenCalledWith(
          fs.realpathSync(subDir),
          '55',
          undefined,
        );

        // Owned managed-worktree cwd + sessionId resolves inside the real git
        // worktree, while a foreign sessionId is rejected with 400 before gh.
        const gitEnv = {
          ...process.env,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
          GIT_AUTHOR_NAME: 'Test',
          GIT_AUTHOR_EMAIL: 'test@example.com',
          GIT_COMMITTER_NAME: 'Test',
          GIT_COMMITTER_EMAIL: 'test@example.com',
        };
        execFileSync('git', ['init', '-b', 'main'], {
          cwd: wsDir,
          env: gitEnv,
          stdio: 'ignore',
        });
        fs.writeFileSync(path.join(wsDir, 'README.md'), 'hi\n');
        execFileSync('git', ['add', 'README.md'], {
          cwd: wsDir,
          env: gitEnv,
          stdio: 'ignore',
        });
        execFileSync(
          'git',
          ['-c', 'commit.gpgsign=false', 'commit', '-m', 'init'],
          {
            cwd: wsDir,
            env: gitEnv,
            stdio: 'ignore',
          },
        );
        const wtDir = path.join(wsDir, '.qwen', 'worktrees', 'wt-unit');
        fs.mkdirSync(path.dirname(wtDir), { recursive: true });
        execFileSync('git', ['worktree', 'add', '-b', 'wt-unit', wtDir], {
          cwd: wsDir,
          env: gitEnv,
          stdio: 'ignore',
        });
        const realWsDir = fs.realpathSync(wsDir);
        const realWtDir = fs.realpathSync(wtDir);
        const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'resolve-home-'));
        try {
          const wtSessionId = '11111111-1111-4111-8111-111111111111';
          const foreignSessionId = '22222222-2222-4222-8222-222222222222';
          const wtRuntimeEnv = {
            ...process.env,
            HOME: tmpHome,
            QWEN_RUNTIME_DIR: tmpHome,
          };
          const wtRuntime = {
            ...runtime('primary', realWsDir, true, wtRuntimeEnv),
            bridge: {
              publishWorkspaceEvent: vi.fn(),
              getSessionExecutionSnapshot: (id: string) =>
                id === wtSessionId
                  ? {
                      sessionId: id,
                      workspaceCwd: realWsDir,
                      worktree: { path: realWtDir },
                    }
                  : { sessionId: id, workspaceCwd: realWsDir },
            } as unknown as AcpSessionBridge,
          } as WorkspaceRuntime;
          const sidecarPath =
            createWorkspaceRuntimeSessionService(
              wtRuntime,
            ).getWorktreeSessionPath(wtSessionId);
          fs.mkdirSync(path.dirname(sidecarPath), { recursive: true });
          fs.writeFileSync(
            sidecarPath,
            JSON.stringify({ worktreePath: realWtDir }),
          );
          fs.writeFileSync(
            path.join(realWtDir, WORKTREE_SESSION_FILE),
            `${wtSessionId}\n`,
          );

          try {
            fetchPullRequestByReferenceMock.mockResolvedValueOnce({
              status: 'pr',
              number: 56,
              url: 'https://github.com/o/r/pull/56',
              state: 'merged',
            });
            const wtApp = express();
            registerWorkspaceQualifiedGitHubPrsRoutes(wtApp, {
              workspaceRegistry: registry([wtRuntime]),
              sendBridgeError,
              mutate: passthroughMutate,
            });

            const owned = await request(wtApp)
              .get('/workspaces/primary/github/prs/resolve')
              .query({ ref: '56', cwd: realWtDir, sessionId: wtSessionId });
            expect(owned.status).toBe(200);
            expect(owned.body.number).toBe(56);
            expect(fetchPullRequestByReferenceMock).toHaveBeenLastCalledWith(
              realWtDir,
              '56',
              wtRuntimeEnv,
            );

            const foreign = await request(wtApp)
              .get('/workspaces/primary/github/prs/resolve')
              .query({
                ref: '56',
                cwd: realWtDir,
                sessionId: foreignSessionId,
              });
            expect(foreign.status).toBe(400);
            expect(foreign.body.error).toBe('invalid_cwd');
          } finally {
            fs.rmSync(sidecarPath, { force: true });
          }
        } finally {
          fs.rmSync(tmpHome, { recursive: true, force: true });
        }
      } finally {
        fs.rmSync(wsDir, { recursive: true, force: true });
      }
    });

    it('returns 503 if the generation guard closes while gh is in flight and fails closed on invalid PR number', async () => {
      const generationGuard = createWorkspaceGenerationGuard();
      const guardedRuntime = {
        ...runtime('primary', '/work/main', true),
        generationGuard,
      } as WorkspaceRuntime;
      fetchPullRequestByReferenceMock.mockImplementationOnce(async () => {
        generationGuard.close();
        return {
          status: 'pr',
          number: 42,
          url: 'https://github.com/o/r/pull/42',
          state: 'open',
        };
      });
      const app = express();
      registerWorkspaceQualifiedGitHubPrsRoutes(app, {
        workspaceRegistry: registry([guardedRuntime]),
        sendBridgeError,
        mutate: passthroughMutate,
      });

      const closed = await request(app)
        .get('/workspaces/primary/github/prs/resolve')
        .query({ ref: '42' });
      expect(closed.status).toBe(503);
      expect(closed.body.url).toBeUndefined();

      fetchPullRequestByReferenceMock.mockResolvedValueOnce({
        status: 'pr',
        number: 0,
        url: 'https://github.com/o/r/pull/42',
        state: 'open',
      });
      const openApp = mount();
      const badNum = await request(openApp)
        .get('/workspaces/primary/github/prs/resolve')
        .query({ ref: '42' });
      expect(badNum.status).toBe(200);
      expect(badNum.body).toEqual({
        v: 1,
        workspaceCwd: '/work/main',
        status: 'error',
        reason: 'failed',
      });
    });

    it('returns 503 if the generation guard closes during host lookup and delegates unexpected gh throws to sendBridgeError', async () => {
      const generationGuard = createWorkspaceGenerationGuard();
      const guardedRuntime = {
        ...runtime('primary', '/work/main', true),
        generationGuard,
      } as WorkspaceRuntime;
      fetchRemoteWebUrlMock.mockImplementationOnce(async () => {
        generationGuard.close();
        return 'https://ghe.remote.example/o/r';
      });
      const guardedApp = express();
      registerWorkspaceQualifiedGitHubPrsRoutes(guardedApp, {
        workspaceRegistry: registry([guardedRuntime]),
        sendBridgeError,
        mutate: passthroughMutate,
      });

      const closed = await request(guardedApp)
        .get('/workspaces/primary/github/prs/resolve')
        .query({ ref: 'https://ghe.remote.example/o/r/pull/13' });
      expect(closed.status).toBe(503);
      expect(fetchPullRequestByReferenceMock).not.toHaveBeenCalled();

      fetchPullRequestByReferenceMock.mockRejectedValueOnce(new Error('boom'));
      const openApp = mount();
      const errored = await request(openApp)
        .get('/workspaces/primary/github/prs/resolve')
        .query({ ref: '42' });
      expect(errored.status).toBe(500);
      expect(errored.body.error).toBe('boom');
    });
  });
});
