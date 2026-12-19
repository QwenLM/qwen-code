/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// End-to-end regression tests for adopting an externally-pushed fix commit
// (`push --adopt` and `round-finish`) so review thread resolution can succeed
// fail-closed after an out-of-band `git push` or a timed-out push whose short
// `ls-remote` landed check also timed out (issue #21235).

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import yargs from 'yargs';

const mocks = vi.hoisted(() => ({
  stdout: vi.fn((_line: string) => {}),
  stderr: vi.fn((_line: string) => {}),
}));

vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', () => ({
  writeStdoutLine: mocks.stdout,
  writeStderrLine: mocks.stderr,
  writeStderrLineSafe: () => {},
}));

vi.mock(
  '@qwen-code/serve/support/commands/review/lib/remote-match.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/serve/support/commands/review/lib/remote-match.js')
    >()),
    matchRemotes: () => ({ matched: ['origin'] }),
  }),
);

import { autofixPrCommand } from '../autofix-pr.js';
import { setGhHost } from '../review/lib/gh.js';
import { autofixPrPaths, readState, writeState } from './state.js';

const FAKE_GH = fileURLToPath(
  new URL('./__fixtures__/fake-gh.mjs', import.meta.url),
);

interface World {
  bare: string;
  host: string;
  owner: string;
  repo: string;
  viewer: string;
  defaultBranch: string;
  permissions: Record<string, string>;
  pr: {
    number: number;
    state: 'OPEN' | 'MERGED' | 'CLOSED';
    title: string;
    headRefName: string;
    baseRefName: string;
    author: string;
    mergeable: string;
  };
  runs: unknown[];
  comments: unknown[];
  reviews: unknown[];
  threads: Array<{
    id: string;
    path: string;
    line: number;
    isResolved?: boolean;
    comments: Array<{
      id: string;
      databaseId: number;
      author: string;
      authorAssociation: string;
      body: string;
    }>;
  }>;
  nextId: number;
}

type Output = Record<string, unknown>;

