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
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import {
  CI_PROFILES,
  classifyChangedFiles,
} from '../../.github/scripts/ci/classify-profile.mjs';

const yml = parse(readFileSync('.github/workflows/codeql.yml', 'utf8'));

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

  it('partitions JavaScript between the primary tree, Harness, Web Shell, and tests without breaking category continuity or TRAP caching', () => {
    const entries = yml.jobs.codeql.strategy.matrix.include;
    const legNames = entries.map((entry) => entry.name ?? entry.language);
    expect(new Set(legNames).size).toBe(entries.length);

    const js = entries.filter((entry) => entry.language === 'javascript');
    expect(js).toHaveLength(4);

    const [primary, ...splitLegs] = js;
    // Pin the exact matrix keys on the primary JS leg: `analyze` folds every
    // matrix key into the default category when `category` is unset, so adding
    // any key here would fork the primary Security tab category.
    expect(Object.keys(primary).sort()).toEqual(['language', 'timeout']);
    expect(yml.jobs.codeql['timeout-minutes']).toBe('${{ matrix.timeout }}');
    expect(primary.timeout).toBe(240);

    expect(splitLegs.map((entry) => entry.name)).toEqual([
      'harness',
      'web-shell',
      'tests',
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
    }

    const init = yml.jobs.codeql.steps.find((step) =>
      String(step.uses ?? '').startsWith('github/codeql-action/init@'),
    );
    const analysis = yml.jobs.codeql.steps.find((step) =>
      String(step.uses ?? '').startsWith('github/codeql-action/analyze@'),
    );

    // Evaluate the inline config expression for every matrix entry and verify
    // the emitted YAML partitions the exact same paths with no overlap.
    const configExpr = init.with.config;
    const outerMatch = configExpr.match(
      /^\$\{\{ matrix\.language == 'javascript' && \((.+)\) \|\| '' \}\}$/,
    );
    expect(outerMatch).not.toBeNull();

    const branches = outerMatch[1].split(' || ');
    expect(branches).toHaveLength(splitLegs.length + 1);

    const splitConfigsByLeg = new Map();
    for (const branch of branches.slice(0, -1)) {
      const branchMatch = branch.match(
        /^\(matrix\.name == '([^']+)' && '([^']+)'\)$/,
      );
      expect(branchMatch).not.toBeNull();
      const [, legName, configYaml] = branchMatch;
      const parsed = parse(configYaml);
      expect(Array.isArray(parsed.paths)).toBe(true);
      if (legName === 'tests') {
        expect(Object.keys(parsed).sort()).toEqual(['paths', 'paths-ignore']);
      } else {
        expect(Object.keys(parsed)).toEqual(['paths']);
      }
      splitConfigsByLeg.set(legName, parsed);
    }

    const fallbackMatch = branches.at(-1).match(/^'([^']+)'$/);
    expect(fallbackMatch).not.toBeNull();
    const primaryConfig = parse(fallbackMatch[1]);
    expect(Object.keys(primaryConfig)).toEqual(['paths-ignore']);

    expect([...splitConfigsByLeg.keys()]).toEqual(
      splitLegs.map((leg) => leg.name),
    );
    const packageSplitPaths = [
      ...splitConfigsByLeg.get('harness').paths,
      ...splitConfigsByLeg.get('web-shell').paths,
    ];
    // The cross-tree tests leg excludes package-split trees so test files under
    // Harness and Web Shell stay exclusively in their own legs.
    expect(splitConfigsByLeg.get('tests')['paths-ignore']).toEqual(
      packageSplitPaths,
    );

    const allSplitPaths = [...splitConfigsByLeg.values()].flatMap(
      (cfg) => cfg.paths,
    );
    expect(new Set(allSplitPaths).size).toBe(allSplitPaths.length);
    expect(primaryConfig['paths-ignore']).toEqual(allSplitPaths);

    for (const splitPath of allSplitPaths) {
      if (!splitPath.includes('*')) {
        expect(existsSync(splitPath), `${splitPath} must exist`).toBe(true);
      }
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
    expect([...splitConfigsByLeg.get('harness').paths].sort()).toEqual(
      harnessOnlyPackages,
    );
    expect(splitConfigsByLeg.get('web-shell').paths).toEqual([
      'packages/web-shell',
    ]);
    expect(splitConfigsByLeg.get('tests').paths).toEqual([
      '**/*.test.*',
      '**/*.spec.*',
      '**/__tests__/**',
      'integration-tests',
      'scripts/tests',
    ]);

    expect(init.with['trap-caching']).toBe(false);
    expect(analysis.with.category).toBe('${{ matrix.category }}');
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
