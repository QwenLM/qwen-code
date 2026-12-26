/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// End-to-end API-budget witness for Slice 1 against real git and fake-gh.mjs:
// quantitatively verifies zero `gh auth status` calls, 1-point gate probes on
// quiet ticks, zero `gh` calls during backed-off ticks with `checkedRecently`
// preserved, check-free `reply` PR reads, and batched `nodes(ids: [...])`
// thread rechecks.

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
  utimesSync,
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
import { autofixPrPaths, readGateCursor, writeGateCursor } from './state.js';

const FAKE_GH = fileURLToPath(
  new URL('./__fixtures__/fake-gh.mjs', import.meta.url),
);

type Output = Record<string, unknown>;

describe.skipIf(process.platform === 'win32')(
  'autofix-pr Slice 1 API budget (real git + fake-gh)',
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

    const run = (cwd: string, ...args: string[]) =>
      execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    const prHead = () => run(bare, 'rev-parse', 'refs/heads/feat');

    const readWorld = () =>
      JSON.parse(readFileSync(worldPath, 'utf8')) as Record<string, unknown>;
    const updateWorld = (fn: (w: Record<string, unknown>) => void) => {
      const world = readWorld();
      fn(world);
      writeFileSync(worldPath, JSON.stringify(world, null, 2));
    };

    const ghLogEntries = () =>
      readFileSync(ghLog, 'utf8')
        .split('\n')
        .filter((line) => line !== '')
        .map(
          (line) =>
            JSON.parse(line) as { args: string[]; unsupported?: string },
        );
    const ghCalls = () => ghLogEntries().map((e) => e.args);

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

    beforeAll(() => {
      home = realpathSync(mkdtempSync(join(tmpdir(), 'autofix-budget-home-')));
      writeFileSync(
        join(home, '.gitconfig'),
        '[user]\n\tname = t\n\temail = t@example.com\n',
      );
    });
    afterAll(() => rmSync(home, { recursive: true, force: true }));

    beforeEach(() => {
      dir = realpathSync(mkdtempSync(join(tmpdir(), 'autofix-budget-')));
      for (const key of [
        'PATH',
        'HOME',
        'XDG_CONFIG_HOME',
        'GH_HOST',
        'GH_TOKEN',
        'GITHUB_TOKEN',
        'GH_ENTERPRISE_TOKEN',
        'GITHUB_ENTERPRISE_TOKEN',
        'REVIEW_IDENTITY_LOGIN',
        'GIT_CONFIG_GLOBAL',
        'GIT_CONFIG_NOSYSTEM',
        'QWEN_CODE_SESSION_ID',
        'QWEN_CODE_SERVE',
        'FAKE_GH_WORLD',
        'FAKE_GH_LOG',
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
      delete process.env['GIT_CONFIG_GLOBAL'];
      process.env['GIT_CONFIG_NOSYSTEM'] = '1';
      delete process.env['GH_HOST'];
      delete process.env['GH_TOKEN'];
      delete process.env['GITHUB_TOKEN'];
      delete process.env['GH_ENTERPRISE_TOKEN'];
      delete process.env['GITHUB_ENTERPRISE_TOKEN'];
      // A configured review identity drops `viewer` from the query and adds a
      // permission read, so the call-count pins must not see the runner's own.
      delete process.env['REVIEW_IDENTITY_LOGIN'];
      process.env['QWEN_CODE_SESSION_ID'] = 'session-a';
      delete process.env['QWEN_CODE_SERVE'];

      const src = join(dir, 'src');
      run(dir, 'init', '-q', '-b', 'main', src);
      writeFileSync(
        join(src, 'sum.js'),
        'export const sum = (a, b) => a + b;\n',
      );
      run(src, 'add', '.');
      run(src, 'commit', '-q', '-m', 'Initial');

      bare = join(dir, 'remote.git');
      run(dir, 'clone', '-q', '--bare', src, bare);
      run(src, 'checkout', '-q', '-b', 'feat');
      writeFileSync(
        join(src, 'sum.js'),
        'export const sum = (a, b) => a - b;\n',
      );
      run(src, 'commit', '-q', '-am', 'Add feat');
      run(src, 'push', '-q', bare, 'feat');
      const head = prHead();
      run(bare, 'update-ref', 'refs/pull/7/head', head);

      clone = join(dir, 'clone');
      run(dir, 'clone', '-q', bare, clone);
      process.chdir(clone);

      worldPath = join(dir, 'world.json');
      ghLog = join(dir, 'gh.log');
      writeFileSync(ghLog, '');
      process.env['FAKE_GH_WORLD'] = worldPath;
      process.env['FAKE_GH_LOG'] = ghLog;
      writeFileSync(
        worldPath,
        JSON.stringify(
          {
            bare,
            host: 'ghe.example.com',
            owner: 'o',
            repo: 'r',
            viewer: 'me',
            defaultBranch: 'main',
            permissions: { me: 'admin' },
            pr: {
              number: 7,
              state: 'OPEN',
              title: 'Feat',
              headRefName: 'feat',
              baseRefName: 'main',
              author: 'me',
              mergeable: 'MERGEABLE',
            },
            runs: [
              {
                id: 11,
                sha: head,
                workflow: 'CI',
                workflowId: 1,
                jobs: [
                  {
                    id: 110,
                    name: 'test',
                    status: 'COMPLETED',
                    conclusion: 'SUCCESS',
                  },
                ],
              },
            ],
            comments: [],
            reviews: [],
            threads: [
              {
                id: 'T1',
                path: 'sum.js',
                line: 1,
                comments: [
                  {
                    id: 'PRRC_501',
                    databaseId: 501,
                    author: 'alice',
                    authorAssociation: 'MEMBER',
                    body: 'Fix #1',
                  },
                ],
              },
              {
                id: 'T2',
                path: 'sum.js',
                line: 1,
                comments: [
                  {
                    id: 'PRRC_502',
                    databaseId: 502,
                    author: 'alice',
                    authorAssociation: 'MEMBER',
                    body: 'Fix #2',
                  },
                ],
              },
              {
                id: 'T3',
                path: 'sum.js',
                line: 1,
                comments: [
                  {
                    id: 'PRRC_503',
                    databaseId: 503,
                    author: 'alice',
                    authorAssociation: 'MEMBER',
                    body: 'Fix #3',
                  },
                ],
              },
            ],
            nextId: 1000,
          },
          null,
          2,
        ),
      );
    });

    afterEach(() => {
      process.chdir(savedCwd);
      setGhHost(undefined);
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(dir, { recursive: true, force: true });
    });

    it('cuts auth status to 0, skips checks and batches 3 resolve rechecks in reply, uses 1-pt probes on quiet gates, and makes 0 gh calls when backed off while keeping checkedRecently true', async () => {
      // 1. Prepare, schedule, sync, snapshot, fix commit, push
      const [prep] = await cli(
        'prepare',
        '7',
        '--repo',
        'o/r',
        '--host',
        'ghe.example.com',
      );
      const worktree = prep['worktreePath'] as string;
      const [sched] = await cli('schedule', '7');
      const taskId = sched['task'] as string;
      await cli('sync', '7', '--task', taskId);
      const [snap] = await cli('snapshot', '7', '--task', taskId);
      const roundId = snap['roundId'] as string;

      writeFileSync(
        join(worktree, 'sum.js'),
        'export const sum = (a, b) => a + b;\n',
      );
      run(worktree, 'commit', '-q', '-am', 'Fix sum');
      expect(
        await cli('push', '7', '--task', taskId, '--snapshot-round', roundId),
      ).toMatchObject([{ pushed: true }]);
      const fixedSha = prHead();
      updateWorld((w) => {
        (w['runs'] as unknown[]).push({
          id: 12,
          sha: fixedSha,
          workflow: 'CI',
          workflowId: 1,
          jobs: [
            {
              id: 120,
              name: 'test',
              status: 'COMPLETED',
              conclusion: 'SUCCESS',
            },
          ],
        });
      });

      // 2. Reply resolving 3 threads: verify check-free PR query + 1 batched nodes(ids) call!
      const beforeReply = ghCalls().length;
      const planPath = join(clone, '.qwen', 'tmp', 'autofix-pr-7-plan.json');
      writeFileSync(
        planPath,
        JSON.stringify({
          replies: [
            {
              replyTo: 501,
              body: 'Fixed #1.',
              handled: ['PRRC_501'],
              resolve: true,
            },
            {
              replyTo: 502,
              body: 'Fixed #2.',
              handled: ['PRRC_502'],
              resolve: true,
            },
            {
              replyTo: 503,
              body: 'Fixed #3.',
              handled: ['PRRC_503'],
              resolve: true,
            },
          ],
          summary: { body: 'Fixed all 3 threads.' },
        }),
      );
      const [replyOut] = await cli('reply', '7', planPath, '--task', taskId);
      expect(replyOut).toMatchObject({
        resolvedThreads: ['T1', 'T2', 'T3'],
        resolveSkipped: [],
      });

      const replyCalls = ghCalls().slice(beforeReply);
      // 0 auth status calls
      expect(
        replyCalls.filter((a) => a[0] === 'auth' && a[1] === 'status'),
      ).toEqual([]);
      // PR read query in reply omitted commits / statusCheckRollup / checkSuites!
      const replyPrRead = replyCalls.find((a) =>
        a.some((arg) => arg.includes('pullRequest(number: $number)')),
      );
      expect(replyPrRead).toBeDefined();
      const replyPrQuery = replyPrRead!.find((arg) =>
        arg.startsWith('query='),
      )!;
      expect(replyPrQuery).not.toContain('statusCheckRollup');
      expect(replyPrQuery).not.toContain('checkSuites');
      expect(replyPrQuery).not.toContain('commits(');
      // 3 resolve candidates -> 1 single batched nodes(ids: $ids) GraphQL read (0 serial node(id) calls)!
      const recheckReads = replyCalls.filter((a) =>
        a.some((arg) => arg.includes('PullRequestReviewThread')),
      );
      expect(recheckReads).toHaveLength(1);
      expect(
        recheckReads[0]!.filter((arg) => arg.startsWith('ids[]=')),
      ).toEqual(['ids[]=T1', 'ids[]=T2', 'ids[]=T3']);

      // 3. Gate cold start + quiet probe + idle backoff with GH_ENTERPRISE_TOKEN set (0 auth token spawns!)
      process.env['GH_ENTERPRISE_TOKEN'] = 'tok_test_ghe';
      const gateArgs = [
        'snapshot',
        '7',
        '--gate',
        '--repo',
        'o/r',
        '--host',
        'ghe.example.com',
        '--session',
        'session-a',
        '--task',
        taskId,
      ];

      // Tick 1 (cold start): Stage 2 full PR_QUERY establishes probeFingerprint, 0 auth spawns.
      const beforeGate1 = ghCalls().length;
      expect(await cli(...gateArgs)).toEqual([]);
      const gate1Calls = ghCalls().slice(beforeGate1);
      expect(gate1Calls).toHaveLength(1);
      expect(gate1Calls[0]!.some((a) => a.includes('viewer { login }'))).toBe(
        true,
      );

      // Tick 2 (quiet #1): Stage 1 1-point probe ONLY (0 full PR_QUERY, 0 auth calls)!
      const beforeGate2 = ghCalls().length;
      expect(await cli(...gateArgs)).toEqual([]);
      const gate2Calls = ghCalls().slice(beforeGate2);
      expect(gate2Calls).toHaveLength(1);
      const probeQuery = gate2Calls[0]!.find((a) => a.startsWith('query='))!;
      expect(probeQuery).not.toContain('viewer { login }');
      expect(probeQuery).toContain('comments(last: 100)');

      // Tick 3 (quiet #2): Stage 1 probe sets 4m backoff window!
      const beforeGate3 = ghCalls().length;
      expect(await cli(...gateArgs)).toEqual([]);
      expect(ghCalls().slice(beforeGate3)).toHaveLength(1);
      const paths = autofixPrPaths(clone, 7);
      const cursorAfterQuiet2 = readGateCursor(paths.gatePath)!;
      expect(cursorAfterQuiet2.backoff?.quietStreak).toBe(2);

      // Tick 4 (inside 4m backoff window): 0 gh calls, AND checkedPath refreshed -> status sees checkedRecently: true!
      const staleTime = new Date(Date.now() - 10 * 60_000);
      utimesSync(paths.checkedPath, staleTime, staleTime);
      const beforeGate4 = ghCalls().length;
      expect(await cli(...gateArgs)).toEqual([]);
      expect(ghCalls().slice(beforeGate4)).toEqual([]);

      const [statusOut] = await cli('status', '7');
      expect(statusOut).toMatchObject({
        watches: [{ pr: 7, checkedRecently: true }],
      });

      // Tick 5 (simulate backoff elapsed, new comment arrives): wakes immediately!
      writeGateCursor(paths.gatePath, {
        ...cursorAfterQuiet2,
        backoff: {
          ...cursorAfterQuiet2.backoff!,
          nextRemoteCheckAt: new Date(Date.now() - 1_000).toISOString(),
        },
      });
      updateWorld((w) => {
        (w['comments'] as unknown[]).push({
          id: 'IC_WAKE',
          databaseId: 888,
          author: 'alice',
          authorAssociation: 'MEMBER',
          body: 'One more tweak please',
        });
      });
      expect(await cli(...gateArgs)).toMatchObject([
        { action: 'fix', events: [{ type: 'issue_comment', id: 'IC_WAKE' }] },
      ]);

      // Entire session: ZERO `gh auth status` calls and ZERO unsupported fake-gh calls!
      expect(ghLogEntries().filter((e) => e.unsupported !== undefined)).toEqual(
        [],
      );
      expect(
        ghCalls().filter((a) => a[0] === 'auth' && a[1] === 'status'),
      ).toEqual([]);
    });

    it('degrades cleanly to legacy GraphQL queries on older GHES instances rejecting probe fields across gate, snapshot, and reply', async () => {
      updateWorld((w) => {
        w['unsupportedFields'] = [
          'checkRunCountsByState',
          'statusContextCountsByState',
          'totalCount',
          'updatedAt',
        ];
      });
      process.env['GH_ENTERPRISE_TOKEN'] = 'tok_test_ghe';

      const [prep] = await cli(
        'prepare',
        '7',
        '--repo',
        'o/r',
        '--host',
        'ghe.example.com',
      );
      const worktree = prep['worktreePath'] as string;
      const [sched] = await cli('schedule', '7');
      const taskId = sched['task'] as string;
      await cli('sync', '7', '--task', taskId);

      // Round snapshot falls back from PR_QUERY to PR_QUERY_LEGACY and succeeds.
      const [snap] = await cli('snapshot', '7', '--task', taskId);
      const roundId = snap['roundId'] as string;
      expect(roundId).toBeTruthy();

      const gateArgs = [
        'snapshot',
        '7',
        '--gate',
        '--repo',
        'o/r',
        '--host',
        'ghe.example.com',
        '--session',
        'session-a',
        '--task',
        taskId,
      ];

      // Cold-start gate: PR_QUERY rejected -> PR_QUERY_LEGACY succeeds, reports initial threads, and persists legacySchema: true.
      expect(await cli(...gateArgs)).toMatchObject([
        {
          action: 'fix',
          events: [
            { type: 'review_thread', threadId: 'T1' },
            { type: 'review_thread', threadId: 'T2' },
            { type: 'review_thread', threadId: 'T3' },
          ],
        },
      ]);
      const paths = autofixPrPaths(clone, 7);
      const cursor = readGateCursor(paths.gatePath)!;
      expect(cursor.legacySchema).toBe(true);
      expect(cursor.probeFingerprint).toBeUndefined();

      // Tick 2: skips Stage 1 probe AND sends PR_QUERY_LEGACY directly (1 call, 0 rejected calls!).
      const beforeTick2 = ghCalls().length;
      expect(await cli(...gateArgs)).toEqual([]);
      const tick2Calls = ghCalls().slice(beforeTick2);
      expect(tick2Calls).toHaveLength(1);
      const tick2Query = tick2Calls[0]!.find((a) => a.startsWith('query='))!;
      expect(tick2Query).not.toContain('checkRunCountsByState');
      expect(tick2Query).not.toContain('totalCount');

      // New comment still wakes on legacy schema!
      updateWorld((w) => {
        (w['comments'] as unknown[]).push({
          id: 'IC_LEGACY_WAKE',
          databaseId: 889,
          author: 'alice',
          authorAssociation: 'MEMBER',
          body: 'Legacy host comment',
        });
      });
      expect(await cli(...gateArgs)).toMatchObject([
        {
          action: 'fix',
          events: [{ type: 'issue_comment', id: 'IC_LEGACY_WAKE' }],
        },
      ]);

      // Push + reply (check-free PR_REPLY_QUERY -> PR_REPLY_QUERY_LEGACY) also succeeds!
      writeFileSync(
        join(worktree, 'sum.js'),
        'export const sum = (a, b) => a + b;\n',
      );
      run(worktree, 'commit', '-q', '-am', 'Fix on legacy GHES');
      expect(
        await cli('push', '7', '--task', taskId, '--snapshot-round', roundId),
      ).toMatchObject([{ pushed: true }]);
      const planPath = join(clone, '.qwen', 'tmp', 'autofix-pr-7-legacy.json');
      writeFileSync(
        planPath,
        JSON.stringify({
          replies: [
            {
              replyTo: 501,
              body: 'Fixed on legacy host.',
              handled: ['PRRC_501'],
              resolve: true,
            },
          ],
        }),
      );
      const [replyOut] = await cli('reply', '7', planPath, '--task', taskId);
      expect(replyOut).toMatchObject({
        resolvedThreads: ['T1'],
        resolveSkipped: [],
      });
    });
  },
);
