/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  BYPASS_LABEL,
  HARD_LIMIT_LINES,
  HARD_MAX_NET_GROWTH,
  SOFT_LIMIT_LINES,
  SOFT_MIN_NET_GROWTH,
  SOURCE_ROOTS,
  countLogicalLines,
  curlJson,
  evaluateProductionFileSizes,
  hasBypassLabel,
  isMeasuredProductionFile,
  main,
  measureDiff,
  measureProductionFiles,
  parseNameStatus,
  parseNumstatZ,
  renderAnnotations,
  renderSummary,
  suggestedSplitName,
} from '../ts-file-size-ratchet.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

function makeLines(count, prefix = 'export const v') {
  const out = [];
  for (let i = 0; i < count; i++) {
    out.push(`${prefix}${i} = ${i};`);
  }
  return `${out.join('\n')}\n`;
}

describe('ts-file-size-ratchet helpers', () => {
  it('counts logical lines matching git diff --numstat', () => {
    expect(countLogicalLines('')).toBe(0);
    expect(countLogicalLines('single line without newline')).toBe(1);
    expect(countLogicalLines('a\nb\nc\n')).toBe(3);
    expect(countLogicalLines('a\nb\nc')).toBe(3);
    expect(countLogicalLines(Buffer.from('a\r\nb\r\n'))).toBe(2);
  });

  it('includes in-scope production TS/TSX files and excludes tests, fixtures, i18n, and data tables', () => {
    expect(isMeasuredProductionFile('packages/core/src/config/config.ts')).toBe(
      true,
    );
    expect(isMeasuredProductionFile('packages/web-shell/client/App.tsx')).toBe(
      true,
    );
    expect(
      isMeasuredProductionFile('packages/channels/base/src/ChannelBase.ts'),
    ).toBe(true);
    expect(
      isMeasuredProductionFile('packages/acp-bridge/src/bridgeClient.ts'),
    ).toBe(true);
    expect(
      isMeasuredProductionFile('packages/sdk-typescript/src/daemon/types.ts'),
    ).toBe(true);

    // Out of scope or non-production files
    expect(
      isMeasuredProductionFile('packages/harness/core/src/config/config.ts'),
    ).toBe(false);
    expect(
      isMeasuredProductionFile('packages/channels/base/dist/ChannelBase.ts'),
    ).toBe(false);
    expect(
      isMeasuredProductionFile('packages/core/src/config/config.test.ts'),
    ).toBe(false);
    expect(
      isMeasuredProductionFile('packages/web-shell/client/App.spec.tsx'),
    ).toBe(false);
    expect(
      isMeasuredProductionFile('packages/cli/src/serve/foo.test-helper.ts'),
    ).toBe(false);
    expect(isMeasuredProductionFile('packages/core/src/types.d.ts')).toBe(
      false,
    );
    expect(
      isMeasuredProductionFile('packages/cli/src/serve/__tests__/helper.ts'),
    ).toBe(false);
    expect(
      isMeasuredProductionFile('packages/core/src/generated/client.ts'),
    ).toBe(false);
    expect(isMeasuredProductionFile('packages/web-shell/client/i18n.tsx')).toBe(
      false,
    );
    expect(
      isMeasuredProductionFile('packages/web-shell/client/i18n-zh-tw.ts'),
    ).toBe(false);
    expect(
      isMeasuredProductionFile(
        'packages/web-shell/client/utils/unicodeConfusables.ts',
      ),
    ).toBe(false);
    expect(
      isMeasuredProductionFile('packages/cli/src/i18n/locales/en.js'),
    ).toBe(false);
    expect(
      isMeasuredProductionFile('packages/core/src/lsp/__e2e__/smoke.ts'),
    ).toBe(false);
    expect(
      isMeasuredProductionFile('packages/web-shell/client/e2e/helper.ts'),
    ).toBe(false);
    expect(
      isMeasuredProductionFile('packages/web-shell/client/test/setup.ts'),
    ).toBe(false);
    expect(
      isMeasuredProductionFile('packages/acp-bridge/src/internal/testUtils.ts'),
    ).toBe(false);
    expect(
      isMeasuredProductionFile(
        'packages/core/src/telemetry/loggers.test.circular.ts',
      ),
    ).toBe(false);
    expect(
      isMeasuredProductionFile(
        'packages/web-shell/client/components/managed/managed-diagnostics.test-fixtures.ts',
      ),
    ).toBe(false);
    expect(
      isMeasuredProductionFile(
        'packages/web-shell/client/components/channels/qr-login-contract.type-test.ts',
      ),
    ).toBe(false);
    expect(
      isMeasuredProductionFile(
        'packages/core/src/agents/runtime/agent-core-test-mock.ts',
      ),
    ).toBe(false);
    expect(
      isMeasuredProductionFile('packages/core/src/utils/bun-pty-test-utils.ts'),
    ).toBe(false);
    expect(
      isMeasuredProductionFile('packages/cli/src/serve/test-tls-cert.ts'),
    ).toBe(false);
    expect(isMeasuredProductionFile('packages/core/src/mocks/msw.ts')).toBe(
      false,
    );
    // Production files containing "test" or "stub" in their name stay measured
    expect(
      isMeasuredProductionFile(
        'packages/cli/src/commands/review/test-efficacy.ts',
      ),
    ).toBe(true);
    expect(
      isMeasuredProductionFile(
        'packages/web-shell/client/components/sidebar/pr-attention-messages.transcript-stub.ts',
      ),
    ).toBe(true);
    expect(
      isMeasuredProductionFile('packages\\core\\src\\config\\config.ts'),
    ).toBe(true);
  });

  it('parses NUL-delimited git diff output and suggests sibling split names', () => {
    const statuses = parseNameStatus(
      'M\0packages/core/src/config/config.ts\0A\0packages/web-shell/client/App.tsx\0D\0packages/cli/src/old.ts\0',
    );
    expect([...statuses.entries()]).toEqual([
      ['packages/core/src/config/config.ts', 'M'],
      ['packages/web-shell/client/App.tsx', 'A'],
      ['packages/cli/src/old.ts', 'D'],
    ]);

    const numstat = parseNumstatZ(
      '12\t3\tpackages/core/src/config/config.ts\0-\t-\tassets/logo.png\0' +
        '6001\t0\tpackages/core/src/line\nbreak.ts\0',
    );
    expect(numstat).toEqual([
      { added: 12, deleted: 3, path: 'packages/core/src/config/config.ts' },
      { added: 6001, deleted: 0, path: 'packages/core/src/line\nbreak.ts' },
    ]);

    expect(suggestedSplitName('packages/core/src/config/config.ts')).toBe(
      'config-<topic>.ts',
    );
    expect(suggestedSplitName('packages/web-shell/client/App.tsx')).toBe(
      'App-<topic>.tsx',
    );
  });

  it('classifies changed production files into red, yellow, and green buckets', () => {
    const res = evaluateProductionFileSizes([
      // Small file -> green
      {
        path: 'packages/core/src/small.ts',
        status: 'M',
        added: 200,
        deleted: 0,
        headLines: 500,
      },
      // Existing >5,000 file with small bugfix / Prettier wrap (+4 <= +30) -> green
      {
        path: 'packages/core/src/config/config.ts',
        status: 'M',
        added: 6,
        deleted: 2,
        headLines: 14745,
      },
      // Existing >5,000 file shrinking -> green
      {
        path: 'packages/cli/src/acp-integration/acpAgent.ts',
        status: 'M',
        added: 10,
        deleted: 31,
        headLines: 19443,
      },
      // Existing >2,000 file with moderate edit (+40 < +80) -> green
      {
        path: 'packages/core/src/medium-small-edit.ts',
        status: 'M',
        added: 50,
        deleted: 10,
        headLines: 2500,
      },
      // New file in yellow band (2,001..5,000) -> yellow
      {
        path: 'packages/core/src/new-yellow.ts',
        status: 'A',
        added: SOFT_LIMIT_LINES + 1,
        deleted: 0,
        headLines: SOFT_LIMIT_LINES + 1,
      },
      // Existing file in yellow band growing by >= +80 -> yellow
      {
        path: 'packages/core/src/grew-yellow.ts',
        status: 'M',
        added: SOFT_MIN_NET_GROWTH + 5,
        deleted: 5,
        headLines: 3200,
      },
      // Existing 4,991-line file crossing 5,000 within the +30 budget ->
      // yellow, so a file cannot enter the oversized bucket unnoticed
      {
        path: 'packages/core/src/crossed-hard-limit.ts',
        status: 'M',
        added: 15,
        deleted: 0,
        headLines: HARD_LIMIT_LINES + 6,
      },
      // Existing >2,000 file growing by exactly +79 (< +80) -> green
      {
        path: 'packages/core/src/grew-just-under-soft.ts',
        status: 'M',
        added: SOFT_MIN_NET_GROWTH - 1,
        deleted: 0,
        headLines: 2500,
      },
      // Existing file at exactly 5,000 lines growing by exactly +30 -> green
      {
        path: 'packages/core/src/at-hard-limit.ts',
        status: 'M',
        added: HARD_MAX_NET_GROWTH,
        deleted: 0,
        headLines: HARD_LIMIT_LINES,
      },
      // Existing >5,000 file growing by +31 (> +30) -> red
      {
        path: 'packages/core/src/grew-red.ts',
        status: 'M',
        added: HARD_MAX_NET_GROWTH + 1,
        deleted: 0,
        headLines: HARD_LIMIT_LINES + 200,
      },
      // New file >5,000 -> red
      {
        path: 'packages/cli/src/new-red.ts',
        status: 'A',
        added: HARD_LIMIT_LINES + 1,
        deleted: 0,
        headLines: HARD_LIMIT_LINES + 1,
      },
      // Deleted & test files -> ignored
      {
        path: 'packages/cli/src/deleted.ts',
        status: 'D',
        added: 0,
        deleted: 6000,
        headLines: 0,
      },
      {
        path: 'packages/cli/src/foo.test.ts',
        status: 'A',
        added: 6000,
        deleted: 0,
        headLines: 6000,
      },
    ]);

    expect(res.red.map((r) => r.path)).toEqual([
      'packages/core/src/grew-red.ts',
      'packages/cli/src/new-red.ts',
    ]);
    expect(res.yellow.map((r) => r.path)).toEqual([
      'packages/core/src/new-yellow.ts',
      'packages/core/src/grew-yellow.ts',
      'packages/core/src/crossed-hard-limit.ts',
    ]);
    expect(res.green.map((r) => r.path)).toEqual([
      'packages/core/src/small.ts',
      'packages/core/src/config/config.ts',
      'packages/cli/src/acp-integration/acpAgent.ts',
      'packages/core/src/medium-small-edit.ts',
      'packages/core/src/grew-just-under-soft.ts',
      'packages/core/src/at-hard-limit.ts',
    ]);
    // The crossing entry is advisory only: it stays out of `red`, and both
    // limit comparisons are strict (`>`), so 5,000 and +30 remain green.
    expect(res.yellow[2]).toEqual(
      expect.objectContaining({
        baseLines: HARD_LIMIT_LINES - 9,
        headLines: HARD_LIMIT_LINES + 6,
        netDelta: 15,
        crossesHardLimit: true,
      }),
    );
    expect(
      res.green.filter((r) => r.crossesHardLimit),
      'a file already above the hard limit must not be reported as crossing',
    ).toEqual([]);
  });

  it('renders annotations and summaries for blocked, advisory, and bypassed states', () => {
    const result = evaluateProductionFileSizes([
      {
        path: 'packages/core/src/grew-red.ts',
        status: 'M',
        added: 45,
        deleted: 5,
        headLines: 6000,
      },
      {
        path: 'packages/core/src/new-yellow.ts',
        status: 'A',
        added: 2200,
        deleted: 0,
        headLines: 2200,
      },
    ]);

    const normalAnnotations = renderAnnotations(result);
    expect(normalAnnotations[0]).toMatch(
      /^::error file=packages\/core\/src\/grew-red\.ts,line=1,title=TypeScript file size limit::.*large-file-approved/,
    );
    expect(normalAnnotations[1]).toMatch(
      /^::warning file=packages\/core\/src\/new-yellow\.ts,line=1,title=Large TypeScript file::/,
    );

    const bypassedAnnotations = renderAnnotations(result, { bypassed: true });
    expect(bypassedAnnotations[0]).toMatch(
      /^::warning file=packages\/core\/src\/grew-red\.ts,line=1,title=TypeScript file size limit \(bypassed\)::.*large-file-approved/,
    );

    // A hard-limit crossing inside the growth budget warns instead of passing
    // silently, and names the hard limit rather than reusing the soft target.
    const [crossingAnnotation] = renderAnnotations(
      evaluateProductionFileSizes([
        {
          path: 'packages/core/src/crossed.ts',
          status: 'M',
          added: 15,
          deleted: 0,
          headLines: HARD_LIMIT_LINES + 6,
        },
      ]),
    );
    expect(crossingAnnotation).toContain(
      '::warning file=packages/core/src/crossed.ts,line=1,title=Large TypeScript file::Production file crossed the hard limit: 4,991 -> 5,006 lines (hard limit 5,000) on a +15 net change within the +30 budget.',
    );

    expect(renderSummary(result)).toContain('| Blocked |');
    expect(renderSummary(result)).toContain('| Advisory |');
    expect(renderSummary(result, { bypassed: true })).toContain('| Bypassed |');
    expect(renderSummary({ red: [], yellow: [], green: [] })).toBe('');
  });

  it('rebuilds a failed curl from its exit code and stderr, never the argv', async () => {
    const token = 'ghs_TOKEN_THAT_MUST_NOT_BE_ECHOED';
    // execFile puts the whole command line on line 1 of error.message and the
    // child's own stderr on line 2; main() prints only line 1.
    const exec = async () => {
      throw Object.assign(
        new Error(
          `Command failed: curl -fsSL -H Authorization: Bearer ${token}\ncurl: (22) The requested URL returned error: 404`,
        ),
        {
          code: 22,
          stderr: 'curl: (22) The requested URL returned error: 404\n',
        },
      );
    };
    const message = await curlJson('/repos/o/r/pulls/7', token, { exec }).then(
      () => null,
      (error) => error.message,
    );
    expect(message).toBe(
      'GET /repos/o/r/pulls/7 failed (curl exit 22): curl: (22) The requested URL returned error: 404',
    );
    expect(message).not.toContain(token);
  });

  it('checks live PR labels for large-file-approved bypass', async () => {
    expect(
      await hasBypassLabel({
        fetchJson: async () => ({ labels: [{ name: BYPASS_LABEL }] }),
        repo: 'QwenLM/qwen-code',
        prNumber: '123',
      }),
    ).toBe(true);
    expect(
      await hasBypassLabel({
        fetchJson: async () => ({ labels: [{ name: 'bug' }] }),
        repo: 'QwenLM/qwen-code',
        prNumber: '123',
      }),
    ).toBe(false);
    expect(
      await hasBypassLabel({
        fetchJson: async () => {
          throw new Error('should not fetch');
        },
        repo: 'QwenLM/qwen-code',
        prNumber: '',
      }),
    ).toBe(false);
  });

  it('walks configured source roots for report mode and throws on missing roots', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ts-ratchet-walk-'));
    try {
      mkdirSync(join(tmp, 'packages/core/src/nested'), { recursive: true });
      mkdirSync(join(tmp, 'packages/core/src/__tests__'), { recursive: true });
      writeFileSync(join(tmp, 'packages/core/src/nested/live.ts'), 'a\nb\nc\n');
      writeFileSync(
        join(tmp, 'packages/core/src/nested/live.test.ts'),
        'x\ny\n',
      );
      writeFileSync(join(tmp, 'packages/core/src/__tests__/fixture.ts'), 'x\n');

      const sizes = measureProductionFiles(tmp, ['packages/core/src']);
      expect([...sizes.entries()]).toEqual([
        ['packages/core/src/nested/live.ts', 3],
      ]);

      expect(() =>
        measureProductionFiles(tmp, ['packages/does-not-exist/src']),
      ).toThrow('Configured source root does not exist');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('runs diff-scoped CLI cleanly: ignores untouched huge files, allows small edits, blocks >+30 net growth, fails closed on an unreadable revision, and honors the bypass label', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ts-ratchet-git-'));
    const git = (...args) =>
      execFileSync('git', args, {
        cwd: tmp,
        encoding: 'utf8',
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 'Test',
          GIT_AUTHOR_EMAIL: 'test@example.com',
          GIT_COMMITTER_NAME: 'Test',
          GIT_COMMITTER_EMAIL: 'test@example.com',
        },
      }).trim();

    try {
      mkdirSync(join(tmp, 'scripts'), { recursive: true });
      mkdirSync(join(tmp, 'packages/cli/src'), { recursive: true });
      mkdirSync(join(tmp, 'packages/web-shell/client'), { recursive: true });
      // The ratchet imports the shared working-tree plumbing, so the isolated
      // CLI needs its whole import closure, not just the entry script.
      for (const rel of [
        'scripts/ts-file-size-ratchet.mjs',
        '.github/scripts/check-test-file-size.mjs',
        '.github/scripts/check-test-growth.mjs',
      ]) {
        mkdirSync(dirname(join(tmp, rel)), { recursive: true });
        copyFileSync(resolve(REPO_ROOT, rel), join(tmp, rel));
      }

      git('init', '-b', 'main');
      // Base commit already has an untouched 5,200-line god file on main
      writeFileSync(
        join(tmp, 'packages/cli/src/god-file.ts'),
        makeLines(5200, 'export const base'),
      );
      writeFileSync(
        join(tmp, 'packages/web-shell/client/small.ts'),
        makeLines(10, 'export const s'),
      );
      git('add', '.');
      git('commit', '-m', 'base');
      const baseSha = git('rev-parse', 'HEAD');

      // Case 1: Unrelated PR edits only web-shell -> passes despite 5,200-line untouched god-file.ts
      writeFileSync(
        join(tmp, 'packages/web-shell/client/small.ts'),
        makeLines(15, 'export const s'),
      );
      git('add', '.');
      git('commit', '-m', 'unrelated edit');
      const unrelatedSha = git('rev-parse', 'HEAD');

      const passUnrelated = spawnSync(
        process.execPath,
        [join(tmp, 'scripts/ts-file-size-ratchet.mjs')],
        {
          cwd: tmp,
          encoding: 'utf8',
          env: {
            ...process.env,
            GITHUB_ACTIONS: 'true',
            GITHUB_EVENT_NAME: 'pull_request',
            BASE_SHA: baseSha,
            HEAD_SHA: unrelatedSha,
          },
        },
      );
      expect(passUnrelated.status, passUnrelated.stderr).toBe(0);
      expect(passUnrelated.stdout).toContain('TS file-size check passed');

      // Case 2: Small Prettier/bugfix edit (+4 lines) to 5,200-line file -> passes
      writeFileSync(
        join(tmp, 'packages/cli/src/god-file.ts'),
        makeLines(5204, 'export const base'),
      );
      git('add', '.');
      git('commit', '-m', 'small wrap');
      const smallEditSha = git('rev-parse', 'HEAD');

      const passSmallEdit = spawnSync(
        process.execPath,
        [join(tmp, 'scripts/ts-file-size-ratchet.mjs')],
        {
          cwd: tmp,
          encoding: 'utf8',
          env: {
            ...process.env,
            GITHUB_ACTIONS: 'true',
            GITHUB_EVENT_NAME: 'pull_request',
            BASE_SHA: baseSha,
            HEAD_SHA: smallEditSha,
          },
        },
      );
      expect(passSmallEdit.status, passSmallEdit.stderr).toBe(0);

      // Case 3: Growing 5,200-line file by +35 lines (> +30) -> fails with exit 1
      writeFileSync(
        join(tmp, 'packages/cli/src/god-file.ts'),
        makeLines(5235, 'export const base'),
      );
      git('add', '.');
      git('commit', '-m', 'large addition');
      const bigEditSha = git('rev-parse', 'HEAD');

      const failBigEdit = spawnSync(
        process.execPath,
        [join(tmp, 'scripts/ts-file-size-ratchet.mjs')],
        {
          cwd: tmp,
          encoding: 'utf8',
          env: {
            ...process.env,
            GITHUB_ACTIONS: 'true',
            GITHUB_EVENT_NAME: 'pull_request',
            BASE_SHA: baseSha,
            HEAD_SHA: bigEditSha,
          },
        },
      );
      expect(failBigEdit.status).toBe(1);
      expect(failBigEdit.stdout).toContain(
        '::error file=packages/cli/src/god-file.ts',
      );
      expect(failBigEdit.stdout).toContain('large-file-approved');

      // Case 4: Missing BASE_SHA in CI pull_request fails closed
      const failMissingBase = spawnSync(
        process.execPath,
        [join(tmp, 'scripts/ts-file-size-ratchet.mjs')],
        {
          cwd: tmp,
          encoding: 'utf8',
          env: {
            ...process.env,
            GITHUB_ACTIONS: 'true',
            GITHUB_EVENT_NAME: 'pull_request',
            BASE_SHA: '',
            HEAD_SHA: bigEditSha,
          },
        },
      );
      expect(failMissingBase.status).toBe(1);
      expect(failMissingBase.stdout).toContain('BASE_SHA missing');

      // Case 5: Direct measureDiff helper returns exact counts, reading sizes
      // from headSha by default (no injected reader).
      const measured = await measureDiff({
        runGit: async (...args) => git(...args),
        baseSha,
        headSha: bigEditSha,
      });
      expect(measured.result.red).toHaveLength(1);
      expect(measured.result.red[0].netDelta).toBe(35);
      expect(measured.result.red[0].headLines).toBe(5235);

      // Case 6: `--head` naming a commit other than the checkout measures that
      // commit. The working tree holds a 10-line god-file.ts, so reading sizes
      // from disk instead of bigEditSha would report it green.
      writeFileSync(
        join(tmp, 'packages/cli/src/god-file.ts'),
        makeLines(10, 'export const tiny'),
      );
      git('add', '.');
      git('commit', '-m', 'shrink');

      const detachedHead = spawnSync(
        process.execPath,
        [
          join(tmp, 'scripts/ts-file-size-ratchet.mjs'),
          '--base',
          baseSha,
          '--head',
          bigEditSha,
          '--json',
        ],
        { cwd: tmp, encoding: 'utf8' },
      );
      expect(detachedHead.status, detachedHead.stderr).toBe(1);
      expect(JSON.parse(detachedHead.stdout).red).toEqual([
        expect.objectContaining({
          path: 'packages/cli/src/god-file.ts',
          headLines: 5235,
          netDelta: 35,
        }),
      ]);

      // Cases 7 and 8 drive main() in process, because the git and JSON seams
      // they need are injection points, not environment variables.
      const exitCodeBefore = process.exitCode;
      const realLog = console.log;
      const logged = [];
      try {
        console.log = (...args) => logged.push(args.join(' '));

        // Case 7: an unreadable revision fails the check closed. Every path
        // measured here was listed by `diff --numstat` for that revision, so
        // scoring it 0 lines would pass a 5,235-line file as green.
        process.exitCode = 0;
        await main({
          argv: ['--base', baseSha, '--head', bigEditSha],
          env: {},
          repoRoot: tmp,
          runGit: async (...args) => {
            // Fails the plain read and the partial-clone retry alike.
            if (args.includes('show')) throw new Error('fatal: bad object');
            return git(...args);
          },
        });
        expect(process.exitCode).toBe(1);
        expect(logged.join('\n')).toContain('could not run');

        // Case 8: the bypass label is the guard's only escape hatch, and the
        // pull_request-only gate is what keeps it reachable — pin the wiring
        // from PR_NUMBER through to a green exit, and verify Compare API is
        // preferred over local git merge-base when repo + fetchJson are present.
        logged.length = 0;
        process.exitCode = 0;
        const apiPaths = [];
        const gitCalls = [];
        await main({
          argv: ['--base', baseSha, '--head', bigEditSha],
          env: { PR_NUMBER: '42', GITHUB_REPOSITORY: 'o/r' },
          repoRoot: tmp,
          runGit: async (...args) => {
            gitCalls.push(args[0]);
            return git(...args);
          },
          fetchJsonFn: async (apiPath) => {
            apiPaths.push(apiPath);
            if (apiPath.includes('/compare/')) {
              return { merge_base_commit: { sha: baseSha } };
            }
            return { labels: [{ name: BYPASS_LABEL }] };
          },
        });
        expect(process.exitCode).toBe(0);
        expect(logged.join('\n')).toContain('| Bypassed |');
        expect(apiPaths[0]).toBe(
          `/repos/o/r/compare/${baseSha}...${bigEditSha}?per_page=1`,
        );
        expect(gitCalls).not.toContain('merge-base');
      } finally {
        console.log = realLog;
        process.exitCode = exitCodeBefore;
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('supports read-only --report mode on the live repository', () => {
    const res = spawnSync(
      process.execPath,
      [resolve(REPO_ROOT, 'scripts/ts-file-size-ratchet.mjs'), '--report'],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('Measured');
    expect(SOURCE_ROOTS.length).toBeGreaterThanOrEqual(9);
  });
});

describe('token-free --local / --staged modes on a real repository', () => {
  const CLOSURE = [
    'scripts/ts-file-size-ratchet.mjs',
    '.github/scripts/check-test-file-size.mjs',
    '.github/scripts/check-test-growth.mjs',
  ];
  const OVER = HARD_LIMIT_LINES + 1000; // an already-large production file
  const AT = HARD_MAX_NET_GROWTH; // within the per-PR budget
  const OVER_BUDGET = HARD_MAX_NET_GROWTH + 1;

  function seed() {
    const dir = mkdtempSync(join(tmpdir(), 'ts-ratchet-local-'));
    const git = (...args) =>
      execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
    git('init', '--initial-branch=main');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test');
    git('config', 'core.hooksPath', '/dev/null');
    git('config', 'commit.gpgsign', 'false');
    for (const rel of CLOSURE) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      copyFileSync(resolve(REPO_ROOT, rel), join(dir, rel));
    }
    mkdirSync(join(dir, 'packages/core/src'), { recursive: true });
    const write = (rel, lines) =>
      writeFileSync(join(dir, rel), 'x\n'.repeat(lines));
    write('packages/core/src/big.ts', OVER);
    write('packages/core/src/small.ts', HARD_LIMIT_LINES - 10);
    writeFileSync(join(dir, 'README.md'), 'doc\n');
    git('add', '.');
    git('commit', '-m', 'base');
    git('checkout', '-b', 'feature');
    return { dir, git, write };
  }

  const runCli = (cwd, args, env = {}) =>
    spawnSync(
      process.execPath,
      [join(cwd, 'scripts/ts-file-size-ratchet.mjs'), ...args],
      { cwd, encoding: 'utf8', env: { ...process.env, ...env } },
    );

  it('--local judges committed, uncommitted and untracked growth against the merge base', () => {
    const { dir, write } = seed();
    try {
      const clean = runCli(dir, ['--local', '--json']);
      expect(clean.status, clean.stderr).toBe(0);
      expect(JSON.parse(clean.stdout).red).toEqual([]);

      write('packages/core/src/big.ts', OVER + AT);
      const at = runCli(dir, ['--local', '--json']);
      expect(at.status, at.stderr).toBe(0);

      write('packages/core/src/big.ts', OVER + OVER_BUDGET);
      const over = runCli(dir, ['--local', '--json']);
      expect(over.status).toBe(1);
      expect(JSON.parse(over.stdout).red[0]).toMatchObject({
        path: 'packages/core/src/big.ts',
        netDelta: OVER_BUDGET,
      });

      write('packages/core/src/BrandNew.ts', HARD_LIMIT_LINES + 200);
      const untracked = runCli(dir, ['--local', '--json']);
      expect(untracked.status).toBe(1);
      expect(
        JSON.parse(untracked.stdout).red.some(
          (r) => r.path === 'packages/core/src/BrandNew.ts',
        ),
      ).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('--local names the base, warns on the HEAD~1 fallback, and measures from a subdirectory', () => {
    const { dir, git, write } = seed();
    try {
      write('packages/core/src/big.ts', OVER + OVER_BUDGET);
      mkdirSync(join(dir, 'packages/core/src/sub'), { recursive: true });
      const fromSub = spawnSync(
        process.execPath,
        [join(dir, 'scripts/ts-file-size-ratchet.mjs'), '--local', '--json'],
        { cwd: join(dir, 'packages/core/src/sub'), encoding: 'utf8' },
      );
      expect(fromSub.status).toBe(1);
      expect(JSON.parse(fromSub.stdout).red[0].netDelta).toBe(OVER_BUDGET);

      // A second commit so HEAD~1 exists; no origin and no main branch, so the
      // ladder must fall to HEAD~1 and say so.
      git('commit', '-am', 'grow');
      git('branch', '-m', 'main', 'trunk');
      // HEAD~1 is the base commit, so the committed growth is in scope: red,
      // but the fallback must still be announced and the base named.
      const warned = runCli(dir, ['--local']);
      expect(warned.status).toBe(1);
      expect(warned.stderr).toContain('comparing only the last commit');
      expect(warned.stdout).toMatch(/Base [0-9a-f]{12}/);
      const explicit = runCli(dir, ['--local', 'HEAD~1', '--json']);
      expect(explicit.status).toBe(1);
      expect(explicit.stderr).not.toContain('comparing only the last commit');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('--staged reads the index bare, and the working tree for a lint-staged file list', () => {
    const { dir, git, write } = seed();
    try {
      write('packages/core/src/big.ts', OVER + OVER_BUDGET);
      git('add', 'packages/core/src/big.ts');
      write('packages/core/src/big.ts', OVER);
      const bare = runCli(dir, ['--staged', '--json']);
      expect(bare.status).toBe(1);
      expect(JSON.parse(bare.stdout).red[0].headLines).toBe(OVER + OVER_BUDGET);
      expect(runCli(dir, ['--local', '--json']).status).toBe(0);

      // lint-staged mid-chain: small staged edit, formatter expands worktree.
      write('packages/core/src/big.ts', OVER + 1);
      git('add', 'packages/core/src/big.ts');
      write('packages/core/src/big.ts', OVER + OVER_BUDGET);
      const listed = runCli(dir, [
        '--staged',
        'packages/core/src/big.ts',
        '--json',
      ]);
      expect(listed.status).toBe(1);
      expect(JSON.parse(listed.stdout).red[0].headLines).toBe(
        OVER + OVER_BUDGET,
      );
      expect(runCli(dir, ['--staged', '--json']).status).toBe(0);

      const combined = runCli(dir, ['--local', 'main', '--staged']);
      expect(combined.status).not.toBe(0);
      expect(combined.stderr).toContain('cannot be combined with --staged');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('escapes pipes and backticks in summary cells so a path cannot forge rows', () => {
    const { dir, write } = seed();
    try {
      const crafted = 'packages/core/src/a|b`c.ts';
      write(crafted, HARD_LIMIT_LINES + 400);
      const run = runCli(dir, ['--local']);
      expect(run.status).toBe(1);
      expect(run.stdout).toContain('a\\|b\\`c.ts');
      expect(run.stdout).not.toContain('`packages/core/src/a|b');
      expect(run.stdout).toContain('npm run check:file-sizes');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runs when invoked through a symlinked checkout path', () => {
    const { dir } = seed();
    const alias = `${dir}-alias`;
    try {
      symlinkSync(dir, alias, 'dir');
      const res = runCli(alias, ['--local']);
      expect(res.status, res.stderr).toBe(0);
      expect(res.stdout).toContain('TS file-size check passed');
    } finally {
      rmSync(alias, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
