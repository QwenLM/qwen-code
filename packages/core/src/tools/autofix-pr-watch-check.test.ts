/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The in-process watch gate: every fail-closed boundary of
 * `inspectConfirmedWatch`, and the hooks-config cache's invalidation rules.
 * Split out of `autofix-pr.test.ts` so neither file crosses the test-size gate.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  hooksMayRunPrCode,
  inspectConfirmedWatch,
  probeRoundBeginSkip,
  resetHooksConfigCacheForTests,
} from './autofix-pr-watch-check.js';
import {
  PREPARED_AT,
  cleanGitEnv,
  createWatchFixture,
  gitIn,
  watchConfigFor,
  writeWatchAnchorIn,
  writeWatchStateIn,
  type WatchFixture,
} from './autofix-pr.test-helpers.js';

let fx: WatchFixture;
const signal = () => new AbortController().signal;

const git = (cwd: string, ...args: string[]) => gitIn(cwd, ...args);
const makeConfig = (overrides: Partial<Record<string, unknown>> = {}) =>
  watchConfigFor(fx, overrides);
const writeWatchState = (
  overrides: Record<string, unknown> = {},
  root = fx.dir,
  pr = 12,
) => writeWatchStateIn(fx, overrides, root, pr);
const writeWatchAnchor = (
  overrides: Parameters<typeof writeWatchAnchorIn>[1] = {},
) => writeWatchAnchorIn(fx, overrides);

const preparedBase = () => ({
  pr: 12,
  repo: 'o/r',
  host: 'github.com',
  targetDir: fx.dir,
  preparedAt: PREPARED_AT,
  worktree: fx.worktree,
  inPlace: false,
  authorCanPush: true,
});

beforeEach(() => {
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  fx = createWatchFixture();
  vi.stubEnv('QWEN_AUTOFIX_ANCHOR_DIR', fx.anchorDir);
  writeWatchState();
  writeWatchAnchor();
  resetHooksConfigCacheForTests();
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetHooksConfigCacheForTests();
  fs.rmSync(fx.tmpRoot, { recursive: true, force: true });
});

