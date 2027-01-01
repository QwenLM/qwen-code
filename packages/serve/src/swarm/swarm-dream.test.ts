/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { validateStructuredAutoMemoryDocument } from '@qwen-code/qwen-code-core/memory/structured-scan.js';
import { GitWorktreeService } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { ClientMcpSenderRegistry } from '../acp-http/client-mcp-sender-registry.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import {
  consolidateSwarmToTeamMemory,
  distillSwarmArtifacts,
  normalizeSwarmDreamConfig,
  type SwarmDreamArtifacts,
  type SwarmDreamStopPolicy,
} from './swarm-dream.js';
import {
  SwarmOrchestrator,
  getSwarmOrchestrator,
} from './swarm-orchestrator.js';
import type {
  SwarmBoardMessage,
  SwarmLiveOrPersistedSnapshot,
  SwarmMetadata,
  SwarmPlanDocument,
} from './types.js';

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      // A contributor's global `commit.gpgsign` would fail every commit here.
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
  return stdout.trim();
}

async function initTempGitRepo(
  baseDir: string,
  name = 'repo',
): Promise<string> {
  const repoDir = path.join(baseDir, name);
  await fs.mkdir(repoDir, { recursive: true });
  await runGit(repoDir, ['init', '-b', 'main']);
  await runGit(repoDir, ['config', 'user.name', 'Test User']);
  await runGit(repoDir, ['config', 'user.email', 'test@example.com']);
  await fs.writeFile(path.join(repoDir, 'README.md'), '# Test Repo\n', 'utf8');
  await runGit(repoDir, ['add', 'README.md']);
  await runGit(repoDir, ['commit', '-m', 'initial commit']);
  return repoDir;
}

function makeArtifacts(
  overrides: Partial<SwarmDreamArtifacts> = {},
): SwarmDreamArtifacts {
  const swarmId = overrides.swarmId ?? 'swarm-dream-1';
  const meta: SwarmMetadata = overrides.meta ?? {
    swarmId,
    sessionId: 'sess-coord',
    title: 'Harden Swarm: Cache & Memory [v3]',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_010_000,
    workspaceCwd: '/tmp/workspace',
  };
  const posts: SwarmBoardMessage[] = [
    ...(overrides.posts ?? [
      {
        seq: 1,
        ts: 1_700_000_001_000,
        agent: 'coordinator',
        text: 'Starting work — plain coordination note.',
        mentions: [],
        all: false,
        refs: [],
        kind: 'post',
      },
      {
        seq: 2,
        ts: 1_700_000_002_000,
        agent: 'worker-1',
        text: 'Calling loadSettings() from daemon routes leaks workspace .env into process.env.',
        mentions: [],
        all: false,
        refs: [],
        kind: 'post',
        messageType: 'fail',
        scope: 'packages/serve/src/routes/session-swarm.ts',
        basis: 'process-env-guard.test.ts failed on workspace .env leak',
      },
      {
        seq: 3,
        ts: 1_700_000_003_000,
        agent: 'worker-1',
        text: 'Switched to readSettingsSnapshot() with runtime effectiveEnv so process.env stays isolated.',
        mentions: [],
        all: false,
        refs: [2],
        kind: 'post',
        messageType: 'patch_summary',
        scope: 'packages/serve/src/routes/session-swarm.ts',
        basis: 'npx vitest run src/routes/session-swarm.test.ts passed',
        resolvesFailSeqs: [2],
      },
      {
        seq: 4,
        ts: 1_700_000_004_000,
        agent: 'worker-2',
        text: 'Unresolved failure: flaky timeout on external endpoint.',
        mentions: [],
        all: false,
        refs: [],
        kind: 'post',
        messageType: 'fail',
        scope: 'network-timeout',
        basis: 'intermittent timeout in CI',
      },
      {
        seq: 5,
        ts: 1_700_000_005_000,
        agent: 'verifier',
        text: 'Team memory index ordering uses code-unit sort so MEMORY.md stays byte-identical across locales.',
        mentions: [],
        all: false,
        refs: [],
        kind: 'post',
        messageType: 'fact',
        scope: 'packages/core/src/memory/indexer.ts',
        basis: 'packages/core/src/memory/indexer.ts:793-801',
      },
      {
        seq: 6,
        ts: 1_700_000_006_000,
        agent: 'worker-2',
        text: 'Uncited claim: the team memory merge is always fast-forward safe.',
        mentions: [],
        all: false,
        refs: [],
        kind: 'post',
        messageType: 'fact',
        scope: 'swarm-dream',
      },
    ]),
  ];
  const plan: SwarmPlanDocument | null =
    overrides.plan !== undefined
      ? overrides.plan
      : {
          schemaVersion: 1,
          revision: 2,
          goal: 'Consolidate verified Swarm knowledge safely',
          threads: [],
          workItems: {
            'item-passed': {
              id: 'item-passed',
              title: 'Add isolated worktree --ff-only team memory merge',
              description:
                'Commits distilled findings in a clean worktree and fast-forwards only when live HEAD matches.',
              owners: ['worker-1'],
              status: 'done',
              submissionState: 'submitted',
              verificationState: 'passed',
              updatedAt: 1_700_000_006_000,
            },
            'item-unverified': {
              id: 'item-unverified',
              title: 'Pending draft item not yet verified',
              owners: ['worker-2'],
              status: 'done',
              submissionState: 'submitted',
              verificationState: 'unverified',
              updatedAt: 1_700_000_006_000,
            },
          },
          updatedAt: 1_700_000_006_000,
        };
  return { swarmId, meta, posts, plan };
}

