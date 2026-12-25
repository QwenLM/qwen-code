/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// End-to-end integration tests for Watch & Fix Slice 2 against real git and
// fake-gh.mjs:
// 1. Trusted bot placeholder ignored -> in-place edit to Findings wakes
//    `snapshot --gate` once -> quiet after -> Round 2 in-place edit wakes
//    again and `reply` advances `commentRevisions` without duplicating IDs.
// 2. Repeated `PRRT_` `needsHuman` across 6 rounds stays at 1 item (never 6)
//    and clears automatically once the thread is resolved.
// 3. `settings.json` `autofixPr` profile wires `defaultInstructions`,
//    `auditOnStart` (`proactiveAuditDue`), `maxPushes` (push #21 allowed when
//    configured > 20), `autoCompressRecommended`, and `ciNoiseHints`.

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

type Output = Record<string, unknown>;

describe.skipIf(process.platform === 'win32')(
  'autofix-pr Slice 2 (real git + fake-gh)',
  { timeout: 60_000 },
  () => {
    let home: string;
    let dir: string;
    let qwenHome: string;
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
      home = realpathSync(mkdtempSync(join(tmpdir(), 'autofix-s2-home-')));
      writeFileSync(
        join(home, '.gitconfig'),
        '[user]\n\tname = t\n\temail = t@example.com\n',
      );
    });
    afterAll(() => rmSync(home, { recursive: true, force: true }));

    beforeEach(() => {
      dir = realpathSync(mkdtempSync(join(tmpdir(), 'autofix-s2-')));
      qwenHome = join(dir, 'qwen-home');
      mkdirSync(qwenHome);
      for (const key of [
        'PATH',
        'HOME',
        'QWEN_HOME',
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
        'QWEN_AUTOFIX_PR_DEFAULT_INSTRUCTIONS',
        'QWEN_AUTOFIX_PR_AUDIT_ON_START',
        'QWEN_AUTOFIX_PR_MAX_PUSHES',
        'QWEN_AUTOFIX_PR_AUTO_COMPRESS_CONTEXT_RATIO',
        'QWEN_AUTOFIX_PR_TRUSTED_BOT_REPORT_MARKERS',
        'QWEN_AUTOFIX_PR_CONTEXT_RATIO',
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
      process.env['QWEN_HOME'] = qwenHome;
      process.env['XDG_CONFIG_HOME'] = join(home, '.config');
      delete process.env['GIT_CONFIG_GLOBAL'];
      process.env['GIT_CONFIG_NOSYSTEM'] = '1';
      delete process.env['GH_HOST'];
      delete process.env['GH_TOKEN'];
      delete process.env['GITHUB_TOKEN'];
      delete process.env['GH_ENTERPRISE_TOKEN'];
      delete process.env['GITHUB_ENTERPRISE_TOKEN'];
      delete process.env['REVIEW_IDENTITY_LOGIN'];
      delete process.env['QWEN_CODE_SERVE'];
      delete process.env['QWEN_AUTOFIX_PR_DEFAULT_INSTRUCTIONS'];
      delete process.env['QWEN_AUTOFIX_PR_AUDIT_ON_START'];
      delete process.env['QWEN_AUTOFIX_PR_MAX_PUSHES'];
      delete process.env['QWEN_AUTOFIX_PR_AUTO_COMPRESS_CONTEXT_RATIO'];
      delete process.env['QWEN_AUTOFIX_PR_TRUSTED_BOT_REPORT_MARKERS'];
      delete process.env['QWEN_AUTOFIX_PR_CONTEXT_RATIO'];
      process.env['QWEN_CODE_SESSION_ID'] = 'session-s2';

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
            viewer: 'alice',
            defaultBranch: 'main',
            permissions: { alice: 'admin' },
            pr: {
              number: 7,
              headRefName: 'feat',
              baseRefName: 'main',
              state: 'OPEN',
              isDraft: false,
              title: 'Slice 2 test PR',
              author: 'alice',
              mergeable: 'MERGEABLE',
              updatedAt: '2026-12-15T01:00:00Z',
            },
            runs: [],
            threads: [],
            reviews: [],
            comments: [],
          },
          null,
          2,
        ),
      );
    });

    afterEach(() => {
      process.chdir(savedCwd);
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(dir, { recursive: true, force: true });
    });

    it('wakes snapshot --gate when a bot placeholder comment is edited in place to Findings, stays silent after, and handles Round 2 edits cleanly', async () => {
      await cli('prepare', '7', '--repo', 'o/r', '--host', 'ghe.example.com');

      // Seed a running /verify-pr placeholder + a patrol noise comment.
      updateWorld((w) => {
        w['comments'] = [
          {
            id: 'IC_patrol',
            databaseId: 100,
            author: 'qwen-code-bot[bot]',
            authorType: 'Bot',
            authorAssociation: 'NONE',
            body: '<!-- td-patrol-ci-fail: sha=abc -->\nPatrol recorded red CI.',
            updatedAt: '2026-12-15T01:00:00Z',
          },
          {
            id: 'IC_verify',
            databaseId: 101,
            author: 'qwen-code-bot[bot]',
            authorType: 'Bot',
            authorAssociation: 'NONE',
            body: '<!-- qwen-triage:verify -->\n<!-- qwen-triage:verify-state=running -->\n<!-- qwen-triage:verify-run=501 -->\n\n🔬 Sandboxed verification is running...',
            updatedAt: '2026-12-15T01:01:00Z',
          },
        ];
        (w['pr'] as Record<string, unknown>)['updatedAt'] =
          '2026-12-15T01:01:00Z';
      });

      // Placeholder and patrol comments must keep gate completely silent.
      expect(
        await cli(
          'snapshot',
          '7',
          '--gate',
          '--repo',
          'o/r',
          '--host',
          'ghe.example.com',
        ),
      ).toEqual([]);

      // Bot edits IC_verify in-place to Round 1 Findings report.
      updateWorld((w) => {
        const comments = w['comments'] as Array<Record<string, unknown>>;
        comments[1]['body'] =
          '<!-- qwen-triage:verify -->\n<!-- qwen-triage:verify-run=501 -->\n<!-- qwen-triage:verify-substantive -->\n<!-- qwen-triage:verify-verdict=failed:findings -->\n\n## Findings\n- FAIL: sum subtracts instead of adds';
        comments[1]['updatedAt'] = '2026-12-15T01:05:00Z';
        (w['pr'] as Record<string, unknown>)['updatedAt'] =
          '2026-12-15T01:05:00Z';
      });

      // Gate wakes with IC_verify.
      const wake1 = await cli(
        'snapshot',
        '7',
        '--gate',
        '--repo',
        'o/r',
        '--host',
        'ghe.example.com',
      );
      expect(wake1).toHaveLength(1);
      expect(wake1[0]).toMatchObject({
        action: 'fix',
        events: [
          expect.objectContaining({
            type: 'issue_comment',
            id: 'IC_verify',
            trust: 'bot',
          }),
        ],
      });

      // Re-polling with no new edit stays silent (no loop).
      expect(
        await cli(
          'snapshot',
          '7',
          '--gate',
          '--repo',
          'o/r',
          '--host',
          'ghe.example.com',
        ),
      ).toEqual([]);

      // Round handles IC_verify via `reply --no-post`, recording its revision.
      const plan1 = join(dir, 'plan1.json');
      writeFileSync(plan1, JSON.stringify({ handled: ['IC_verify'] }));
      const reply1 = await cli('reply', '7', plan1, '--no-post');
      expect(reply1[0]).toMatchObject({ handledCommentIds: 1 });
      const paths = autofixPrPaths(clone, 7);
      const stateAfter1 = readState(paths.statePath)!;
      expect(stateAfter1.handledCommentIds).toEqual(['IC_verify']);
      expect(stateAfter1.commentRevisions?.['IC_verify']).toMatch(
        /^2026-12-15T01:05:00Z:[0-9a-f]{16}$/,
      );

      // Gate still quiet after round handled Round 1.
      expect(
        await cli(
          'snapshot',
          '7',
          '--gate',
          '--repo',
          'o/r',
          '--host',
          'ghe.example.com',
        ),
      ).toEqual([]);

      // Bot edits the SAME IC_verify comment in-place with Round 2 Findings.
      updateWorld((w) => {
        const comments = w['comments'] as Array<Record<string, unknown>>;
        comments[1]['body'] =
          '<!-- qwen-triage:verify -->\n<!-- qwen-triage:verify-run=502 -->\n<!-- qwen-triage:verify-substantive -->\n<!-- qwen-triage:verify-verdict=failed:findings -->\n\n## Findings\n- FAIL: round 2 edge case';
        comments[1]['updatedAt'] = '2026-12-15T01:20:00Z';
        (w['pr'] as Record<string, unknown>)['updatedAt'] =
          '2026-12-15T01:20:00Z';
      });

      // Gate wakes AGAIN even though IC_verify is already in handledCommentIds.
      const wake2 = await cli(
        'snapshot',
        '7',
        '--gate',
        '--repo',
        'o/r',
        '--host',
        'ghe.example.com',
      );
      expect(wake2).toHaveLength(1);
      expect(wake2[0]).toMatchObject({
        action: 'fix',
        events: [
          expect.objectContaining({
            type: 'issue_comment',
            id: 'IC_verify',
            trust: 'bot',
          }),
        ],
      });

      // Round 2 reply handles the new revision without duplicating IC_verify.
      const reply2 = await cli('reply', '7', plan1, '--no-post');
      expect(reply2[0]).toMatchObject({ handledCommentIds: 1 });
      const stateAfter2 = readState(paths.statePath)!;
      expect(stateAfter2.handledCommentIds).toEqual(['IC_verify']);
      expect(stateAfter2.commentRevisions?.['IC_verify']).toMatch(
        /^2026-12-15T01:20:00Z:[0-9a-f]{16}$/,
      );

      // Final poll with no further edit is silent.
      expect(
        await cli(
          'snapshot',
          '7',
          '--gate',
          '--repo',
          'o/r',
          '--host',
          'ghe.example.com',
        ),
      ).toEqual([]);
    });

    it('deduplicates repeated PRRT_ needsHuman entries across 6 rounds and clears them once resolved', async () => {
      const [prep] = await cli(
        'prepare',
        '7',
        '--repo',
        'o/r',
        '--host',
        'ghe.example.com',
      );
      const wt = String(prep['worktreePath']);
      const paths = autofixPrPaths(clone, 7);

      updateWorld((w) => {
        w['threads'] = [
          {
            id: 'PRRT_kwDOPB-92c7CqOVI',
            path: 'sum.js',
            line: 1,
            isResolved: false,
            comments: [
              {
                id: 'PRRC_201',
                databaseId: 201,
                author: 'bob',
                authorAssociation: 'MEMBER',
                body: 'Should we preserve subtraction for legacy callers?',
              },
            ],
          },
        ];
      });

      for (let round = 1; round <= 6; round += 1) {
        writeFileSync(
          join(wt, 'sum.js'),
          `export const sum = (a, b) => a + b + ${round - round}; // r${round}\n`,
        );
        run(wt, 'commit', '-q', '-am', `Round ${round}`);
        await cli('push', '7');
        const planPath = join(dir, `nh-plan-${round}.json`);
        writeFileSync(
          planPath,
          JSON.stringify({
            needsHuman: [
              `PRRT_kwDOPB-92c7CqOVI: awaiting owner decision (round ${round})`,
            ],
          }),
        );
        await cli('reply', '7', planPath, '--no-post');
        const st = readState(paths.statePath)!;
        expect(st.needsHuman).toHaveLength(1);
        expect(st.needsHuman?.[0]?.text).toContain(`round ${round}`);
      }

      // Resolve the thread on GitHub and take a snapshot: needsHuman clears.
      updateWorld((w) => {
        const threads = w['threads'] as Array<Record<string, unknown>>;
        threads[0]['isResolved'] = true;
      });
      await cli('snapshot', '7');
      expect(readState(paths.statePath)?.needsHuman).toEqual([]);
    });

    it('applies watch profile defaults (defaultInstructions, auditOnStart, maxPushes > 20, autoCompressRecommended, ciNoiseHints)', async () => {
      writeFileSync(
        join(qwenHome, 'settings.json'),
        JSON.stringify({
          autofixPr: {
            defaultInstructions: 'Always verify unit tests before pushing.',
            auditOnStart: true,
            maxPushes: 25,
            autoCompressContextRatio: 0.55,
          },
        }),
        'utf8',
      );

      const [prep] = await cli(
        'prepare',
        '7',
        '--repo',
        'o/r',
        '--host',
        'ghe.example.com',
      );
      const wt = String(prep['worktreePath']);
      const [sched] = await cli('schedule', '7', '--every', '5');
      const taskId = String(sched['task']);

      const paths = autofixPrPaths(clone, 7);
      const scheduledState = readState(paths.statePath)!;
      expect(scheduledState.watch?.instructions).toBe(
        'Always verify unit tests before pushing.',
      );
      expect(scheduledState.auditOnStart).toBe(true);
      expect(scheduledState.maxPushes).toBe(25);

      // Round 1 with no failing checks/comments emits proactiveAuditDue + autoCompressRecommended.
      const [begin1] = await cli(
        'round-begin',
        '7',
        '--task',
        taskId,
        '--context-ratio',
        '0.6',
      );
      expect(begin1).toMatchObject({
        action: 'wait',
        proactiveAuditDue: true,
        autoCompressRecommended: {
          threshold: 0.55,
          recommended: true,
          contextRatio: 0.6,
        },
        watch: expect.objectContaining({
          maxPushes: 25,
          auditOnStart: true,
        }),
      });

      // Status also reports effective maxPushes = 25.
      const [statusOut] = await cli('status', '7');
      expect(statusOut).toMatchObject({
        watches: [expect.objectContaining({ maxPushes: 25 })],
      });

      // Push #21 succeeds when maxPushes = 25 (would have stopped at 20).
      writeState(paths.statePath, { ...scheduledState, pushCount: 20 });
      writeFileSync(
        join(wt, 'sum.js'),
        'export const sum = (a, b) => a + b; // push 21\n',
      );
      run(wt, 'commit', '-q', '-am', 'Push 21');
      const [push21] = await cli('push', '7', '--task', taskId);
      expect(push21).toMatchObject({
        pushed: true,
        pushes: 21,
        maxPushes: 25,
      });

      // Push #26 stops cleanly at configured maxPushes = 25.
      const after21 = readState(paths.statePath)!;
      writeState(paths.statePath, { ...after21, pushCount: 25 });
      writeFileSync(
        join(wt, 'sum.js'),
        'export const sum = (a, b) => a + b; // push 26\n',
      );
      run(wt, 'commit', '-q', '-am', 'Push 26');
      const [push26] = await cli('push', '7', '--task', taskId);
      expect(push26).toMatchObject({
        pushed: false,
        action: 'stop',
        pushes: 25,
        maxPushes: 25,
      });

      // Known CI noise check produces ciNoiseHints on round-begin.
      const head = prHead();
      updateWorld((w) => {
        w['runs'] = [
          {
            id: 901,
            workflowId: 1,
            workflow: 'Lint & Static',
            sha: head,
            jobs: [
              {
                id: 9011,
                name: 'Check lint gate freshness',
                status: 'COMPLETED',
                conclusion: 'FAILURE',
                log: 'Check lint gate freshness failed: merge main first\n',
              },
              {
                id: 9012,
                name: 'Host load gate',
                status: 'COMPLETED',
                conclusion: 'FAILURE',
                log: 'Host load gate exceeded\n',
              },
            ],
          },
        ];
      });
      const [beginNoise] = await cli('round-begin', '7', '--task', taskId);
      expect(beginNoise['proactiveAuditDue']).toBeUndefined();
      expect(beginNoise['ciNoiseHints']).toEqual([
        expect.objectContaining({
          check: 'Check lint gate freshness',
          kind: 'lint_gate_freshness',
          recommendation: 'merge_base',
        }),
        expect.objectContaining({
          check: 'Host load gate',
          kind: 'host_load_gate',
          recommendation: 'rerun_or_wait',
        }),
      ]);
    });

    it('does not freeze environment-derived policy overrides into durable state', async () => {
      process.env['QWEN_AUTOFIX_PR_MAX_PUSHES'] = '100';
      process.env['QWEN_AUTOFIX_PR_AUDIT_ON_START'] = 'true';
      await cli('prepare', '7', '--repo', 'o/r', '--host', 'ghe.example.com');
      const [sched] = await cli('schedule', '7', '--every', '5');
      const paths = autofixPrPaths(clone, 7);
      const state = readState(paths.statePath)!;
      expect(state.maxPushes).toBeUndefined();
      expect(state.auditOnStart).toBeUndefined();
      const [begin] = await cli(
        'round-begin',
        '7',
        '--task',
        String(sched['task']),
      );
      expect(begin).toMatchObject({
        proactiveAuditDue: true,
        watch: expect.objectContaining({ maxPushes: 100, auditOnStart: true }),
      });
    });

    it('records the round snapshot revision when a bot edits again before reply', async () => {
      await cli('prepare', '7', '--repo', 'o/r', '--host', 'ghe.example.com');
      updateWorld((w) => {
        w['comments'] = [
          {
            id: 'IC_verify',
            databaseId: 102,
            author: 'qwen-code-bot[bot]',
            authorType: 'Bot',
            authorAssociation: 'NONE',
            body: '<!-- qwen-triage:verify -->\n<!-- qwen-triage:verify-substantive -->\n<!-- qwen-triage:verify-verdict=failed:findings -->\n\n## Findings\n- FAIL: round read R1',
            updatedAt: '2026-12-15T01:05:00Z',
          },
        ];
        (w['pr'] as Record<string, unknown>)['updatedAt'] =
          '2026-12-15T01:05:00Z';
      });
      const [roundSnap] = await cli('snapshot', '7');
      expect(roundSnap).toMatchObject({ action: 'fix' });
      const paths = autofixPrPaths(clone, 7);
      const snapshotFile = JSON.parse(
        readFileSync(paths.snapshotPath, 'utf8'),
      ) as { commentRevisions?: Record<string, string> };
      expect(snapshotFile.commentRevisions?.['IC_verify']).toMatch(
        /^2026-12-15T01:05:00Z:[0-9a-f]{16}$/,
      );

      // Bot edits in place again before reply fetches the PR (R2).
      updateWorld((w) => {
        const comments = w['comments'] as Array<Record<string, unknown>>;
        comments[0]['body'] =
          '<!-- qwen-triage:verify -->\n<!-- qwen-triage:verify-substantive -->\n<!-- qwen-triage:verify-verdict=failed:findings -->\n\n## Findings\n- FAIL: live edit R2';
        comments[0]['updatedAt'] = '2026-12-15T01:10:00Z';
        (w['pr'] as Record<string, unknown>)['updatedAt'] =
          '2026-12-15T01:10:00Z';
      });
      const plan = join(dir, 'plan-round-rev.json');
      writeFileSync(plan, JSON.stringify({ handled: ['IC_verify'] }));
      await cli('reply', '7', plan, '--no-post');
      const state = readState(paths.statePath)!;
      // Watermark stays at the round's R1 revision, so R2 wakes the next poll.
      expect(state.commentRevisions?.['IC_verify']).toMatch(
        /^2026-12-15T01:05:00Z:[0-9a-f]{16}$/,
      );
      const [after] = await cli('snapshot', '7');
      expect(after).toMatchObject({
        action: 'fix',
        events: 1,
        eventTypes: ['issue_comment'],
      });
    });

    it('degrades cleanly on older GHES hosts rejecting comment updatedAt in gate and reply queries', async () => {
      await cli('prepare', '7', '--repo', 'o/r', '--host', 'ghe.example.com');
      updateWorld((w) => {
        w['unsupportedFields'] = ['updatedAt'];
        w['comments'] = [
          {
            id: 'IC_verify',
            databaseId: 102,
            author: 'qwen-code-bot[bot]',
            authorType: 'Bot',
            authorAssociation: 'NONE',
            body: '<!-- qwen-triage:verify -->\n<!-- qwen-triage:verify-substantive -->\n<!-- qwen-triage:verify-verdict=failed:findings -->\n\n## Findings\n- FAIL: legacy schema report',
            updatedAt: '2026-12-15T01:05:00Z',
          },
        ];
        (w['pr'] as Record<string, unknown>)['updatedAt'] =
          '2026-12-15T01:05:00Z';
      });

      const wake = await cli(
        'snapshot',
        '7',
        '--gate',
        '--repo',
        'o/r',
        '--host',
        'ghe.example.com',
      );
      expect(wake).toHaveLength(1);
      expect(wake[0]).toMatchObject({
        action: 'fix',
        events: [
          expect.objectContaining({
            type: 'issue_comment',
            id: 'IC_verify',
            trust: 'bot',
          }),
        ],
      });
      expect(
        await cli(
          'snapshot',
          '7',
          '--gate',
          '--repo',
          'o/r',
          '--host',
          'ghe.example.com',
        ),
      ).toEqual([]);

      const plan = join(dir, 'plan-legacy.json');
      writeFileSync(plan, JSON.stringify({ handled: ['IC_verify'] }));
      const replied = await cli('reply', '7', plan, '--no-post');
      expect(replied[0]).toMatchObject({ handledCommentIds: 1 });
      const state = readState(autofixPrPaths(clone, 7).statePath)!;
      expect(state.handledCommentIds).toEqual(['IC_verify']);
      expect(state.commentRevisions?.['IC_verify']).toMatch(/^:[0-9a-f]{16}$/);
      expect(
        await cli(
          'snapshot',
          '7',
          '--gate',
          '--repo',
          'o/r',
          '--host',
          'ghe.example.com',
        ),
      ).toEqual([]);
    });

    it('passes operator trustedBotReportMarkers from settings.json through runGate', async () => {
      writeFileSync(
        join(qwenHome, 'settings.json'),
        JSON.stringify({
          autofixPr: { trustedBotReportMarkers: ['<!-- acme-gate-verify'] },
        }),
        'utf8',
      );
      await cli('prepare', '7', '--repo', 'o/r', '--host', 'ghe.example.com');
      updateWorld((w) => {
        w['comments'] = [
          {
            id: 'IC_acme_custom',
            databaseId: 150,
            author: 'acme-bot[bot]',
            authorType: 'Bot',
            authorAssociation: 'NONE',
            body: '<!-- acme-gate-verify -->\n## Findings\n- FAIL: custom gate report',
            updatedAt: '2026-12-15T01:05:00Z',
          },
        ];
        (w['pr'] as Record<string, unknown>)['updatedAt'] =
          '2026-12-15T01:05:00Z';
      });
      const wake = await cli(
        'snapshot',
        '7',
        '--gate',
        '--repo',
        'o/r',
        '--host',
        'ghe.example.com',
      );
      expect(wake).toHaveLength(1);
      expect(wake[0]).toMatchObject({
        action: 'fix',
        events: [
          expect.objectContaining({
            type: 'issue_comment',
            id: 'IC_acme_custom',
            trust: 'bot',
          }),
        ],
      });
    });
  },
);
