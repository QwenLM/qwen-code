/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { configDefaults, defineConfig } from 'vitest/config';

const CORE_DIR = path.resolve(__dirname, '../../packages/core');
const CORE_SRC = path.join(CORE_DIR, 'src');
const SERVE_SRC = path.resolve(__dirname, '../../packages/serve/src');

// Mirror packages/core/package.json exports to TypeScript source so scripts
// tests (notably the Java-only CI lane, which builds neither core nor serve)
// resolve @qwen-code/qwen-code-core imports without packages/core/dist.
function coreSourceAliases(): Array<{
  find: RegExp;
  replacement: string;
}> {
  const pkg = JSON.parse(
    fs.readFileSync(path.join(CORE_DIR, 'package.json'), 'utf8'),
  ) as { exports?: Record<string, string | { import?: string }> };
  const named: Array<{ find: RegExp; replacement: string }> = [];
  for (const [subpath, target] of Object.entries(pkg.exports ?? {})) {
    if (
      subpath === '.' ||
      subpath.includes('*') ||
      subpath === './package.json'
    ) {
      continue;
    }
    const importTarget = typeof target === 'string' ? target : target?.import;
    if (
      typeof importTarget === 'string' &&
      importTarget.startsWith('./dist/') &&
      importTarget.endsWith('.js')
    ) {
      const escaped = subpath
        .slice('./'.length)
        .replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      named.push({
        find: new RegExp(`^@qwen-code/qwen-code-core/${escaped}$`),
        replacement: path.resolve(
          CORE_DIR,
          importTarget.slice('./dist/'.length).replace(/\.js$/, '.ts'),
        ),
      });
    }
  }
  return [
    ...named,
    {
      find: /^@qwen-code\/qwen-code-core\/(?!package\.json$|dist\/|src\/)(.*)$/,
      replacement: `${CORE_SRC}/$1`,
    },
    {
      find: /^@qwen-code\/qwen-code-core$/,
      replacement: path.join(CORE_DIR, 'index.ts'),
    },
  ];
}

export default defineConfig({
  resolve: {
    alias: [
      // As in packages/cli/vitest.config.ts and packages/serve/vitest.config.ts:
      // core and serve are read from source. The CI lane for a Java-only change
      // runs a suite that loads serve modules (which import core subpaths) and
      // builds neither package.
      ...coreSourceAliases(),
      {
        find: /^@qwen-code\/serve\/(.*)$/,
        replacement: `${SERVE_SRC}/$1`,
      },
    ],
  },
  test: {
    globals: true,
    environment: 'node',
    include: ['scripts/tests/**/*.test.{js,ts}'],
    // Script tests that drive Linux-only CI (ubuntu-latest workflow jobs, or
    // bash/shell fixtures Windows cannot express) fail on a Windows runner.
    // Linux CI remains their authoritative coverage.
    exclude:
      process.platform === 'win32'
        ? [
            ...configDefaults.exclude,
            'scripts/tests/e2e-shard-retry.test.js',
            'scripts/tests/security-checks-audit-retry.test.js',
            'scripts/tests/pr-self-report-label.test.js',
            // Bash-driven workflow suites cannot run on Windows; pure
            // YAML-parse workflow suites still do.
            'scripts/tests/qwen-*-workflow.test.js',
            'scripts/tests/qwen-triage-workflow.apt-resilience.test.js',
            // Bash-driven too, and its name does not match the glob above:
            // it runs real guard/checkout bodies against `#!/bin/sh` stubs
            // joined onto PATH with ':'.
            'scripts/tests/ci-flaky-rerun-workflow.test.js',
            'scripts/tests/serve-ab-workflow.test.js',
            // Drives a bash script that manages process groups.
            'scripts/tests/rocketmq-lite-broker-script.test.js',
            // Drives a fixture repository through extension-less `#!/bin/sh`
            // stubs joined onto PATH with ':'; cmd.exe resolves through
            // PATHEXT and would run the real corepack/node instead.
            'scripts/tests/ci-build-cache.test.js',
          ]
        : [...configDefaults.exclude],
    setupFiles: ['scripts/tests/test-setup.ts'],
    // Several suites spawn the real `corepack pnpm`; on a cold per-run cache
    // every worker would download the pinned pnpm concurrently, and a losing
    // install poisons the shared cache for the rest of the run (#12436).
    // Warm it once here, before any worker forks.
    globalSetup: ['scripts/tests/corepack-warmup.js'],
    // Several tests in install-script.test.js shell out to `node` to run
    // create-standalone-package.js, which on Windows runs a full
    // tar+gzip pass under antivirus inspection. Real runtimes observed on
    // Windows CI: 4780ms / 1666ms / 1079ms — the 4.8s one is right at
    // vitest's 5s default and flakes. Bump the suite timeout so a single
    // slow subprocess startup doesn't fail an otherwise-healthy test run.
    //
    // 30s then proved to be the quiet-host figure. On the shared pool the
    // same work runs about 5x slower, and release run 33725742855 lost its
    // Quality Checks (Scripts) job to two files at once —
    // qwen-autofix-workflow.test.js, whose heaviest case measures ~14s idle,
    // and acp-serve-boundary-guard.test.js — neither of them slow, both past
    // 30s under contention. Per-test `vi.setConfig` does not help: these
    // cases register their timeout at collection, before it runs.
    // `||`, not `??`: `??` only catches `undefined`, and the value this repo
    // actually plants is `''` — that is what `${{ cond && 'x' || '' }}` renders
    // when the condition is false. `Number('')` is 0, and vitest reads 0 as
    // "no timeout at all", so the empty spelling would silently disarm every
    // ceiling in this suite. `NaN` from a typo falls back the same way.
    testTimeout: Number(process.env['QWEN_SCRIPTS_TEST_TIMEOUT_MS']) || 90_000,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
    },
    // No poolOptions override: the fixed 8-16 worker floor it used to carry
    // oversubscribes the 3-core macOS runners. Vitest's default scales with
    // the host cores, which is what every other suite in this repository
    // uses.
    //
    // RPC-timeout exemption; see scripts/tests/unit-vitest-configs.test.ts.
    dangerouslyIgnoreUnhandledErrors: process.platform !== 'linux',
  },
});