function makeFakeOrchestratorRuntime(opts: {
  workspaceCwd: string;
  sessionRuntimeBaseDir: string;
}): WorkspaceRuntime {
  const registry = new ClientMcpSenderRegistry();
  const bridge = {
    sendPrompt: vi.fn(async () => ({ promptId: 'p-1' })),
    cancelSession: vi.fn(async () => {}),
    closeSession: vi.fn(async () => {}),
    subscribeEvents: vi.fn(
      (_sessionId: string, opts?: { signal?: AbortSignal }) => ({
        [Symbol.asyncIterator]() {
          return {
            next: () =>
              new Promise<IteratorResult<never>>((resolve) => {
                if (opts?.signal?.aborted) {
                  resolve({ done: true, value: undefined });
                  return;
                }
                opts?.signal?.addEventListener(
                  'abort',
                  () => resolve({ done: true, value: undefined }),
                  { once: true },
                );
              }),
          };
        },
      }),
    ),
    addSessionRuntimeMcpServer: vi.fn(async () => ({
      applied: true,
      server: { name: 'swarm', status: 'connected' },
    })),
    removeSessionRuntimeMcpServer: vi.fn(async () => ({ removed: true })),
    getSessionContextStatus: vi.fn(async () => ({ state: {} })),
  };
  return {
    workspaceId: 'ws-dream-test',
    workspaceCwd: opts.workspaceCwd,
    sessionRuntimeBaseDir: opts.sessionRuntimeBaseDir,
    trusted: true,
    bridge,
    clientMcpSenderRegistry: registry,
  } as unknown as WorkspaceRuntime;
}

describe('normalizeSwarmDreamConfig', () => {
  it('defaults to disabled with maxEntries=20 and validates bounds', () => {
    expect(normalizeSwarmDreamConfig()).toEqual({
      enabled: false,
      maxEntries: 20,
    });
    expect(normalizeSwarmDreamConfig({ enabled: true, maxEntries: 5 })).toEqual(
      {
        enabled: true,
        maxEntries: 5,
      },
    );
    expect(() =>
      normalizeSwarmDreamConfig({ enabled: true, maxEntries: 0 }),
    ).toThrow(/maxEntries/);
    expect(() =>
      normalizeSwarmDreamConfig({ enabled: true, maxEntries: 51 }),
    ).toThrow(/maxEntries/);
    expect(() =>
      normalizeSwarmDreamConfig({ enabled: true, maxEntries: 2.5 }),
    ).toThrow(/maxEntries/);
  });
});

