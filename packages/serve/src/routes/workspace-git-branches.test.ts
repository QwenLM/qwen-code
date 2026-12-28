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
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { sendBridgeError } from '../server/error-response.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  redactKnownPaths,
  registerWorkspaceGitBranchRoutes,
  registerWorkspaceQualifiedGitBranchRoutes,
  sendGitError,
} from './workspace-git-branches.js';
import {
  registerWorktreeGitCache,
  WorktreeGitCache,
} from './worktree-git-cache.js';
import type { GitWorkingTreeStatus } from '@qwen-code/qwen-code-core';

const passthroughMutate = () =>
  ((_req: unknown, _res: unknown, next: () => void) => next()) as never;

function app() {
  const app = express();
  app.use(express.json());
  registerWorkspaceGitBranchRoutes(app, {
    boundWorkspace: '/work/main',
    sendBridgeError,
    mutate: passthroughMutate,
  });
  return app;
}

describe('workspace Git branch routes', () => {
  it.each(['-evil', '-f', '--output=/tmp/pwn'])(
    'rejects a dash-prefixed branch name %s with 400 invalid_branch_name',
    async (name) => {
      const response = await request(app())
        .post('/workspace/git/branch')
        .send({ name });

      expect(response.status).toBe(400);
      expect(response.body).toEqual({
        error: 'invalid_branch_name',
        message: 'Invalid branch name',
      });
    },
  );

  it('rejects a wrong-typed startPoint with 400', async () => {
    const response = await request(app())
      .post('/workspace/git/branch')
      .send({ name: 'release', startPoint: 1234567 });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_start_point');
  });

  it('rejects a wrong-typed fetchOnly with 400', async () => {
    const response = await request(app())
      .post('/workspace/git/pull')
      .send({ fetchOnly: 'true' });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_fetch_only');
  });

  it('rejects a wrong-typed rebase with 400', async () => {
    const response = await request(app())
      .post('/workspace/git/pull')
      .send({ rebase: 'yes' });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_rebase');
  });

  it('rejects a wrong-typed stash with 400', async () => {
    const response = await request(app())
      .post('/workspace/git/pull')
      .send({ stash: 'yes' });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_stash');
  });

  it('rejects a wrong-typed force with 400', async () => {
    const response = await request(app())
      .post('/workspace/git/pull')
      .send({ force: 1 });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_force');
  });

  it('rejects combining stash and force with 400', async () => {
    const response = await request(app())
      .post('/workspace/git/pull')
      .send({ stash: true, force: true });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_stash_force');
  });

  it.each([{ stash: true }, { force: true }])(
    'rejects combining fetchOnly with %o with 400',
    async (extra) => {
      const response = await request(app())
        .post('/workspace/git/pull')
        .send({ fetchOnly: true, ...extra });

      expect(response.status).toBe(400);
      expect(response.body.error).toBe('invalid_fetch_only_combination');
    },
  );

  it('rejects a checkout with a missing ref with 400', async () => {
    const response = await request(app())
      .post('/workspace/git/checkout')
      .send({});

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('missing_ref');
  });

  it('rejects a checkout with an invalid ref with 400', async () => {
    const response = await request(app())
      .post('/workspace/git/checkout')
      .send({ ref: 'bad ref' });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_ref');
  });

  it('rejects a wrong-typed checkout stash with 400', async () => {
    const response = await request(app())
      .post('/workspace/git/checkout')
      .send({ ref: 'main', stash: 'yes' });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_stash');
  });

  it('rejects a wrong-typed checkout force with 400', async () => {
    const response = await request(app())
      .post('/workspace/git/checkout')
      .send({ ref: 'main', force: 1 });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_force');
  });

  it('rejects combining checkout stash and force with 400', async () => {
    const response = await request(app())
      .post('/workspace/git/checkout')
      .send({ ref: 'main', stash: true, force: true });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_stash_force');
  });

  it('rejects a wrong-typed setUpstream with 400', async () => {
    const response = await request(app())
      .post('/workspace/git/push')
      .send({ setUpstream: 'yes' });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_set_upstream');
  });

  it('rejects a commit with a missing message with 400', async () => {
    const response = await request(app())
      .post('/workspace/git/commit')
      .send({});

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('missing_message');
  });

  it('rejects a wrong-typed all with 400', async () => {
    const response = await request(app())
      .post('/workspace/git/commit')
      .send({ message: 'x', all: 'yes' });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_all');
  });
});

describe('redactKnownPaths', () => {
  it.each([
    ['C:/Users/Jane Doe/repo/.git/config', '<workspace>/.git/config'],
    ['C:\\Users\\Jane Doe\\repo\\.git\\config', '<workspace>\\.git\\config'],
  ])('redacts a Windows path printed as %s', (printed, redacted) => {
    expect(
      redactKnownPaths(
        `could not lock config file ${printed}`,
        ['C:\\Users\\Jane Doe\\repo'],
        [],
        '\\',
      ),
    ).toBe(`could not lock config file ${redacted}`);
  });

  it.each([
    'C:/srv/main/.git/worktrees/linked',
    'C:\\srv\\main\\.git\\worktrees\\linked',
  ])('redacts a truncated Windows gitdir printed as %s', (printed) => {
    expect(
      redactKnownPaths(
        `not a git repository: ${printed} (null)`,
        [],
        ['C:\\srv\\main'],
        '\\',
      ),
    ).toBe('not a git repository: <workspace> (null)');
  });

  it('keeps a backslash in a POSIX name as part of the name', () => {
    expect(
      redactKnownPaths(
        '/srv/back/slash and /srv/back\\slash',
        ['/srv/back\\slash'],
        [],
        '/',
      ),
    ).toBe('/srv/back/slash and <workspace>');
  });
});

describe('legacy route trust guard', () => {
  it('rejects all six legacy endpoints when the workspace is untrusted', async () => {
    const app = express();
    app.use(express.json());
    registerWorkspaceGitBranchRoutes(app, {
      boundWorkspace: '/work/main',
      sendBridgeError,
      isWorkspaceTrusted: () => false,
      mutate: passthroughMutate,
    });

    const get = await request(app).get('/workspace/git/branches');
    expect(get.status).toBe(403);
    expect(get.body.code).toBe('untrusted_workspace');

    for (const [method, path, body] of [
      ['post', '/workspace/git/checkout', { ref: 'main' }],
      ['post', '/workspace/git/branch', { name: 'feat' }],
      ['post', '/workspace/git/push', {}],
      ['post', '/workspace/git/pull', {}],
      ['post', '/workspace/git/commit', { message: 'x' }],
    ] as const) {
      const res = await request(app)[method](path).send(body);
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('untrusted_workspace');
    }
  });
});

const tmpRoots: string[] = [];

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

function makeRepo(prefix = 'qwen-gitbranch-route-'): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpRoots.push(dir);
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

/**
 * Give `dir` a bare upstream plus a second clone that stands in for another
 * developer; `pull.rebase` is pinned so a diverged pull merges regardless of
 * the host's git policy.
 */
function makeUpstream(dir: string): string {
  const remote = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-gitbranch-remote-')),
  );
  tmpRoots.push(remote);
  git(remote, 'init', '-q', '--bare');
  git(dir, 'remote', 'add', 'origin', remote);
  git(dir, 'config', 'pull.rebase', 'false');
  git(dir, 'push', '-q', '-u', 'origin', 'HEAD');
  const clone = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-gitbranch-clone-')),
  );
  tmpRoots.push(clone);
  git(clone, 'clone', '-q', remote, '.');
  git(clone, 'config', 'user.email', 'other@example.com');
  git(clone, 'config', 'user.name', 'Other');
  git(clone, 'config', 'commit.gpgsign', 'false');
  return clone;
}

function commitAndPush(cwd: string, file: string, content: string): void {
  fs.writeFileSync(path.join(cwd, file), content);
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-q', '-m', `edit ${file}`);
  git(cwd, 'push', '-q', 'origin', 'HEAD');
}

function appWithWorkspace(cwd: string) {
  const app = express();
  app.use(express.json());
  registerWorkspaceGitBranchRoutes(app, {
    boundWorkspace: cwd,
    sendBridgeError,
    mutate: passthroughMutate,
  });
  return app;
}

