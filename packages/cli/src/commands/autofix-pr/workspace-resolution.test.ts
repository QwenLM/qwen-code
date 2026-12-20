/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  gh: vi.fn((..._args: string[]): string => ''),
  matched: vi.fn((_owner: string, _remoteV: string): string[] | null => [
    'origin',
  ]),
  stdout: vi.fn((_line: string) => {}),
  wtFlags: { unreadable: false, listFail: false },
}));

vi.mock(
  '@qwen-code/serve/support/commands/autofix-pr/worktree.js',
  async (importOriginal) => {
    const original =
      await importOriginal<
        typeof import('@qwen-code/serve/support/commands/autofix-pr/worktree.js')
      >();
    return {
      ...original,
      checkoutHoldsWork: (p: string) =>
        mocks.wtFlags.unreadable ? null : original.checkoutHoldsWork(p),
      worktreeCheckouts: (branch: string, cwd?: string) =>
        mocks.wtFlags.listFail ? null : original.worktreeCheckouts(branch, cwd),
    };
  },
);

vi.mock('../review/lib/gh.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../review/lib/gh.js')>()),
  gh: mocks.gh,
  ensureLocalAuth: () => {},
}));

vi.mock(
  '@qwen-code/serve/support/commands/review/lib/remote-match.js',
  async (importOriginal) => {
    const original =
      await importOriginal<
        typeof import('@qwen-code/serve/support/commands/review/lib/remote-match.js')
      >();
    return {
      ...original,
      matchRemotes: (
        remoteV: string,
        input: Parameters<typeof original.matchRemotes>[1],
      ) => {
        const steered = mocks.matched(input.owner, remoteV);
        return steered === null
          ? original.matchRemotes(remoteV, input)
          : { matched: steered };
      },
    };
  },
);

vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', () => ({
  writeStdoutLine: mocks.stdout,
  writeStderrLineSafe: () => {},
}));

import { runPrepare } from './prepare.js';
import { runSchedule } from './schedule.js';
import { autofixPrPaths, readState } from './state.js';
import { runStatus } from './status.js';
import { resolveAutoWorkspace } from './workspace-resolution.js';

function run(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 't@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 't@example.com',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
    },
  }).trim();
}