describe('distillSwarmArtifacts', () => {
  it('distills resolved FAILs, verified FACTs, and passed work items into valid structured memory docs', () => {
    const candidates = distillSwarmArtifacts(makeArtifacts());
    expect(candidates).toHaveLength(3);

    const paths = candidates.map((c) => c.relativePath);
    expect(paths[0]).toMatch(/^swarm\/swarm-dream-1\/resolved-fail-2-/);
    expect(paths[1]).toMatch(/^swarm\/swarm-dream-1\/fact-5-/);
    expect(paths[2]).toMatch(
      /^swarm\/swarm-dream-1\/verified-item-item-passed-/,
    );

    for (const candidate of candidates) {
      const validation = validateStructuredAutoMemoryDocument(
        candidate.content,
      );
      expect(validation).toEqual({ valid: true, missingOrInvalidFields: [] });
    }

    // Unresolved FAIL #4, uncited FACT #6 and the unverified work item must
    // not be distilled.
    const combined = candidates.map((c) => c.content).join('\n');
    expect(combined).not.toContain('flaky timeout');
    expect(combined).not.toContain('Uncited claim');
    expect(combined).not.toContain('Pending draft item');
    expect(combined).toContain('readSettingsSnapshot()');
    expect(combined).toContain('code-unit sort');
  });

  it('respects maxEntries cap and returns empty when no verified findings exist', () => {
    const capped = distillSwarmArtifacts(makeArtifacts(), { maxEntries: 2 });
    expect(capped).toHaveLength(2);

    const empty = distillSwarmArtifacts(
      makeArtifacts({ posts: [], plan: null }),
    );
    expect(empty).toEqual([]);
  });
});