afterEach(() => {
  for (const dir of tmpRoots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('workspace Git branch routes against a real repo (R10 #2)', () => {
  it('redacts the main checkout path from a linked-worktree Git error', async () => {
    const dir = makeRepo();
    const mainBranch = git(dir, 'branch', '--show-current').trim();
    const worktree = path.join(dir, '.qwen', 'worktrees', 'linked');
    fs.mkdirSync(path.dirname(worktree), { recursive: true });
    git(dir, 'worktree', 'add', '-q', '-b', 'linked', worktree);

    const response = await request(appWithWorkspace(worktree))
      .post('/workspace/git/checkout')
      .send({ ref: mainBranch });

    expect(response.status).toBe(500);
    expect(JSON.stringify(response.body)).not.toContain(dir);
    expect(JSON.stringify(response.body)).toContain('<workspace>');
  });

  it('redacts a main checkout path containing a space from an unquoted Git error', async () => {
    const dir = makeRepo('qwen gitbranch route-');
    makeUpstream(dir);
    const mainBranch = git(dir, 'branch', '--show-current').trim();
    const worktree = path.join(dir, '.qwen', 'worktrees', 'linked');
    fs.mkdirSync(path.dirname(worktree), { recursive: true });
    git(dir, 'worktree', 'add', '-q', '-b', 'linked', worktree);
    // A remote start point makes git write the tracking config (pinned, a host
    // config can turn it off), and the wedged lock makes it echo the main .git
    // path without quotes.
    git(dir, 'config', 'branch.autoSetupMerge', 'true');
    fs.writeFileSync(path.join(dir, '.git', 'config.lock'), '');

    const response = await request(appWithWorkspace(worktree))
      .post('/workspace/git/branch')
      .send({ name: 'topic', startPoint: `origin/${mainBranch}` });

    expect(response.status).toBe(500);
    expect(response.body.error).toContain(
      'could not lock config file <workspace>/config',
    );
    expect(JSON.stringify(response.body)).not.toContain('gitbranch route-');
  });

  it('rejects a commit --all when write-tree cannot snapshot the index', async () => {
    const dir = makeRepo();
    fs.writeFileSync(path.join(dir, 'b.txt'), 'two\n');
    // Wedge the index lock so `write-tree` fails before `add -A` runs.
    fs.writeFileSync(path.join(dir, '.git', 'index.lock'), '');

    const response = await request(appWithWorkspace(dir))
      .post('/workspace/git/commit')
      .send({ message: 'feat: x', all: true });

    expect(response.status).toBe(500);
    const body = JSON.stringify(response.body);
    expect(body).not.toContain(dir);
    expect(body).toContain('failed to snapshot index');
  });

  it('does not leak the git root when the workspace is a sub-directory', async () => {
    const dir = makeRepo();
    const sub = path.join(dir, 'packages', 'app');
    fs.mkdirSync(sub, { recursive: true });
    // Wedge the index lock so write-tree fails.
    fs.writeFileSync(path.join(dir, '.git', 'index.lock'), '');

    const response = await request(appWithWorkspace(sub))
      .post('/workspace/git/commit')
      .send({ message: 'feat: x', all: true });

    expect(response.status).toBe(500);
    const body = JSON.stringify(response.body);
    expect(body).not.toContain(dir);
    expect(body).toContain('failed to snapshot index');
  });

  it('classifies a pull with no tracking information as no_upstream', async () => {
    const dir = makeRepo();
    const remote = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-gitbranch-remote-')),
    );
    tmpRoots.push(remote);
    git(remote, 'init', '-q', '--bare');
    git(dir, 'remote', 'add', 'origin', remote);
    git(dir, 'push', '-q', 'origin', 'HEAD');

    const response = await request(appWithWorkspace(dir))
      .post('/workspace/git/pull')
      .send({});

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('no_upstream');
  });

  it('classifies a plain pull on a dirty tree as dirty_working_tree', async () => {
    const dir = makeRepo();
    const clone = makeUpstream(dir);
    commitAndPush(clone, 'a.txt', 'remote\n');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'local\n');

    const response = await request(appWithWorkspace(dir))
      .post('/workspace/git/pull')
      .send({});

    expect(response.status).toBe(409);
    expect(response.body.error).toBe('dirty_working_tree');
    expect(JSON.stringify(response.body)).not.toContain(dir);
  });

  it('classifies a plain pull directory-collision refusal as dirty_working_tree', async () => {
    const dir = makeRepo();
    const clone = makeUpstream(dir);
    // The upstream tracks a FILE at path d while the local tree holds d
    // as an untracked directory: the merge refuses with the
    // directory-collision shape. Plain pull throws git's error raw, so
    // the shared classifier types it — the alternation reaches pull, not
    // just checkout.
    commitAndPush(clone, 'd', 'remote\n');
    fs.mkdirSync(path.join(dir, 'd'));
    fs.writeFileSync(path.join(dir, 'd', 'blocker.txt'), 'local\n');

    const response = await request(appWithWorkspace(dir))
      .post('/workspace/git/pull')
      .send({});

    expect(response.status).toBe(409);
    expect(response.body.error).toBe('dirty_working_tree');
    expect(JSON.stringify(response.body)).not.toContain(dir);
  });

  it('classifies a branch-creation directory-collision refusal as dirty_working_tree', async () => {
    const dir = makeRepo();
    const mainBranch = git(dir, 'branch', '--show-current').trim();
    // A start point tracking a FILE at path d while the worktree holds d
    // as an untracked directory: checkout -b refuses with the same shape,
    // and branch creation routes its raw git error through the same
    // classifier.
    git(dir, 'checkout', '-q', '-b', 'start');
    fs.writeFileSync(path.join(dir, 'd'), 'tracked\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'track d as a file');
    git(dir, 'checkout', '-q', mainBranch);
    fs.mkdirSync(path.join(dir, 'd'));
    fs.writeFileSync(path.join(dir, 'd', 'blocker.txt'), 'local\n');

    const response = await request(appWithWorkspace(dir))
      .post('/workspace/git/branch')
      .send({ name: 'created', startPoint: 'start' });

    expect(response.status).toBe(409);
    expect(response.body.error).toBe('dirty_working_tree');
    expect(JSON.stringify(response.body)).not.toContain(dir);
  });

  it('classifies a plain checkout directory-collision refusal as dirty_working_tree', async () => {
    const dir = makeRepo();
    const mainBranch = git(dir, 'branch', '--show-current').trim();
    // The primary route: the popover turns this 409 into the stash/discard
    // offer, so the plain path must keep surfacing git's raw text to the
    // shared classifier — typing the refusal as GitCheckoutFailure would
    // silently remove the offer.
    git(dir, 'checkout', '-q', '-b', 'start');
    fs.writeFileSync(path.join(dir, 'd'), 'tracked\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'track d as a file');
    git(dir, 'checkout', '-q', mainBranch);
    fs.mkdirSync(path.join(dir, 'd'));
    fs.writeFileSync(path.join(dir, 'd', 'blocker.txt'), 'local\n');

    const response = await request(appWithWorkspace(dir))
      .post('/workspace/git/checkout')
      .send({ ref: 'start' });

    expect(response.status).toBe(409);
    expect(response.body.error).toBe('dirty_working_tree');
    expect(JSON.stringify(response.body)).not.toContain(dir);
  });

  // The classifier is shared by every workspace git route, so the file that
  // owns it must be able to go red when the table changes — including the
  // remote-specific branches the remotes routes depend on.
  describe('sendGitError classification table', () => {
    async function classify(stderr: string): Promise<{
      status: number;
      body: Record<string, unknown>;
    }> {
      const out: { status: number; body: Record<string, unknown> } = {
        status: 0,
        body: {},
      };
      const res = {
        status(code: number) {
          out.status = code;
          return res;
        },
        json(body: Record<string, unknown>) {
          out.body = body;
          return res;
        },
      };
      await sendGitError(
        res as never,
        { stderr, stdout: '' },
        'test-route',
        sendBridgeError,
        '/work/main',
      );
      return out;
    }

    it.each([
      [
        'error: remote dirty-cache already exists.',
        409,
        'remote_already_exists',
      ],
      ["error: No such remote: 'dirty-cache'", 404, 'no_such_remote'],
      // A remote whose NAME matches an earlier keyword branch must still
      // classify by the remote-specific shape.
      ["error: No such remote: 'not a git repository'", 404, 'no_such_remote'],
      // Keyword-carrying names: the anchored shapes must keep git's own
      // line-initial message prefix as the match, not the echoed name.
      [
        "error: No such remote: 'a remote b already exists'",
        404,
        'no_such_remote',
      ],
      [
        'error: remote no such remote already exists.',
        409,
        'remote_already_exists',
      ],
      [
        "error: No such remote: 'could not remove config section'",
        404,
        'no_such_remote',
      ],
      [
        "error: No such remote: 'remote still configured after removal'",
        404,
        'no_such_remote',
      ],
      // The remaining keyword branches must stay behind the anchored
      // remote shapes too: a remote can be named after any of them.
      ["error: No such remote: 'nothing to commit'", 404, 'no_such_remote'],
      ["error: No such remote: 'detached HEAD'", 404, 'no_such_remote'],
      ["error: No such remote: 'no upstream'", 404, 'no_such_remote'],
      // And for the remaining anchored remote branches.
      ["error: No such remote: 'invalid refspec'", 404, 'no_such_remote'],
      [
        "error: No such remote: 'remote already configured in an inherited scope'",
        404,
        'no_such_remote',
      ],
      // A config-chosen VALUE can carry a real newline (git unescapes \n
      // in quoted values), so an injected line-2 prefix must never be
      // claimed: only line 1 (or git's two-line lock chain) classifies.
      [
        "fatal: invalid refspec '+refs/heads/*\nfatal: No such remote: 'spoofed''",
        409,
        'remote_config_unparsable',
      ],
      [
        "fatal: invalid refspec '+refs/heads/*\nerror: could not remove config section 'remote.x''",
        409,
        'remote_config_unparsable',
      ],
      [
        "error: could not lock config file .git/config\nerror: Could not remove config section 'remote.dirty-cache'",
        409,
        'git_config_write_failed',
      ],
      // A long lock line must not push the write failure's line-2
      // prefix past the client-message slice: classification reads the
      // full redacted detail. The filler is a long RELATIVE path — an
      // absolute one would collapse to <path> under the fail-closed
      // sweep and pull line 2 back inside the slice, neutering the
      // row's discrimination.
      [
        `error: could not lock config file ${'deep/'.repeat(150)}config\nerror: could not remove config section 'remote.origin'`,
        409,
        'git_config_write_failed',
      ],
      [
        "fatal: could not unset 'branch.main.remote'",
        409,
        'git_config_write_failed',
      ],
      [
        "error: could not lock config file .git/config\nfatal: Could not set 'remote.origin.url' to 'https://example.com/o/r.git'",
        409,
        'git_config_write_failed',
      ],
      [
        "fatal: Could not set 'remote.dirty-cache.url' to 'https://example.com/o/r.git'",
        409,
        'git_config_write_failed',
      ],
      // The echoed name/URL inside a config-write message must not be
      // claimed by the loose remote shapes that run after it.
      [
        "error: could not lock config file .git/config\nerror: Could not remove config section 'remote.no such remote'",
        409,
        'git_config_write_failed',
      ],
      [
        "error: could not lock config file .git/config\nfatal: Could not set 'remote.foo.url' to '/tmp/no such remote/x'",
        409,
        'git_config_write_failed',
      ],
      [
        "fatal: invalid refspec '+refs/heads/*'",
        409,
        'remote_config_unparsable',
      ],
      ['fatal: not a git repository', 404, 'not_a_git_repository'],
      ['fatal: invalid reference: refs/heads/x', 404, 'not_a_git_repository'],
      [
        'error: Your local changes to the following files would be overwritten by merge',
        409,
        'dirty_working_tree',
      ],
      [
        'error: The following untracked working tree files would be overwritten by checkout:\n\tnew.txt\nPlease move or remove them before you switch branches.\nAborting',
        409,
        'dirty_working_tree',
      ],
      [
        'error: Updating the following directories would lose untracked files in them:\n\td\n\nAborting',
        409,
        'dirty_working_tree',
      ],
      ['fatal: a branch named x already exists', 409, 'branch_already_exists'],
      ['remote still configured after removal', 409, 'remote_still_configured'],
      [
        'remote section lives in an included config file',
        409,
        'remote_section_in_included_file',
      ],
      [
        'remote already configured in an inherited scope',
        409,
        'remote_shadows_inherited',
      ],
      [
        'fatal: Need to specify how to reconcile divergent branches.',
        409,
        'diverged',
      ],
      ['fatal: Not possible to fast-forward, aborting.', 409, 'diverged'],
      [
        `From github.com:org/repo\n   ${'a1b2c3d..e4f5a6b  fix-dirty-cache -> origin/fix-dirty-cache\n   '.repeat(10)}hint: You have divergent branches and need to specify how to reconcile them.\nfatal: Need to specify how to reconcile divergent branches.\n`,
        409,
        'diverged',
      ],
    ])('maps %j to %i %s', async (stderr, status, code) => {
      const out = await classify(stderr);
      expect(out.status).toBe(status);
      expect(out.body['error']).toBe(code);
    });

    it('anchors the diverged fatal match to the end of stderr', async () => {
      // A newline-bearing URL is echoed verbatim mid-stderr; an embedded
      // divergence fatal followed by more output must stay unclassified.
      const urlNewlineOut = await classify(
        "warning: url contains a newline in its path component: https://example.invalid/org\nfatal: Need to specify how to reconcile divergent branches.\nrepo.git\nfatal: credential url cannot be parsed: 'https://example.invalid'",
      );
      expect(urlNewlineOut.status).toBe(500);
      expect(String(urlNewlineOut.body['error'])).toMatch(/credential url/i);
    });

    it('preserves a trailing fatal line past the 512-char client cap without widening loose keyword matching', async () => {
      const trailingFatal =
        'fatal: Need to specify how to reconcile divergent branches.';
      const longPull = `From github.com:org/repo\n   ${'1111111..2222222  branch-dirty-name -> origin/branch-dirty-name\n   '.repeat(10)}hint: You have divergent branches and need to specify how to reconcile them.\n${trailingFatal}\n`;
      const out = await classify(longPull);
      expect(out.status).toBe(409);
      expect(out.body['error']).toBe('diverged');
      expect(String(out.body['message'])).toContain(trailingFatal);
      expect(String(out.body['message'])).toContain('\n...\n');
      expect(String(out.body['message']).length).toBeLessThanOrEqual(512);

      // A trailing `fatal:` starting inside the cap but extending past it
      // must still arrive intact.
      const boundaryFatal =
        'fatal: Need to specify how to reconcile divergent branches.';
      const boundary = `${'x'.repeat(490)}\n${boundaryFatal}`;
      const boundaryOut = await classify(boundary);
      expect(boundaryOut.status).toBe(409);
      expect(boundaryOut.body['error']).toBe('diverged');
      expect(String(boundaryOut.body['message'])).toContain(boundaryFatal);
      expect(String(boundaryOut.body['message']).length).toBeLessThanOrEqual(
        512,
      );

      // An unclassified trailing `fatal:` keeps its tail while staying capped.
      const otherFatal = 'fatal: some unexpected repository refusal.';
      const unclassified = `${'w'.repeat(600)}\n${otherFatal}`;
      const unclassifiedOut = await classify(unclassified);
      expect(unclassifiedOut.status).toBe(500);
      expect(String(unclassifiedOut.body['error'])).toContain(otherFatal);
      expect(String(unclassifiedOut.body['error']).length).toBeLessThanOrEqual(
        512,
      );

      // A trailing `error:` keyword past the cap stays visible to the user
      // without widening the loose keyword classifier (remains 500).
      const deepDirLine =
        'error: Updating the following directories would lose untracked files in them:';
      const deepDirOut = await classify(
        `${'x'.repeat(600)}\n${deepDirLine}\n\td\n\nAborting`,
      );
      expect(deepDirOut.status).toBe(500);
      expect(String(deepDirOut.body['error'])).toContain(deepDirLine);
      expect(String(deepDirOut.body['error']).length).toBeLessThanOrEqual(512);

      // Cutting `headBudget` inside a surrogate pair drops the dangling high
      // surrogate rather than emitting malformed UTF-16.
      const headBudget = 512 - '\n...\n'.length - trailingFatal.length;
      const surrogateSplit = `${'x'.repeat(headBudget - 1)}\uD83D\uDE00${'y'.repeat(20)}\n${trailingFatal}`;
      const surrogateOut = await classify(surrogateSplit);
      expect(surrogateOut.status).toBe(409);
      expect(surrogateOut.body['error']).toBe('diverged');
      const surrogateMessage = String(surrogateOut.body['message']);
      expect(surrogateMessage).toContain(trailingFatal);
      expect(surrogateMessage.length).toBe(511);
      expect(surrogateMessage).not.toContain('\uD83D');
      expect(
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:[^\uD800-\uDBFF]|^)[\uDC00-\uDFFF]/.test(
          surrogateMessage,
        ),
      ).toBe(false);

      // When dropping a lone leading high surrogate leaves `head` empty,
      // omit the leading ellipsis separator and return only the bounded tail.
      const tightTail = `fatal: ${'z'.repeat(499)}`;
      const emptyHeadAfterDrop = `\uD83D\uDE00${'y'.repeat(10)}\n${tightTail}`;
      const emptyHeadOut = await classify(emptyHeadAfterDrop);
      expect(emptyHeadOut.status).toBe(500);
      const emptyHeadMessage = String(emptyHeadOut.body['error']);
      expect(emptyHeadMessage).toBe(tightTail);
      expect(emptyHeadMessage.startsWith('\n...\n')).toBe(false);

      // M10 (`headBudget <= 0`): an oversized single diagnostic line cannot
      // fit whole, so keep a bounded head prefix plus the start of the tail
      // inside the 512-char cap instead of dropping the head entirely.
      const overLongFatal = `fatal: unable to access 'https://example.invalid/${'u'.repeat(600)}': Could not resolve host`;
      const overLongOut = await classify(
        `${'x'.repeat(200)}\n${overLongFatal}`,
      );
      expect(overLongOut.status).toBe(500);
      expect(String(overLongOut.body['error'])).toBe(
        `${'x'.repeat(200)}\n...\n${overLongFatal.slice(0, 307)}`,
      );

      // A stash-pull failure leads with the recovery pointer (the only
      // inline reference to the stash entry) and ends with git's detail; a
      // huge final `error:` line must not drop that notice.
      const stashNotice = `update failed and your local changes could not be restored automatically; they are kept in stash entry ${'a'.repeat(40)}:`;
      const hugeRebaseError = `error: could not apply ${'b'.repeat(40)}... ${'s'.repeat(600)}`;
      const stashOut = await classify(`${stashNotice}\n${hugeRebaseError}`);
      expect(stashOut.status).toBe(500);
      const stashMessage = String(stashOut.body['error']);
      expect(stashMessage.length).toBeLessThanOrEqual(512);
      expect(stashMessage.startsWith(`${stashNotice}\n...\n`)).toBe(true);
      expect(stashMessage).toContain('error: could not apply ');

      // The split cut can also land inside a surrogate pair in the head:
      // drop the dangling high surrogate instead of emitting malformed UTF-16.
      const splitHead = `${'q'.repeat(252)}\uD83D\uDE00${'r'.repeat(20)}`;
      const splitOut = await classify(`${splitHead}\n${hugeRebaseError}`);
      expect(splitOut.status).toBe(500);
      const splitMessage = String(splitOut.body['error']);
      expect(splitMessage.length).toBeLessThanOrEqual(512);
      expect(splitMessage.startsWith(`${'q'.repeat(252)}\n...\n`)).toBe(true);

      // `tailStart === -1`: non-diagnostic long text keeps the first 512 chars.
      const noDiag = `remote: ${'a'.repeat(600)}`;
      const noDiagOut = await classify(noDiag);
      expect(noDiagOut.status).toBe(500);
      expect(String(noDiagOut.body['error'])).toBe(noDiag.slice(0, 512));

      // M9 (`tailLineEnd <= 512`): an early diagnostic followed by >512 chars of
      // non-diagnostic tail keeps the head prefix rather than re-slicing.
      const earlyDiag = 'fatal: early diagnostic line.';
      const earlyLongTail = `${'p'.repeat(100)}\n${earlyDiag}\n${'t'.repeat(600)}`;
      const earlyOut = await classify(earlyLongTail);
      expect(earlyOut.status).toBe(500);
      expect(String(earlyOut.body['error'])).toBe(earlyLongTail.slice(0, 512));
    });

    it('bounds the loose keyword branches to the capped slice', async () => {
      // A keyword past the 512 cap (a `dirty-cache.git` URL deep in a
      // long push rejection) is not a dirty tree — the loose branches
      // match the bounded slice, while the anchored remote branches
      // still read the full detail.
      const deep = `${'x'.repeat(600)} dirty`;
      const out = await classify(deep);
      expect(out.body['error']).not.toBe('dirty_working_tree');
      // The positive arm still fires when the keyword is inside the cap.
      const early = await classify('error: the working tree is dirty');
      expect(early.status).toBe(409);
      expect(early.body['error']).toBe('dirty_working_tree');
      // The not-a-repo family shares the bound: past the cap its
      // keywords must leave a long unclassified dump unclassified.
      const deepRepo = await classify(
        `${'x'.repeat(600)} not a git repository`,
      );
      expect(deepRepo.body['error']).not.toBe('not_a_git_repository');
      const deepRef = await classify(`${'x'.repeat(600)} invalid reference`);
      expect(deepRef.body['error']).not.toBe('not_a_git_repository');
      // The directory-collision alternation shares the bound too: a
      // plain pull's fetch summary can push the refusal past the cap,
      // and then it stays unclassified (the inside-the-cap control is
      // the classification-table row for this message).
      const deepDir = await classify(
        `${'x'.repeat(600)}\nerror: Updating the following directories would lose untracked files in them:\n\td\n\nAborting`,
      );
      expect(deepDir.body['error']).not.toBe('dirty_working_tree');
    });

    it('anchors the remote-already-exists arm to line 1', async () => {
      // The anchored arm binds line 1 only, so a remote-already-exists
      // text on a later line falls to the loose keyword arm instead.
      const out = await classify(
        'fatal: pushing failed\nfatal: remote dup already exists.',
      );
      expect(out.status).toBe(409);
      expect(out.body['error']).toBe('branch_already_exists');
    });

    it('keeps redaction linear over a long whitespace-free run', async () => {
      // A bare remote's pre-receive hook prints one long line (sideband
      // data bypasses git's vreportf cap): an arm scanning an unbounded
      // \S* prefix per payload position costs O(L^2) of synchronous CPU
      // on the daemon's single event loop — before the 512-char slice
      // ever applies. The bound is deliberately loose: the quadratic arm
      // it discriminates against costs ~17 s on this payload.
      const start = Date.now();
      const out = await classify(`remote: ${'a'.repeat(200_000)}`);
      expect(Date.now() - start).toBeLessThan(10_000);
      expect(out.status).not.toBe(0);
      // The labeled arm still redacts the build-time system path,
      // prefix included, when the same kind of payload carries it.
      const labeled = await classify(
        `/opt/homebrew/etc/gitconfig ${'a'.repeat(100_000)}`,
      );
      const text = String(labeled.body['error'] ?? labeled.body['message']);
      expect(text).toContain('<home>');
      expect(text).not.toContain('/opt/homebrew');
    });

    it('sweeps absolute paths in config-error shapes no arm enumerates', async () => {
      // The ` in file ` arm owns the whole config-error family to end of
      // line — a SPACE-BEARING include target keeps no tail (the sweep's
      // whitespace-token boundary cannot own that class).
      const out = await classify(
        "fatal: bad numeric config value '999999999999999999999' for 'core.abbrev' in file /tmp/probe/inc sha/red/bad5.gitconfig: out of range",
      );
      const text = String(out.body['error'] ?? out.body['message']);
      expect(text).not.toContain('/tmp/probe');
      expect(text).not.toContain('bad5.gitconfig');
      expect(text).not.toContain('sha/red');
      // The fail-closed sweep owns what no shape arm names: any
      // surviving absolute-path token goes, whatever sentence wraps it.
      const other = await classify(
        'fatal: cannot parse /tmp/probe/inc/shared/bad5.gitconfig header',
      );
      const otherText = String(other.body['error'] ?? other.body['message']);
      expect(otherText).not.toContain('/tmp/probe');
      expect(otherText).toContain('<path>');
      // An apostrophe-bearing include target stops the quoted arm's
      // [^']* payload early: the prefix still redacts, and the tail
      // carries no absolute-path token for the sweep to miss.
      const apos = await classify(
        "fatal: unable to access '/tmp/probe/Team's cfg.gitconfig': No such file or directory",
      );
      const aposText = String(apos.body['error'] ?? apos.body['message']);
      expect(aposText).not.toContain('/tmp/probe');
      expect(aposText).not.toContain('s cfg.gitconfig');
      // Git's quoted-path convention carries a SPACE-BEARING payload
      // inside quotes (git's die(_("'%s' …)) family, e.g. `fatal:
      // '<path>' does not appear to be a git repository`): the sweep's
      // whitespace-token boundary would keep everything past the first
      // space, so the quoted-path arm owns the whole quoted payload.
      const quoted = await classify(
        "fatal: '/tmp/probe/My Repos/app.git' does not appear to be a git repository",
      );
      const quotedText = String(quoted.body['error'] ?? quoted.body['message']);
      expect(quotedText).not.toContain('My Repos');
      expect(quotedText).not.toContain('app.git');
      expect(quotedText).toContain('<path>');
      // An apostrophe INSIDE the quoted path stops the quoted-path
      // arm's raw payload early (git prints the path unescaped); the
      // fragment arm drops everything up to the closing quote.
      const aposPath = await classify(
        "fatal: '/Users/o'brien/git/qwen-code' does not appear to be a git repository",
      );
      const aposPathText = String(
        aposPath.body['error'] ?? aposPath.body['message'],
      );
      expect(aposPathText).not.toContain('brien');
      expect(aposPathText).toContain('<path>');
      // The transport negative control: a URL's slashes follow the
      // scheme's colon, so the sweep leaves it verbatim.
      const url = await classify(
        "fatal: unable to access 'https://example.invalid/org/repo.git/': Could not resolve host",
      );
      const urlText = String(url.body['error'] ?? url.body['message']);
      expect(urlText).toContain('https://example.invalid/org/repo.git/');
    });

    it('classifies the stdout half of the detail too', async () => {
      // Empty stdout/stderr parts are dropped before the join, so a shape
      // arriving on stdout alone sits at line 1 — the anchored branches
      // match line 1 only.
      const out = { status: 0, body: {} as Record<string, unknown> };
      const res = {
        status(code: number) {
          out.status = code;
          return res;
        },
        json(body: Record<string, unknown>) {
          out.body = body;
          return res;
        },
      };
      await sendGitError(
        res as never,
        { stdout: "error: No such remote: 'gone'", stderr: '' },
        'test-route',
        sendBridgeError,
        '/work/main',
      );
      expect(out.status).toBe(404);
      expect(out.body['error']).toBe('no_such_remote');
    });

    it('redacts the main gitdir a linked worktree cannot reach via its toplevel', async () => {
      // A linked worktree's .git is a FILE pointing into the main
      // repository's .git dir; git echoes THAT absolute path for
      // config-lock failures, and neither the cwd substitution nor
      // findGitRoot covers it — the path must still not leave the
      // process boundary.
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-redact-'));
      try {
        async function classifyAt(
          cwd: string,
          stderr: string,
        ): Promise<{ status: number; body: Record<string, unknown> }> {
          const out = { status: 0, body: {} as Record<string, unknown> };
          const res = {
            status(code: number) {
              out.status = code;
              return res;
            },
            json(body: Record<string, unknown>) {
              out.body = body;
              return res;
            },
          };
          await sendGitError(
            res as never,
            { stdout: '', stderr },
            'test-route',
            (_response, error) => {
              out.status = 500;
              const message =
                error instanceof Error ? error.message : String(error);
              out.body = {
                error: message,
                message,
              };
            },
            cwd,
          );
          return out;
        }
        const mainGit = path.join(root, 'main', '.git');
        const wtGit = path.join(mainGit, 'worktrees', 'wt');
        fs.mkdirSync(wtGit, { recursive: true });
        const wt = path.join(root, 'wt');
        fs.mkdirSync(wt, { recursive: true });
        fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${wtGit}\n`);
        const out = await classifyAt(
          wt,
          `error: could not lock config file ${mainGit}/config\nerror: Could not remove config section 'remote.origin'`,
        );
        expect(out.status).toBe(409);
        expect(out.body['error']).toBe('git_config_write_failed');
        const message = String(out.body['message']);
        expect(message).toContain('<workspace>/config');
        expect(message).not.toContain(mainGit);
        expect(message).not.toContain(root);

        const managed = path.join(
          root,
          'main',
          '.qwen',
          'worktrees',
          'dirty-fix',
        );
        const managedGit = path.join(mainGit, 'worktrees', 'dirty-fix');
        fs.mkdirSync(managedGit, { recursive: true });
        fs.mkdirSync(managed, { recursive: true });
        fs.writeFileSync(path.join(managed, '.git'), `gitdir: ${managedGit}\n`);
        const wedged = await classifyAt(
          managed,
          `fatal: Unable to create '${managedGit}/index.lock': File exists.`,
        );
        expect(wedged.body['message']).toBe(
          "fatal: Unable to create '<workspace>/index.lock': File exists.",
        );
        expect(wedged.body['error']).not.toBe('dirty_working_tree');

        // A cwd BELOW the worktree root must not disable the redaction:
        // the .git file lives at the git root, which is probed instead.
        const sub = path.join(wt, 'sub');
        fs.mkdirSync(sub, { recursive: true });
        const outSub = await classifyAt(
          sub,
          `error: could not lock config file ${mainGit}/config\nerror: Could not remove config section 'remote.origin'`,
        );
        expect(String(outSub.body['message'])).not.toContain(mainGit);
        expect(String(outSub.body['message'])).toContain('<workspace>/config');

        // A submodule's gitdir (under the superproject, conventionally a
        // RELATIVE gitdir: value) is outside the workspace tree too.
        const superGit = path.join(root, 'super', '.git', 'modules', 'sub');
        fs.mkdirSync(superGit, { recursive: true });
        const subWt = path.join(root, 'super', 'sub');
        fs.mkdirSync(subWt, { recursive: true });
        fs.writeFileSync(
          path.join(subWt, '.git'),
          `gitdir: ${path.relative(subWt, superGit)}\n`,
        );
        const outModule = await classifyAt(
          subWt,
          `error: could not lock config file ${superGit}/config\nerror: Could not remove config section 'remote.origin'`,
        );
        expect(String(outModule.body['message'])).not.toContain(superGit);
        expect(String(outModule.body['message'])).toContain(
          '<workspace>/config',
        );

        // A gitdir whose parent is NOT named worktrees (a relocated
        // admin dir) is resolved through the commondir FILE git writes
        // inside it, not the layout heuristic.
        const movedGit = path.join(root, 'moved-admin');
        fs.mkdirSync(movedGit, { recursive: true });
        fs.writeFileSync(
          path.join(movedGit, 'commondir'),
          `${path.relative(movedGit, mainGit)}\n`,
        );
        const movedWt = path.join(root, 'moved-wt');
        fs.mkdirSync(movedWt, { recursive: true });
        fs.writeFileSync(path.join(movedWt, '.git'), `gitdir: ${movedGit}\n`);
        const outMoved = await classifyAt(
          movedWt,
          `error: could not lock config file ${mainGit}/config\nerror: Could not remove config section 'remote.origin'`,
        );
        expect(String(outMoved.body['message'])).not.toContain(mainGit);
        expect(String(outMoved.body['message'])).toContain(
          '<workspace>/config',
        );

        // A FIFO commondir must not wedge the daemon's synchronous head
        // read on this shared error path: openSync on a FIFO blocks until
        // a writer appears. The guard answers null as for any unreadable
        // target; the gitdir arm still redacts the admin dir itself (the
        // main dir is simply unknowable in this shape — git's own error
        // would name the commondir path, not the main gitdir).
        if (process.platform !== 'win32') {
          const fifoGit = path.join(root, 'fifo-admin');
          fs.mkdirSync(fifoGit, { recursive: true });
          execFileSync('mkfifo', [path.join(fifoGit, 'commondir')]);
          const fifoWt = path.join(root, 'fifo-wt');
          fs.mkdirSync(fifoWt, { recursive: true });
          fs.writeFileSync(path.join(fifoWt, '.git'), `gitdir: ${fifoGit}\n`);
          const outFifo = await classifyAt(
            fifoWt,
            `error: could not lock config file ${fifoGit}/config\nerror: Could not remove config section 'remote.origin'`,
          );
          expect(String(outFifo.body['message'])).not.toContain(fifoGit);
          expect(String(outFifo.body['message'])).toContain(
            '<workspace>/config',
          );
        }

        // Deliberate over-redaction: the parser accepts forms beyond
        // git's same-line grammar, because over-redaction cannot leak.
        const nlWt = path.join(root, 'nl-wt');
        fs.mkdirSync(nlWt, { recursive: true });
        fs.writeFileSync(path.join(nlWt, '.git'), `gitdir:\n ${wtGit}\n`);
        const outNl = await classifyAt(
          nlWt,
          `error: could not lock config file ${mainGit}/config\nerror: Could not remove config section 'remote.origin'`,
        );
        expect(String(outNl.body['message'])).not.toContain(mainGit);
        expect(String(outNl.body['message'])).toContain('<workspace>/config');

        // The .git file is workspace-controlled content on the daemon's
        // shared error path: the read is head-bounded, and a valid
        // target inside the head must still parse past an oversize tail.
        const bigWt = path.join(root, 'big-wt');
        fs.mkdirSync(bigWt, { recursive: true });
        fs.writeFileSync(
          path.join(bigWt, '.git'),
          `gitdir: ${wtGit}\n${'x'.repeat(128 * 1024)}`,
        );
        const outBig = await classifyAt(
          bigWt,
          `error: could not lock config file ${mainGit}/config\nerror: Could not remove config section 'remote.origin'`,
        );
        expect(String(outBig.body['message'])).not.toContain(mainGit);
        expect(String(outBig.body['message'])).toContain('<workspace>/config');

        // git echoes the REALPATHED spelling of the gitdir (macOS
        // /tmp -> /private/tmp, or any symlink component): a gitfile
        // pointing through a symlink must redact the canonical form.
        const alias = path.join(root, 'alias-git');
        fs.symlinkSync(mainGit, alias, 'dir');
        const aliasWt = path.join(root, 'alias-wt');
        fs.mkdirSync(aliasWt, { recursive: true });
        fs.writeFileSync(path.join(aliasWt, '.git'), `gitdir: ${alias}\n`);
        const realMain = fs.realpathSync(mainGit);
        const outAlias = await classifyAt(
          aliasWt,
          `error: could not lock config file ${realMain}/config\nerror: Could not remove config section 'remote.origin'`,
        );
        expect(String(outAlias.body['message'])).not.toContain(realMain);
        expect(String(outAlias.body['message'])).toContain(
          '<workspace>/config',
        );

        // Inherited config files git echoes by absolute path when one is
        // malformed — the child env always reads the defaults (gitEnv
        // strips the redirectors), so they are redacted too.
        const home = process.env['HOME'];
        expect(home).toBeTruthy();
        const outCfg = await classifyAt(
          wt,
          `fatal: bad config line 1 in file ${path.join(home!, '.gitconfig')}`,
        );
        // The unclassified fall-through carries the text in `error`.
        const cfgText = String(outCfg.body['error'] ?? outCfg.body['message']);
        expect(cfgText).not.toContain(home!);
        expect(cfgText).toContain('<home>');

        // A NUL byte in the gitdir target: git reads it with C-string
        // semantics (truncated at the NUL), while Node's fs layer
        // rejects NUL — the redaction key must be the truncated form
        // git will actually echo.
        fs.writeFileSync(
          path.join(wt, '.git'),
          Buffer.concat([
            Buffer.from('gitdir: '),
            Buffer.from(wtGit),
            Buffer.from([0]),
            Buffer.from('junk\n'),
          ]),
        );
        const outNul = await classifyAt(
          wt,
          `error: could not lock config file ${wtGit}/config\nerror: Could not remove config section 'remote.origin'`,
        );
        expect(String(outNul.body['message'])).not.toContain(wtGit);
        expect(String(outNul.body['message'])).toContain('<workspace>/config');

        // The NUL-truncated target with the head cut mid-padding: the
        // truncated-head arm must key on the NUL-normalized form too —
        // git's C-string echo never contains the NUL a raw-capture key
        // would require, so the prefix token would never match.
        const padWt = path.join(root, 'pad-wt');
        fs.mkdirSync(padWt, { recursive: true });
        fs.writeFileSync(
          path.join(padWt, '.git'),
          Buffer.concat([
            Buffer.from('gitdir: '),
            Buffer.from(wtGit),
            Buffer.from([0]),
            Buffer.from('x'.repeat(16 * 1024)),
          ]),
        );
        const outPad = await classifyAt(
          padWt,
          `error: could not lock config file ${wtGit}/config\nerror: Could not remove config section 'remote.origin'`,
        );
        expect(String(outPad.body['message'])).not.toContain(wtGit);
        expect(String(outPad.body['message'])).toContain('<workspace>');

        // The prefix-token arm consumes the key's WHOLE whitespace-
        // delimited token: a glued non-whitespace tail (git echoes the
        // target verbatim; sideband glue can extend the run) must not
        // survive on the wire, and a key-less long run must not cost
        // the daemon's single event loop a quadratic scan.
        const glued = await classifyAt(
          padWt,
          `error: could not lock config file ${wtGit}${'a'.repeat(100_000)}`,
        );
        const gluedText = String(glued.body['message']);
        expect(gluedText).not.toContain(wtGit);
        expect(gluedText).not.toContain('aaaa');

        // The commondir pointer gets the same C-string NUL truncation:
        // a NUL-bearing pointer to a sibling outside the worktrees
        // heuristic must still redact the path git resolves.
        const gd = path.join(root, 'gd');
        fs.mkdirSync(gd, { recursive: true });
        fs.writeFileSync(
          path.join(gd, 'commondir'),
          Buffer.concat([
            Buffer.from('../main2'),
            Buffer.from([0]),
            Buffer.from('junk\n'),
          ]),
        );
        const nulCommonWt = path.join(root, 'nul-common-wt');
        fs.mkdirSync(nulCommonWt, { recursive: true });
        fs.writeFileSync(path.join(nulCommonWt, '.git'), `gitdir: ${gd}\n`);
        const outCommon = await classifyAt(
          nulCommonWt,
          `error: could not lock config file ${path.join(root, 'main2')}/config\nerror: Could not remove config section 'remote.origin'`,
        );
        expect(String(outCommon.body['message'])).not.toContain('main2');
        expect(String(outCommon.body['message'])).toContain(
          '<workspace>/config',
        );

        // git's xdg_config_home resolution: a set-but-EMPTY
        // $XDG_CONFIG_HOME falls back to ~/.config (it is not a relative
        // 'git/config'), and $XDG_CONFIG_HOME is honored with no $HOME
        // at all — the redaction must mirror both.
        const prevHome = process.env['HOME'];
        const prevXdg = process.env['XDG_CONFIG_HOME'];
        try {
          process.env['XDG_CONFIG_HOME'] = '';
          const xdgFallback = path.join(home!, '.config', 'git', 'config');
          const outEmpty = await classifyAt(
            wt,
            `fatal: bad config line 1 in file ${xdgFallback}`,
          );
          const emptyText = String(
            outEmpty.body['error'] ?? outEmpty.body['message'],
          );
          expect(emptyText).toContain('<home>');
          expect(emptyText).not.toContain(home!);

          process.env['XDG_CONFIG_HOME'] = path.join(root, 'xdg');
          delete process.env['HOME'];
          const xdgOnly = path.join(root, 'xdg', 'git', 'config');
          const outXdg = await classifyAt(
            wt,
            `fatal: bad config line 1 in file ${xdgOnly}`,
          );
          const xdgText = String(
            outXdg.body['error'] ?? outXdg.body['message'],
          );
          expect(xdgText).toContain('<home>');
          expect(xdgText).not.toContain(path.join(root, 'xdg'));

          // git concatenates HOME/XDG verbatim (`%s/.gitconfig` % $HOME):
          // a trailing-slash value echoes a double-slash spelling that a
          // path.join'd key never matches.
          const fakeHome = path.join(root, 'home');
          process.env['HOME'] = `${fakeHome}/`;
          delete process.env['XDG_CONFIG_HOME'];
          const outSlash = await classifyAt(
            wt,
            `fatal: bad config line 1 in file ${fakeHome}//.gitconfig`,
          );
          const slashText = String(
            outSlash.body['error'] ?? outSlash.body['message'],
          );
          expect(slashText).toContain('<home>');
          expect(slashText).not.toContain(fakeHome);

          // The XDG fallback keeps the verbatim junction too: git builds
          // it as `%s/.config/git/config` % $HOME, double slash and all.
          const outFallback = await classifyAt(
            wt,
            `fatal: bad config line 1 in file ${fakeHome}//.config/git/config`,
          );
          const fallbackText = String(
            outFallback.body['error'] ?? outFallback.body['message'],
          );
          expect(fallbackText).toContain('<home>');
          expect(fallbackText).not.toContain(fakeHome);

          const fakeXdg = path.join(root, 'xdg2');
          process.env['XDG_CONFIG_HOME'] = `${fakeXdg}/`;
          const outXdgSlash = await classifyAt(
            wt,
            `fatal: bad config line 1 in file ${fakeXdg}//git/config`,
          );
          const xdgSlashText = String(
            outXdgSlash.body['error'] ?? outXdgSlash.body['message'],
          );
          expect(xdgSlashText).toContain('<home>');
          expect(xdgSlashText).not.toContain(fakeXdg);
        } finally {
          if (prevHome === undefined) delete process.env['HOME'];
          else process.env['HOME'] = prevHome;
          if (prevXdg === undefined) delete process.env['XDG_CONFIG_HOME'];
          else process.env['XDG_CONFIG_HOME'] = prevXdg;
        }

        // include.path pulls config files from arbitrary locations, and
        // git echoes those targets in the same two shapes — redact the
        // payload wherever it points (the default locations keep their
        // <home> label: the shape arms run after them and skip '<').
        const shared = path.join(root, 'team', 'company.gitconfig');
        const outInclude = await classifyAt(
          wt,
          `fatal: bad config line 3 in file ${shared}`,
        );
        const includeText = String(
          outInclude.body['error'] ?? outInclude.body['message'],
        );
        expect(includeText).toContain('<config>');
        expect(includeText).not.toContain(root);
        const outAccess = await classifyAt(
          wt,
          `fatal: unable to access '${shared}': Permission denied`,
        );
        const accessText = String(
          outAccess.body['error'] ?? outAccess.body['message'],
        );
        expect(accessText).toContain('<config>');
        expect(accessText).not.toContain(root);

        // git echoes the config path UNQUOTED in the bad-config-line
        // shape — a space-bearing path must redact whole, not to the
        // first space.
        const spaced = path.join(root, 'team dir', 'company.gitconfig');
        const outSpaced = await classifyAt(
          wt,
          `fatal: bad config line 3 in file ${spaced}`,
        );
        const spacedText = String(
          outSpaced.body['error'] ?? outSpaced.body['message'],
        );
        // The whole path goes, tail included.
        expect(spacedText).toBe('fatal: bad config line 3 in file <config>');

        // The unable-to-access shape is also git's TRANSPORT error: a
        // remote URL is not a config target and must survive verbatim.
        const outUrl = await classifyAt(
          wt,
          "fatal: unable to access 'https://example.invalid/org/repo.git/': Could not resolve host",
        );
        const urlText = String(outUrl.body['error'] ?? outUrl.body['message']);
        expect(urlText).toContain('https://example.invalid/org/repo.git/');
        expect(urlText).not.toContain('<config>');

        // A Windows drive-letter path is an absolute config target too.
        const winShared = 'D:\\a\\_temp\\team\\company.gitconfig';
        const outWin = await classifyAt(
          wt,
          `fatal: unable to access '${winShared}': Permission denied`,
        );
        const winText = String(outWin.body['error'] ?? outWin.body['message']);
        expect(winText).toContain('<config>');
        expect(winText).not.toContain('_temp');

        // git-for-Windows predominantly echoes forward-slash paths.
        const winFwd = 'D:/a/_temp/team/company.gitconfig';
        const outFwd = await classifyAt(
          wt,
          `fatal: unable to access '${winFwd}': Permission denied`,
        );
        const fwdText = String(outFwd.body['error'] ?? outFwd.body['message']);
        expect(fwdText).toContain('<config>');
        expect(fwdText).not.toContain('_temp');

        // So is a UNC share path.
        const uncShared = String.raw`\\server\share\team.gitconfig`;
        const outUnc = await classifyAt(
          wt,
          `fatal: unable to access '${uncShared}': Permission denied`,
        );
        const uncText = String(outUnc.body['error'] ?? outUnc.body['message']);
        expect(uncText).toContain('<config>');
        expect(uncText).not.toContain('server');

        // The system gitconfig path is build-time (ETC_GITCONFIG) —
        // Homebrew git reads /opt/homebrew/etc/gitconfig — so any path
        // ENDING in /etc/gitconfig redacts, prefix included.
        const outEtc = await classifyAt(
          wt,
          'fatal: bad config line 1 in file /etc/gitconfig',
        );
        const etcText = String(outEtc.body['error'] ?? outEtc.body['message']);
        expect(etcText).toContain('<home>');
        expect(etcText).not.toContain('/etc/gitconfig');
        const outBrew = await classifyAt(
          wt,
          'fatal: bad config line 1 in file /opt/homebrew/etc/gitconfig',
        );
        const brewText = String(
          outBrew.body['error'] ?? outBrew.body['message'],
        );
        expect(brewText).toContain('<home>');
        expect(brewText).not.toContain('/opt/homebrew');
        expect(brewText).not.toContain('etc/gitconfig');

        // A gitdir line longer than the read head: git echoes the WHOLE
        // target, so the truncated capture redacts as a prefix token —
        // the tail past the head must not reach the client either.
        const longTarget = `/${'p'.repeat(9 * 1024)}`;
        const longWt = path.join(root, 'long-wt');
        fs.mkdirSync(longWt, { recursive: true });
        fs.writeFileSync(path.join(longWt, '.git'), `gitdir: ${longTarget}\n`);
        const outLong = await classifyAt(
          longWt,
          `fatal: not a git repository: ${longTarget}`,
        );
        const longMessage = String(outLong.body['message']);
        expect(longMessage).toContain('<workspace>');
        expect(longMessage).not.toContain('p'.repeat(100));

        // On Windows git can echo the same target with forward slashes.
        if (process.platform === 'win32') {
          const nativeTarget = `C:\\${'p'.repeat(9 * 1024)}`;
          fs.writeFileSync(
            path.join(longWt, '.git'),
            `gitdir: ${nativeTarget}\n`,
          );
          const outNative = await classifyAt(
            longWt,
            `fatal: not a git repository: ${nativeTarget.replaceAll('\\', '/')}`,
          );
          const nativeMessage = String(outNative.body['message']);
          expect(nativeMessage).toContain('<workspace>');
          expect(nativeMessage).not.toContain('p'.repeat(100));
        }
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  });

  it('updates a dirty tree and restores the local changes with stash', async () => {
    const dir = makeRepo();
    const clone = makeUpstream(dir);
    commitAndPush(clone, 'remote-only.txt', 'remote\n');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'local\n');

    const response = await request(appWithWorkspace(dir))
      .post('/workspace/git/pull')
      .send({ stash: true });

    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
    expect(response.body.stashRestoreConflict).toBeUndefined();
    expect(fs.readFileSync(path.join(dir, 'remote-only.txt'), 'utf8')).toBe(
      'remote\n',
    );
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe('local\n');
    expect(git(dir, 'stash', 'list').trim()).toBe('');
  });

  it('reports stashRestoreConflict when the stash restore conflicts', async () => {
    const dir = makeRepo();
    const clone = makeUpstream(dir);
    commitAndPush(clone, 'a.txt', 'remote\n');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'local\n');

    const response = await request(appWithWorkspace(dir))
      .post('/workspace/git/pull')
      .send({ stash: true });

    expect(response.status).toBe(200);
    expect(response.body.stashRestoreConflict).toBe(true);
    expect(response.body.stashSha).toBe(
      git(dir, 'rev-parse', 'refs/stash').trim(),
    );
    expect(git(dir, 'stash', 'list')).toContain('auto-stash before pull');
  });

  it('maps a recovered stash pull failure to 409 pull_failed with the path redacted', async () => {
    const dir = makeRepo();
    const clone = makeUpstream(dir);
    commitAndPush(clone, 'a.txt', 'remote\n');
    // A conflicting local commit so the merge stops, plus untracked work
    // the auto-stash has to bring back.
    fs.writeFileSync(path.join(dir, 'a.txt'), 'local commit\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'local');
    fs.writeFileSync(path.join(dir, 'b.txt'), 'untracked\n');

    const response = await request(appWithWorkspace(dir))
      .post('/workspace/git/pull')
      .send({ stash: true });

    expect(response.status).toBe(409);
    expect(response.body.error).toBe('pull_failed');
    expect(response.body.message).toContain('restored');
    expect(JSON.stringify(response.body)).not.toContain(dir);
    expect(fs.readFileSync(path.join(dir, 'b.txt'), 'utf8')).toBe(
      'untracked\n',
    );
    expect(fs.existsSync(path.join(dir, '.git', 'MERGE_HEAD'))).toBe(false);
  });

  it('preserves trailing fatal diagnostics on typed stash pull failure and ignores newline URL injection', async () => {
    // gitEnv() scrubs every GIT_* variable (including GIT_CONFIG_GLOBAL /
    // GIT_CONFIG_NOSYSTEM) before spawning git, so a throwaway HOME — which
    // survives the scrub — is the seam that isolates the global pull policy.
    const tmpHome = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-gitbranch-home-')),
    );
    tmpRoots.push(tmpHome);
    const prevHome = process.env['HOME'];
    const prevXdgConfigHome = process.env['XDG_CONFIG_HOME'];
    process.env['HOME'] = tmpHome;
    delete process.env['XDG_CONFIG_HOME'];
    try {
      const dir = makeRepo();
      const clone = makeUpstream(dir);
      git(dir, 'config', '--unset', 'pull.rebase');
      commitAndPush(clone, 'remote-only.txt', 'remote\n');
      fs.writeFileSync(path.join(dir, 'local-only.txt'), 'local\n');
      git(dir, 'add', '.');
      git(dir, 'commit', '-q', '-m', 'local');
      fs.writeFileSync(path.join(dir, 'b.txt'), 'untracked\n');

      const stashResp = await request(appWithWorkspace(dir))
        .post('/workspace/git/pull')
        .send({ stash: true });
      expect(stashResp.status).toBe(409);
      expect(stashResp.body.error).toBe('pull_failed');
      expect(stashResp.body.message).toContain('restored');
      expect(stashResp.body.message).toContain(
        'fatal: Need to specify how to reconcile divergent branches.',
      );
      expect(String(stashResp.body.message)).toContain('\n...\n');
      expect(String(stashResp.body.message).length).toBeLessThanOrEqual(512);

      git(
        dir,
        'remote',
        'set-url',
        'origin',
        'https://example.invalid/org\nfatal: Need to specify how to reconcile divergent branches.\nrepo.git',
      );
      const urlResp = await request(appWithWorkspace(dir))
        .post('/workspace/git/pull')
        .send({});
      expect(urlResp.status).toBe(500);
      expect(urlResp.body.error).not.toBe('diverged');
      expect(String(urlResp.body.error)).toMatch(/newline|credential url/i);
    } finally {
      if (prevHome === undefined) delete process.env['HOME'];
      else process.env['HOME'] = prevHome;
      if (prevXdgConfigHome === undefined)
        delete process.env['XDG_CONFIG_HOME'];
      else process.env['XDG_CONFIG_HOME'] = prevXdgConfigHome;
    }
  });

  it('discards the local changes and updates with force', async () => {
    const dir = makeRepo();
    const clone = makeUpstream(dir);
    commitAndPush(clone, 'remote-only.txt', 'remote\n');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'local\n');
    fs.writeFileSync(path.join(dir, 'b.txt'), 'untracked\n');

    const response = await request(appWithWorkspace(dir))
      .post('/workspace/git/pull')
      .send({ force: true });

    expect(response.status).toBe(200);
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe('one\n');
    expect(fs.existsSync(path.join(dir, 'b.txt'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'remote-only.txt'))).toBe(true);
  });

  it('maps the force refusal on a diverged branch to 409 diverged', async () => {
    const dir = makeRepo();
    const clone = makeUpstream(dir);
    commitAndPush(clone, 'remote-only.txt', 'remote\n');
    fs.writeFileSync(path.join(dir, 'local-only.txt'), 'local\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'local');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'local\n');

    const response = await request(appWithWorkspace(dir))
      .post('/workspace/git/pull')
      .send({ force: true });

    expect(response.status).toBe(409);
    expect(response.body.error).toBe('diverged');
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe('local\n');
  });

  it('maps the subdirectory force refusal to 409 force_unsupported without discarding', async () => {
    const dir = makeRepo();
    const clone = makeUpstream(dir);
    commitAndPush(clone, 'remote-only.txt', 'remote\n');
    const sub = path.join(dir, 'packages', 'app');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, 'index.txt'), 'app\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'app');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'outside edit\n');
    fs.writeFileSync(path.join(sub, 'index.txt'), 'inside edit\n');

    const response = await request(appWithWorkspace(sub))
      .post('/workspace/git/pull')
      .send({ force: true });

    expect(response.status).toBe(409);
    expect(response.body.error).toBe('force_unsupported');
    expect(JSON.stringify(response.body)).not.toContain(dir);
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe(
      'outside edit\n',
    );
    expect(fs.readFileSync(path.join(sub, 'index.txt'), 'utf8')).toBe(
      'inside edit\n',
    );
  });

  it.skipIf(process.platform === 'win32')(
    'redacts the repository path from a successful pull whose restore failed',
    async () => {
      const dir = makeRepo();
      const clone = makeUpstream(dir);
      commitAndPush(clone, 'remote-only.txt', 'remote\n');
      fs.writeFileSync(path.join(dir, 'a.txt'), 'local\n');
      // Wedge refs/stash after the merge so dropping the restored entry
      // fails with git's "Unable to create '<abs path>.lock'" notice.
      git(dir, 'config', 'core.hooksPath', path.join(dir, '.git', 'hooks'));
      const hook = path.join(dir, '.git', 'hooks', 'post-merge');
      fs.writeFileSync(hook, '#!/bin/sh\n: > .git/refs/stash.lock\n');
      fs.chmodSync(hook, 0o755);

      const response = await request(appWithWorkspace(dir))
        .post('/workspace/git/pull')
        .send({ stash: true });

      expect(response.status).toBe(200);
      expect(response.body.output).toContain('could not be dropped');
      // The kept entry is named by SHA, not only by its volatile slot.
      expect(response.body.output).toContain(
        git(dir, 'rev-parse', 'refs/stash').trim(),
      );
      expect(response.body.output).toContain('<workspace>');
      expect(JSON.stringify(response.body)).not.toContain(dir);
    },
  );

  it('maps an in-progress merge to 409 operation_in_progress', async () => {
    const dir = makeRepo();
    const clone = makeUpstream(dir);
    commitAndPush(clone, 'a.txt', 'remote\n');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'local commit\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'local');
    git(dir, 'fetch', '-q');
    expect(() => git(dir, 'merge', '--no-edit', '@{upstream}')).toThrow();
    fs.writeFileSync(path.join(dir, 'a.txt'), 'resolved\n');
    git(dir, 'add', 'a.txt');

    const response = await request(appWithWorkspace(dir))
      .post('/workspace/git/pull')
      .send({ stash: true });

    expect(response.status).toBe(409);
    expect(response.body.error).toBe('operation_in_progress');
    expect(response.body.message).toContain('merge');
    expect(fs.existsSync(path.join(dir, '.git', 'MERGE_HEAD'))).toBe(true);
  });

  it('does not misclassify a non-dirty error when the workspace path contains "dirty"', async () => {
    const parent = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-dirty-utils-')),
    );
    tmpRoots.push(parent);
    const dir = path.join(parent, 'dirty-project');
    fs.mkdirSync(dir);
    git(dir, 'init', '-q');
    git(dir, 'config', 'user.email', 'test@example.com');
    git(dir, 'config', 'user.name', 'Test');
    git(dir, 'config', 'commit.gpgsign', 'false');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'init');
    // Wedge the index lock so write-tree fails (a 500, not a dirty-tree 409).
    fs.writeFileSync(path.join(dir, '.git', 'index.lock'), '');

    const response = await request(appWithWorkspace(dir))
      .post('/workspace/git/commit')
      .send({ message: 'feat: x', all: true });

    expect(response.status).toBe(500);
    expect(response.body.error).not.toBe('dirty_working_tree');
  });
});

