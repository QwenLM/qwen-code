/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  decideLintInstall,
  parseLockedRootDevDepVersion,
  provisionLightweightLintTools,
} from './lint-needs-install.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../../..');

const SAMPLE_LOCKFILE = `lockfileVersion: '9.0'

importers:

  .:
    devDependencies:
      eslint:
        specifier: ^9.39.5
        version: 9.39.5(jiti@2.7.0)
      prettier:
        specifier: ^3.5.3
        version: 3.6.1
      yaml:
        specifier: ^2.8.1
        version: 2.9.0
    optionalDependencies:
      '@lydell/node-pty':
        specifier: 1.2.0-beta.10
        version: 1.2.0-beta.10

  packages/cli:
    dependencies:
      yaml:
        specifier: ^2.4.2
        version: 2.9.0
`;

test('parses exact locked prettier and yaml versions from pnpm-lock.yaml', () => {
  assert.equal(
    parseLockedRootDevDepVersion(SAMPLE_LOCKFILE, 'prettier'),
    '3.6.1',
  );
  assert.equal(parseLockedRootDevDepVersion(SAMPLE_LOCKFILE, 'yaml'), '2.9.0');
  assert.equal(
    parseLockedRootDevDepVersion(SAMPLE_LOCKFILE, 'eslint'),
    '9.39.5',
  );
  assert.equal(parseLockedRootDevDepVersion(SAMPLE_LOCKFILE, 'missing'), null);
  assert.equal(parseLockedRootDevDepVersion('', 'prettier'), null);

  const realLockfile = readFileSync(join(repoRoot, 'pnpm-lock.yaml'), 'utf8');
  const prettierVer = parseLockedRootDevDepVersion(realLockfile, 'prettier');
  const yamlVer = parseLockedRootDevDepVersion(realLockfile, 'yaml');
  assert.match(prettierVer ?? '', /^\d+\.\d+\.\d+/);
  assert.match(yamlVer ?? '', /^\d+\.\d+\.\d+/);
});

test('skips full node_modules on PR docs_only regardless of lint scope', () => {
  const decision = decideLintInstall({
    eventName: 'pull_request',
    ciProfile: 'docs_only',
    scope: null,
    lockfileText: SAMPLE_LOCKFILE,
  });
  assert.equal(decision.needNodeModules, false);
  assert.equal(decision.prettierVersion, '3.6.1');
  assert.equal(decision.yamlVersion, '2.9.0');
});

test('skips full node_modules on PR github_ci_only when ESLint has zero targets', () => {
  const decision = decideLintInstall({
    eventName: 'pull_request',
    ciProfile: 'github_ci_only',
    scope: { full: false, eslint: [], prettier: ['packages/cli/README.md'] },
    lockfileText: SAMPLE_LOCKFILE,
  });
  assert.equal(decision.needNodeModules, false);
  assert.equal(decision.prettierVersion, '3.6.1');
  assert.equal(decision.yamlVersion, '2.9.0');
});

test('requires full node_modules on PR github_ci_only when ESLint has targets or scope is full', () => {
  for (const scope of [
    null,
    { full: true, reason: 'history unavailable' },
    { full: false, eslint: ['.github/scripts/pr-safety-precheck.mjs'] },
  ]) {
    const decision = decideLintInstall({
      eventName: 'pull_request',
      ciProfile: 'github_ci_only',
      scope,
      lockfileText: SAMPLE_LOCKFILE,
    });
    assert.equal(decision.needNodeModules, true);
  }
});