describe('consolidateSwarmToTeamMemory', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-swarm-dream-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('writes distilled entries in an isolated worktree, rebuilds MEMORY.md, merges --ff-only, preserves unrelated dirty files, and cleans up worktree/branch', async () => {
    const repoDir = await initTempGitRepo(tmpDir);

    // Unrelated dirty file in the live checkout must survive untouched and not be committed.
    const dirtyFile = path.join(repoDir, 'unrelated.txt');
    await fs.writeFile(dirtyFile, 'local uncommitted work\n', 'utf8');

    const result = await consolidateSwarmToTeamMemory({
      workspaceCwd: repoDir,
      artifacts: makeArtifacts(),
    });

    expect(result.status).toBe('merged');
    expect(result.entryCount).toBe(3);
    expect(result.writtenFiles).toHaveLength(3);
    expect(result.mergedCommitSha).toMatch(/^[0-9a-f]{40}$/);

    // Distilled files and rebuilt MEMORY.md exist in live team memory.
    const teamRoot = path.join(repoDir, '.qwen', 'team-memory');
    const indexContent = await fs.readFile(
      path.join(teamRoot, 'MEMORY.md'),
      'utf8',
    );
    for (const rel of result.writtenFiles) {
      expect(indexContent).toContain(rel);
      const raw = await fs.readFile(path.join(teamRoot, rel), 'utf8');
      expect(validateStructuredAutoMemoryDocument(raw).valid).toBe(true);
    }

    // Commit only touched .qwen/team-memory/ and preserved unrelated dirty file.
    const committedFiles = (
      await runGit(repoDir, [
        'diff-tree',
        '--no-commit-id',
        '--name-only',
        '-r',
        'HEAD',
      ])
    )
      .split('\n')
      .filter(Boolean);
    expect(committedFiles.length).toBeGreaterThan(0);
    for (const file of committedFiles) {
      expect(file.startsWith('.qwen/team-memory/')).toBe(true);
    }
    expect(await fs.readFile(dirtyFile, 'utf8')).toBe(
      'local uncommitted work\n',
    );

    // No leftover isolated worktrees or temporary swarm-dream/* branches.
    const worktreesOut = await runGit(repoDir, [
      'worktree',
      'list',
      '--porcelain',
    ]);
    expect(worktreesOut.match(/^worktree /gm)).toHaveLength(1);
    const branchesOut = await runGit(repoDir, [
      'branch',
      '--list',
      'swarm-dream/*',
    ]);
    expect(branchesOut).toBe('');

    // Re-running on identical artifacts is an idempotent noop.
    const headBefore = await runGit(repoDir, ['rev-parse', 'HEAD']);
    const second = await consolidateSwarmToTeamMemory({
      workspaceCwd: repoDir,
      artifacts: makeArtifacts(),
    });
    expect(second.status).toBe('noop');
    expect(second.reason).toBe('already_consolidated');
    expect(await runGit(repoDir, ['rev-parse', 'HEAD'])).toBe(headBefore);
  });

  it('refuses cleanly with conflict when live HEAD advances concurrently (--ff-only fails), live team memory is dirty, or branch switches without mutating live team memory', async () => {
    const repoDir = await initTempGitRepo(tmpDir);

    // Seed an existing team-memory note to prove it stays untouched on conflict.
    const teamRoot = path.join(repoDir, '.qwen', 'team-memory');
    await fs.mkdir(path.join(teamRoot, 'feedback'), { recursive: true });
    const existingNotePath = path.join(teamRoot, 'feedback', 'existing.md');
    const existingNote =
      '---\nname: Existing\ndescription: Existing team note\ntype: feedback\ncategory: practice_standard\nkeywords:\n  - team\n  - existing\nusage_scenarios:\n  - Always\n---\n\nExisting note\n';
    await fs.writeFile(existingNotePath, existingNote, 'utf8');
    await runGit(repoDir, ['add', '.qwen/team-memory']);
    await runGit(repoDir, ['commit', '-m', 'seed team memory']);

    // 1. Dirty live team memory refuses cleanly.
    await fs.writeFile(existingNotePath, 'uncommitted local edit\n', 'utf8');
    const dirtyConflict = await consolidateSwarmToTeamMemory({
      workspaceCwd: repoDir,
      artifacts: makeArtifacts({ swarmId: 'swarm-dirty-check' }),
    });
    expect(dirtyConflict.status).toBe('conflict');
    expect(dirtyConflict.reason).toBe('live_team_memory_dirty');
    expect(await fs.readFile(existingNotePath, 'utf8')).toBe(
      'uncommitted local edit\n',
    );
    await runGit(repoDir, ['checkout', '--', '.qwen/team-memory']);

    // 2. Concurrent commit on main after worktree creation deterministically trips `git merge --ff-only`.
    const origCreate = GitWorktreeService.prototype.createUserWorktree;
    let concurrentSha = '';
    const divergeSpy = vi
      .spyOn(GitWorktreeService.prototype, 'createUserWorktree')
      .mockImplementationOnce(async function (
        this: GitWorktreeService,
        ...args
      ) {
        const res = await origCreate.apply(this, args);
        await fs.writeFile(
          path.join(repoDir, 'concurrent.txt'),
          'landed while dream ran\n',
          'utf8',
        );
        await runGit(repoDir, ['add', 'concurrent.txt']);
        await runGit(repoDir, ['commit', '-m', 'concurrent commit on main']);
        concurrentSha = await runGit(repoDir, ['rev-parse', 'HEAD']);
        return res;
      });
    try {
      const ffConflict = await consolidateSwarmToTeamMemory({
        workspaceCwd: repoDir,
        artifacts: makeArtifacts({ swarmId: 'swarm-diverge-test' }),
      });
      expect(ffConflict.status).toBe('conflict');
      expect(ffConflict.reason).toBe('ff_only_rejected');
      expect(await runGit(repoDir, ['rev-parse', 'HEAD'])).toBe(concurrentSha);
      expect(await fs.readFile(existingNotePath, 'utf8')).toBe(existingNote);
      await expect(
        fs.access(path.join(teamRoot, 'swarm', 'swarm-diverge-test')),
      ).rejects.toThrow();
    } finally {
      divergeSpy.mockRestore();
    }

    // 3. Branch switch in live checkout while Dream runs refuses cleanly without merging into new branch.
    const branchSwitchSpy = vi
      .spyOn(GitWorktreeService.prototype, 'createUserWorktree')
      .mockImplementationOnce(async function (
        this: GitWorktreeService,
        ...args
      ) {
        const res = await origCreate.apply(this, args);
        await runGit(repoDir, ['checkout', '-b', 'feature-other']);
        return res;
      });
    try {
      const branchConflict = await consolidateSwarmToTeamMemory({
        workspaceCwd: repoDir,
        artifacts: makeArtifacts({ swarmId: 'swarm-branch-switch' }),
      });
      expect(branchConflict.status).toBe('conflict');
      expect(branchConflict.reason).toBe('branch_changed');
      expect(await runGit(repoDir, ['symbolic-ref', '--short', 'HEAD'])).toBe(
        'feature-other',
      );
      await expect(
        fs.access(path.join(teamRoot, 'swarm', 'swarm-branch-switch')),
      ).rejects.toThrow();
    } finally {
      branchSwitchSpy.mockRestore();
    }

    // Zero leftover isolated worktrees or temporary swarm-dream/* branches.
    const worktreesOut = await runGit(repoDir, [
      'worktree',
      'list',
      '--porcelain',
    ]);
    expect(worktreesOut.match(/^worktree /gm)).toHaveLength(1);
    expect(await runGit(repoDir, ['branch', '--list', 'swarm-dream/*'])).toBe(
      '',
    );
  });

  it('blocks secrets and invalid/path-traversal candidates without writing them to team memory', async () => {
    const repoDir = await initTempGitRepo(tmpDir);
    const headBefore = await runGit(repoDir, ['rev-parse', 'HEAD']);

    const secretToken = `ghp_${'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'}`;
    const artifactsWithSecret = makeArtifacts({
      swarmId: 'swarm-secret-test',
      posts: [
        {
          seq: 1,
          ts: 1_700_000_001_000,
          agent: 'worker-1',
          text: `Use token ${secretToken} for API access.`,
          mentions: [],
          all: false,
          refs: [],
          kind: 'post',
          messageType: 'fact',
          scope: 'auth',
          basis: 'observed in logs',
        },
      ],
      plan: null,
    });

    const secretResult = await consolidateSwarmToTeamMemory({
      workspaceCwd: repoDir,
      artifacts: artifactsWithSecret,
    });
    expect(secretResult.status).toBe('skipped');
    expect(secretResult.reason).toBe('all_candidates_rejected');
    expect(secretResult.rejectedSecretCount).toBe(1);
    expect(await runGit(repoDir, ['rev-parse', 'HEAD'])).toBe(headBefore);

    const invalidResult = await consolidateSwarmToTeamMemory({
      workspaceCwd: repoDir,
      artifacts: makeArtifacts({ swarmId: 'swarm-invalid-test' }),
      distiller: () => [
        { relativePath: '../escape.md', content: 'malicious' },
        { relativePath: 'MEMORY.md', content: 'overwrite index' },
        { relativePath: 'swarm/bad.md', content: 'no frontmatter at all' },
      ],
    });
    expect(invalidResult.status).toBe('skipped');
    expect(invalidResult.reason).toBe('all_candidates_rejected');
    expect(invalidResult.rejectedInvalidCount).toBe(3);
    expect(await runGit(repoDir, ['rev-parse', 'HEAD'])).toBe(headBefore);
  });

  it('refuses symlinked team memory escaping the repository', async () => {
    const repoDir = await initTempGitRepo(tmpDir);
    const outsideDir = path.join(tmpDir, 'outside-target');
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.mkdir(path.join(repoDir, '.qwen'), { recursive: true });
    await fs.symlink(outsideDir, path.join(repoDir, '.qwen', 'team-memory'));
    await runGit(repoDir, ['add', '.qwen/team-memory']);
    await runGit(repoDir, ['commit', '-m', 'add symlinked team memory']);
    const headBefore = await runGit(repoDir, ['rev-parse', 'HEAD']);

    const result = await consolidateSwarmToTeamMemory({
      workspaceCwd: repoDir,
      artifacts: makeArtifacts({ swarmId: 'swarm-symlink-test' }),
    });

    expect(result.status).toBe('failed');
    expect(result.error).toMatch(/symlink/i);
    expect(await fs.readdir(outsideDir)).toEqual([]);
    expect(await runGit(repoDir, ['rev-parse', 'HEAD'])).toBe(headBefore);
  });

  it('skips cleanly for non-git workspaces, detached HEAD, and git-ignored team memory', async () => {
    const nonGitDir = path.join(tmpDir, 'plain-dir');
    await fs.mkdir(nonGitDir, { recursive: true });
    const nonGit = await consolidateSwarmToTeamMemory({
      workspaceCwd: nonGitDir,
      artifacts: makeArtifacts(),
    });
    expect(nonGit.status).toBe('skipped');
    expect(nonGit.reason).toBe('not_a_git_repo');

    const detachedRepo = await initTempGitRepo(tmpDir, 'detached-repo');
    const sha = await runGit(detachedRepo, ['rev-parse', 'HEAD']);
    await runGit(detachedRepo, ['checkout', '--detach', sha]);
    const detached = await consolidateSwarmToTeamMemory({
      workspaceCwd: detachedRepo,
      artifacts: makeArtifacts(),
    });
    expect(detached.status).toBe('skipped');
    expect(detached.reason).toBe('detached_head');

    const ignoredRepo = await initTempGitRepo(tmpDir, 'ignored-repo');
    await fs.writeFile(
      path.join(ignoredRepo, '.gitignore'),
      '.qwen/\n',
      'utf8',
    );
    await runGit(ignoredRepo, ['add', '.gitignore']);
    await runGit(ignoredRepo, ['commit', '-m', 'ignore qwen dir']);
    const ignored = await consolidateSwarmToTeamMemory({
      workspaceCwd: ignoredRepo,
      artifacts: makeArtifacts(),
    });
    expect(ignored.status).toBe('skipped');
    expect(ignored.reason).toBe('team_memory_git_ignored');
  });

  it('caps a custom distiller that ignores the maxEntries it is handed', async () => {
    const repoDir = await initTempGitRepo(tmpDir, 'cap-repo');
    const artifacts = makeArtifacts({ swarmId: 'swarm-cap-test' });

    const result = await consolidateSwarmToTeamMemory({
      workspaceCwd: repoDir,
      artifacts,
      maxEntries: 2,
      distiller: () => distillSwarmArtifacts(artifacts),
    });

    expect(result.status).toBe('merged');
    expect(result.entryCount).toBe(2);
    expect(result.writtenFiles).toHaveLength(2);
  });

  it('fails instead of reporting merged when a nested ignore rule keeps the entries out of the commit', async () => {
    const repoDir = await initTempGitRepo(tmpDir, 'nested-ignore-repo');
    await fs.writeFile(
      path.join(repoDir, '.gitignore'),
      '.qwen/team-memory/swarm/\n',
      'utf8',
    );
    await runGit(repoDir, ['add', '.gitignore']);
    await runGit(repoDir, ['commit', '-m', 'ignore swarm entries']);
    const headBefore = await runGit(repoDir, ['rev-parse', 'HEAD']);

    const result = await consolidateSwarmToTeamMemory({
      workspaceCwd: repoDir,
      artifacts: makeArtifacts({ swarmId: 'swarm-nested-ignore' }),
    });

    expect(result.status).toBe('failed');
    expect(result.error).toMatch(/does not contain it/);
    expect(await runGit(repoDir, ['rev-parse', 'HEAD'])).toBe(headBefore);
  });

  it('consolidates a first run when user config hides untracked files from status', async () => {
    const repoDir = await initTempGitRepo(tmpDir, 'untracked-hidden-repo');
    await runGit(repoDir, ['config', 'status.showUntrackedFiles', 'no']);

    const result = await consolidateSwarmToTeamMemory({
      workspaceCwd: repoDir,
      artifacts: makeArtifacts({ swarmId: 'swarm-untracked-hidden' }),
    });

    expect(result.status).toBe('merged');
    expect(result.entryCount).toBe(3);
  });

  it('resolves with failed instead of rejecting when a pre-flight probe throws', async () => {
    const repoDir = await initTempGitRepo(tmpDir, 'preflight-throw-repo');
    await fs.mkdir(path.join(repoDir, '.qwen'), { recursive: true });
    await fs.writeFile(
      path.join(repoDir, '.qwen', 'settings.json'),
      JSON.stringify({ worktree: 'corrupt' }),
      'utf8',
    );

    await expect(
      consolidateSwarmToTeamMemory({
        workspaceCwd: repoDir,
        artifacts: makeArtifacts({ swarmId: 'swarm-preflight-throw' }),
        runtime: {
          workspaceCwd: repoDir,
          trusted: true,
          env: {
            mode: 'runtime-overlay',
            overlayKeys: [],
            effectiveEnv: { ...process.env, HOME: path.join(tmpDir, 'home') },
          },
        } as unknown as WorkspaceRuntime,
      }),
    ).resolves.toMatchObject({
      status: 'failed',
      reason: 'consolidation_failed',
    });
  });
});