describe('checkout resolutions against a real repo', () => {
  /** The main branch with a dirty a.txt; feature carries a conflicting one. */
  function dirtyCheckoutRepo(): string {
    const dir = makeRepo();
    const mainBranch = git(dir, 'branch', '--show-current').trim();
    git(dir, 'checkout', '-q', '-b', 'feature');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'feature\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'feature');
    git(dir, 'checkout', '-q', mainBranch);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'local edit\n');
    return dir;
  }

  it('classifies a plain dirty checkout as 409 dirty_working_tree', async () => {
    const dir = dirtyCheckoutRepo();

    const response = await request(appWithWorkspace(dir))
      .post('/workspace/git/checkout')
      .send({ ref: 'feature' });

    expect(response.status).toBe(409);
    expect(response.body.error).toBe('dirty_working_tree');
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe(
      'local edit\n',
    );
  });

  it('stash checkout switches and reports the kept entry', async () => {
    const dir = dirtyCheckoutRepo();
    fs.writeFileSync(path.join(dir, 'b.txt'), 'untracked\n');

    const response = await request(appWithWorkspace(dir))
      .post('/workspace/git/checkout')
      .send({ ref: 'feature', stash: true });

    expect(response.status).toBe(200);
    expect(response.body.branch).toBe('feature');
    expect(response.body.detached).toBe(false);
    expect(response.body.stashSha).toMatch(/^[0-9a-f]{40}$/);
    expect(git(dir, 'stash', 'list')).toContain('auto-stash before checkout');
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe('feature\n');
    expect(fs.existsSync(path.join(dir, 'b.txt'))).toBe(false);
  });

  it('force checkout discards the local changes and switches', async () => {
    const dir = dirtyCheckoutRepo();
    fs.writeFileSync(path.join(dir, 'b.txt'), 'untracked\n');

    const response = await request(appWithWorkspace(dir))
      .post('/workspace/git/checkout')
      .send({ ref: 'feature', force: true });

    expect(response.status).toBe(200);
    expect(response.body.branch).toBe('feature');
    expect(response.body.stashSha).toBeUndefined();
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe('feature\n');
    expect(fs.existsSync(path.join(dir, 'b.txt'))).toBe(false);
  });

  it('maps a failed stash checkout to 409 checkout_failed with the changes restored', async () => {
    const dir = dirtyCheckoutRepo();

    const response = await request(appWithWorkspace(dir))
      .post('/workspace/git/checkout')
      .send({ ref: 'missing-branch', stash: true });

    expect(response.status).toBe(409);
    expect(response.body.error).toBe('checkout_failed');
    expect(response.body.message).toContain('restored');
    expect(JSON.stringify(response.body)).not.toContain(dir);
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe(
      'local edit\n',
    );
    expect(git(dir, 'stash', 'list').trim()).toBe('');
  });

  it('force checkout refuses an unresolvable ref without discarding', async () => {
    const dir = dirtyCheckoutRepo();

    const response = await request(appWithWorkspace(dir))
      .post('/workspace/git/checkout')
      .send({ ref: 'missing-branch', force: true });

    expect(response.status).toBe(409);
    expect(response.body.error).toBe('checkout_failed');
    expect(response.body.message).toContain('cannot discard and switch');
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe(
      'local edit\n',
    );
  });

  it('forwards the kept stash entry when a post-checkout hook refuses after the switch', async () => {
    const dir = dirtyCheckoutRepo();
    fs.writeFileSync(path.join(dir, 'b.txt'), 'untracked\n');
    git(dir, 'config', 'core.hooksPath', path.join(dir, '.git', 'hooks'));
    // The hook fails the checkout after HEAD moved: the switch completed,
    // so the entry must be kept (not applied onto the new branch) and its
    // SHA forwarded to the client.
    const hook = path.join(dir, '.git', 'hooks', 'post-checkout');
    fs.writeFileSync(hook, '#!/bin/sh\nexit 1\n');
    fs.chmodSync(hook, 0o755);

    const response = await request(appWithWorkspace(dir))
      .post('/workspace/git/checkout')
      .send({ ref: 'feature', stash: true });

    expect(response.status).toBe(409);
    expect(response.body.error).toBe('checkout_failed');
    expect(response.body.message).toContain(
      'switched, but the checkout reported a failure',
    );
    expect(response.body.stashSha).toMatch(/^[0-9a-f]{40}$/);
    expect(git(dir, 'stash', 'list')).toContain('auto-stash before checkout');
    expect(git(dir, 'branch', '--show-current').trim()).toBe('feature');
    // The entry was not applied onto the new branch.
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe('feature\n');
    expect(fs.existsSync(path.join(dir, 'b.txt'))).toBe(false);
  });

  it('keeps the entry naming ahead of the message bound on a long hook detail', async () => {
    const dir = dirtyCheckoutRepo();
    git(dir, 'config', 'core.hooksPath', path.join(dir, '.git', 'hooks'));
    // A hook detail far past the client-visible bound: the entry naming
    // must sit ahead of it so the bound cannot truncate the only record
    // of where the changes went.
    const hook = path.join(dir, '.git', 'hooks', 'post-checkout');
    fs.writeFileSync(
      hook,
      `#!/bin/sh\necho "${'x'.repeat(600)}" >&2\nexit 1\n`,
    );
    fs.chmodSync(hook, 0o755);

    const response = await request(appWithWorkspace(dir))
      .post('/workspace/git/checkout')
      .send({ ref: 'feature', stash: true });

    expect(response.status).toBe(409);
    expect(response.body.stashSha).toMatch(/^[0-9a-f]{40}$/);
    expect(response.body.message).toContain('kept in stash entry');
    expect(response.body.message).toContain(response.body.stashSha);
    expect(response.body.message.length).toBeLessThanOrEqual(512);
  });

  it('maps the subdirectory force refusal to 409 force_unsupported without discarding', async () => {
    const dir = dirtyCheckoutRepo();
    const sub = path.join(dir, 'packages', 'app');
    fs.mkdirSync(sub, { recursive: true });

    const response = await request(appWithWorkspace(sub))
      .post('/workspace/git/checkout')
      .send({ ref: 'feature', force: true });

    expect(response.status).toBe(409);
    expect(response.body.error).toBe('force_unsupported');
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe(
      'local edit\n',
    );
  });

  it('redacts the worktree path from a typed force refusal', async () => {
    const dir = dirtyCheckoutRepo();
    // A branch held by a linked worktree: git's refusal names the worktree
    // by absolute path, so the typed 409 branch must redact it.
    const worktree = path.join(dir, '.qwen', 'worktrees', 'linked');
    fs.mkdirSync(path.dirname(worktree), { recursive: true });
    git(dir, 'worktree', 'add', '-q', worktree, 'feature');

    const response = await request(appWithWorkspace(dir))
      .post('/workspace/git/checkout')
      .send({ ref: 'feature', force: true });

    expect(response.status).toBe(409);
    expect(response.body.error).toBe('checkout_failed');
    expect(JSON.stringify(response.body)).toContain('<workspace>');
    expect(JSON.stringify(response.body)).not.toContain(dir);
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe(
      'local edit\n',
    );
  });

  it('maps an in-progress merge to 409 operation_in_progress', async () => {
    const dir = makeRepo();
    const mainBranch = git(dir, 'branch', '--show-current').trim();
    git(dir, 'checkout', '-q', '-b', 'feature');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'feature\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'feature');
    git(dir, 'checkout', '-q', mainBranch);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'main\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'main');
    expect(() => git(dir, 'merge', 'feature')).toThrow();

    const response = await request(appWithWorkspace(dir))
      .post('/workspace/git/checkout')
      .send({ ref: 'feature', stash: true });

    expect(response.status).toBe(409);
    expect(response.body.error).toBe('operation_in_progress');
    expect(response.body.message).toContain('merge');
    expect(fs.existsSync(path.join(dir, '.git', 'MERGE_HEAD'))).toBe(true);
  });
});