test('fails closed to full node_modules on non-PR events, other profiles, or bad lockfile', () => {
  for (const eventName of ['push', 'merge_group', 'workflow_dispatch', '']) {
    const decision = decideLintInstall({
      eventName,
      ciProfile: 'docs_only',
      scope: { full: false, eslint: [] },
      lockfileText: SAMPLE_LOCKFILE,
    });
    assert.equal(decision.needNodeModules, true, `event=${eventName}`);
  }

  for (const ciProfile of ['full', 'ci_meta_only', 'java_only', '', 'other']) {
    const decision = decideLintInstall({
      eventName: 'pull_request',
      ciProfile,
      scope: { full: false, eslint: [] },
      lockfileText: SAMPLE_LOCKFILE,
    });
    assert.equal(decision.needNodeModules, true, `profile=${ciProfile}`);
  }

  const badLock = decideLintInstall({
    eventName: 'pull_request',
    ciProfile: 'docs_only',
    scope: { full: false, eslint: [] },
    lockfileText: 'invalid: true\n',
  });
  assert.equal(badLock.needNodeModules, true);
});

test('provisionLightweightLintTools caches under XDG_DATA_HOME and cleans node_modules on failure', () => {
  const root = mkdtempSync(join(tmpdir(), 'lint-lightweight-tools-'));
  try {
    const cwd = join(root, 'repo');
    const xdgData = join(root, 'xdg-data');
    mkdirSync(cwd, { recursive: true });
    mkdirSync(xdgData, { recursive: true });

    let npmCalls = 0;
    const fakeRunNpm = (args, { cwd: stageDir }) => {
      npmCalls += 1;
      assert.ok(args.includes('--ignore-scripts'));
      assert.ok(args.includes('prettier@3.6.1'));
      assert.ok(args.includes('yaml@2.9.0'));
      mkdirSync(join(stageDir, 'node_modules/prettier'), { recursive: true });
      mkdirSync(join(stageDir, 'node_modules/yaml'), { recursive: true });
      mkdirSync(join(stageDir, 'node_modules/.bin'), { recursive: true });
      writeFileSync(
        join(stageDir, 'node_modules/prettier/package.json'),
        JSON.stringify({ name: 'prettier', version: '3.6.1' }),
      );
      writeFileSync(
        join(stageDir, 'node_modules/yaml/package.json'),
        JSON.stringify({ name: 'yaml', version: '2.9.0' }),
      );
      writeFileSync(
        join(stageDir, 'node_modules/.bin/prettier'),
        '#!/bin/sh\n',
      );
    };
    const fakeVerify = () => {};

    const first = provisionLightweightLintTools({
      cwd,
      env: { XDG_DATA_HOME: xdgData },
      prettierVersion: '3.6.1',
      yamlVersion: '2.9.0',
      runNpm: fakeRunNpm,
      verifyImports: fakeVerify,
    });
    assert.equal(first.cacheHit, false);
    assert.equal(npmCalls, 1);
    assert.ok(existsSync(join(cwd, 'node_modules/prettier/package.json')));
    assert.ok(existsSync(join(cwd, 'node_modules/yaml/package.json')));
    assert.ok(existsSync(join(cwd, 'node_modules/.bin/prettier')));

    const second = provisionLightweightLintTools({
      cwd,
      env: { XDG_DATA_HOME: xdgData },
      prettierVersion: '3.6.1',
      yamlVersion: '2.9.0',
      runNpm: fakeRunNpm,
      verifyImports: fakeVerify,
    });
    assert.equal(second.cacheHit, true);
    assert.equal(npmCalls, 1);

    // Verification failure must clean up partial node_modules so fail-closed
    // full `pnpm install` starts clean.
    assert.throws(() =>
      provisionLightweightLintTools({
        cwd,
        env: { XDG_DATA_HOME: xdgData },
        prettierVersion: '3.6.1',
        yamlVersion: '2.9.0',
        runNpm: fakeRunNpm,
        verifyImports: () => {
          throw new Error('broken import');
        },
      }),
    );
    assert.equal(existsSync(join(cwd, 'node_modules')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('provisionLightweightLintTools preserves a concurrent valid toolDir untouched and replaces corrupt residue', () => {
  const root = mkdtempSync(join(tmpdir(), 'lint-lightweight-race-'));
  try {
    const cwd = join(root, 'repo');
    const xdgData = join(root, 'xdg-data');
    mkdirSync(cwd, { recursive: true });
    mkdirSync(xdgData, { recursive: true });

    const populateValid = (dir, marker) => {
      mkdirSync(join(dir, 'node_modules/prettier'), { recursive: true });
      mkdirSync(join(dir, 'node_modules/yaml'), { recursive: true });
      mkdirSync(join(dir, 'node_modules/.bin'), { recursive: true });
      writeFileSync(
        join(dir, 'node_modules/prettier/package.json'),
        JSON.stringify({ name: 'prettier', version: '3.6.1' }),
      );
      writeFileSync(
        join(dir, 'node_modules/yaml/package.json'),
        JSON.stringify({ name: 'yaml', version: '2.9.0' }),
      );
      writeFileSync(join(dir, 'node_modules/.bin/prettier'), '#!/bin/sh\n');
      if (marker) {
        writeFileSync(join(dir, 'winner-marker'), marker);
      }
    };

    const sharedToolDir = join(
      xdgData,
      'qwen-lint-tools',
      'v1-prettier-3.6.1-yaml-2.9.0',
    );
    const result = provisionLightweightLintTools({
      cwd,
      env: { XDG_DATA_HOME: xdgData },
      prettierVersion: '3.6.1',
      yamlVersion: '2.9.0',
      runNpm: (_args, { cwd: stageDir }) => {
        // Simulate another concurrent runner slot publishing a valid toolDir
        // before our stageDir rename runs.
        populateValid(sharedToolDir, 'job-a-live');
        populateValid(stageDir, 'job-b-loser');
      },
      verifyImports: () => {},
    });
    assert.equal(result.toolDir, sharedToolDir);
    assert.equal(
      readFileSync(join(sharedToolDir, 'winner-marker'), 'utf8'),
      'job-a-live',
      'concurrent live cache entry must remain untouched',
    );

    // Corrupt/partial residue (missing yaml) must be moved aside and replaced.
    const corruptRoot = join(root, 'xdg-corrupt');
    const corruptDir = join(
      corruptRoot,
      'qwen-lint-tools',
      'v1-prettier-3.6.1-yaml-2.9.0',
    );
    mkdirSync(join(corruptDir, 'node_modules/prettier'), { recursive: true });
    writeFileSync(join(corruptDir, 'stale-corrupt'), 'broken');
    provisionLightweightLintTools({
      cwd,
      env: { XDG_DATA_HOME: corruptRoot },
      prettierVersion: '3.6.1',
      yamlVersion: '2.9.0',
      runNpm: (_args, { cwd: stageDir }) => {
        populateValid(stageDir, 'rebuilt');
      },
      verifyImports: () => {},
    });
    assert.equal(existsSync(join(corruptDir, 'stale-corrupt')), false);
    assert.equal(
      readFileSync(join(corruptDir, 'winner-marker'), 'utf8'),
      'rebuilt',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ci.yml wires demand-driven lint install fail-closed and registers this suite', () => {
  const ci = readFileSync(join(repoRoot, '.github/workflows/ci.yml'), 'utf8');
  assert.ok(ci.includes("id: 'lint_install_mode'"));
  assert.ok(ci.includes('node .github/scripts/ci/lint-needs-install.mjs'));
  assert.ok(ci.includes("id: 'lightweight_lint_tools'"));
  assert.ok(
    ci.includes(
      "steps.lint_install_mode.outputs.need_node_modules != 'false' || steps.lightweight_lint_tools.outcome != 'success'",
    ),
  );
  for (const list of ['HELPER_TESTS_DEP_FREE', 'HELPER_TESTS']) {
    const match = new RegExp(`^ {2}${list}:\\s+'([^']+)'`, 'm').exec(ci);
    assert.ok(match, `${list} missing`);
    assert.ok(
      match[1].includes('.github/scripts/ci/lint-needs-install.test.mjs'),
      `lint-needs-install.test.mjs missing from ${list}`,
    );
  }
});