describe('SwarmOrchestrator post-Swarm Dream consolidation lifecycle', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-swarm-orch-dream-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('runs asynchronously after stopSwarm without blocking stop, persists dream.json, and respects settings gates', async () => {
    const repoDir = await initTempGitRepo(tmpDir);
    const runtimeBase = path.join(tmpDir, 'runtime');

    let gatePolicy: SwarmDreamStopPolicy = {
      swarmEnabled: true,
      teamMemoryEnabled: false,
      dreamConfig: { enabled: true },
    };

    let releaseDistiller: (() => void) | undefined;
    const distillerGate = new Promise<void>((resolve) => {
      releaseDistiller = resolve;
    });
    let distillerStarted = false;

    const orchestrator = new SwarmOrchestrator(
      makeFakeOrchestratorRuntime({
        workspaceCwd: repoDir,
        sessionRuntimeBaseDir: runtimeBase,
      }),
      {
        resolveDreamPolicy: () => gatePolicy,
        dreamDistiller: async (artifacts, opts) => {
          distillerStarted = true;
          await distillerGate;
          return distillSwarmArtifacts(artifacts, opts);
        },
      },
    );

    const events: string[] = [];
    orchestrator.subscribe((ev) => events.push(ev.reason));

    // 1. Disabled team memory -> Dream must NOT run on stop.
    const snap1 = (await orchestrator.activateSwarm('coord-1', {
      title: 'Gated Swarm',
    })) as SwarmLiveOrPersistedSnapshot;
    await orchestrator.postMessage(snap1.swarmId, 'coordinator', {
      text: 'Verified fact that should not consolidate when team memory is off.',
      messageType: 'fact',
      scope: 'gating',
      basis: 'unit test evidence',
    });
    const stop1 = await orchestrator.stopSwarm('coord-1');
    expect(stop1).toEqual({ stopped: true });
    expect(
      await orchestrator.waitForDreamConsolidation(snap1.swarmId),
    ).toBeUndefined();

    // 2. Opt-in enabled (swarm + teamMemory + swarmDreamConsolidation) -> async consolidation runs!
    gatePolicy = {
      swarmEnabled: true,
      teamMemoryEnabled: true,
      dreamConfig: { enabled: true, maxEntries: 10 },
    };
    const snap2 = (await orchestrator.activateSwarm('coord-2', {
      title: 'Consolidated Swarm',
    })) as SwarmLiveOrPersistedSnapshot;
    await orchestrator.postMessage(snap2.swarmId, 'coordinator', {
      text: 'Always pass --ff-only when merging Dream worktree commits back to team memory.',
      messageType: 'fact',
      scope: 'swarm-dream',
      basis: 'packages/serve/src/swarm/swarm-dream.ts',
    });
    const stop2 = await orchestrator.stopSwarm('coord-2');
    expect(stop2).toEqual({ stopped: true });

    // stopSwarm returned immediately without waiting for the async Dream distiller.
    await vi.waitFor(() => {
      expect(distillerStarted).toBe(true);
    });
    expect(events).not.toContain('dream_merged');
    releaseDistiller?.();

    const dreamResult = await orchestrator.waitForDreamConsolidation(
      snap2.swarmId,
    );
    expect(dreamResult?.status).toBe('merged');
    expect(dreamResult?.entryCount).toBe(1);
    expect(events).toContain('dream_merged');

    // Persisted snapshot surfaces the recorded dream result.
    const persisted = (await orchestrator.getSnapshot('coord-2', {
      swarmId: snap2.swarmId,
    })) as SwarmLiveOrPersistedSnapshot;
    expect(persisted.state).toBe('persisted');
    expect(persisted.dream?.status).toBe('merged');
    expect(persisted.dream?.mergedCommitSha).toBe(dreamResult?.mergedCommitSha);

    // 3. Swarm gate off -> Dream must NOT run on stop.
    gatePolicy = {
      swarmEnabled: false,
      teamMemoryEnabled: true,
      dreamConfig: { enabled: true },
    };
    const snap3 = (await orchestrator.activateSwarm('coord-3', {
      title: 'Swarm Gate Off',
    })) as SwarmLiveOrPersistedSnapshot;
    await orchestrator.stopSwarm('coord-3');
    expect(
      await orchestrator.waitForDreamConsolidation(snap3.swarmId),
    ).toBeUndefined();

    // 4. Consolidation not opted in -> Dream must NOT run on stop.
    gatePolicy = {
      swarmEnabled: true,
      teamMemoryEnabled: true,
      dreamConfig: { enabled: false },
    };
    const snap4 = (await orchestrator.activateSwarm('coord-4', {
      title: 'Dream Gate Off',
    })) as SwarmLiveOrPersistedSnapshot;
    await orchestrator.stopSwarm('coord-4');
    expect(
      await orchestrator.waitForDreamConsolidation(snap4.swarmId),
    ).toBeUndefined();

    await orchestrator.dispose();
  });

  it('consolidates on an internal stop through the production orchestrator factory', async () => {
    const repoDir = await initTempGitRepo(tmpDir, 'factory-repo');
    await fs.mkdir(path.join(repoDir, '.qwen'), { recursive: true });
    await fs.writeFile(
      path.join(repoDir, '.qwen', 'settings.json'),
      JSON.stringify({
        experimental: {
          swarm: true,
          swarmDreamConsolidation: { enabled: true },
        },
        memory: { enableTeamMemory: true },
      }),
      'utf8',
    );

    const runtime = {
      ...makeFakeOrchestratorRuntime({
        workspaceCwd: repoDir,
        sessionRuntimeBaseDir: path.join(tmpDir, 'runtime-factory'),
      }),
      env: {
        mode: 'runtime-overlay',
        overlayKeys: [],
        effectiveEnv: { ...process.env, HOME: path.join(tmpDir, 'home') },
      },
    } as unknown as WorkspaceRuntime;

    // No dreamPolicy on the stop and no resolveDreamPolicy option: the factory
    // must supply the gate reader, or an internal stop never consolidates.
    const orchestrator = getSwarmOrchestrator(runtime);
    const snap = (await orchestrator.activateSwarm('coord-factory', {
      title: 'Factory Swarm',
    })) as SwarmLiveOrPersistedSnapshot;
    await orchestrator.postMessage(snap.swarmId, 'coordinator', {
      text: 'Always pass --ff-only when merging Dream worktree commits.',
      messageType: 'fact',
      scope: 'swarm-dream',
      basis: 'packages/serve/src/swarm/swarm-dream.ts',
    });
    await orchestrator.stopSwarm('coord-factory');

    const result = await orchestrator.waitForDreamConsolidation(snap.swarmId);
    expect(result?.status).toBe('merged');
    expect(result?.entryCount).toBe(1);

    await orchestrator.dispose();
  });

  it('aborts in-flight Dream consolidation cleanly on orchestrator dispose()', async () => {
    const repoDir = await initTempGitRepo(tmpDir);
    const runtimeBase = path.join(tmpDir, 'runtime');
    let startedResolve: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });

    const orchestrator = new SwarmOrchestrator(
      makeFakeOrchestratorRuntime({
        workspaceCwd: repoDir,
        sessionRuntimeBaseDir: runtimeBase,
      }),
      {
        resolveDreamPolicy: () => ({
          swarmEnabled: true,
          teamMemoryEnabled: true,
          dreamConfig: { enabled: true },
        }),
        dreamDistiller: (_artifacts, { signal }) =>
          new Promise((resolve) => {
            startedResolve?.();
            signal?.addEventListener('abort', () => resolve([]), {
              once: true,
            });
          }),
      },
    );

    const snap = (await orchestrator.activateSwarm('coord-dispose', {
      title: 'Abort Test',
    })) as SwarmLiveOrPersistedSnapshot;
    await orchestrator.stopSwarm('coord-dispose');
    const pendingDream = orchestrator.waitForDreamConsolidation(snap.swarmId);
    await started;

    await orchestrator.dispose();
    const res = await pendingDream;
    expect(res?.status).toBe('skipped');
    expect(res?.reason).toBe('aborted');
  });
});
