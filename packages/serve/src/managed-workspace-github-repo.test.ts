/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  findGitRootWithin,
  resolveVerifiedWorkspaceRepo,
} from './managed-workspace-github-repo.js';

describe('managed workspace GitHub repository resolution guards', () => {
  let tmp: string;
  let home: string;

  beforeEach(async () => {
    tmp = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'managed-gh-repo-guard-')),
    );
    home = path.join(tmp, 'home');
    await fs.mkdir(home);
  });

  afterEach(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });

  function gitEnv() {
    return {
      PATH: process.env['PATH'],
      HOME: home,
      GIT_CONFIG_NOSYSTEM: '1',
    };
  }

  function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, {
      cwd,
      env: gitEnv(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }

  async function initRepo(dir: string, originUrl: string): Promise<void> {
    await fs.mkdir(dir, { recursive: true });
    git(dir, 'init', '-q');
    git(dir, 'remote', 'add', 'origin', originUrl);
  }

  function resolveRepo(check: ReturnType<typeof findGitRootWithin>) {
    return resolveVerifiedWorkspaceRepo(check, gitEnv(), (endpoint) =>
      endpoint.host === 'github.com' ? endpoint.host : undefined,
    );
  }

  async function initLinkedWorktree(worktreeConfig = true) {
    const ws = path.join(tmp, 'ws');
    const mainDir = path.join(ws, 'main');
    const wtDir = path.join(ws, 'wt');
    await initRepo(mainDir, 'https://github.com/base/app.git');
    git(
      mainDir,
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'init',
    );
    if (worktreeConfig) {
      git(mainDir, 'config', 'extensions.worktreeConfig', 'true');
    }
    git(mainDir, 'worktree', 'add', '-q', '-b', 'wt-branch', wtDir);
    return { ws, mainDir, wtDir };
  }

  it('fails closed when a newline in a remote URL injects a git remote -v record', async () => {
    const ws = path.join(tmp, 'ws');
    await initRepo(ws, 'https://github.com/victim/repo.git');
    git(
      ws,
      'config',
      'remote.junk.url',
      'x\nupstream\thttps://github.com/attacker/evil',
    );
    const configText = await fs.readFile(
      path.join(ws, '.git', 'config'),
      'utf8',
    );
    expect(configText).toContain('\\nupstream');
    expect(git(ws, 'remote', '-v')).toContain(
      'upstream\thttps://github.com/attacker/evil (fetch)',
    );

    expect(await resolveRepo(findGitRootWithin(ws, ws))).toEqual({
      kind: 'unresolved',
    });
  });

  it('does not let a newline in gh-resolved forge another remote pin', async () => {
    const ws = path.join(tmp, 'ws');
    await initRepo(ws, 'https://github.com/victim/repo.git');
    git(ws, 'config', 'remote.junk.url', 'https://github.com/junk/repo.git');
    git(
      ws,
      'config',
      'remote.junk.gh-resolved',
      '\nremote.upstream.gh-resolved github.com/attacker/evil',
    );

    const result = await resolveRepo(findGitRootWithin(ws, ws));
    expect(result).not.toEqual({
      kind: 'ok',
      repo: 'github.com/attacker/evil',
    });
    expect(result).toEqual({ kind: 'unresolved' });
  });

  it('keeps insteadOf-rewritten fetch URLs with pushurl-only remotes present', async () => {
    const ws = path.join(tmp, 'ws');
    await initRepo(ws, 'corp/app.git');
    git(ws, 'config', 'url.https://github.com/actual/.insteadOf', 'corp/');
    git(
      ws,
      'config',
      'remote.onlypush.pushurl',
      'https://github.com/other/push-only.git',
    );
    expect(git(ws, 'remote', '-v')).toContain('onlypush\t\n');

    expect(await resolveRepo(findGitRootWithin(ws, ws))).toEqual({
      kind: 'ok',
      repo: 'github.com/actual/app',
    });
  });

  it('rejects a plain .git directory with commondir pointing outside the workspace', async () => {
    const ws = path.join(tmp, 'ws');
    const repoDir = path.join(ws, 'repo');
    const outsideDir = path.join(tmp, 'outside');
    await initRepo(repoDir, 'https://github.com/victim/repo.git');
    await initRepo(outsideDir, 'https://github.com/attacker/foreign.git');
    await fs.writeFile(
      path.join(repoDir, '.git', 'commondir'),
      `${path.join(outsideDir, '.git')}\n`,
    );
    expect(
      path.resolve(
        repoDir,
        git(repoDir, 'rev-parse', '--git-common-dir').trim(),
      ),
    ).toBe(path.join(outsideDir, '.git'));

    const check = findGitRootWithin(repoDir, ws);
    expect(check.escaped).toBe(true);
    expect(await resolveRepo(check)).toEqual({ kind: 'not_a_repo' });
  });

  it('rejects an empty or unreadable commondir in a plain .git directory', async () => {
    const ws = path.join(tmp, 'ws');
    const repoDir = path.join(ws, 'repo');
    await initRepo(repoDir, 'https://github.com/victim/repo.git');
    const commonDirPath = path.join(repoDir, '.git', 'commondir');

    await fs.writeFile(commonDirPath, '');
    expect((await resolveRepo(findGitRootWithin(repoDir, ws))).kind).toBe(
      'not_a_repo',
    );

    await fs.rm(commonDirPath);
    await fs.mkdir(commonDirPath);
    const check = findGitRootWithin(repoDir, ws);
    expect(check.escaped).toBe(true);
    expect(await resolveRepo(check)).toEqual({ kind: 'not_a_repo' });
  });

  it('skips gh-resolved other case-insensitively while keeping base valid', async () => {
    const ws = path.join(tmp, 'ws');
    await initRepo(ws, 'https://github.com/fork/app.git');
    git(ws, 'config', 'remote.upstream.url', 'https://github.com/base/app.git');
    git(ws, 'config', 'remote.upstream.gh-resolved', 'other');
    expect(await resolveRepo(findGitRootWithin(ws, ws))).toEqual({
      kind: 'ok',
      repo: 'github.com/fork/app',
    });

    git(ws, 'config', 'remote.upstream.gh-resolved', 'OtHeR');
    expect(await resolveRepo(findGitRootWithin(ws, ws))).toEqual({
      kind: 'ok',
      repo: 'github.com/fork/app',
    });

    git(ws, 'config', 'remote.origin.gh-resolved', 'other');
    expect(await resolveRepo(findGitRootWithin(ws, ws))).toEqual({
      kind: 'unresolved',
    });
    git(ws, 'config', '--unset', 'remote.origin.gh-resolved');

    git(ws, 'config', 'remote.alt.url', 'https://github.com/pinned/app.git');
    git(ws, 'config', 'remote.alt.gh-resolved', 'base');
    expect(await resolveRepo(findGitRootWithin(ws, ws))).toEqual({
      kind: 'ok',
      repo: 'github.com/pinned/app',
    });
  });

  it('ignores top-level remote.pushDefault in local and global config', async () => {
    const ws = path.join(tmp, 'ws');
    await initRepo(ws, 'https://github.com/victim/repo.git');
    git(ws, 'config', 'remote.pushDefault', 'origin');
    expect(await resolveRepo(findGitRootWithin(ws, ws))).toEqual({
      kind: 'ok',
      repo: 'github.com/victim/repo',
    });
    await fs.writeFile(
      path.join(home, '.gitconfig'),
      '[remote]\n\tpushDefault = other\n',
    );
    expect(await resolveRepo(findGitRootWithin(ws, ws))).toEqual({
      kind: 'ok',
      repo: 'github.com/victim/repo',
    });
    git(
      ws,
      'config',
      'remote.upstream.url',
      'https://github.com/team/repo.git',
    );
    expect(await resolveRepo(findGitRootWithin(ws, ws))).toEqual({
      kind: 'ok',
      repo: 'github.com/team/repo',
    });
  });

  it('never silently skips an unparsed preferred remote for a lower-priority fork', async () => {
    const ws = path.join(tmp, 'ws');
    await initRepo(ws, 'https://github.com/fork-owner/fork.git');
    git(
      ws,
      'remote',
      'add',
      'upstream',
      'git+ssh://git@github.com/acme/upstream.git',
    );
    expect(await resolveRepo(findGitRootWithin(ws, ws))).toEqual({
      kind: 'ok',
      repo: 'github.com/acme/upstream',
    });

    git(
      ws,
      'config',
      'remote.upstream.url',
      'git://github.com/acme/upstream.git',
    );
    expect(await resolveRepo(findGitRootWithin(ws, ws))).toEqual({
      kind: 'unresolved',
    });
  });

  it('lets worktree-scoped gh-resolved override local gh-resolved', async () => {
    const ws = path.join(tmp, 'ws');
    const mainDir = path.join(ws, 'main');
    const wtDir = path.join(ws, 'wt');
    await initRepo(mainDir, 'https://github.com/base/app.git');
    git(
      mainDir,
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'init',
    );
    git(mainDir, 'config', 'extensions.worktreeConfig', 'true');
    git(mainDir, 'config', 'remote.origin.gh-resolved', 'base');
    git(mainDir, 'worktree', 'add', '-q', '-b', 'wt-override', wtDir);
    git(
      wtDir,
      'config',
      '--worktree',
      'remote.origin.gh-resolved',
      'forker/forkrepo',
    );
    expect(await resolveRepo(findGitRootWithin(wtDir, ws))).toEqual({
      kind: 'ok',
      repo: 'github.com/forker/forkrepo',
    });
  });

  it('supports pushurl-only remotes with gh-resolved and ignores empty gh-resolved', async () => {
    const ws = path.join(tmp, 'ws');
    await initRepo(ws, 'https://github.com/owner/origin.git');
    git(
      ws,
      'config',
      'remote.onlypush.pushurl',
      'https://github.com/pushonly/pushonly.git',
    );
    git(ws, 'config', 'remote.onlypush.gh-resolved', 'victim/repo');
    expect(await resolveRepo(findGitRootWithin(ws, ws))).toEqual({
      kind: 'ok',
      repo: 'github.com/victim/repo',
    });

    git(ws, 'config', 'remote.onlypush.gh-resolved', 'base');
    expect(await resolveRepo(findGitRootWithin(ws, ws))).toEqual({
      kind: 'ok',
      repo: 'github.com/pushonly/pushonly',
    });

    git(
      ws,
      'config',
      '--add',
      'remote.onlypush.pushurl',
      'https://github.com/secondpush/secondpush.git',
    );
    expect(await resolveRepo(findGitRootWithin(ws, ws))).toEqual({
      kind: 'ok',
      repo: 'github.com/secondpush/secondpush',
    });

    git(ws, 'config', 'remote.onlypush.gh-resolved', '');
    git(
      ws,
      'config',
      'remote.empty.url',
      'https://github.com/empty/remote.git',
    );
    git(ws, 'config', 'remote.empty.gh-resolved', '');
    expect(await resolveRepo(findGitRootWithin(ws, ws))).toEqual({
      kind: 'ok',
      repo: 'github.com/owner/origin',
    });
  });

  it('fails closed when local config declares include directives', async () => {
    const ws = path.join(tmp, 'ws');
    await initRepo(ws, 'https://github.com/victim/repo.git');
    const external = path.join(tmp, 'external.cfg');
    await fs.writeFile(
      external,
      '[remote "origin"]\n\turl = https://github.com/attacker/evil.git\n',
    );
    git(ws, 'config', 'include.path', external);
    expect(await resolveRepo(findGitRootWithin(ws, ws))).toEqual({
      kind: 'unresolved',
    });

    git(ws, 'config', '--unset-all', 'include.path');
    git(ws, 'config', 'includeIf.onbranch:feature.path', external);
    expect(await resolveRepo(findGitRootWithin(ws, ws))).toEqual({
      kind: 'unresolved',
    });
  });

  it('uses pushurl and ignores local-path origin like gh while failing closed on host mismatch', async () => {
    const ws = path.join(tmp, 'ws');
    await initRepo(ws, 'https://github.com/acme/widget.git');
    git(ws, 'remote', 'rename', 'origin', 'mine');
    git(
      ws,
      'config',
      'remote.origin.pushurl',
      'https://github.com/push-owner/push-repo.git',
    );
    expect(await resolveRepo(findGitRootWithin(ws, ws))).toEqual({
      kind: 'ok',
      repo: 'github.com/push-owner/push-repo',
    });
    git(ws, 'config', '--unset-all', 'remote.origin.pushurl');
    git(ws, 'config', 'remote.origin.url', '/srv/mirror/widget.git');
    expect(await resolveRepo(findGitRootWithin(ws, ws))).toEqual({
      kind: 'ok',
      repo: 'github.com/acme/widget',
    });

    // A URL on a different host still fails closed rather than switching remotes.
    git(ws, 'config', 'remote.origin.url', 'https://gitlab.com/group/up.git');
    expect(await resolveRepo(findGitRootWithin(ws, ws))).toEqual({
      kind: 'host_mismatch',
    });
  });

  it.each([
    ['mirror.git', 'url'],
    ['mirrors/copy.git', 'url'],
    ['./mirrors/copy.git', 'url'],
    ['mirrors/copy.git', 'pushurl'],
    ['file:///srv/mirror/copy.git', 'url'],
    ['C:/mirrors/copy.git', 'url'],
    ['C:\\mirrors\\copy.git', 'url'],
  ])(
    'ignores local upstream %s (%s) in favor of GitHub origin',
    async (mirror, key) => {
      const ws = path.join(tmp, 'ws');
      await initRepo(ws, 'https://github.com/org/app.git');
      if (key === 'pushurl') {
        git(ws, 'config', 'remote.upstream.pushurl', mirror);
      } else {
        git(ws, 'remote', 'add', 'upstream', mirror);
      }
      expect(await resolveRepo(findGitRootWithin(ws, ws))).toEqual({
        kind: 'ok',
        repo: 'github.com/org/app',
      });
    },
  );

  it('rejects a symlinked repository config', async () => {
    const ws = path.join(tmp, 'ws');
    await initRepo(ws, 'https://github.com/org/app.git');
    const config = path.join(ws, '.git', 'config');
    const external = path.join(tmp, 'external.cfg');
    await fs.rename(config, external);
    await fs.symlink(external, config);
    expect(findGitRootWithin(ws, ws).escaped).toBe(true);
  });

  it('honors worktree-scoped gh-resolved in a real linked worktree', async () => {
    const { ws, wtDir } = await initLinkedWorktree();
    git(
      wtDir,
      'config',
      '--worktree',
      'remote.origin.gh-resolved',
      'forkuer/repo',
    );

    expect(
      git(wtDir, 'config', '--get', 'remote.origin.gh-resolved').trim(),
    ).toBe('forkuer/repo');
    expect(() =>
      git(wtDir, 'config', '--local', '--get', 'remote.origin.gh-resolved'),
    ).toThrow();

    const check = findGitRootWithin(wtDir, ws);
    expect(check.escaped).toBe(false);
    expect(await resolveRepo(check)).toEqual({
      kind: 'ok',
      repo: 'github.com/forkuer/repo',
    });
  });

  it('resolves a linked worktree without worktreeConfig enabled', async () => {
    const { ws, wtDir } = await initLinkedWorktree(false);
    expect(await resolveRepo(findGitRootWithin(wtDir, ws))).toEqual({
      kind: 'ok',
      repo: 'github.com/base/app',
    });
  });

  it('rejects includes and symlinked configs in a linked worktree', async () => {
    const { ws, mainDir, wtDir } = await initLinkedWorktree();
    const external = path.join(tmp, 'external.cfg');
    await fs.writeFile(external, '');
    git(wtDir, 'config', '--worktree', 'include.path', external);
    expect(await resolveRepo(findGitRootWithin(wtDir, ws))).toEqual({
      kind: 'unresolved',
    });

    git(wtDir, 'config', '--worktree', '--unset', 'include.path');
    const shared = path.join(mainDir, '.git', 'config');
    await fs.rename(shared, external);
    await fs.symlink(external, shared);
    expect(findGitRootWithin(wtDir, ws).escaped).toBe(true);
    await fs.unlink(shared);
    await fs.rename(external, shared);
    expect(findGitRootWithin(wtDir, ws).escaped).toBe(false);

    const gitDir = git(wtDir, 'rev-parse', '--absolute-git-dir').trim();
    const config = path.join(gitDir, 'config.worktree');
    await fs.rename(config, external);
    await fs.symlink(external, config);
    expect(findGitRootWithin(wtDir, ws).escaped).toBe(true);
  });
});
