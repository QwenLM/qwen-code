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
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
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
  evaluateProductionFileSizes,
  hasBypassLabel,
  isMeasuredProductionFile,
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
    ]);
    expect(res.green.map((r) => r.path)).toEqual([
      'packages/core/src/small.ts',
      'packages/core/src/config/config.ts',
      'packages/cli/src/acp-integration/acpAgent.ts',
      'packages/core/src/medium-small-edit.ts',
    ]);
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

    expect(renderSummary(result)).toContain('| Blocked |');
    expect(renderSummary(result)).toContain('| Advisory |');
    expect(renderSummary(result, { bypassed: true })).toContain('| Bypassed |');
    expect(renderSummary({ red: [], yellow: [], green: [] })).toBe('');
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

  it('runs diff-scoped CLI cleanly: ignores untouched huge files, allows small edits, and blocks >+30 net growth', async () => {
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
      copyFileSync(
        resolve(REPO_ROOT, 'scripts/ts-file-size-ratchet.mjs'),
        join(tmp, 'scripts/ts-file-size-ratchet.mjs'),
      );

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