describe('in-process watch security boundaries (inspectConfirmedWatch)', () => {
  it('accepts a valid linked worktree watch and in-place checkout watch', async () => {
    expect(
      await inspectConfirmedWatch(makeConfig(), preparedBase(), signal()),
    ).toEqual({ ok: true });

    writeWatchState({ inPlace: true, worktreePath: fx.dir });
    expect(
      await inspectConfirmedWatch(
        makeConfig(),
        { ...preparedBase(), worktree: fx.dir, inPlace: true },
        signal(),
      ),
    ).toEqual({ ok: true });
    expect(
      await inspectConfirmedWatch(
        makeConfig(),
        { ...preparedBase(), worktree: fx.dir, inPlace: true },
        signal(),
        { forUnattended: true },
      ),
    ).toMatchObject({ ok: false, reason: expect.stringMatching(/in-place/) });
  });

  it('fails closed on a symlinked state file', async () => {
    const statePath = path.join(
      fx.dir,
      '.qwen',
      'tmp',
      'autofix-pr-12-state.json',
    );
    const outside = path.join(fx.tmpRoot, 'forged-state.json');
    fs.copyFileSync(statePath, outside);
    fs.rmSync(statePath);
    fs.symlinkSync(outside, statePath);
    expect(
      (await inspectConfirmedWatch(makeConfig(), preparedBase(), signal())).ok,
    ).toBe(false);
  });

  it('fails closed when .qwen/tmp is redirected through a symlink', async () => {
    const tmpDir = path.join(fx.dir, '.qwen', 'tmp');
    const realTmp = path.join(fx.tmpRoot, 'real-tmp');
    fs.renameSync(tmpDir, realTmp);
    fs.symlinkSync(realTmp, tmpDir, 'dir');
    expect(
      (await inspectConfirmedWatch(makeConfig(), preparedBase(), signal())).ok,
    ).toBe(false);

    // Also pin in-place mode where `worktreePath` is the checkout root itself
    // (outside `.qwen/tmp`), so `redirectedAncestor(statePath, root)` is the
    // sole guard preventing reading a symlink-redirected state file.
    fs.writeFileSync(
      path.join(realTmp, 'autofix-pr-12-state.json'),
      `${JSON.stringify({
        version: 1,
        sessionId: 'session-a',
        host: 'github.com',
        owner: 'o',
        repo: 'r',
        prNumber: 12,
        remote: 'origin',
        pushTarget: 'origin',
        headRefName: 'qwen-autofix/pr-12',
        baseRefName: 'main',
        worktreePath: fx.dir,
        preparedAt: PREPARED_AT,
        lastKnownHeadSha: 'a'.repeat(40),
        pushedShas: [],
        handledCommentIds: [],
        postedCommentIds: [],
        inPlace: true,
      })}\n`,
    );
    expect(
      (
        await inspectConfirmedWatch(
          makeConfig(),
          { ...preparedBase(), worktree: fx.dir, inPlace: true },
          signal(),
        )
      ).ok,
    ).toBe(false);
  });

  it('fails closed when the worktree path is a symlink', async () => {
    const moved = path.join(fx.tmpRoot, 'moved-wt');
    fs.renameSync(fx.worktree, moved);
    fs.symlinkSync(moved, fx.worktree, 'dir');
    expect(
      (await inspectConfirmedWatch(makeConfig(), preparedBase(), signal())).ok,
    ).toBe(false);
  });

  it('confirms a watch whose repository is spelled with a trailing .git', async () => {
    // Clone URLs spell the repo `r.git`; the writer and the reader both strip
    // it, so the fixture must too or the anchor lands under a key nothing reads.
    // Drop the default anchor first, so a mis-keyed `.git` anchor cannot be
    // masked by the one beforeEach already wrote under the stripped key.
    fs.rmSync(writeWatchAnchor());
    writeWatchState({ repo: 'r.git' });
    writeWatchAnchor({ repo: 'r.git' });
    expect(
      await inspectConfirmedWatch(
        makeConfig(),
        { ...preparedBase(), repo: 'o/r.git' },
        signal(),
      ),
    ).toEqual({ ok: true });
  });

  it('fails closed when the trust anchor is missing or symlinked, naming the remedy rather than a compromise', async () => {
    const anchorFile = writeWatchAnchor();
    const copy = path.join(fx.tmpRoot, 'anchor-copy.json');
    fs.copyFileSync(anchorFile, copy);
    fs.rmSync(anchorFile);
    const missing = await inspectConfirmedWatch(
      makeConfig(),
      preparedBase(),
      signal(),
    );
    expect(missing.ok).toBe(false);
    // A cleaned anchor store is an unconfirmed clone, not a tampered tree.
    expect((missing as { reason: string }).reason).toMatch(
      /no confirmed trust anchor.*prepare 12/s,
    );
    fs.symlinkSync(copy, anchorFile);
    expect(
      (await inspectConfirmedWatch(makeConfig(), preparedBase(), signal())).ok,
    ).toBe(false);
  });

  it('accepts a symlinked anchor-store root, which the CLI reads through too', async () => {
    // A dotfiles-managed `~/.qwen` or a store moved to another volume: the
    // root is the user's own layout. Refusing it would be permanent, because
    // `prepare` writes the anchor back through the same link.
    const realStore = path.join(fx.tmpRoot, 'anchors-real');
    fs.renameSync(fx.anchorDir, realStore);
    fs.symlinkSync(realStore, fx.anchorDir, 'dir');
    expect(
      await inspectConfirmedWatch(makeConfig(), preparedBase(), signal()),
    ).toEqual({ ok: true });
  });

  it('still refuses a symlinked directory below the anchor-store root', async () => {
    // The hardening the root resolution must not cost: a slug directory
    // swapped for a link is refused even though the root itself is trusted.
    const slugDir = path.join(fx.anchorDir, 'github.com+o+r');
    const outside = path.join(fx.tmpRoot, 'outside-store');
    fs.renameSync(slugDir, outside);
    fs.symlinkSync(outside, slugDir, 'dir');
    expect(
      (await inspectConfirmedWatch(makeConfig(), preparedBase(), signal())).ok,
    ).toBe(false);
  });

  it('keeps the compromise wording for a forged worktree gitfile', async () => {
    // A real repository, so the submodule scan still succeeds: the gitfile
    // containment check is then the only thing that can refuse this watch.
    const rogue = path.join(fx.tmpRoot, 'rogue-gitdir');
    fs.mkdirSync(rogue, { recursive: true });
    git(rogue, 'init', '-q', '-b', 'main');
    git(rogue, 'config', 'user.email', 't@example.com');
    git(rogue, 'config', 'user.name', 't');
    git(rogue, 'commit', '-q', '--allow-empty', '-m', 'rogue');
    fs.writeFileSync(
      path.join(fx.worktree, '.git'),
      `gitdir: ${path.join(rogue, '.git')}\n`,
    );
    const forged = await inspectConfirmedWatch(
      makeConfig(),
      preparedBase(),
      signal(),
    );
    expect(forged.ok).toBe(false);
    expect((forged as { reason: string }).reason).toMatch(
      /hands git a config the PR's tree controls/,
    );
  });

  it('fails closed on malformed or version-mismatched state JSON', async () => {
    const statePath = path.join(
      fx.dir,
      '.qwen',
      'tmp',
      'autofix-pr-12-state.json',
    );
    fs.writeFileSync(statePath, '{not json');
    expect(
      (await inspectConfirmedWatch(makeConfig(), preparedBase(), signal())).ok,
    ).toBe(false);
    writeWatchState({ version: 2 });
    expect(
      (await inspectConfirmedWatch(makeConfig(), preparedBase(), signal())).ok,
    ).toBe(false);
  });

  it('fails closed when a checked-out submodule .git points outside the clone common git dir', async () => {
    const subSrc = path.join(fx.tmpRoot, 'sub-src');
    fs.mkdirSync(subSrc);
    git(subSrc, 'init', '-q', '-b', 'main');
    git(subSrc, 'config', 'user.email', 'test@example.com');
    git(subSrc, 'config', 'user.name', 'Test');
    fs.writeFileSync(path.join(subSrc, 'a.txt'), 'hi\n');
    git(subSrc, 'add', 'a.txt');
    git(subSrc, 'commit', '-q', '-m', 'sub');

    git(
      fx.worktree,
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'add',
      '-q',
      subSrc,
      'mod',
    );
    git(fx.worktree, 'commit', '-q', '-m', 'add sub');
    // Still trusted while submodule .git points into the clone's common dir.
    expect(
      (await inspectConfirmedWatch(makeConfig(), preparedBase(), signal())).ok,
    ).toBe(true);

    // Redirect submodule .git to an attacker-controlled directory outside common dir.
    const evilSubGit = path.join(fx.tmpRoot, 'evil-sub-git');
    fs.mkdirSync(evilSubGit);
    fs.writeFileSync(
      path.join(fx.worktree, 'mod', '.git'),
      `gitdir: ${evilSubGit}\n`,
    );
    expect(
      (await inspectConfirmedWatch(makeConfig(), preparedBase(), signal())).ok,
    ).toBe(false);
  });

  it('fails closed when signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    expect(
      (
        await inspectConfirmedWatch(
          makeConfig(),
          preparedBase(),
          controller.signal,
        )
      ).ok,
    ).toBe(false);
  });

  it('prefers a live in-place watch in a linked worktree over a stale state in the main root', async () => {
    const sibling = path.join(fx.tmpRoot, 'sibling-checkout');
    git(fx.dir, 'worktree', 'add', '-q', '-b', 'feat-sibling', sibling, 'HEAD');
    // Remove the classic PR #12 worktree so main root only holds a stale state.
    git(fx.dir, 'worktree', 'remove', '--force', fx.worktree);
    writeWatchState({ inPlace: true, worktreePath: sibling }, sibling, 12);
    const cfg = makeConfig({ getTargetDir: () => sibling });
    expect(
      await inspectConfirmedWatch(
        cfg,
        {
          ...preparedBase(),
          targetDir: sibling,
          worktree: sibling,
          inPlace: true,
        },
        signal(),
      ),
    ).toEqual({ ok: true });
  });

  it('fails closed when a linked in-place checkout carries an embedded .git directory', async () => {
    // Pins the anchor step: an embedded `.git` makes git report the checkout
    // as its own clone, so the anchor keyed by the real clone no longer
    // resolves. Measured, not assumed — `untrustedCheckoutGit` is reached
    // only after that, and is defence in depth for this input.
    const sibling = path.join(fx.tmpRoot, 'in-place-checkout');
    // Retire the classic worktree so the main root's state is the stale one
    // and the live in-place watch is the root the gate selects.
    git(fx.dir, 'worktree', 'remove', '--force', fx.worktree);
    git(
      fx.dir,
      'worktree',
      'add',
      '-q',
      '-b',
      'feat-in-place',
      sibling,
      'HEAD',
    );
    writeWatchState({ inPlace: true, worktreePath: sibling }, sibling, 12);
    const cfg = makeConfig({ getTargetDir: () => sibling });
    const inPlace = {
      ...preparedBase(),
      targetDir: sibling,
      worktree: sibling,
      inPlace: true,
    };
    expect((await inspectConfirmedWatch(cfg, inPlace, signal())).ok).toBe(true);

    const dotGit = path.join(sibling, '.git');
    fs.rmSync(dotGit);
    fs.cpSync(path.join(fx.dir, '.git'), dotGit, { recursive: true });
    // The copied `.git` makes this checkout its own clone root, so the anchor
    // keyed by the real clone no longer resolves. Asserting the reason keeps
    // the case pinned to that step instead of passing via either layer.
    expect(await inspectConfirmedWatch(cfg, inPlace, signal())).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/no confirmed trust anchor/),
    });
  });

  it.each(['symlink', 'foreign-gitdir'] as const)(
    'fails closed when an in-place checkout .git is a %s to another clone',
    async (kind) => {
      // Pins clone scoping: redirecting the checkout's `.git` makes
      // `git worktree list` report the other clone, so this clone's watch
      // state is no longer found. The git-trust arms below it are defence in
      // depth for this input, not the guard that fires.
      // A second, unrelated clone the anchor never vouched for.
      const other = path.join(fx.tmpRoot, 'other-clone');
      fs.mkdirSync(other);
      git(other, 'init', '-q', '-b', 'main');
      git(other, 'config', 'user.email', 'test@example.com');
      git(other, 'config', 'user.name', 'Test');
      git(other, 'commit', '-q', '--allow-empty', '-m', 'other');

      writeWatchState({ inPlace: true, worktreePath: fx.dir });
      const inPlace = {
        ...preparedBase(),
        worktree: fx.dir,
        inPlace: true,
      };
      // Healthy in-place checkout first: the arms below are what flips it.
      expect(
        (await inspectConfirmedWatch(makeConfig(), inPlace, signal())).ok,
      ).toBe(true);

      const dotGit = path.join(fx.dir, '.git');
      const kept = path.join(fx.tmpRoot, 'kept-git');
      fs.renameSync(dotGit, kept);
      if (kind === 'symlink') {
        fs.symlinkSync(path.join(other, '.git'), dotGit, 'dir');
      } else {
        fs.writeFileSync(dotGit, `gitdir: ${path.join(other, '.git')}\n`);
      }
      // Clone scoping is what fires: the watch state of this clone is no
      // longer found once git reports the other clone. Pin that reason so
      // weakening clone scoping alone cannot pass via the git-trust arm.
      expect(
        await inspectConfirmedWatch(makeConfig(), inPlace, signal()),
      ).toMatchObject({
        ok: false,
        reason: expect.stringMatching(/has no watch in this clone/),
      });
    },
  );
});

