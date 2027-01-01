/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, matchesGlob } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import {
  CI_PROFILES,
  classifyChangedFiles,
} from '../../.github/scripts/ci/classify-profile.mjs';

const yml = parse(readFileSync('.github/workflows/codeql.yml', 'utf8'));

const SHARED_NON_PROD_IGNORES = [
  '**/*.test.*',
  '**/*.spec.*',
  '**/__tests__/**',
  '**/__mocks__/**',
  '**/test-support/**',
  '**/__fixtures__/**',
  '**/fixtures/**',
  '**/*.stories.*',
];

const loadConfig = (name) => {
  const configPath = `.github/codeql/javascript-${name}.yml`;
  expect(existsSync(configPath), `${configPath} must exist`).toBe(true);
  return parse(readFileSync(configPath, 'utf8'));
};

// Both entry points re-export their `test-utils` modules, so those files ship to
// users. Asserting against `paths-ignore` is the only check that fails when an
// exclusion drops shipped code; SHARED_NON_PROD_IGNORES is inclusion-only.
const SHIPPED_TEST_UTILS_ENTRIES = [
  { leg: 'primary', entry: 'packages/core/src/index.ts' },
  { leg: 'harness', entry: 'packages/harness/core/index.ts' },
];

const TEST_UTILS_REEXPORT = /from '(\.[^']*\/test-utils\/[^']*)'/g;

// CodeQL reads a bare directory pattern as covering everything beneath it,
// which `matchesGlob` on its own does not.
const isIgnored = (file, pattern) =>
  matchesGlob(file, pattern) || matchesGlob(file, `${pattern}/**`);

describe('CodeQL workflow failure reporting', () => {
  const report = yml.jobs.report_failure;

  it('scans both Maven source trees without widening into the mobile Gradle tree', () => {
    const java = yml.jobs.codeql.strategy.matrix.include.filter(
      (entry) => entry.language === 'java',
    );
    expect(java.map((entry) => entry.sourceroot)).toEqual([
      'packages/sdk-java',
      'packages/managed-agent-server',
    ]);
    const analysis = yml.jobs.codeql.steps.find((step) =>
      String(step.uses ?? '').startsWith('github/codeql-action/analyze@'),
    );
    expect(java[0].category).toBeUndefined();
    expect(Object.keys(java[0]).sort()).toEqual([
      'language',
      'sourceroot',
      'timeout',
    ]);
    expect(typeof java[0].timeout).toBe('number');
    expect(java[1].category).toBe('managed-agent-server');
    expect(analysis.with.category).toBe('${{ matrix.category }}');
  });

  it('partitions JavaScript production trees via config files, excludes tests, and preserves category continuity', () => {
    const entries = yml.jobs.codeql.strategy.matrix.include;
    const legNames = entries.map((entry) => entry.name ?? entry.language);
    expect(new Set(legNames).size).toBe(entries.length);

    const js = entries.filter((entry) => entry.language === 'javascript');
    expect(js).toHaveLength(3);

    const [primary, ...splitLegs] = js;
    // Pin the exact matrix keys on the primary JS leg: `analyze` folds every
    // matrix key into the default category when `category` is unset, so adding
    // any key here would fork the primary Security tab category.
    expect(Object.keys(primary).sort()).toEqual(['language', 'timeout']);
    expect(yml.jobs.codeql['timeout-minutes']).toBe('${{ matrix.timeout }}');
    expect(primary.timeout).toBe(90);

    expect(splitLegs.map((entry) => entry.name)).toEqual([
      'harness',
      'web-shell',
    ]);
    for (const leg of splitLegs) {
      expect(Object.keys(leg).sort()).toEqual([
        'category',
        'language',
        'name',
        'timeout',
      ]);
      expect(leg.category).toBe(leg.name);
      expect(typeof leg.timeout).toBe('number');
      expect(leg.timeout).toBeLessThanOrEqual(60);
    }

    const init = yml.jobs.codeql.steps.find((step) =>
      String(step.uses ?? '').startsWith('github/codeql-action/init@'),
    );
    const analysis = yml.jobs.codeql.steps.find((step) =>
      String(step.uses ?? '').startsWith('github/codeql-action/analyze@'),
    );

    expect(init.with.config).toBeUndefined();
    expect(init.with['config-file']).toBe(
      "${{ matrix.language == 'javascript' && format('.github/codeql/javascript-{0}.yml', matrix.name || 'primary') || '' }}",
    );

    const primaryConfig = loadConfig('primary');
    const harnessConfig = loadConfig('harness');
    const webShellConfig = loadConfig('web-shell');

    const allSplitPaths = [...harnessConfig.paths, ...webShellConfig.paths];
    expect(new Set(allSplitPaths).size).toBe(allSplitPaths.length);
    for (const splitPath of allSplitPaths) {
      expect(existsSync(splitPath), `${splitPath} must exist`).toBe(true);
      expect(primaryConfig['paths-ignore']).toContain(splitPath);
    }

    const harnessOnlyPackages = readdirSync('packages', { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isDirectory() &&
          classifyChangedFiles([`packages/${entry.name}/src/index.ts`]) ===
            CI_PROFILES.HARNESS_ONLY,
      )
      .map((entry) => `packages/${entry.name}`)
      .sort();
    expect([...harnessConfig.paths].sort()).toEqual(harnessOnlyPackages);
    expect(webShellConfig.paths).toEqual(['packages/web-shell']);

    for (const cfg of [primaryConfig, harnessConfig, webShellConfig]) {
      for (const pattern of SHARED_NON_PROD_IGNORES) {
        expect(cfg['paths-ignore']).toContain(pattern);
      }
    }
    for (const topNonProd of ['integration-tests', 'scripts/tests', 'docs']) {
      expect(existsSync(topNonProd), `${topNonProd} must exist`).toBe(true);
      expect(primaryConfig['paths-ignore']).toContain(topNonProd);
    }

    expect(init.with['trap-caching']).toBe(false);
    expect(analysis.with.category).toBe('${{ matrix.category }}');
  });

  it('keeps the test-utils modules a package entry point ships inside the scan', () => {
    for (const { leg, entry } of SHIPPED_TEST_UTILS_ENTRIES) {
      const source = readFileSync(entry, 'utf8');
      const shipped = [...source.matchAll(TEST_UTILS_REEXPORT)].map((match) =>
        join(dirname(entry), `${match[1].replace(/\.js$/, '')}.ts`),
      );
      expect(
        shipped.length,
        `${entry} must re-export test-utils modules`,
      ).toBeGreaterThan(0);

      const patterns = loadConfig(leg)['paths-ignore'];
      for (const file of shipped) {
        expect(existsSync(file), `${file} must exist`).toBe(true);
        expect(
          patterns.filter((pattern) => isIgnored(file, pattern)),
          `${file} ships from ${entry}, so the ${leg} leg must scan it`,
        ).toEqual([]);
      }
    }
  });

  it('routes JavaScript scans to ECS off-peak and keeps Java legs on hosted Linux, with host guards, ARM64-capable CodeQL action, and bounded resources', () => {
    expect(yml.on.schedule).toEqual([{ cron: '0 19 * * *' }]);

    const runsOn = yml.jobs.codeql['runs-on'];
    expect(runsOn).toContain("matrix.language == 'javascript'");
    expect(runsOn).toContain("github.repository == 'QwenLM/qwen-code'");
    expect(runsOn).toContain("vars.MAINTAINER_ECS_RUNNER_DISABLED != 'true'");
    expect(runsOn).toContain('["self-hosted", "linux", "x64", "ecs-qwen"]');
    expect(runsOn).toContain('["ubuntu-latest"]');

    const steps = yml.jobs.codeql.steps;
    const healIndex = steps.findIndex(
      (step) => step.name === 'Restore workspace ownership',
    );
    const checkoutIndex = steps.findIndex((step) =>
      String(step.uses ?? '').startsWith('actions/checkout@'),
    );
    const diskIndex = steps.findIndex((step) =>
      String(step.run ?? '').includes('check-disk-floor.sh'),
    );
    const initIndex = steps.findIndex((step) =>
      String(step.uses ?? '').startsWith('github/codeql-action/init@'),
    );
    const analyzeIndex = steps.findIndex((step) =>
      String(step.uses ?? '').startsWith('github/codeql-action/analyze@'),
    );

    expect(healIndex).toBeGreaterThanOrEqual(0);
    expect(checkoutIndex).toBeGreaterThan(healIndex);
    expect(diskIndex).toBeGreaterThan(checkoutIndex);
    expect(initIndex).toBeGreaterThan(diskIndex);
    expect(analyzeIndex).toBeGreaterThan(initIndex);

    expect(steps[healIndex].if).toBe(
      "${{ runner.environment == 'self-hosted' }}",
    );
    expect(steps[diskIndex].if).toBe(
      "${{ runner.environment == 'self-hosted' }}",
    );

    // v4.39.7: Node 24 runtime; linux-arm64 bundle selection is forward cover.
    const expectedCodeqlSha = '536ab0cf61cdc964bbc218ac93b5274e7c297b2c';
    expect(steps[initIndex].uses).toBe(
      `github/codeql-action/init@${expectedCodeqlSha}`,
    );
    expect(steps[analyzeIndex].uses).toBe(
      `github/codeql-action/analyze@${expectedCodeqlSha}`,
    );

    // Self-hosted ECS hosts share 18-20 runner slots per host; bound CodeQL
    // threads/RAM on self-hosted while preserving auto-sizing on hosted VMs.
    expect(steps[initIndex].with.threads).toBe(
      "${{ runner.environment == 'self-hosted' && '8' || '' }}",
    );
    expect(steps[initIndex].with.ram).toBe(
      "${{ runner.environment == 'self-hosted' && '32768' || '' }}",
    );
  });

  it('reports a scheduled scan that was cancelled, not only one that failed', () => {
    // A `timeout-minutes` overrun reports `cancelled`: `failure()` alone
    // missed 57 of 59 dead nightlies (#13249).
    expect(report.needs).toEqual(['codeql']);
    expect(report.if).toContain('always()');
    expect(report.if).toContain("needs.codeql.result != 'success'");
    // Scheduled runs are the ones on main; a dispatch must not file issues.
    expect(report.if).toContain("github.event_name == 'schedule'");
    expect(report.if).toContain("github.repository == 'QwenLM/qwen-code'");
  });

  it('files a plain issue with the workflow token, never the autofix route', () => {
    // A timeout has no failing test to hand the autofix agent.
    const rendered = JSON.stringify(report);
    expect(rendered).not.toContain('CI_DEV_BOT_PAT');
    expect(rendered).not.toContain('autofix');
    expect(report.permissions).toEqual({
      contents: 'read',
      actions: 'read',
      issues: 'write',
    });
    expect(report['runs-on']).toBe('ubuntu-latest');
  });

  it('names legs by the prefix the scan job name renders to', () => {
    // The script selects legs with startswith("CodeQL ("); renaming the job
    // template on one side only would silently name no legs.
    expect(yml.jobs.codeql.name).toMatch(/^CodeQL \(/);
    expect(
      readFileSync('.github/scripts/codeql-failure-issue.sh', 'utf8'),
    ).toContain('startswith("CodeQL (")');
  });
});

// POSIX paths and an extensionless gh stub; skipped on Windows like the
// sibling replay in build-and-publish-image-workflow.test.js.
const replayable =
  process.platform !== 'win32' && spawnSync('jq', ['--version']).status === 0;

describe.skipIf(!replayable)('codeql-failure-issue script behavior', () => {
  const jobs = {
    jobs: [
      { name: 'CodeQL (javascript)', conclusion: 'cancelled' },
      { name: 'CodeQL (java)', conclusion: 'success' },
    ],
  };

  const runScript = ({ issues }) => {
    const dir = mkdtempSync(join(tmpdir(), 'codeql-failure-issue-'));
    try {
      const calls = join(dir, 'calls.log');
      const body = join(dir, 'captured-body.md');
      writeFileSync(join(dir, 'jobs.json'), JSON.stringify(jobs));
      // Not open-issues.json: the lookup redirects into that name.
      writeFileSync(join(dir, 'fixture-issues.json'), JSON.stringify(issues));
      writeFileSync(
        join(dir, 'gh'),
        [
          '#!/usr/bin/env bash',
          `echo "gh $*" >> ${calls}`,
          'prev=""',
          'for arg in "$@"; do',
          `  if [[ "$prev" == "--body-file" ]]; then cp "$arg" ${body}; fi`,
          '  if [[ "$prev" == "--jq" ]]; then filter="$arg"; fi',
          '  prev="$arg"',
          'done',
          'case "$1 $2" in',
          `  "issue list") cat ${join(dir, 'fixture-issues.json')} ;;`,
          `  api*) jq -r "$filter" ${join(dir, 'jobs.json')} ;;`,
          'esac',
          'exit 0',
          '',
        ].join('\n'),
      );
      chmodSync(join(dir, 'gh'), 0o755);
      const result = spawnSync(
        'bash',
        ['.github/scripts/codeql-failure-issue.sh'],
        {
          encoding: 'utf8',
          env: {
            PATH: dir + ':' + (process.env.PATH ?? ''),
            RUNNER_TEMP: dir,
            REPO: 'QwenLM/qwen-code',
            RUN_ID: '1',
            RUN_URL: 'https://github.com/QwenLM/qwen-code/actions/runs/1',
            DEDUP_LABEL: 'scope/ci-cd',
          },
        },
      );
      return {
        status: result.status,
        stderr: result.stderr,
        calls: existsSync(calls) ? readFileSync(calls, 'utf8') : '',
        body: existsSync(body) ? readFileSync(body, 'utf8') : '',
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it('opens a labelled issue naming the leg that did not finish', () => {
    const r = runScript({ issues: [] });
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls).toContain('gh issue create');
    expect(r.calls).toContain('--label type/bug --label scope/ci-cd');
    expect(r.body).toContain('<!-- codeql-nightly-failure -->');
    expect(r.body).toContain('CodeQL (javascript): cancelled');
    expect(r.body).not.toContain('CodeQL (java)');
  });

  it('comments on the open issue instead of filing a duplicate', () => {
    const r = runScript({
      issues: [{ number: 42, body: '<!-- codeql-nightly-failure -->\nold' }],
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls).toContain('gh issue comment 42');
    expect(r.calls).not.toContain('gh issue create');
  });
});