describe.skipIf(process.platform === 'win32')(
  'autofix-pr out-of-band push adoption (issue #21235)',
  { timeout: 60_000 },
  () => {
    let home: string;
    let dir: string;
    let bare: string;
    let clone: string;
    let worldPath: string;
    let ghLog: string;
    const savedEnv: Record<string, string | undefined> = {};
    let savedCwd: string;

    beforeAll(() => {
      home = realpathSync(mkdtempSync(join(tmpdir(), 'autofix-adopt-home-')));
      writeFileSync(
        join(home, '.gitconfig'),
        '[user]\n\tname = t\n\temail = t@example.com\n',
      );
    });
    afterAll(() => rmSync(home, { recursive: true, force: true }));

    const run = (cwd: string, ...args: string[]) =>
      execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

    const readWorld = () =>
      JSON.parse(readFileSync(worldPath, 'utf8')) as World;

    const updateWorld = (change: (world: World) => void) => {
      const world = readWorld();
      change(world);
      writeFileSync(worldPath, JSON.stringify(world, null, 2));
    };

    async function cli(...argv: string[]): Promise<Output[]> {
      mocks.stdout.mockClear();
      mocks.stderr.mockClear();
      setGhHost(undefined);
      await yargs()
        .command(autofixPrCommand)
        .strict()
        .exitProcess(false)
        .fail((message, error) => {
          throw error ?? new Error(message);
        })
        .parseAsync(['autofix-pr', ...argv]);
      if (process.exitCode === 1) {
        process.exitCode = undefined;
        const refusal = JSON.parse(
          String(mocks.stderr.mock.calls.at(-1)?.[0]),
        ) as { refused: string; next: string; message: string };
        throw Object.assign(new Error(refusal.message), refusal);
      }
      return mocks.stdout.mock.calls.map(
        ([line]) => JSON.parse(line) as Output,
      );
    }

    function commitFix(
      worktree: string,
      content: string,
      message: string,
      committerDate?: string,
    ) {
      writeFileSync(join(worktree, 'sum.js'), content);
      // `committerDate` also dates the reflog entry git writes for the commit,
      // which is what a round's authorship witness reads.
      execFileSync('git', ['commit', '-q', '-am', message], {
        cwd: worktree,
        encoding: 'utf8',
        ...(committerDate === undefined
          ? {}
          : { env: { ...process.env, GIT_COMMITTER_DATE: committerDate } }),
      });
      return run(worktree, 'rev-parse', 'HEAD');
    }

    function pushFromElsewhere(file: string, message: string) {
      const other = join(dir, `other-${Date.now()}-${Math.random()}`);
      run(dir, 'clone', '-q', '-b', 'feat', bare, other);
      writeFileSync(join(other, file), `${message}\n`);
      run(other, 'add', file);
      run(other, 'commit', '-q', '-m', message);
      run(other, 'push', '-q', 'origin', 'feat');
      return run(other, 'rev-parse', 'HEAD');
    }

    function writePlan(plan: object) {
      const path = join(clone, '.qwen', 'tmp', 'autofix-pr-7-plan.json');
      writeFileSync(path, JSON.stringify(plan));
      return path;
    }

    function threadResolved(threadId: string): boolean {
      return Boolean(
        readWorld().threads.find((t) => t.id === threadId)?.isResolved,
      );
    }

    beforeEach(() => {
      dir = realpathSync(mkdtempSync(join(tmpdir(), 'autofix-adopt-')));
      for (const key of [
        'PATH',
        'HOME',
        'XDG_CONFIG_HOME',
        'GH_HOST',
        'GIT_CONFIG_GLOBAL',
        'GIT_CONFIG_NOSYSTEM',
        'QWEN_CODE_SESSION_ID',
        'QWEN_CODE_SERVE',
        'QWEN_AUTOFIX_ANCHOR_DIR',
        'AUTOFIX_PR_RETRY_DELAY_MS',
        'FAKE_GH_WORLD',
        'FAKE_GH_LOG',
        'GH_TOKEN',
        'GITHUB_TOKEN',
        'GH_ENTERPRISE_TOKEN',
        'GITHUB_ENTERPRISE_TOKEN',
        'REVIEW_IDENTITY_LOGIN',
      ]) {
        savedEnv[key] = process.env[key];
      }
      savedCwd = process.cwd();

      const bin = join(dir, 'bin');
      mkdirSync(bin);
      writeFileSync(
        join(bin, 'gh'),
        `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_GH)} "$@"\n`,
      );
      chmodSync(join(bin, 'gh'), 0o755);
      process.env['PATH'] = `${bin}:${process.env['PATH']}`;
      process.env['HOME'] = home;
      process.env['XDG_CONFIG_HOME'] = join(home, '.config');
      process.env['QWEN_AUTOFIX_ANCHOR_DIR'] = join(dir, 'anchors');
      process.env['AUTOFIX_PR_RETRY_DELAY_MS'] = '0';
      delete process.env['GIT_CONFIG_GLOBAL'];
      process.env['GIT_CONFIG_NOSYSTEM'] = '1';
      delete process.env['GH_HOST'];
      process.env['QWEN_CODE_SESSION_ID'] = 'session-a';
      delete process.env['QWEN_CODE_SERVE'];
      for (const key of [
        'GH_TOKEN',
        'GITHUB_TOKEN',
        'GH_ENTERPRISE_TOKEN',
        'GITHUB_ENTERPRISE_TOKEN',
        'REVIEW_IDENTITY_LOGIN',
      ]) {
        delete process.env[key];
      }

      const src = join(dir, 'src');
      run(dir, 'init', '-q', '-b', 'main', src);
      writeFileSync(
        join(src, 'sum.js'),
        'export const sum = (a, b) => a + b;\n',
      );
      run(src, 'add', 'sum.js');
      run(src, 'commit', '-q', '-m', 'base');
      run(src, 'checkout', '-q', '-b', 'feat');
      writeFileSync(
        join(src, 'sum.js'),
        'export const sum = (a, b) => a + b + 1;\n',
      );
      run(src, 'commit', '-q', '-am', 'feature');
      run(src, 'checkout', '-q', 'main');
      bare = join(dir, 'bare.git');
      run(dir, 'clone', '-q', '--bare', src, bare);
      writeFileSync(
        join(bare, 'hooks', 'post-receive'),
        [
          '#!/bin/sh',
          'while read old new ref; do',
          '  if [ "$ref" = refs/heads/feat ]; then git update-ref refs/pull/7/head "$new"; fi',
          'done',
          '',
        ].join('\n'),
      );
      chmodSync(join(bare, 'hooks', 'post-receive'), 0o755);
      run(bare, 'update-ref', 'refs/pull/7/head', 'refs/heads/feat');

      clone = join(dir, 'clone');
      run(dir, 'clone', '-q', '-b', 'feat', bare, clone);
      worldPath = join(dir, 'world.json');
      ghLog = join(dir, 'gh.log');
      writeFileSync(ghLog, '');
      process.env['FAKE_GH_WORLD'] = worldPath;
      process.env['FAKE_GH_LOG'] = ghLog;

      const world: World = {
        bare,
        host: 'ghe.example.com',
        owner: 'o',
        repo: 'r',
        viewer: 'me',
        defaultBranch: 'main',
        permissions: { me: 'WRITE', alice: 'WRITE' },
        pr: {
          number: 7,
          state: 'OPEN',
          title: 'Fix sum',
          headRefName: 'feat',
          baseRefName: 'main',
          author: 'me',
          mergeable: 'MERGEABLE',
        },
        runs: [],
        comments: [],
        reviews: [],
        threads: [
          {
            id: 'PRRT_901',
            path: 'sum.js',
            line: 1,
            comments: [
              {
                id: 'PRRC_901',
                databaseId: 901,
                author: 'alice',
                authorAssociation: 'MEMBER',
                body: 'Drop the stray + 1.',
              },
            ],
          },
        ],
        nextId: 1000,
      };
      writeFileSync(worldPath, JSON.stringify(world, null, 2));
      process.chdir(clone);
    });

    afterEach(() => {
      process.chdir(savedCwd);
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(dir, { recursive: true, force: true });
    });

    it('recovers from an out-of-band git push via sync -> push --adopt -> reply without double-posting', async () => {
      const [prep] = await cli(
        'prepare',
        '7',
        '--repo',
        'o/r',
        '--host',
        'ghe.example.com',
        '--in-place',
        '--watch',
        '--autonomous',
      );
      expect(prep['inPlace']).toBe(true);
      const [snap] = await cli('snapshot', '7');
      const roundId = snap['roundId'] as string;

      // Commit fix in the checkout and push out-of-band with plain `git push`.
      const fixSha = commitFix(
        clone,
        'export const sum = (a, b) => a + b;\n',
        'Fix off-by-one',
      );
      run(clone, 'push', '-q', 'origin', 'HEAD:refs/heads/feat');

      // 1. sync detects alreadyOnRemote and records alreadyOnRemoteSha.
      const [synced] = await cli('sync', '7');
      expect(synced).toMatchObject({
        synced: true,
        headSha: fixSha,
        moved: true,
        alreadyOnRemote: true,
      });
      const paths = autofixPrPaths(clone, 7);
      expect(readState(paths.statePath)?.alreadyOnRemoteSha).toBe(fixSha);

      // 2. Plain `push` without --adopt stays fail-closed and offers the
      // adoption in a structured field, so the skill never classifies an
      // answer by finding `--adopt` inside a refusal's prose.
      const [plainPush] = await cli('push', '7', '--snapshot-round', roundId);
      expect(plainPush['pushed']).toBe(false);
      expect(plainPush['adoptCommand']).toBe(
        `qwen autofix-pr push 7 --adopt --snapshot-round ${roundId}`,
      );
      expect(String(plainPush['reason'])).toContain(
        String(plainPush['adoptCommand']),
      );

      // 3. `reply` posts once, skips resolution fail-closed with an actionable hint.
      const planPath = writePlan({
        replies: [
          {
            replyTo: 901,
            body: `Fixed in ${fixSha.slice(0, 7)}.`,
            handled: ['PRRC_901'],
            resolve: true,
          },
        ],
      });
      const [firstReply] = await cli('reply', '7', planPath);
      expect(firstReply).toMatchObject({
        resolvedThreads: [],
        resolveSkipped: [
          {
            replyTo: 901,
            reason: 'not_pushed',
            hint: expect.stringContaining(
              `push 7 --adopt --snapshot-round ${roundId}`,
            ),
          },
        ],
      });
      expect(threadResolved('PRRT_901')).toBe(false);

      // 4. Explicit `push --adopt --snapshot-round <roundId>` records the head.
      const [adopted] = await cli(
        'push',
        '7',
        '--adopt',
        '--snapshot-round',
        roundId,
      );
      expect(adopted).toMatchObject({
        pushed: false,
        adopted: true,
        sha: fixSha,
        pushes: 0,
      });
      const stateAfterAdopt = readState(paths.statePath)!;
      expect(stateAfterAdopt.pushedShas).toContain(fixSha);
      expect(stateAfterAdopt.lastPush).toEqual({
        sha: fixSha,
        snapshotRoundId: roundId,
      });
      expect(stateAfterAdopt.alreadyOnRemoteSha).toBeUndefined();

      // Repeating `push --adopt` in the same round is idempotent.
      const [adoptedAgain] = await cli(
        'push',
        '7',
        '--adopt',
        '--snapshot-round',
        roundId,
      );
      expect(adoptedAgain).toMatchObject({
        pushed: false,
        adopted: true,
        sha: fixSha,
        pushes: 0,
      });
      expect(
        readState(paths.statePath)!.pushedShas.filter((s) => s === fixSha),
      ).toHaveLength(1);

      // 5. Re-running `reply` skips re-posting and resolves the thread.
      const [secondReply] = await cli('reply', '7', planPath);
      expect(secondReply).toMatchObject({
        posted: [],
        skipped: 1,
        resolvedThreads: ['PRRT_901'],
        resolveSkipped: [],
      });
      expect(threadResolved('PRRT_901')).toBe(true);
    });

    it('auto-adopts and resolves in round-finish when sync sees alreadyOnRemote with matching --snapshot-round', async () => {
      await cli(
        'prepare',
        '7',
        '--repo',
        'o/r',
        '--host',
        'ghe.example.com',
        '--in-place',
      );
      const [snap] = await cli('snapshot', '7');
      const roundId = snap['roundId'] as string;

      const fixSha = commitFix(
        clone,
        'export const sum = (a, b) => a + b;\n',
        'Fix off-by-one',
      );
      run(clone, 'push', '-q', 'origin', 'HEAD:refs/heads/feat');

      const planPath = writePlan({
        replies: [
          {
            replyTo: 901,
            body: `Fixed in ${fixSha.slice(0, 7)}.`,
            handled: ['PRRC_901'],
            resolve: true,
          },
        ],
      });

      const [finished] = await cli(
        'round-finish',
        '7',
        planPath,
        '--snapshot-round',
        roundId,
      );
      expect(finished).toMatchObject({
        phase: 'done',
        pushed: false,
        adopted: true,
        sha: fixSha,
        replied: true,
        reply: {
          resolvedThreads: ['PRRT_901'],
          resolveSkipped: [],
        },
      });
      expect(threadResolved('PRRT_901')).toBe(true);
    });

    it('resolves via round-finish --adopt even when sync ran in an earlier step', async () => {
      await cli(
        'prepare',
        '7',
        '--repo',
        'o/r',
        '--host',
        'ghe.example.com',
        '--in-place',
      );
      const [snap] = await cli('snapshot', '7');
      const roundId = snap['roundId'] as string;

      const fixSha = commitFix(
        clone,
        'export const sum = (a, b) => a + b;\n',
        'Fix off-by-one',
      );
      run(clone, 'push', '-q', 'origin', 'HEAD:refs/heads/feat');
      await cli('sync', '7');

      const planPath = writePlan({
        replies: [
          {
            replyTo: 901,
            body: `Fixed in ${fixSha.slice(0, 7)}.`,
            handled: ['PRRC_901'],
            resolve: true,
          },
        ],
      });

      const [finished] = await cli(
        'round-finish',
        '7',
        planPath,
        '--adopt',
        '--snapshot-round',
        roundId,
      );
      expect(finished).toMatchObject({
        phase: 'done',
        pushed: false,
        adopted: true,
        sha: fixSha,
        replied: true,
        reply: {
          resolvedThreads: ['PRRT_901'],
          resolveSkipped: [],
        },
      });
      expect(threadResolved('PRRT_901')).toBe(true);
    });

    it('adopts directly via push --adopt before sync, even when pushCount reached maxPushes', async () => {
      await cli(
        'prepare',
        '7',
        '--repo',
        'o/r',
        '--host',
        'ghe.example.com',
        '--in-place',
      );
      const [snap] = await cli('snapshot', '7');
      const roundId = snap['roundId'] as string;

      // Simulate push budget already exhausted: --adopt performs no git push
      // and must not trap the already-pushed fix's review thread open.
      const paths = autofixPrPaths(clone, 7);
      const st = readState(paths.statePath)!;
      writeState(paths.statePath, { ...st, pushCount: 20 });

      const fixSha = commitFix(
        clone,
        'export const sum = (a, b) => a + b;\n',
        'Fix off-by-one',
      );
      run(clone, 'push', '-q', 'origin', 'HEAD:refs/heads/feat');

      const [adopted] = await cli(
        'push',
        '7',
        '--adopt',
        '--snapshot-round',
        roundId,
      );
      expect(adopted).toMatchObject({
        pushed: false,
        adopted: true,
        sha: fixSha,
        pushes: 20,
      });

      const planPath = writePlan({
        replies: [
          {
            replyTo: 901,
            body: `Fixed in ${fixSha.slice(0, 7)}.`,
            handled: ['PRRC_901'],
            resolve: true,
          },
        ],
      });
      const [replied] = await cli('reply', '7', planPath);
      expect(replied).toMatchObject({
        resolvedThreads: ['PRRT_901'],
        resolveSkipped: [],
      });
      expect(threadResolved('PRRT_901')).toBe(true);
    });

    it('refuses a foreign commit another client already pulled into the checkout', async () => {
      await cli(
        'prepare',
        '7',
        '--repo',
        'o/r',
        '--host',
        'ghe.example.com',
        '--in-place',
      );
      const [snap] = await cli('snapshot', '7');
      const roundId = snap['roundId'] as string;
      const paths = autofixPrPaths(clone, 7);

      // Someone else pushes, and another client of this same checkout — an
      // IDE's pull, a second session — fast-forwards it onto that commit
      // before any helper of this watch runs.
      const theirs = pushFromElsewhere('unrelated.txt', 'Unrelated README');
      run(clone, 'fetch', '-q', 'origin', 'feat');
      run(clone, 'merge', '-q', '--ff-only', 'FETCH_HEAD');
      expect(run(clone, 'rev-parse', 'HEAD')).toBe(theirs);

      const planPath = writePlan({
        replies: [
          {
            replyTo: 901,
            body: 'Fixed.',
            handled: ['PRRC_901'],
            resolve: true,
          },
        ],
      });

      // `round-finish` must not adopt it automatically: its own sync does
      // report the checkout as already on the new remote head, which is
      // presence, not this round's authorship.
      const [finished] = await cli(
        'round-finish',
        '7',
        planPath,
        '--snapshot-round',
        roundId,
      );
      expect(finished).toMatchObject({ phase: 'push', pushed: false });
      expect(finished['adopted']).toBeUndefined();
      expect(readState(paths.statePath)?.alreadyOnRemoteSha).toBe(theirs);
      expect(readState(paths.statePath)?.lastPush).toBeUndefined();
      expect(threadResolved('PRRT_901')).toBe(false);

      // Nor may either recovery channel recommend the adoption that refusal
      // just proved cannot succeed: `alreadyOnRemoteSha` is presence, so a
      // plain `push` and `reply` both ask this checkout's authorship before
      // naming `--adopt`.
      const [plain] = await cli('push', '7', '--snapshot-round', roundId);
      expect(plain).toMatchObject({
        pushed: false,
        reason: 'nothing to push: HEAD is the PR head',
      });
      expect(plain['adoptCommand']).toBeUndefined();

      const [skipped] = await cli('reply', '7', planPath);
      const [skip] = skipped['resolveSkipped'] as Array<
        Record<string, unknown>
      >;
      expect(skip).toMatchObject({ replyTo: 901, reason: 'not_pushed' });
      expect(skip['hint']).toBeUndefined();
      expect(threadResolved('PRRT_901')).toBe(false);

      // Nor may an explicit `--adopt` resolve the thread on it.
      const [refused] = await cli(
        'push',
        '7',
        '--adopt',
        '--snapshot-round',
        roundId,
      );
      expect(refused).toMatchObject({
        pushed: false,
        reason: expect.stringContaining('was not created in this checkout'),
      });
      expect(refused['adopted']).toBeUndefined();
      expect(readState(paths.statePath)?.lastPush).toBeUndefined();
      expect(threadResolved('PRRT_901')).toBe(false);
    });

    it.each(['merge', 'pull'])('adopts a clean git %s', async (mode) => {
      await cli(
        'prepare',
        '7',
        '--repo',
        'o/r',
        '--host',
        'ghe.example.com',
        '--in-place',
      );
      const [snap] = await cli('snapshot', '7');
      const roundId = snap['roundId'] as string;
      const paths = autofixPrPaths(clone, 7);

      // This round's own fix, then an advancing PR head. The skill tells the
      // round to merge that head rather than rebase it, and a clean
      // `git merge --no-edit` writes `merge …: Merge made by the 'ort'
      // strategy.` — a commit this checkout created whose reflog subject never
      // says `commit`, so it is this round's work with no `commit` entry to
      // witness it.
      commitFix(
        clone,
        'export const sum = (a, b) => a + b;\n',
        'Fix off-by-one',
      );
      pushFromElsewhere('unrelated.txt', 'Unrelated README');
      if (mode === 'pull') {
        // With no arguments the reflog starts with "pull:" rather than "pull ".
        run(clone, 'config', 'pull.rebase', 'false');
        run(clone, 'config', 'pull.ff', 'true');
        run(clone, 'pull');
      } else {
        run(clone, 'fetch', '-q', 'origin', 'feat');
        run(clone, 'merge', '--no-edit', 'FETCH_HEAD');
      }
      const mergeSha = run(clone, 'rev-parse', 'HEAD');
      // Two parents: a merge commit created here, not a fast-forward onto a
      // commit made elsewhere.
      expect(
        run(clone, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' '),
      ).toHaveLength(3);
      run(clone, 'push', '-q', 'origin', 'HEAD:refs/heads/feat');

      const [synced] = await cli('sync', '7');
      expect(synced).toMatchObject({
        synced: true,
        headSha: mergeSha,
        alreadyOnRemote: true,
      });

      const [adopted] = await cli(
        'push',
        '7',
        '--adopt',
        '--snapshot-round',
        roundId,
      );
      expect(adopted).toMatchObject({
        pushed: false,
        adopted: true,
        sha: mergeSha,
      });
      expect(readState(paths.statePath)!.lastPush).toEqual({
        sha: mergeSha,
        snapshotRoundId: roundId,
      });

      const planPath = writePlan({
        replies: [
          {
            replyTo: 901,
            body: `Fixed in ${mergeSha.slice(0, 7)}.`,
            handled: ['PRRC_901'],
            resolve: true,
          },
        ],
      });
      const [replied] = await cli('reply', '7', planPath);
      expect(replied).toMatchObject({
        resolvedThreads: ['PRRT_901'],
        resolveSkipped: [],
      });
      expect(threadResolved('PRRT_901')).toBe(true);
    });

    it("refuses a foreign revert pushed on top of this round's own commit", async () => {
      await cli(
        'prepare',
        '7',
        '--repo',
        'o/r',
        '--host',
        'ghe.example.com',
        '--in-place',
      );
      const [snap] = await cli('snapshot', '7');
      const roundId = snap['roundId'] as string;
      const paths = autofixPrPaths(clone, 7);

      // The round commits its fix here; the user pushes it out of band.
      const fix = commitFix(
        clone,
        'export const sum = (a, b) => a + b;\n',
        'Fix off-by-one',
      );
      run(clone, 'push', '-q', 'origin', 'feat');

      // Someone reverts that fix on the PR branch and another client of this
      // same checkout fast-forwards onto the revert. The snapshot range now
      // mixes a commit this checkout created with a foreign head that undoes
      // it, so a witness satisfied by any local commit in the range adopts the
      // revert and resolves the very thread it reverted.
      const other = join(dir, 'other-revert');
      run(dir, 'clone', '-q', '-b', 'feat', bare, other);
      writeFileSync(
        join(other, 'sum.js'),
        'export const sum = (a, b) => a + b + 1;\n',
      );
      run(other, 'commit', '-q', '-am', 'Revert the off-by-one fix');
      run(other, 'push', '-q', 'origin', 'feat');
      const reverted = run(other, 'rev-parse', 'HEAD');
      run(clone, 'fetch', '-q', 'origin', 'feat');
      run(clone, 'merge', '-q', '--ff-only', 'FETCH_HEAD');
      expect(run(clone, 'rev-parse', 'HEAD')).toBe(reverted);
      expect(() =>
        run(clone, 'merge-base', '--is-ancestor', fix, 'HEAD'),
      ).not.toThrow();

      const planPath = writePlan({
        replies: [
          {
            replyTo: 901,
            body: 'Fixed.',
            handled: ['PRRC_901'],
            resolve: true,
          },
        ],
      });

      // `round-finish` adopts on its own when sync reports the checkout is
      // already on the new remote head: never for a head it did not create.
      const [finished] = await cli(
        'round-finish',
        '7',
        planPath,
        '--snapshot-round',
        roundId,
      );
      expect(finished).toMatchObject({ phase: 'push', pushed: false });
      expect(finished['adopted']).toBeUndefined();
      expect(readState(paths.statePath)?.lastPush).toBeUndefined();
      expect(threadResolved('PRRT_901')).toBe(false);

      // Nor may an explicit `--adopt` authorize the resolution.
      const [refused] = await cli(
        'push',
        '7',
        '--adopt',
        '--snapshot-round',
        roundId,
      );
      expect(refused).toMatchObject({
        pushed: false,
        reason: expect.stringContaining('was not created in this checkout'),
      });
      expect(refused['adopted']).toBeUndefined();
      expect(readState(paths.statePath)?.lastPush).toBeUndefined();
      expect(threadResolved('PRRT_901')).toBe(false);

      // Nor may either recovery channel recommend the adoption just refused.
      const [plain] = await cli('push', '7', '--snapshot-round', roundId);
      expect(plain['adoptCommand']).toBeUndefined();
      const [skipped] = await cli('reply', '7', planPath);
      const [skip] = skipped['resolveSkipped'] as Array<
        Record<string, unknown>
      >;
      expect(skip).toMatchObject({ replyTo: 901, reason: 'not_pushed' });
      expect(skip['hint']).toBeUndefined();
      expect(threadResolved('PRRT_901')).toBe(false);
    });

    it('refuses a commit this checkout created in an earlier round', async () => {
      await cli(
        'prepare',
        '7',
        '--repo',
        'o/r',
        '--host',
        'ghe.example.com',
        '--in-place',
      );
      await cli('snapshot', '7');
      const paths = autofixPrPaths(clone, 7);

      // An earlier round commits a fix here and its push never lands. The
      // reflog entry git writes for it is dated then, and stays readable for
      // as long as the checkout lives.
      const earlier = commitFix(
        clone,
        'export const sum = (a, b) => a + b;\n',
        'An earlier round fix',
        '1700000000 +0000',
      );

      // The next round takes its snapshot on the unchanged PR head, so that
      // commit is a descendant of this snapshot head and was made in this
      // checkout: everything adoption asks of this round's own work but its
      // date.
      const [snap] = await cli('snapshot', '7');
      const roundId = snap['roundId'] as string;
      expect(snap['headSha']).not.toBe(earlier);

      // The earlier commit reaches the PR branch out of band.
      run(clone, 'push', '-q', 'origin', 'HEAD:refs/heads/feat');

      const planPath = writePlan({
        replies: [
          {
            replyTo: 901,
            body: 'Fixed.',
            handled: ['PRRC_901'],
            resolve: true,
          },
        ],
      });

      // `round-finish` must not adopt it automatically: its own sync does
      // report the checkout as already on the new remote head, and this
      // checkout did create that head — in a round whose threads are not the
      // ones this plan resolves.
      const [finished] = await cli(
        'round-finish',
        '7',
        planPath,
        '--snapshot-round',
        roundId,
      );
      expect(finished).toMatchObject({ phase: 'push', pushed: false });
      expect(finished['adopted']).toBeUndefined();
      expect(readState(paths.statePath)?.lastPush).toBeUndefined();
      expect(threadResolved('PRRT_901')).toBe(false);

      // Nor may an explicit `--adopt` authorize the resolution.
      const [refused] = await cli(
        'push',
        '7',
        '--adopt',
        '--snapshot-round',
        roundId,
      );
      expect(refused).toMatchObject({
        pushed: false,
        reason: expect.stringContaining('was not created in this checkout'),
      });
      expect(refused['adopted']).toBeUndefined();
      expect(readState(paths.statePath)?.lastPush).toBeUndefined();
      expect(threadResolved('PRRT_901')).toBe(false);

      // Nor may either recovery channel recommend the adoption just refused.
      const [plain] = await cli('push', '7', '--snapshot-round', roundId);
      expect(plain['adoptCommand']).toBeUndefined();
      const [skipped] = await cli('reply', '7', planPath);
      const [skip] = skipped['resolveSkipped'] as Array<
        Record<string, unknown>
      >;
      expect(skip).toMatchObject({ replyTo: 901, reason: 'not_pushed' });
      expect(skip['hint']).toBeUndefined();
      expect(threadResolved('PRRT_901')).toBe(false);
    });

    it('withholds the adoption offer from a superseded --snapshot-round', async () => {
      await cli(
        'prepare',
        '7',
        '--repo',
        'o/r',
        '--host',
        'ghe.example.com',
        '--in-place',
      );
      const [supersededSnap] = await cli('snapshot', '7');
      const superseded = supersededSnap['roundId'] as string;
      const [snap] = await cli('snapshot', '7');
      const roundId = snap['roundId'] as string;
      expect(roundId).not.toBe(superseded);
      const paths = autofixPrPaths(clone, 7);

      const fixSha = commitFix(
        clone,
        'export const sum = (a, b) => a + b;\n',
        'Fix off-by-one',
      );
      run(clone, 'push', '-q', 'origin', 'HEAD:refs/heads/feat');
      const [synced] = await cli('sync', '7');
      expect(synced).toMatchObject({
        moved: true,
        alreadyOnRemote: true,
        headSha: fixSha,
      });

      // A caller still holding the superseded round gets no command to
      // follow: the offer names the active round's id, so following it would
      // adopt this head for a round that did not produce it.
      const [stale] = await cli('push', '7', '--snapshot-round', superseded);
      expect(stale['pushed']).toBe(false);
      expect(stale['adoptCommand']).toBeUndefined();
      expect(String(stale['reason'])).toContain('superseded');
      expect(String(stale['reason'])).toContain(roundId);
      expect(readState(paths.statePath)?.lastPush).toBeUndefined();

      // Control: the same head, asked for by the active round, is offered.
      const [active] = await cli('push', '7', '--snapshot-round', roundId);
      expect(active['adoptCommand']).toBe(
        `qwen autofix-pr push 7 --adopt --snapshot-round ${roundId}`,
      );
    });

    it('names the round id in the unpushed-commit refusal, and following it resolves', async () => {
      await cli(
        'prepare',
        '7',
        '--repo',
        'o/r',
        '--host',
        'ghe.example.com',
        '--in-place',
      );
      const [snap] = await cli('snapshot', '7');
      const roundId = snap['roundId'] as string;

      // The round committed its fix, but nothing reached the PR branch yet.
      const fixSha = commitFix(
        clone,
        'export const sum = (a, b) => a + b;\n',
        'Fix off-by-one',
      );
      const [refused] = await cli(
        'push',
        '7',
        '--adopt',
        '--snapshot-round',
        roundId,
      );
      expect(refused).toMatchObject({
        pushed: false,
        reason: expect.stringContaining('not on the PR branch yet'),
      });
      // A recommendation without the round id would push without recording
      // `lastPush`, and `reply` would keep refusing with `not_pushed`.
      expect(String(refused['reason'])).toContain(
        `qwen autofix-pr push 7 --snapshot-round ${roundId}`,
      );
      // This refusal spells `--adopt` only to rule it out ("without --adopt"),
      // so it must not carry the offer field: a skill that keyed off the prose
      // would run the same refused `push --adopt` again and wedge.
      expect(refused['adoptCommand']).toBeUndefined();
      expect(run(bare, 'rev-parse', 'refs/heads/feat')).not.toBe(fixSha);

      const [pushed] = await cli('push', '7', '--snapshot-round', roundId);
      expect(pushed).toMatchObject({ pushed: true, sha: fixSha });

      const planPath = writePlan({
        replies: [
          {
            replyTo: 901,
            body: `Fixed in ${fixSha.slice(0, 7)}.`,
            handled: ['PRRC_901'],
            resolve: true,
          },
        ],
      });
      const [replied] = await cli('reply', '7', planPath);
      expect(replied).toMatchObject({
        resolvedThreads: ['PRRT_901'],
        resolveSkipped: [],
      });
      expect(threadResolved('PRRT_901')).toBe(true);
    });

    it('fails closed on every unsafe adoption attempt', async () => {
      const [prep] = await cli(
        'prepare',
        '7',
        '--repo',
        'o/r',
        '--host',
        'ghe.example.com',
      );
      const wt = prep['worktreePath'] as string;
      const [snap1] = await cli('snapshot', '7');
      const round1 = snap1['roundId'] as string;

      // 1. Missing --snapshot-round: this `reason` spells `--adopt` too.
      const [noRound] = await cli('push', '7', '--adopt');
      expect(noRound).toMatchObject({
        pushed: false,
        reason: expect.stringContaining('--snapshot-round'),
      });
      expect(noRound['adopted']).toBeUndefined();
      expect(noRound['adoptCommand']).toBeUndefined();

      // 2. Unchanged HEAD (no commit after snapshot).
      const [unchanged] = await cli(
        'push',
        '7',
        '--adopt',
        '--snapshot-round',
        round1,
      );
      expect(unchanged).toMatchObject({
        pushed: false,
        reason: expect.stringContaining('not advanced'),
      });

      // 3. Unpushed local commit: --adopt refuses and does NOT push.
      const localSha = commitFix(
        wt,
        'export const sum = (a, b) => a + b;\n',
        'Unpushed fix',
      );
      const [unpushed] = await cli(
        'push',
        '7',
        '--adopt',
        '--snapshot-round',
        round1,
      );
      expect(unpushed).toMatchObject({
        pushed: false,
        reason: expect.stringContaining('not on the PR branch yet'),
      });
      expect(run(bare, 'rev-parse', 'refs/heads/feat')).not.toBe(localSha);

      // 4. Stale --snapshot-round after a newer snapshot arrives.
      run(wt, 'push', '-q', 'origin', 'HEAD:refs/heads/feat');
      await cli('sync', '7');
      updateWorld((world) => {
        world.threads.push({
          id: 'PRRT_902',
          path: 'sum.js',
          line: 1,
          comments: [
            {
              id: 'PRRC_902',
              databaseId: 902,
              author: 'alice',
              authorAssociation: 'MEMBER',
              body: 'New thread on fix head.',
            },
          ],
        });
      });
      const [snap2] = await cli('snapshot', '7');
      const round2 = snap2['roundId'] as string;
      expect(round2).not.toBe(round1);
      const [staleRound] = await cli(
        'push',
        '7',
        '--adopt',
        '--snapshot-round',
        round1,
      );
      expect(staleRound).toMatchObject({
        pushed: false,
        reason: expect.stringContaining('does not match'),
      });

      // 5. Someone else's push fast-forwarded into an empty worktree must NOT
      // be adoptable (prevents closing a thread on an unrelated commit).
      const theirs = pushFromElsewhere('unrelated.txt', 'Unrelated README');
      const [syncedTheirs] = await cli('sync', '7');
      expect(syncedTheirs).toMatchObject({
        synced: true,
        headSha: theirs,
        moved: true,
      });
      expect(syncedTheirs['alreadyOnRemote']).toBeUndefined();
      const [refusedTheirs] = await cli(
        'push',
        '7',
        '--adopt',
        '--snapshot-round',
        round2,
      );
      expect(refusedTheirs).toMatchObject({
        pushed: false,
        reason: expect.stringContaining('was not already in this checkout'),
      });

      // 6. Branch rollback to an older commit must NOT be adoptable.
      const [snap3] = await cli('snapshot', '7');
      const round3 = snap3['roundId'] as string;
      const parentSha = run(wt, 'rev-parse', 'HEAD~1');
      run(bare, 'update-ref', 'refs/heads/feat', parentSha);
      run(bare, 'update-ref', 'refs/pull/7/head', parentSha);
      await cli('sync', '7');
      const [refusedRollback] = await cli(
        'push',
        '7',
        '--adopt',
        '--snapshot-round',
        round3,
      );
      expect(refusedRollback).toMatchObject({
        pushed: false,
        reason: expect.stringContaining('does not build on the round snapshot'),
      });
      expect(threadResolved('PRRT_901')).toBe(false);
      expect(threadResolved('PRRT_902')).toBe(false);
    });
  },
);