describe('workspace qualified Git branch routes (generation guard)', () => {
  function qualifiedRuntime(
    workspaceId: string,
    workspaceCwd: string,
    trusted: boolean,
  ): WorkspaceRuntime {
    return {
      workspaceId,
      workspaceCwd,
      primary: workspaceId === 'primary',
      trusted,
      env: { mode: 'parent-process', overlayKeys: [] },
      bridge: { publishWorkspaceEvent: vi.fn() } as unknown as AcpSessionBridge,
    } as unknown as WorkspaceRuntime;
  }

  it('returns runtime-unavailable when the generation is already closed', async () => {
    const generationGuard = createWorkspaceGenerationGuard();
    generationGuard.close();
    const guarded = {
      ...qualifiedRuntime('primary', '/work/main', true),
      generationGuard,
    };
    const app = express();
    app.use(express.json());
    registerWorkspaceQualifiedGitBranchRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([guarded]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const response = await request(app).get('/workspaces/primary/git/branches');

    expect(response.status).toBe(503);
    expect(response.body.code).toBe('workspace_runtime_unavailable');
  });

  it('returns runtime-unavailable on POST checkout when the generation is closed', async () => {
    const generationGuard = createWorkspaceGenerationGuard();
    generationGuard.close();
    const guarded = {
      ...qualifiedRuntime('primary', '/work/main', true),
      generationGuard,
    };
    const app = express();
    app.use(express.json());
    registerWorkspaceQualifiedGitBranchRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([guarded]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const response = await request(app)
      .post('/workspaces/primary/git/checkout')
      .send({ ref: 'main' });

    expect(response.status).toBe(503);
    expect(response.body.code).toBe('workspace_runtime_unavailable');
  });
});

describe('workspace qualified Git branch routes (trust guard)', () => {
  function qualifiedRuntime(
    workspaceId: string,
    workspaceCwd: string,
    trusted: boolean,
  ): WorkspaceRuntime {
    return {
      workspaceId,
      workspaceCwd,
      primary: workspaceId === 'primary',
      trusted,
      env: { mode: 'parent-process', overlayKeys: [] },
      bridge: { publishWorkspaceEvent: vi.fn() } as unknown as AcpSessionBridge,
    } as unknown as WorkspaceRuntime;
  }

  it('rejects all six qualified endpoints when the workspace is untrusted', async () => {
    const app = express();
    app.use(express.json());
    registerWorkspaceQualifiedGitBranchRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([
        qualifiedRuntime('primary', '/work/main', false),
      ]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const get = await request(app).get('/workspaces/primary/git/branches');
    expect(get.status).toBe(403);
    expect(get.body.code).toBe('untrusted_workspace');

    for (const [method, path, body] of [
      ['post', '/workspaces/primary/git/checkout', { ref: 'main' }],
      ['post', '/workspaces/primary/git/branch', { name: 'feat' }],
      ['post', '/workspaces/primary/git/push', {}],
      ['post', '/workspaces/primary/git/pull', {}],
      ['post', '/workspaces/primary/git/commit', { message: 'x' }],
    ] as const) {
      const res = await request(app)[method](path).send(body);
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('untrusted_workspace');
    }
  });
});

describe('workspace qualified Git branch routes (input validation)', () => {
  function trustedRuntime(workspaceCwd: string): WorkspaceRuntime {
    return {
      workspaceId: 'primary',
      workspaceCwd,
      primary: true,
      trusted: true,
      env: { mode: 'parent-process', overlayKeys: [] },
      bridge: { publishWorkspaceEvent: vi.fn() } as unknown as AcpSessionBridge,
    } as unknown as WorkspaceRuntime;
  }

  it('rejects a dash-prefixed branch name on the qualified route', async () => {
    const app = express();
    app.use(express.json());
    registerWorkspaceQualifiedGitBranchRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([
        trustedRuntime('/work/main'),
      ]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const response = await request(app)
      .post('/workspaces/primary/git/branch')
      .send({ name: '-evil' });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_branch_name');
  });

  it('rejects a cwd that escapes the workspace on mutation endpoints', async () => {
    const dir = makeRepo();
    const app = express();
    app.use(express.json());
    registerWorkspaceQualifiedGitBranchRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([trustedRuntime(dir)]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    for (const [method, path, body] of [
      ['post', '/workspaces/primary/git/checkout', { ref: 'main' }],
      ['post', '/workspaces/primary/git/branch', { name: 'feat' }],
      ['post', '/workspaces/primary/git/push', {}],
      ['post', '/workspaces/primary/git/pull', {}],
      ['post', '/workspaces/primary/git/commit', { message: 'x' }],
    ] as const) {
      const res = await request(app)[method](`${path}?cwd=/etc`).send(body);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('invalid_cwd');
    }
  });

  it('lists branches from a real repo via the qualified route', async () => {
    const dir = makeRepo();
    git(dir, 'branch', 'feature-x');
    const app = express();
    app.use(express.json());
    registerWorkspaceQualifiedGitBranchRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([trustedRuntime(dir)]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const response = await request(app).get('/workspaces/primary/git/branches');

    expect(response.status).toBe(200);
    expect(response.body.available).toBe(true);
    const names = response.body.local.map((b: { name: string }) => b.name);
    expect(names).toContain(response.body.head);
    expect(names).toContain('feature-x');
  });

  it('git checkout route invalidates the registered worktree status cache', async () => {
    const dir = makeRepo();
    git(dir, 'branch', 'feature-cache');
    const cache = new WorktreeGitCache();
    registerWorktreeGitCache(cache);
    let loads = 0;
    const load = async (): Promise<{
      status: GitWorkingTreeStatus | null;
      computedAt: number;
    }> => ({
      status: {
        branch: `route-${++loads}`,
        hasHead: true,
        detached: false,
        staged: 0,
        unstaged: 0,
        untracked: 0,
        conflicted: 0,
        hasUpstream: false,
        ahead: 0,
        behind: 0,
        stashCount: 0,
        operation: undefined,
      },
      computedAt: Date.now(),
    });
    await cache.getStatus(dir, load);
    expect(loads).toBe(1);
    const invalidateSpy = vi.spyOn(cache, 'invalidate');

    const app = express();
    app.use(express.json());
    registerWorkspaceQualifiedGitBranchRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([trustedRuntime(dir)]),
      sendBridgeError,
      mutate: passthroughMutate,
    });
    const res = await request(app)
      .post('/workspaces/primary/git/checkout')
      .send({ ref: 'feature-cache' });
    expect(res.status).toBe(200);
    expect(invalidateSpy).toHaveBeenCalled();
    expect(invalidateSpy.mock.calls.some(([arg]) => arg === dir)).toBe(true);
    await cache.getStatus(dir, load);
    expect(loads).toBe(2);
  });
});