describe('the watch-state scan both readers share', () => {
  it('keeps each reader its own policy on a state path that is no plain file', async () => {
    const statePath = path.join(
      fx.dir,
      '.qwen',
      'tmp',
      'autofix-pr-12-state.json',
    );
    const probe = (task?: string) =>
      probeRoundBeginSkip(makeConfig(), 12, task, signal());
    const inspect = () =>
      inspectConfirmedWatch(makeConfig(), preparedBase(), signal());

    // Control: a live watch leaves the preflight out of the way and passes
    // the inspection, so each answer below is the planted shape's doing.
    expect(await probe()).toBeNull();
    expect(await inspect()).toEqual({ ok: true });

    for (const shape of ['directory', 'symlink'] as const) {
      fs.rmSync(statePath, { force: true });
      if (shape === 'directory') {
        fs.mkdirSync(statePath);
      } else {
        const target = path.join(fx.tmpRoot, 'forged-state.json');
        fs.writeFileSync(target, '{}');
        fs.symlinkSync(target, statePath);
      }
      // The preflight must not read this as "no watch" (that deletes a live
      // watch's task); the inspection reads it as no watch it can confirm.
      expect(`${shape}: ${await probe()}`).toBe(`${shape}: null`);
      expect(await inspect()).toMatchObject({
        ok: false,
        reason: expect.stringMatching(/has no watch in this clone/),
      });
      fs.rmSync(statePath, { recursive: true, force: true });
    }

    // Content it could read but not parse is the other class: the inspection
    // names it invalid, so the two classifications stay distinguishable.
    fs.writeFileSync(statePath, '{"version":1,"prNum');
    expect(await probe()).toBeNull();
    expect(await inspect()).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/state file is invalid/),
    });
    fs.rmSync(statePath, { force: true });

    // A task id the CLI's reader would refuse is the same class: reading it
    // as a task answers `task_replaced`, which has the round delete a live
    // watch's task over a file the CLI would not trust.
    writeWatchState({
      watch: {
        every: 2,
        reply: true,
        instructions: '',
        task: 'not-an-id',
      },
    });
    expect(await probe()).toBeNull();
    expect(await inspect()).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/state file is invalid/),
    });
    // The same state with a real task id is a live watch again.
    writeWatchState({
      watch: {
        every: 2,
        reply: true,
        instructions: '',
        task: 'aaaaaaaaaaaa',
      },
    });
    expect(await probe()).toBeNull();
    expect(await inspect()).toEqual({ ok: true });

    // Both directions of the comparison that selects the skip: the task that
    // woke the round is the watch's own, so the round goes on; a different one
    // replaced it. An unconditional `task_replaced` would have every round
    // delete a live watch's task, and no arm above passes a task at all.
    expect(await probe('aaaaaaaaaaaa')).toBeNull();
    expect(await probe('bbbbbbbbbbbb')).toMatchObject({
      action: 'skip',
      reason: 'task_replaced',
      pr: 12,
    });
    // The CLI's `assertWatching` refuses a supplied task against a state with
    // no watch at all; the preflight answers the same.
    writeWatchState();
    expect(await probe('aaaaaaaaaaaa')).toMatchObject({
      action: 'skip',
      reason: 'task_replaced',
    });
    expect(await probe()).toBeNull();

    // A 12-digit number passes the CLI's task regex by coercion, so its reader
    // accepts the state — but `assertWatching` compares that number against
    // the round's string task and refuses. The extraction's string guard is
    // what keeps the preflight answering the same instead of reading the
    // number as the watch's own task and letting the round run.
    writeWatchState({
      watch: { every: 2, reply: true, instructions: '', task: 123456789012 },
    });
    expect(await probe('123456789012')).toMatchObject({
      action: 'skip',
      reason: 'task_replaced',
    });
    expect(await probe()).toBeNull();

    // The whole state follows the same rule, not only the fields these
    // decisions read: `stateDefect` refuses a state over any of its fields,
    // and neither reader may accept one it refuses. Each arm below is a
    // state the CLI's reader rejects.
    const validWatch = {
      every: 2,
      reply: true,
      instructions: '',
      task: 'aaaaaaaaaaaa',
    };
    for (const overrides of [
      { ended: 'stopped' },
      { ended: { at: '2026-12-14' } },
      { ended: { reason: 'stop' } },
      { ended: null },
      { preparedAt: null },
      { inPlace: 'yes' },
      { inPlace: false },
      { inPlaceWatch: false },
      { autonomous: false },
      { autonomous: 'yes' },
      { watch: [] },
      { watch: { every: 2, task: 'aaaaaaaaaaaa' } },
      { watch: { ...validWatch, every: 999 } },
      { watch: { ...validWatch, instructions: undefined } },
      { watch: { ...validWatch, instructions: 'x'.repeat(2001) } },
      { watch: { ...validWatch, instructions: 'a\nb' } },
      { watch: { ...validWatch, reply: 'yes' } },
      { watch: { ...validWatch, resolve: 'yes' } },
      { lastWatch: { ...validWatch } },
      { remote: undefined },
      { remote: '--upload-pack=x' },
      { remote: 'a b' },
      // Passes `stateWord` and `stateBranchName`, rejected only by `commandSafe`.
      { remote: 'a!b' },
      { pushTarget: undefined },
      { headRefName: undefined },
      // Passes `stateWord`, rejected only by `stateBranchName`.
      { headRefName: 'a..b' },
      { baseRefName: undefined },
      { baseRefName: 'a..b' },
      // Passes `stateWord` and `stateBranchName`, rejected only by `commandSafe`.
      { baseRefName: 'feat#1' },
      { lastKnownHeadSha: undefined },
      { lastKnownHeadSha: 'zz' },
      { pushedShas: undefined },
      { pushedShas: ['nope'] },
      { handledCommentIds: undefined },
      { postedCommentIds: [1] },
      { handledChecks: 'x' },
      { rerunChecks: [1] },
      { heldChecks: null },
      { deferredRuns: ['12'] },
      { deferredRuns: [1.5] },
      { pendingPosts: [{ where: 'summary' }] },
      {
        pendingPosts: [{ where: 'bad', handled: [], bodyHash: 'h', sha: 's' }],
      },
      {
        pendingPosts: [
          {
            where: 'summary',
            handled: [],
            bodyHash: 'h',
            sha: 's',
            needsHuman: [1],
          },
        ],
      },
      { pushCount: -1 },
      { pushCount: 1.5 },
      { lastPush: { sha: 'a'.repeat(40) } },
      { lastPush: { sha: 'zz', snapshotRoundId: 'r1' } },
      { needsHuman: [{ sha: 'a'.repeat(40) }] },
      { reportedNeedsHuman: { sha: 'zz', texts: [] } },
      { reportedNeedsHuman: { sha: 'a'.repeat(40), texts: [1] } },
      { failingChecks: [{ identity: 'x' }] },
      {
        failingChecks: [
          {
            identity: 'i',
            check: 'c',
            head: 'a'.repeat(40),
            pushes: 0,
            lastPush: 'zz',
          },
        ],
      },
      {
        failingChecks: [
          {
            identity: 'i',
            check: 'c',
            head: 'a'.repeat(40),
            pushes: 0,
            unanswered: [{ sha: 'zz', pushes: 0 }],
          },
        ],
      },
      { owner: '.' },
      // Passes `owner !== '.' && owner !== '..'`, rejected only by `STATE_OWNER_RE`.
      { owner: 'a/b' },
      { repo: '..' },
      // Passes `repo !== '.' && repo !== '..'`, rejected only by `STATE_REPO_RE`.
      { repo: 'a/b' },
      { host: '--help' },
    ]) {
      writeWatchState(overrides);
      expect(`${JSON.stringify(overrides)}: ${await probe()}`).toBe(
        `${JSON.stringify(overrides)}: null`,
      );
      expect(await inspect()).toMatchObject({
        ok: false,
        reason: expect.stringMatching(/state file is invalid/),
      });
    }
    writeWatchState();
    expect(await probe()).toBeNull();
    expect(await inspect()).toEqual({ ok: true });
    fs.rmSync(statePath, { force: true });

    // Absence is normal, and both readers treat it as absence.
    expect(await probe()).toMatchObject({
      action: 'skip',
      reason: 'not_prepared',
    });
    expect((await inspect()).ok).toBe(false);
  });
});