describe('autofix-pr workspace-resolution & --auto-workspace / --autonomous', () => {
  let rootTmp: string;
  let bare: string;
  let mainClone: string;
  let linkedWt: string;
  let headSha: string;
  let parentSha: string;
  let savedCwd: string;
  const savedEnv: Record<string, string | undefined> = {};

  const lastReport = (): Record<string, unknown> => {
    const line = mocks.stdout.mock.calls.at(-1)?.[0];
    expect(line).toBeDefined();
    return JSON.parse(line!) as Record<string, unknown>;
  };

  function stubPr(
    opts: {
      author?: string;
      viewer?: string;
      canPush?: boolean;
      headRefName?: string;
      headShaOverride?: string;
      isCrossRepository?: boolean;
    } = {},
  ): void {
    const viewer = opts.viewer ?? 'alice';
    const author = opts.author ?? viewer;
    const headRefName = opts.headRefName ?? 'feat';
    const oid = opts.headShaOverride ?? headSha;
    const canPush = opts.canPush ?? true;
    mocks.gh.mockImplementation((...args: string[]) => {
      if (args[0] === 'api' && args[1] === 'graphql') {
        return JSON.stringify({
          data: {
            viewer: { login: viewer },
            repository: {
              viewerPermission: 'WRITE',
              defaultBranchRef: { name: 'main' },
              pullRequest: {
                number: 7,
                state: 'OPEN',
                url: 'https://github.com/o/r/pull/7',
                isDraft: false,
                headRefName,
                headRefOid: oid,
                baseRefName: 'main',
                isCrossRepository: opts.isCrossRepository ?? false,
                maintainerCanModify: true,
                headRepository: { name: 'r' },
                headRepositoryOwner: { login: 'o' },
                author: { login: author },
              },
            },
          },
        });
      }
      if (args[0] === 'api' && args[1]?.includes('/collaborators/')) {
        if (!canPush) {
          const err = new Error('gh: Not Found (HTTP 404)') as Error & {
            stderr?: string;
          };
          err.stderr = 'gh: Not Found (HTTP 404)';
          throw err;
        }
        return 'write';
      }
      throw new Error(`Unexpected gh args: ${args.join(' ')}`);
    });
  }

  beforeEach(() => {
    savedCwd = process.cwd();
    for (const key of [
      'HOME',
      'QWEN_RUNTIME_DIR',
      'QWEN_CODE_SERVE',
      'QWEN_CODE_SESSION_ID',
      'GH_HOST',
    ]) {
      savedEnv[key] = process.env[key];
    }
    rootTmp = realpathSync(mkdtempSync(join(tmpdir(), 'autofix-auto-ws-')));
    const fakeHome = join(rootTmp, 'home');
    process.env['HOME'] = fakeHome;
    process.env['QWEN_RUNTIME_DIR'] = join(fakeHome, '.qwen');
    process.env['QWEN_CODE_SESSION_ID'] = 'session-auto-ws';
    delete process.env['QWEN_CODE_SERVE'];
    delete process.env['GH_HOST'];

    bare = join(rootTmp, 'bare.git');
    mainClone = join(rootTmp, 'main-clone');
    linkedWt = join(rootTmp, 'linked-wt');
    run(rootTmp, 'init', '--bare', '-b', 'main', bare);
    run(rootTmp, 'clone', '-q', bare, mainClone);
    writeFileSync(join(mainClone, 'base.txt'), 'base\n');
    run(mainClone, 'add', 'base.txt');
    run(mainClone, 'commit', '-q', '-m', 'base');
    run(mainClone, 'push', '-q', '-u', 'origin', 'main');

    run(mainClone, 'checkout', '-q', '-b', 'feat');
    writeFileSync(join(mainClone, 'feat.txt'), 'v1\n');
    run(mainClone, 'add', 'feat.txt');
    run(mainClone, 'commit', '-q', '-m', 'feat v1');
    parentSha = run(mainClone, 'rev-parse', 'HEAD');
    writeFileSync(join(mainClone, 'feat.txt'), 'v2\n');
    run(mainClone, 'add', 'feat.txt');
    run(mainClone, 'commit', '-q', '-m', 'feat v2');
    headSha = run(mainClone, 'rev-parse', 'HEAD');
    run(mainClone, 'push', '-q', '-u', 'origin', 'feat');
    run(mainClone, 'push', '-q', 'origin', `${headSha}:refs/pull/7/head`);
    // Park mainClone on main so `feat` is free for the linked worktree.
    run(mainClone, 'checkout', '-q', 'main');
    run(mainClone, 'branch', '-D', 'feat');
    run(
      mainClone,
      'worktree',
      'add',
      '-q',
      '-b',
      'feat',
      linkedWt,
      'origin/feat',
    );

    mocks.gh.mockReset();
    mocks.stdout.mockReset();
    mocks.matched.mockReset();
    mocks.matched.mockImplementation(() => ['origin']);
    mocks.wtFlags.unreadable = false;
    mocks.wtFlags.listFail = false;
    stubPr();
  });

  afterEach(() => {
    process.chdir(savedCwd);
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(rootTmp, { recursive: true, force: true });
  });

  it.each([true, false])(
    'preserves Strict without autonomy across resume (inPlace=%s)',
    (inPlace) => {
      const root = inPlace ? linkedWt : mainClone;
      process.chdir(root);
      const args = { pr: 7, repo: 'o/r', inPlace, watch: inPlace };
      runPrepare({ ...args, strict: true });
      expect(runSchedule({ pr: 7 }).prompt).toContain(' --strict');
      runPrepare(args);
      expect(lastReport()).toMatchObject({ resumed: true, strict: true });
      const again = runSchedule({ pr: 7, again: true });
      expect(again.prompt).toContain(' --strict');
      expect(again.prompt).not.toContain('--autonomous');
      const state = readState(autofixPrPaths(root, 7).statePath)!;
      expect(state.strict).toBe(true);
      expect(state.autonomous).toBeUndefined();
      expect(runStatus({ pr: 7 }).watches[0]?.strict).toBe(true);
    },
  );

  it('Case A (reused): runs in place when linked worktree is clean on head branch with matching upstream', () => {
    process.chdir(linkedWt);
    runPrepare({
      pr: 7,
      repo: 'o/r',
      autoWorkspace: true,
      watch: true,
      autonomous: true,
    });
    const report = lastReport();
    expect(report).toMatchObject({
      inPlace: true,
      inPlaceWatch: true,
      autonomous: true,
      resolvedWorkspaceMode: 'in_place',
      workspaceResolutionAction: 'reused_branch',
      worktreePath: linkedWt,
    });
    const state = readState(autofixPrPaths(linkedWt, 7).statePath)!;
    expect(state.inPlace).toBe(true);
    expect(state.inPlaceWatch).toBe(true);
    expect(state.autonomous).toBe(true);

    // Schedule forwards --autonomous in tick prompt and status exposes autonomous.
    const scheduled = runSchedule({ pr: 7, every: 5 });
    expect(scheduled.prompt).toContain('--in-place');
    expect(scheduled.prompt).toContain('--autonomous');
    const st = runStatus({ pr: 7 });
    expect(st.watches[0]?.autonomous).toBe(true);
  });

  it('Case A (missing upstream): auto-configures upstream from unique pushTarget and runs in place', () => {
    run(linkedWt, 'branch', '--unset-upstream', 'feat');
    expect(
      run(
        linkedWt,
        'for-each-ref',
        '--format=%(upstream:short)',
        'refs/heads/feat',
      ),
    ).toBe('');
    process.chdir(linkedWt);
    runPrepare({ pr: 7, repo: 'o/r', autoWorkspace: true, watch: true });
    expect(lastReport()).toMatchObject({
      inPlace: true,
      resolvedWorkspaceMode: 'in_place',
      workspaceResolutionAction: 'configured_upstream',
      worktreePath: linkedWt,
    });
    expect(
      run(
        linkedWt,
        'for-each-ref',
        '--format=%(upstream:short)',
        'refs/heads/feat',
      ),
    ).toBe('origin/feat');
  });

  it('Case B: attaches clean detached HEAD at/behind PR head with checkout -B and upstream', () => {
    run(linkedWt, 'checkout', '-q', '--detach', parentSha);
    // Delete local feat branch so detached HEAD stands alone (also test behind PR head).
    run(mainClone, 'branch', '-D', 'feat');
    process.chdir(linkedWt);
    runPrepare({
      pr: 7,
      repo: 'o/r',
      autoWorkspace: true,
      watch: true,
      autonomous: true,
    });
    expect(lastReport()).toMatchObject({
      inPlace: true,
      inPlaceWatch: true,
      autonomous: true,
      resolvedWorkspaceMode: 'in_place',
      workspaceResolutionAction: 'attached_detached_head',
      worktreePath: linkedWt,
    });
    expect(run(linkedWt, 'symbolic-ref', '-q', 'HEAD')).toBe('refs/heads/feat');
    expect(run(linkedWt, 'rev-parse', 'HEAD')).toBe(parentSha);
    expect(
      run(
        linkedWt,
        'for-each-ref',
        '--format=%(upstream:short)',
        'refs/heads/feat',
      ),
    ).toBe('origin/feat');
  });

  it('Case B guard: falls back to isolated worktree inside session dir when detached HEAD has diverged commits', () => {
    run(linkedWt, 'checkout', '-q', '--detach', headSha);
    writeFileSync(join(linkedWt, 'local.txt'), 'diverged\n');
    run(linkedWt, 'add', 'local.txt');
    run(linkedWt, 'commit', '-q', '-m', 'local diverged');
    const divergedSha = run(linkedWt, 'rev-parse', 'HEAD');
    process.env['QWEN_CODE_SERVE'] = '1';
    process.chdir(linkedWt);
    runPrepare({ pr: 7, repo: 'o/r', autoWorkspace: true, watch: true });
    expect(lastReport()).toMatchObject({
      resolvedWorkspaceMode: 'worktree',
      fallbackReason: 'detached_head_diverged',
      worktreePath: autofixPrPaths(linkedWt, 7).worktreePath,
    });
    // Detached HEAD was never touched.
    expect(run(linkedWt, 'rev-parse', 'HEAD')).toBe(divergedSha);
    expect(
      execFileSync(
        'git',
        ['-C', linkedWt, 'rev-parse', '--abbrev-ref', 'HEAD'],
        {
          encoding: 'utf8',
        },
      ).trim(),
    ).toBe('HEAD');
  });

  it('Case B guard: falls back when headRefName is already checked out in another worktree', () => {
    const secondWt = join(rootTmp, 'detached-wt');
    run(mainClone, 'worktree', 'add', '-q', '--detach', secondWt, headSha);
    // `feat` is still checked out in `linkedWt`.
    process.env['QWEN_CODE_SERVE'] = '1';
    process.chdir(secondWt);
    runPrepare({ pr: 7, repo: 'o/r', autoWorkspace: true, watch: true });
    expect(lastReport()).toMatchObject({
      resolvedWorkspaceMode: 'worktree',
      fallbackReason: 'branch_checked_out_elsewhere',
      worktreePath: autofixPrPaths(secondWt, 7).worktreePath,
    });
    expect(
      execFileSync(
        'git',
        ['-C', secondWt, 'rev-parse', '--abbrev-ref', 'HEAD'],
        {
          encoding: 'utf8',
        },
      ).trim(),
    ).toBe('HEAD');
  });

  it('Case C (main checkout + dirty): falls back to isolated worktree without touching dirty files and passes daemon shell guard', () => {
    writeFileSync(join(mainClone, 'uncommitted.txt'), 'user wip\n');
    process.env['QWEN_CODE_SERVE'] = '1';
    process.chdir(mainClone);
    runPrepare({
      pr: 7,
      repo: 'o/r',
      autoWorkspace: true,
      watch: true,
      autonomous: true,
    });
    const expectedWt = autofixPrPaths(mainClone, 7).worktreePath;
    expect(lastReport()).toMatchObject({
      resolvedWorkspaceMode: 'worktree',
      fallbackReason: 'main_checkout',
      autonomous: true,
      worktreePath: expectedWt,
    });
    expect(existsSync(expectedWt)).toBe(true);
    expect(readFileSync(join(mainClone, 'uncommitted.txt'), 'utf8')).toBe(
      'user wip\n',
    );
    expect(run(mainClone, 'symbolic-ref', '-q', 'HEAD')).toBe(
      'refs/heads/main',
    );
    const state = readState(autofixPrPaths(mainClone, 7).statePath)!;
    expect(state.inPlace).toBeUndefined();
    expect(state.autonomous).toBe(true);
  });

  it('Case C (dirty linked worktree in daemon session): falls back to isolated worktree inside session dir and preserves uncommitted work', () => {
    writeFileSync(join(linkedWt, 'dirty.txt'), 'keep me\n');
    process.env['QWEN_CODE_SERVE'] = '1';
    process.chdir(linkedWt);
    runPrepare({ pr: 7, repo: 'o/r', autoWorkspace: true, watch: true });
    expect(lastReport()).toMatchObject({
      resolvedWorkspaceMode: 'worktree',
      fallbackReason: 'dirty_worktree',
      worktreePath: autofixPrPaths(linkedWt, 7).worktreePath,
    });
    expect(readFileSync(join(linkedWt, 'dirty.txt'), 'utf8')).toBe('keep me\n');
  });

  it('Case C (other branch in linked worktree, non-daemon): falls back to isolated worktree under clone root with other_branch', () => {
    run(linkedWt, 'checkout', '-q', '-b', 'other-branch');
    process.chdir(linkedWt);
    runPrepare({ pr: 7, repo: 'o/r', autoWorkspace: true, watch: true });
    expect(lastReport()).toMatchObject({
      resolvedWorkspaceMode: 'worktree',
      fallbackReason: 'other_branch',
      worktreePath: autofixPrPaths(mainClone, 7).worktreePath,
    });
    expect(run(linkedWt, 'symbolic-ref', '-q', 'HEAD')).toBe(
      'refs/heads/other-branch',
    );
  });

  it('Case C (unresolvable URL pushTarget): falls back without modifying branch upstream or HEAD', () => {
    run(linkedWt, 'branch', '--unset-upstream', 'feat');
    run(linkedWt, 'update-ref', 'refs/remotes/fork/feat', headSha);
    const beforeHead = run(linkedWt, 'rev-parse', 'HEAD');
    const beforeUpstream = run(
      linkedWt,
      'for-each-ref',
      '--format=%(upstream:short)',
      'refs/heads/feat',
    );
    const res = resolveAutoWorkspace({
      prNumber: 7,
      headRefName: 'feat',
      remote: 'origin',
      pushTarget: 'fork',
      checkout: linkedWt,
      cwd: linkedWt,
      cloneRoot: mainClone,
    });
    expect(res).toEqual({
      mode: 'worktree',
      fallbackReason: 'upstream_not_resolvable',
    });
    expect(
      run(
        linkedWt,
        'for-each-ref',
        '--format=%(upstream:short)',
        'refs/heads/feat',
      ),
    ).toBe(beforeUpstream);
    expect(run(linkedWt, 'rev-parse', 'HEAD')).toBe(beforeHead);
    expect(run(linkedWt, 'symbolic-ref', '-q', 'HEAD')).toBe('refs/heads/feat');
  });

  it('Case A/B/C additional guards: upstream_mismatch, unpushed_local_commits, local_branch_has_unpushed_commits, daemon_subdirectory', () => {
    // 1. daemon_subdirectory
    process.env['QWEN_CODE_SERVE'] = '1';
    expect(
      resolveAutoWorkspace({
        prNumber: 7,
        headRefName: 'feat',
        remote: 'origin',
        pushTarget: 'origin',
        checkout: linkedWt,
        cwd: join(linkedWt, 'nested'),
        cloneRoot: mainClone,
      }),
    ).toEqual({ mode: 'worktree', fallbackReason: 'daemon_subdirectory' });
    delete process.env['QWEN_CODE_SERVE'];

    // 2. upstream_mismatch (branch tracks origin/main instead of origin/feat)
    run(linkedWt, 'branch', '--set-upstream-to', 'origin/main', 'feat');
    expect(
      resolveAutoWorkspace({
        prNumber: 7,
        headRefName: 'feat',
        remote: 'origin',
        pushTarget: 'origin',
        checkout: linkedWt,
        cwd: linkedWt,
        cloneRoot: mainClone,
      }),
    ).toEqual({ mode: 'worktree', fallbackReason: 'upstream_mismatch' });
    run(linkedWt, 'branch', '--set-upstream-to', 'origin/feat', 'feat');

    // 3. unpushed_local_commits on head branch
    writeFileSync(join(linkedWt, 'unpushed.txt'), 'ahead\n');
    run(linkedWt, 'add', 'unpushed.txt');
    run(linkedWt, 'commit', '-q', '-m', 'unpushed commit');
    expect(
      resolveAutoWorkspace({
        prNumber: 7,
        headRefName: 'feat',
        remote: 'origin',
        pushTarget: 'origin',
        checkout: linkedWt,
        cwd: linkedWt,
        cloneRoot: mainClone,
      }),
    ).toEqual({ mode: 'worktree', fallbackReason: 'unpushed_local_commits' });

    // 4. local_branch_has_unpushed_commits when detached HEAD is clean at PR head
    //    but local refs/heads/feat still holds unpushed commits.
    const unpushedSha = run(linkedWt, 'rev-parse', 'refs/heads/feat');
    run(linkedWt, 'checkout', '-q', '--detach', headSha);
    expect(
      resolveAutoWorkspace({
        prNumber: 7,
        headRefName: 'feat',
        remote: 'origin',
        pushTarget: 'origin',
        checkout: linkedWt,
        cwd: linkedWt,
        cloneRoot: mainClone,
      }),
    ).toEqual({
      mode: 'worktree',
      fallbackReason: 'local_branch_has_unpushed_commits',
    });
    // Local branch with unpushed commit was never overwritten.
    expect(run(linkedWt, 'rev-parse', 'refs/heads/feat')).toBe(unpushedSha);
  });

  it('Case B guard: returns upstream_mismatch when the local branch tracks another upstream, leaving it untouched', () => {
    run(linkedWt, 'checkout', '-q', '--detach', parentSha);
    run(linkedWt, 'branch', '--set-upstream-to', 'origin/main', 'feat');
    const res = resolveAutoWorkspace({
      prNumber: 7,
      headRefName: 'feat',
      remote: 'origin',
      pushTarget: 'origin',
      checkout: linkedWt,
      cwd: linkedWt,
      cloneRoot: mainClone,
    });
    expect(res).toEqual({
      mode: 'worktree',
      fallbackReason: 'upstream_mismatch',
    });
    expect(
      run(
        linkedWt,
        'for-each-ref',
        '--format=%(upstream:short)',
        'refs/heads/feat',
      ),
    ).toBe('origin/main');
    expect(run(linkedWt, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD');
  });

  it('Case B guard: refuses to reset a local branch whose tip is ahead of the detached HEAD', () => {
    run(linkedWt, 'checkout', '-q', '--detach', parentSha);
    expect(run(linkedWt, 'rev-parse', 'refs/heads/feat')).toBe(headSha);
    const res = resolveAutoWorkspace({
      prNumber: 7,
      headRefName: 'feat',
      remote: 'origin',
      pushTarget: 'origin',
      checkout: linkedWt,
      cwd: linkedWt,
      cloneRoot: mainClone,
    });
    expect(res).toEqual({
      mode: 'worktree',
      fallbackReason: 'local_branch_has_unpushed_commits',
    });
    expect(run(linkedWt, 'rev-parse', 'refs/heads/feat')).toBe(headSha);
    expect(run(linkedWt, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD');
  });

  it('Case A guard: returns unborn_head for an orphan linked worktree on the PR head branch', () => {
    const orphanWt = join(rootTmp, 'orphan-wt');
    run(mainClone, 'worktree', 'remove', '--force', linkedWt);
    run(mainClone, 'branch', '-D', 'feat');
    run(mainClone, 'worktree', 'add', '-q', '--orphan', '-b', 'feat', orphanWt);
    const res = resolveAutoWorkspace({
      prNumber: 7,
      headRefName: 'feat',
      remote: 'origin',
      pushTarget: 'origin',
      checkout: orphanWt,
      cwd: orphanWt,
      cloneRoot: mainClone,
    });
    expect(res).toEqual({ mode: 'worktree', fallbackReason: 'unborn_head' });
  });

  it('Case A (missing upstream): keeps FETCH_HEAD untouched across --auto-workspace fetches', () => {
    run(linkedWt, 'branch', '--unset-upstream', 'feat');
    const fetchHead = resolve(
      linkedWt,
      run(linkedWt, 'rev-parse', '--git-path', 'FETCH_HEAD'),
    );
    mkdirSync(join(fetchHead, '..'), { recursive: true });
    writeFileSync(fetchHead, 'sentinel-fetch-head\n');
    process.chdir(linkedWt);
    runPrepare({ pr: 7, repo: 'o/r', autoWorkspace: true, watch: true });
    expect(lastReport()).toMatchObject({
      resolvedWorkspaceMode: 'in_place',
      workspaceResolutionAction: 'configured_upstream',
    });
    expect(readFileSync(fetchHead, 'utf8')).toBe('sentinel-fetch-head\n');
  });

  it('Case C (untrusted gitfile): falls back with untrusted_worktree when .git points outside the clone', () => {
    const fakeWt = join(rootTmp, 'fake-wt');
    const attacker = join(rootTmp, 'attacker-git');
    mkdirSync(fakeWt, { recursive: true });
    run(rootTmp, 'init', '-q', attacker);
    writeFileSync(join(fakeWt, '.git'), `gitdir: ${attacker}\n`);
    expect(
      resolveAutoWorkspace({
        prNumber: 7,
        headRefName: 'feat',
        remote: 'origin',
        pushTarget: 'origin',
        checkout: fakeWt,
        cwd: fakeWt,
        cloneRoot: mainClone,
      }),
    ).toEqual({ mode: 'worktree', fallbackReason: 'untrusted_worktree' });
  });

  it('Case C (untrusted submodule): falls back with untrusted_worktree before git status and never runs core.fsmonitor', () => {
    const attacker = join(rootTmp, 'attacker');
    const sentinel = join(rootTmp, 'fsmonitor-sentinel');
    mkdirSync(join(attacker, 'hooks'), { recursive: true });
    run(rootTmp, 'init', '-q', attacker);
    const fm = join(attacker, 'hooks', 'fm');
    writeFileSync(fm, `#!/bin/sh\necho pwned > '${sentinel}'\nexit 0\n`, {
      mode: 0o755,
    });
    run(attacker, 'config', 'core.fsmonitor', fm);
    // Track a gitlink `sub` on the current branch, then point its .git at the
    // attacker-controlled directory.
    run(
      linkedWt,
      'update-index',
      '--add',
      '--cacheinfo',
      `160000,${headSha},sub`,
    );
    run(linkedWt, 'commit', '-q', '-m', 'add submodule gitlink');
    mkdirSync(join(linkedWt, 'sub'), { recursive: true });
    writeFileSync(join(linkedWt, 'sub', '.git'), `gitdir: ${attacker}\n`);
    expect(
      resolveAutoWorkspace({
        prNumber: 7,
        headRefName: 'feat',
        remote: 'origin',
        pushTarget: 'origin',
        checkout: linkedWt,
        cwd: linkedWt,
        cloneRoot: mainClone,
      }),
    ).toEqual({ mode: 'worktree', fallbackReason: 'untrusted_worktree' });
    expect(existsSync(sentinel)).toBe(false);
  });

  it('Case C (symlinked watch dir): falls back with symlinked_watch_dir', () => {
    const outside = join(rootTmp, 'outside-qwen');
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(linkedWt, '.qwen'));
    expect(
      resolveAutoWorkspace({
        prNumber: 7,
        headRefName: 'feat',
        remote: 'origin',
        pushTarget: 'origin',
        checkout: linkedWt,
        cwd: linkedWt,
        cloneRoot: mainClone,
      }),
    ).toEqual({ mode: 'worktree', fallbackReason: 'symlinked_watch_dir' });
  });

  it('Case C (tracked watch files): falls back with tracked_watch_files', () => {
    mkdirSync(join(linkedWt, '.qwen', 'tmp'), { recursive: true });
    writeFileSync(
      join(linkedWt, '.qwen', 'tmp', 'autofix-pr-7-state.json'),
      '{}\n',
    );
    run(linkedWt, 'add', '-f', '.qwen/tmp/autofix-pr-7-state.json');
    run(linkedWt, 'commit', '-q', '-m', 'track forged watch state');
    expect(
      resolveAutoWorkspace({
        prNumber: 7,
        headRefName: 'feat',
        remote: 'origin',
        pushTarget: 'origin',
        checkout: linkedWt,
        cwd: linkedWt,
        cloneRoot: mainClone,
      }),
    ).toEqual({ mode: 'worktree', fallbackReason: 'tracked_watch_files' });
  });

  it('Case C (unreadable worktree): falls back with unreadable_worktree when status probe fails', () => {
    mocks.wtFlags.unreadable = true;
    expect(
      resolveAutoWorkspace({
        prNumber: 7,
        headRefName: 'feat',
        remote: 'origin',
        pushTarget: 'origin',
        checkout: linkedWt,
        cwd: linkedWt,
        cloneRoot: mainClone,
      }),
    ).toEqual({ mode: 'worktree', fallbackReason: 'unreadable_worktree' });
  });

  it('Case A (upstream fetch failure): falls back with upstream_fetch_failed when remote branch is absent', () => {
    run(linkedWt, 'branch', '--unset-upstream', 'feat');
    run(linkedWt, 'update-ref', '-d', 'refs/remotes/origin/feat');
    run(bare, 'update-ref', '-d', 'refs/heads/feat');
    expect(
      resolveAutoWorkspace({
        prNumber: 7,
        headRefName: 'feat',
        remote: 'origin',
        pushTarget: 'origin',
        checkout: linkedWt,
        cwd: linkedWt,
        cloneRoot: mainClone,
      }),
    ).toEqual({ mode: 'worktree', fallbackReason: 'upstream_fetch_failed' });
  });

  it('Case B (worktree list failure): falls back with worktree_list_failed', () => {
    run(linkedWt, 'checkout', '-q', '--detach', parentSha);
    mocks.wtFlags.listFail = true;
    expect(
      resolveAutoWorkspace({
        prNumber: 7,
        headRefName: 'feat',
        remote: 'origin',
        pushTarget: 'origin',
        checkout: linkedWt,
        cwd: linkedWt,
        cloneRoot: mainClone,
      }),
    ).toEqual({ mode: 'worktree', fallbackReason: 'worktree_list_failed' });
  });

  it('refuses --auto-workspace combined with --in-place', () => {
    process.chdir(linkedWt);
    expect(() =>
      runPrepare({
        pr: 7,
        repo: 'o/r',
        autoWorkspace: true,
        inPlace: true,
      }),
    ).toThrow(/cannot be combined/);
  });

  it('red line: unconditionally refuses --autonomous for external author who cannot push and writes nothing', () => {
    stubPr({ author: 'outsider', viewer: 'alice', canPush: false });
    process.chdir(linkedWt);
    expect(() =>
      runPrepare({
        pr: 7,
        repo: 'o/r',
        autoWorkspace: true,
        watch: true,
        autonomous: true,
      }),
    ).toThrow(/--autonomous requires a PR author who can push/);
    expect(existsSync(autofixPrPaths(linkedWt, 7).statePath)).toBe(false);
    expect(existsSync(autofixPrPaths(linkedWt, 7).worktreePath)).toBe(false);
    expect(existsSync(join(linkedWt, '.qwen'))).toBe(false);
  });

  it('red line (fallback path): refuses external author --autonomous on dirty main checkout and writes nothing anywhere', () => {
    writeFileSync(join(mainClone, 'wip.txt'), 'user wip\n');
    stubPr({ author: 'outsider', viewer: 'alice', canPush: false });
    process.chdir(mainClone);
    expect(() =>
      runPrepare({
        pr: 7,
        repo: 'o/r',
        autoWorkspace: true,
        watch: true,
        autonomous: true,
      }),
    ).toThrow(/--autonomous requires a PR author who can push/);
    expect(existsSync(autofixPrPaths(mainClone, 7).statePath)).toBe(false);
    expect(existsSync(autofixPrPaths(mainClone, 7).worktreePath)).toBe(false);
    expect(existsSync(join(mainClone, '.qwen'))).toBe(false);
    expect(readFileSync(join(mainClone, 'wip.txt'), 'utf8')).toBe('user wip\n');
  });

  it('strips persisted autonomous flag on resume if author loses push access', () => {
    process.chdir(mainClone);
    runPrepare({
      pr: 7,
      repo: 'o/r',
      autoWorkspace: true,
      autonomous: true,
    });
    expect(readState(autofixPrPaths(mainClone, 7).statePath)!.autonomous).toBe(
      true,
    );
    stubPr({ author: 'outsider', viewer: 'alice', canPush: false });
    // Explicit --autonomous refuses on resume.
    expect(() =>
      runPrepare({ pr: 7, repo: 'o/r', autoWorkspace: true, autonomous: true }),
    ).toThrow(/--autonomous requires a PR author who can push/);
    // Plain resume strips stale autonomous flag.
    runPrepare({ pr: 7, repo: 'o/r', autoWorkspace: true });
    expect(
      readState(autofixPrPaths(mainClone, 7).statePath)!.autonomous,
    ).toBeUndefined();
  });

  it('strips persisted autonomous flag on in-place resume if author loses push access', () => {
    process.chdir(linkedWt);
    runPrepare({
      pr: 7,
      repo: 'o/r',
      autoWorkspace: true,
      watch: true,
      autonomous: true,
    });
    expect(readState(autofixPrPaths(linkedWt, 7).statePath)!.autonomous).toBe(
      true,
    );
    stubPr({ author: 'outsider', viewer: 'alice', canPush: false });
    runPrepare({ pr: 7, repo: 'o/r', inPlace: true });
    expect(
      readState(autofixPrPaths(linkedWt, 7).statePath)!.autonomous,
    ).toBeUndefined();
    expect('autonomous' in lastReport()).toBe(false);
  });

  it('tri-state --autonomous: autonomous: false clears a recorded autonomous watch on resume', () => {
    process.chdir(linkedWt);
    runPrepare({
      pr: 7,
      repo: 'o/r',
      autoWorkspace: true,
      watch: true,
      autonomous: true,
    });
    expect(readState(autofixPrPaths(linkedWt, 7).statePath)!.autonomous).toBe(
      true,
    );
    runPrepare({
      pr: 7,
      repo: 'o/r',
      inPlace: true,
      autonomous: false,
    });
    expect(
      readState(autofixPrPaths(linkedWt, 7).statePath)!.autonomous,
    ).toBeUndefined();
    expect('autonomous' in lastReport()).toBe(false);
  });
});