describe('hooksMayRunPrCode cache and fail-closed invalidation', () => {
  it('caches git config lookup while reacting immediately to config changes, hook files, and include directives', async () => {
    if (process.platform === 'win32') return;
    const realGit = execFileSync('sh', ['-c', 'command -v git'], {
      encoding: 'utf8',
    }).trim();
    const shimDir = path.join(fx.tmpRoot, 'git-shim');
    const countFile = path.join(fx.tmpRoot, 'git-calls.log');
    fs.mkdirSync(shimDir);
    fs.writeFileSync(
      path.join(shimDir, 'git'),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> "${countFile}"\nexec "${realGit}" "$@"\n`,
      { mode: 0o755 },
    );
    const gitCalls = () =>
      fs.existsSync(countFile)
        ? fs.readFileSync(countFile, 'utf8').trim().split('\n').filter(Boolean)
            .length
        : 0;

    const savedPath = process.env['PATH'] ?? '';
    vi.stubEnv('PATH', `${shimDir}:${savedPath}`);
    resetHooksConfigCacheForTests();

    // First call populates the config cache (2 parallel git calls).
    expect(await hooksMayRunPrCode(fx.worktree, signal())).toBe(false);
    const afterFirst = gitCalls();
    expect(afterFirst).toBe(2);

    // Second call hits the cache: zero git spawns.
    expect(await hooksMayRunPrCode(fx.worktree, signal())).toBe(false);
    expect(gitCalls()).toBe(afterFirst);

    // Planting a hook file in the hooks directory is noticed immediately with 0 git spawns.
    const hookFile = path.join(fx.dir, '.git', 'hooks', 'pre-push');
    fs.writeFileSync(hookFile, '#!/bin/sh\n', { mode: 0o755 });
    expect(await hooksMayRunPrCode(fx.worktree, signal())).toBe(true);
    expect(gitCalls()).toBe(afterFirst);
    fs.rmSync(hookFile);
    expect(await hooksMayRunPrCode(fx.worktree, signal())).toBe(false);
    expect(gitCalls()).toBe(afterFirst);

    // Changing core.hooksPath invalidates the config cache immediately.
    execFileSync(
      realGit,
      ['-C', fx.worktree, 'config', 'core.hooksPath', '.husky'],
      { env: cleanGitEnv() },
    );
    expect(await hooksMayRunPrCode(fx.worktree, signal())).toBe(true);
    const afterConfigChange = gitCalls();
    expect(afterConfigChange).toBeGreaterThan(afterFirst);

    // Unsetting core.hooksPath invalidates again.
    execFileSync(
      realGit,
      ['-C', fx.worktree, 'config', '--unset', 'core.hooksPath'],
      { env: cleanGitEnv() },
    );
    expect(await hooksMayRunPrCode(fx.worktree, signal())).toBe(false);
    const afterUnset = gitCalls();
    expect(afterUnset).toBeGreaterThan(afterConfigChange);

    // A git config with `[include]` disables caching so indirect hook changes are never missed.
    const extraCfg = path.join(fx.tmpRoot, 'extra.gitconfig');
    fs.writeFileSync(extraCfg, '[core]\n\thooksPath = .githooks\n');
    execFileSync(
      realGit,
      ['-C', fx.worktree, 'config', 'include.path', extraCfg],
      { env: cleanGitEnv() },
    );
    expect(await hooksMayRunPrCode(fx.worktree, signal())).toBe(true);
    const afterInclude1 = gitCalls();
    expect(await hooksMayRunPrCode(fx.worktree, signal())).toBe(true);
    expect(gitCalls()).toBeGreaterThan(afterInclude1);

    // Unset include.path and verify default .git/hooks symlinked into the PR tree fails closed.
    execFileSync(
      realGit,
      ['-C', fx.worktree, 'config', '--unset', 'include.path'],
      { env: cleanGitEnv() },
    );
    const defaultHooks = path.join(fx.dir, '.git', 'hooks');
    const evilHooksInTree = path.join(fx.worktree, 'pr-hooks');
    fs.mkdirSync(evilHooksInTree);
    fs.rmSync(defaultHooks, { recursive: true, force: true });
    fs.symlinkSync(evilHooksInTree, defaultHooks, 'dir');
    resetHooksConfigCacheForTests();
    expect(await hooksMayRunPrCode(fx.worktree, signal())).toBe(true);
  });

  it('resolves hooks in the worktree the push will use, not in an exported GIT_DIR', async () => {
    if (process.platform === 'win32') return;
    // A second clone with no hooks at all: inspecting it answers "safe".
    const decoy = path.join(fx.tmpRoot, 'decoy-clone');
    fs.mkdirSync(decoy);
    git(decoy, 'init', '-q', '-b', 'main');
    git(decoy, 'config', 'user.email', 'test@example.com');
    git(decoy, 'config', 'user.name', 'Test');
    git(decoy, 'commit', '-q', '--allow-empty', '-m', 'decoy');
    fs.rmSync(path.join(decoy, '.git', 'hooks'), {
      recursive: true,
      force: true,
    });

    // The PR's own in-tree hooks, which `push` resolves and runs.
    const inTree = path.join(fx.worktree, '.githooks');
    fs.mkdirSync(inTree);
    fs.writeFileSync(path.join(inTree, 'pre-push'), '#!/bin/sh\n', {
      mode: 0o755,
    });
    git(fx.worktree, 'config', 'core.hooksPath', '.githooks');

    vi.stubEnv('GIT_DIR', path.join(decoy, '.git'));
    vi.stubEnv('GIT_WORK_TREE', decoy);
    resetHooksConfigCacheForTests();
    // `push`/`sync` drop these redirects, so the gate must drop them too.
    expect(await hooksMayRunPrCode(fx.worktree, signal())).toBe(true);
  });

  it('ignores the deprecated GIT_CONFIG file the gated push does not use', async () => {
    if (process.platform === 'win32') return;
    // `git config` honours GIT_CONFIG; `git push` resolves hooks without it.
    const elsewhere = path.join(fx.tmpRoot, 'other.cfg');
    fs.writeFileSync(
      elsewhere,
      `[core]\n\thooksPath = ${path.join(fx.tmpRoot, 'no-hooks')}\n`,
    );
    const inTree = path.join(fx.worktree, '.githooks');
    fs.mkdirSync(inTree, { recursive: true });
    fs.writeFileSync(path.join(inTree, 'pre-push'), '#!/bin/sh\n', {
      mode: 0o755,
    });
    git(fx.worktree, 'config', 'core.hooksPath', '.githooks');
    vi.stubEnv('GIT_CONFIG', elsewhere);
    resetHooksConfigCacheForTests();
    expect(await hooksMayRunPrCode(fx.worktree, signal())).toBe(true);
  });

  it('does not cache an answer whose config changed while the probe was running', async () => {
    if (process.platform === 'win32') return;
    const realGit = execFileSync('sh', ['-c', 'command -v git'], {
      encoding: 'utf8',
    }).trim();
    const shimDir = path.join(fx.tmpRoot, 'race-shim');
    const countFile = path.join(fx.tmpRoot, 'race-calls.log');
    fs.mkdirSync(shimDir);
    // Answer the hooksPath query, then write a new hooksPath before returning:
    // the write lands inside the probe, between the read and any later stat.
    fs.writeFileSync(
      path.join(shimDir, 'git'),
      [
        '#!/bin/sh',
        `printf '%s\\n' "$*" >> "${countFile}"`,
        'case "$*" in',
        '  *core.hooksPath*)',
        `    "${realGit}" "$@"; rc=$?`,
        `    "${realGit}" -C "${fx.worktree}" config core.hooksPath .githooks >/dev/null 2>&1`,
        '    exit $rc;;',
        'esac',
        `exec "${realGit}" "$@"`,
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    const gitCalls = () =>
      fs.existsSync(countFile)
        ? fs.readFileSync(countFile, 'utf8').trim().split('\n').filter(Boolean)
            .length
        : 0;
    vi.stubEnv('PATH', `${shimDir}:${process.env['PATH'] ?? ''}`);
    resetHooksConfigCacheForTests();

    // First probe answers "no hooks" (the config was empty when it read).
    expect(await hooksMayRunPrCode(fx.worktree, signal())).toBe(false);
    const afterFirst = gitCalls();
    // The config now names an in-tree hooks dir, so the next call must re-probe
    // rather than replay the cached "no hooks" for the rest of the TTL.
    expect(await hooksMayRunPrCode(fx.worktree, signal())).toBe(true);
    expect(gitCalls()).toBeGreaterThan(afterFirst);
  });

  it('watches a relative GIT_CONFIG_GLOBAL where git resolves it, not at the process cwd', async () => {
    if (process.platform === 'win32') return;
    // `git -C <worktree>` resolves a relative override against the worktree.
    // Signing the cwd spelling would watch a file git never read, so a later
    // write to the real one would replay a stale "no hooks" answer.
    const rel = 'rel-global.cfg';
    fs.writeFileSync(path.join(fx.worktree, rel), '[core]\n');
    // A same-named file at the process cwd must not be the one watched.
    const cwdCopy = path.join(process.cwd(), rel);
    const cwdCopyExisted = fs.existsSync(cwdCopy);
    if (!cwdCopyExisted) fs.writeFileSync(cwdCopy, '[core]\n');
    vi.stubEnv('GIT_CONFIG_GLOBAL', rel);
    resetHooksConfigCacheForTests();
    try {
      expect(await hooksMayRunPrCode(fx.worktree, signal())).toBe(false);
      // Write the file git actually reads: the answer must be re-derived.
      fs.writeFileSync(
        path.join(fx.worktree, rel),
        '[core]\n\thooksPath = .githooks\n',
      );
      const inTree = path.join(fx.worktree, '.githooks');
      fs.mkdirSync(inTree, { recursive: true });
      fs.writeFileSync(path.join(inTree, 'pre-push'), '#!/bin/sh\n', {
        mode: 0o755,
      });
      expect(await hooksMayRunPrCode(fx.worktree, signal())).toBe(true);
    } finally {
      delete process.env['GIT_CONFIG_GLOBAL'];
      if (!cwdCopyExisted) fs.rmSync(cwdCopy, { force: true });
    }
  });

  it('does not cache a config whose hooksPath arrives through [includeIf]', async () => {
    if (process.platform === 'win32') return;
    // A branch-conditional include can name a different hooks dir after a
    // checkout, so its answer must never be replayed from cache.
    const realGit = execFileSync('sh', ['-c', 'command -v git'], {
      encoding: 'utf8',
    }).trim();
    const shimDir = path.join(fx.tmpRoot, 'includeif-shim');
    const countFile = path.join(fx.tmpRoot, 'includeif-calls.log');
    fs.mkdirSync(shimDir);
    fs.writeFileSync(
      path.join(shimDir, 'git'),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> "${countFile}"\nexec "${realGit}" "$@"\n`,
      { mode: 0o755 },
    );
    const gitCalls = () =>
      fs.existsSync(countFile)
        ? fs.readFileSync(countFile, 'utf8').trim().split('\n').filter(Boolean)
            .length
        : 0;
    vi.stubEnv('PATH', `${shimDir}:${process.env['PATH'] ?? ''}`);

    const conditional = path.join(fx.tmpRoot, 'conditional.gitconfig');
    fs.writeFileSync(conditional, '[core]\n\thooksPath = .githooks\n');
    execFileSync(
      realGit,
      ['-C', fx.worktree, 'config', 'includeIf.gitdir:/x.path', conditional],
      { env: cleanGitEnv() },
    );
    resetHooksConfigCacheForTests();
    await hooksMayRunPrCode(fx.worktree, signal());
    const afterFirst = gitCalls();
    await hooksMayRunPrCode(fx.worktree, signal());
    // Re-probes instead of replaying: the include arm disabled caching.
    expect(gitCalls()).toBeGreaterThan(afterFirst);
  });
});
