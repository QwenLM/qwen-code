/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import {
  ARCH_SENSITIVE_WORKSPACES,
  CACHE_SCHEMA_VERSION,
  EXTRA_WORKSPACE_TEST_DEPS,
  EXTRA_WORKSPACE_TEST_INPUTS,
  SHARED_VITEST_INPUTS,
  computeWorkspaceTestSignatures,
  discoverWorkspaces,
  filterPassedWorkspaces,
  isWorkspaceVitestConfig,
  parseNodeMajor,
  readTestCache,
  recordPassedWorkspaces,
  resolveWorkspaceTargets,
} from './workspace-test-cache.mjs';

const repoRoot = resolve(import.meta.dirname, '../..');
const scriptPath = resolve(import.meta.dirname, 'workspace-test-cache.mjs');

const sampleContext = {
  platform: 'linux',
  arch: 'x64',
  nodeVersion: 'v22.22.3',
  nodeMajor: 22,
  shard: '1/2',
  coverage: false,
};

const sampleWorkspaces = [
  { name: '@test/core', dir: 'packages/core', deps: [], hasTestCi: true },
  {
    name: '@test/cli',
    dir: 'packages/cli',
    deps: ['@test/core'],
    hasTestCi: true,
  },
  {
    name: '@test/channel',
    dir: 'packages/channels/base',
    deps: [],
    hasTestCi: true,
  },
  {
    name: '@test/nested',
    dir: 'packages/channels/base/nested',
    deps: [],
    hasTestCi: true,
  },
  {
    name: '@test/lib-no-ci',
    dir: 'packages/lib-no-ci',
    deps: [],
    hasTestCi: false,
  },
];

const sampleFiles = [
  { path: 'package.json', blob: 'root-pkg' },
  { path: 'pnpm-lock.yaml', blob: 'lock-1' },
  { path: 'vitest.config.ts', blob: 'root-vitest' },
  { path: 'scripts/vitest-global-setup.js', blob: 'global-setup' },
  { path: 'scripts/ci/linux-unit-sequencer.ts', blob: 'seq-1' },
  { path: 'packages/core/package.json', blob: 'core-pkg' },
  { path: 'packages/core/src/index.ts', blob: 'core-src' },
  { path: 'packages/core/src/index.test.ts', blob: 'core-test' },
  { path: 'packages/core/vitest.config.ts', blob: 'core-vitest' },
  { path: 'packages/cli/package.json', blob: 'cli-pkg' },
  { path: 'packages/cli/src/index.ts', blob: 'cli-src' },
  { path: 'packages/cli/src/index.test.ts', blob: 'cli-test' },
  { path: 'packages/cli/vitest.config.ts', blob: 'cli-vitest' },
  { path: 'packages/channels/base/src/index.ts', blob: 'ch-src' },
  { path: 'packages/channels/base/src/index.test.ts', blob: 'ch-test' },
  { path: 'packages/channels/base/nested/src/index.ts', blob: 'nested-src' },
  {
    path: 'packages/channels/base/nested/src/index.test.ts',
    blob: 'nested-test',
  },
  { path: 'packages/lib-no-ci/src/index.ts', blob: 'lib-src' },
];

function withFile(files, path, blob) {
  const exists = files.some((entry) => entry.path === path);
  return exists
    ? files.map((entry) => (entry.path === path ? { path, blob } : entry))
    : [...files, { path, blob }];
}

function changedDirs(before, after) {
  return Object.keys(before)
    .filter((dir) => before[dir].signature !== after[dir].signature)
    .sort();
}

describe('computeWorkspaceTestSignatures', () => {
  it('invalidates changed source workspace and transitive dependents only', () => {
    const base = computeWorkspaceTestSignatures(sampleWorkspaces, sampleFiles, {
      context: sampleContext,
      extraInputs: {},
    });
    const afterCoreSrc = computeWorkspaceTestSignatures(
      sampleWorkspaces,
      withFile(sampleFiles, 'packages/core/src/index.ts', 'core-src-v2'),
      { context: sampleContext, extraInputs: {} },
    );
    assert.deepEqual(changedDirs(base, afterCoreSrc), [
      'packages/cli',
      'packages/core',
    ]);
    assert.notEqual(
      base['packages/core'].buildInputHash,
      afterCoreSrc['packages/core'].buildInputHash,
    );
    assert.notEqual(
      base['packages/cli'].buildInputHash,
      afterCoreSrc['packages/cli'].buildInputHash,
    );
    assert.equal(
      base['packages/core'].ownTestFilesHash,
      afterCoreSrc['packages/core'].ownTestFilesHash,
    );
  });

  it('invalidates only own workspace when a test file changes, keeping dependents cached', () => {
    const base = computeWorkspaceTestSignatures(sampleWorkspaces, sampleFiles, {
      context: sampleContext,
      extraInputs: {},
    });
    const afterCoreTest = computeWorkspaceTestSignatures(
      sampleWorkspaces,
      withFile(sampleFiles, 'packages/core/src/index.test.ts', 'core-test-v2'),
      { context: sampleContext, extraInputs: {} },
    );
    assert.deepEqual(changedDirs(base, afterCoreTest), ['packages/core']);
    assert.equal(
      base['packages/core'].buildInputHash,
      afterCoreTest['packages/core'].buildInputHash,
    );
    assert.notEqual(
      base['packages/core'].ownTestFilesHash,
      afterCoreTest['packages/core'].ownTestFilesHash,
    );
    assert.equal(
      base['packages/cli'].signature,
      afterCoreTest['packages/cli'].signature,
    );
  });

  it('invalidates only owning workspace when its own vitest config changes', () => {
    const base = computeWorkspaceTestSignatures(sampleWorkspaces, sampleFiles, {
      context: sampleContext,
      extraInputs: {},
    });
    const afterCliVitest = computeWorkspaceTestSignatures(
      sampleWorkspaces,
      withFile(sampleFiles, 'packages/cli/vitest.config.ts', 'cli-vitest-v2'),
      { context: sampleContext, extraInputs: {} },
    );
    assert.deepEqual(changedDirs(base, afterCliVitest), ['packages/cli']);
    assert.notEqual(
      base['packages/cli'].vitestConfigHash,
      afterCliVitest['packages/cli'].vitestConfigHash,
    );
    assert.equal(
      base['packages/core'].vitestConfigHash,
      afterCliVitest['packages/core'].vitestConfigHash,
    );
  });

  it('invalidates all workspaces when a shared vitest runner file or global build input changes', () => {
    const base = computeWorkspaceTestSignatures(sampleWorkspaces, sampleFiles, {
      context: sampleContext,
      extraInputs: {},
    });
    const allDirs = sampleWorkspaces.map((w) => w.dir).sort();

    for (const sharedFile of [
      'vitest.config.ts',
      'scripts/vitest-global-setup.js',
      'scripts/ci/linux-unit-sequencer.ts',
    ]) {
      const next = computeWorkspaceTestSignatures(
        sampleWorkspaces,
        withFile(sampleFiles, sharedFile, 'changed'),
        { context: sampleContext, extraInputs: {} },
      );
      assert.deepEqual(changedDirs(base, next), allDirs, sharedFile);
      for (const dir of allDirs) {
        assert.notEqual(
          base[dir].vitestConfigHash,
          next[dir].vitestConfigHash,
          sharedFile,
        );
      }
    }

    const afterLockfile = computeWorkspaceTestSignatures(
      sampleWorkspaces,
      withFile(sampleFiles, 'pnpm-lock.yaml', 'lock-2'),
      { context: sampleContext, extraInputs: {} },
    );
    assert.deepEqual(changedDirs(base, afterLockfile), allDirs);
  });

  it('keeps nested workspace test files isolated from parent workspace', () => {
    const base = computeWorkspaceTestSignatures(sampleWorkspaces, sampleFiles, {
      context: sampleContext,
      extraInputs: {},
    });
    const afterNested = computeWorkspaceTestSignatures(
      sampleWorkspaces,
      withFile(
        sampleFiles,
        'packages/channels/base/nested/src/index.test.ts',
        'nested-test-v2',
      ),
      { context: sampleContext, extraInputs: {} },
    );
    assert.deepEqual(changedDirs(base, afterNested), [
      'packages/channels/base/nested',
    ]);
  });

  it('tracks extra cross-workspace test fixture inputs', () => {
    const filesWithLocale = [
      ...sampleFiles,
      { path: 'packages/serve/src/support/i18n/locales/zh.js', blob: 'zh-v1' },
    ];
    const extraInputs = {
      'packages/cli': ['packages/serve/src/support/i18n/locales/zh.js'],
    };
    const base = computeWorkspaceTestSignatures(
      sampleWorkspaces,
      filesWithLocale,
      { context: sampleContext, extraInputs, extraTestDeps: {} },
    );
    const updated = computeWorkspaceTestSignatures(
      sampleWorkspaces,
      withFile(
        filesWithLocale,
        'packages/serve/src/support/i18n/locales/zh.js',
        'zh-v2',
      ),
      { context: sampleContext, extraInputs, extraTestDeps: {} },
    );
    assert.deepEqual(changedDirs(base, updated), ['packages/cli']);
  });

  it('tracks EXTRA_WORKSPACE_TEST_DEPS without creating build-graph cycles', () => {
    // Mirror cli -> serve in package.json while serve's tests execute cli's
    // build output via extraTestDeps.
    const cyclicTestGraph = [
      { name: '@test/serve', dir: 'packages/serve', deps: [], hasTestCi: true },
      {
        name: '@test/cli',
        dir: 'packages/cli',
        deps: ['@test/serve'],
        hasTestCi: true,
      },
    ];
    const graphFiles = [
      { path: 'packages/serve/src/index.ts', blob: 'serve-src-1' },
      { path: 'packages/serve/src/index.test.ts', blob: 'serve-test-1' },
      { path: 'packages/cli/src/index.ts', blob: 'cli-src-1' },
      { path: 'packages/cli/src/index.test.ts', blob: 'cli-test-1' },
    ];
    const extraTestDeps = { 'packages/serve': ['packages/cli'] };
    const base = computeWorkspaceTestSignatures(cyclicTestGraph, graphFiles, {
      context: sampleContext,
      extraInputs: {},
      extraTestDeps,
    });

    // Editing cli production source invalidates both cli and serve tests.
    const afterCliSrc = computeWorkspaceTestSignatures(
      cyclicTestGraph,
      withFile(graphFiles, 'packages/cli/src/index.ts', 'cli-src-2'),
      { context: sampleContext, extraInputs: {}, extraTestDeps },
    );
    assert.deepEqual(changedDirs(base, afterCliSrc), [
      'packages/cli',
      'packages/serve',
    ]);
    assert.equal(
      base['packages/serve'].buildInputHash,
      afterCliSrc['packages/serve'].buildInputHash,
    );
    assert.notEqual(
      base['packages/serve'].ownTestFilesHash,
      afterCliSrc['packages/serve'].ownTestFilesHash,
    );

    // Editing only a cli test file invalidates cli but keeps serve cached.
    const afterCliTest = computeWorkspaceTestSignatures(
      cyclicTestGraph,
      withFile(graphFiles, 'packages/cli/src/index.test.ts', 'cli-test-2'),
      { context: sampleContext, extraInputs: {}, extraTestDeps },
    );
    assert.deepEqual(changedDirs(base, afterCliTest), ['packages/cli']);
  });

  it('ignores docs and workflow edits and is independent of file order', () => {
    const base = computeWorkspaceTestSignatures(sampleWorkspaces, sampleFiles, {
      context: sampleContext,
      extraInputs: {},
    });
    const reversed = computeWorkspaceTestSignatures(
      sampleWorkspaces,
      [...sampleFiles].reverse(),
      { context: sampleContext, extraInputs: {} },
    );
    assert.deepEqual(reversed, base);

    const withDocs = computeWorkspaceTestSignatures(
      sampleWorkspaces,
      [
        ...sampleFiles,
        { path: 'docs/design/something.md', blob: 'doc-1' },
        { path: '.github/workflows/ci.yml', blob: 'ci-1' },
        { path: 'README.md', blob: 'readme-1' },
      ],
      { context: sampleContext, extraInputs: {} },
    );
    assert.deepEqual(changedDirs(base, withDocs), []);
  });

  it('changes signatures globally on platform, nodeMajor, shard, and coverage changes while sharing across patch versions and pure-JS arches', () => {
    const workspacesWithNative = [
      ...sampleWorkspaces,
      {
        name: '@test/audio-capture',
        dir: 'packages/audio-capture',
        deps: [],
        hasTestCi: true,
      },
      {
        name: '@test/node-repl',
        dir: 'packages/node-repl',
        deps: [],
        hasTestCi: true,
      },
      {
        name: '@test/qwen-live',
        dir: 'packages/qwen-live',
        deps: [],
        hasTestCi: true,
      },
    ];
    const filesWithNative = [
      ...sampleFiles,
      { path: 'packages/audio-capture/src/index.ts', blob: 'audio-src' },
      { path: 'packages/audio-capture/src/index.test.ts', blob: 'audio-test' },
      { path: 'packages/node-repl/src/index.ts', blob: 'repl-src' },
      { path: 'packages/node-repl/src/index.test.ts', blob: 'repl-test' },
      { path: 'packages/qwen-live/src/index.ts', blob: 'live-src' },
      { path: 'packages/qwen-live/src/index.test.ts', blob: 'live-test' },
    ];
    const base = computeWorkspaceTestSignatures(
      workspacesWithNative,
      filesWithNative,
      {
        context: sampleContext,
        extraInputs: {},
      },
    );
    const allDirs = workspacesWithNative.map((w) => w.dir).sort();

    // Platform, Node major, shard, and coverage invalidate EVERY workspace.
    for (const override of [
      { platform: 'darwin' },
      { nodeVersion: 'v24.0.0', nodeMajor: 24 },
      { shard: '2/2' },
      { coverage: true },
    ]) {
      const next = computeWorkspaceTestSignatures(
        workspacesWithNative,
        filesWithNative,
        {
          context: { ...sampleContext, ...override },
          extraInputs: {},
        },
      );
      assert.deepEqual(changedDirs(base, next), allDirs);
    }

    // Node patch bumps within the same major preserve all signatures.
    const sameMajor = computeWorkspaceTestSignatures(
      workspacesWithNative,
      filesWithNative,
      {
        context: { ...sampleContext, nodeVersion: 'v22.14.0', nodeMajor: 22 },
        extraInputs: {},
      },
    );
    assert.deepEqual(changedDirs(base, sameMajor), []);

    // Arch change (x64 -> arm64) invalidates ONLY ARCH_SENSITIVE_WORKSPACES,
    // keeping pure JS/TS workspaces identical for cross-arch cache sharing.
    const arm64 = computeWorkspaceTestSignatures(
      workspacesWithNative,
      filesWithNative,
      {
        context: { ...sampleContext, arch: 'arm64' },
        extraInputs: {},
      },
    );
    assert.deepEqual(changedDirs(base, arm64), [
      'packages/audio-capture',
      'packages/core',
      'packages/node-repl',
      'packages/qwen-live',
    ]);
    assert.equal(base['packages/core'].archSensitive, true);
    assert.equal(base['packages/cli'].archSensitive, false);
    assert.equal(base['packages/audio-capture'].archSensitive, true);
    assert.equal(base['packages/node-repl'].archSensitive, true);
    assert.equal(base['packages/qwen-live'].archSensitive, true);
    assert.equal(parseNodeMajor('v22.22.3'), 22);
    assert.equal(parseNodeMajor('invalid'), null);
  });

  it('ignores .qwen-unit-test-cache entries when computing signatures', () => {
    const base = computeWorkspaceTestSignatures(sampleWorkspaces, sampleFiles, {
      context: sampleContext,
      extraInputs: {},
    });
    const withCacheFile = computeWorkspaceTestSignatures(
      sampleWorkspaces,
      [
        ...sampleFiles,
        { path: '.qwen-unit-test-cache/passed.json', blob: 'cache-blob-1' },
      ],
      { context: sampleContext, extraInputs: {} },
    );
    assert.deepEqual(changedDirs(base, withCacheFile), []);
  });

  it('recognizes workspace vitest config filenames accurately', () => {
    assert.equal(
      isWorkspaceVitestConfig('packages/cli', 'packages/cli/vitest.config.ts'),
      true,
    );
    assert.equal(
      isWorkspaceVitestConfig(
        'packages/cli',
        'packages/cli/vitest.hosted.config.mjs',
      ),
      true,
    );
    assert.equal(
      isWorkspaceVitestConfig(
        'packages/cli',
        'packages/cli/src/vitest.config.ts',
      ),
      false,
    );
    assert.equal(
      isWorkspaceVitestConfig('packages/cli', 'packages/core/vitest.config.ts'),
      false,
    );
  });
});

describe('cache persistence and fail-closed filtering', () => {
  it('fails closed on missing, corrupt, schema-mismatched, or context-mismatched cache files', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'ws-test-cache-state-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const sigs = computeWorkspaceTestSignatures(sampleWorkspaces, sampleFiles, {
      context: sampleContext,
      extraInputs: {},
    });
    const targets = resolveWorkspaceTargets(sampleWorkspaces, []);

    const missing = readTestCache(join(dir, 'nope.json'), sampleContext);
    assert.equal(missing.valid, false);
    assert.equal(missing.reason, 'missing');
    assert.equal(
      filterPassedWorkspaces(targets, sigs, missing).pending.length,
      targets.length,
    );

    const corruptPath = join(dir, 'corrupt.json');
    writeFileSync(corruptPath, '{not json');
    assert.equal(readTestCache(corruptPath, sampleContext).reason, 'corrupt');

    const badSchemaPath = join(dir, 'schema.json');
    writeFileSync(
      badSchemaPath,
      JSON.stringify({
        schemaVersion: CACHE_SCHEMA_VERSION + 1,
        context: sampleContext,
        passed: {},
      }),
    );
    assert.equal(
      readTestCache(badSchemaPath, sampleContext).reason,
      'schema-mismatch',
    );

    for (const [label, badCtx] of [
      ['os', { ...sampleContext, platform: 'win32' }],
      [
        'nodeMajor',
        { ...sampleContext, nodeVersion: 'v20.19.0', nodeMajor: 20 },
      ],
      [
        'conflicting-node',
        { ...sampleContext, nodeVersion: 'v24.0.0', nodeMajor: 22 },
      ],
      ['shard', { ...sampleContext, shard: '2/2' }],
      ['coverage', { ...sampleContext, coverage: true }],
    ]) {
      const ctxPath = join(dir, `wrong-${label}.json`);
      writeFileSync(
        ctxPath,
        JSON.stringify({
          schemaVersion: CACHE_SCHEMA_VERSION,
          context: badCtx,
          passed: { 'packages/core': sigs['packages/core'] },
        }),
      );
      const loaded = readTestCache(ctxPath, sampleContext);
      assert.equal(loaded.valid, false, label);
      assert.equal(loaded.reason, 'context-mismatch', label);
      assert.equal(
        filterPassedWorkspaces(targets, sigs, loaded).skipped.length,
        0,
        label,
      );
    }

    const badSigPath = join(dir, 'bad-sig.json');
    writeFileSync(
      badSigPath,
      JSON.stringify({
        schemaVersion: CACHE_SCHEMA_VERSION,
        context: sampleContext,
        passed: { 'packages/core': { signature: 'short' } },
      }),
    );
    const badSig = readTestCache(badSigPath, sampleContext);
    assert.equal(badSig.valid, true);
    assert.equal(
      filterPassedWorkspaces(targets, sigs, badSig).skipped.length,
      0,
    );
  });

  it('shares X64 -> ARM64 hits for pure JS/TS workspaces while missing arch-sensitive workspaces', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'ws-test-cache-xarch-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const cacheFile = join(dir, '.qwen-unit-test-cache', 'passed.json');

    const workspaces = [
      {
        name: '@test/settings',
        dir: 'packages/settings',
        deps: [],
        hasTestCi: true,
      },
      {
        name: '@test/audio-capture',
        dir: 'packages/audio-capture',
        deps: [],
        hasTestCi: true,
      },
      {
        name: '@test/node-repl',
        dir: 'packages/node-repl',
        deps: [],
        hasTestCi: true,
      },
      {
        name: '@test/qwen-live',
        dir: 'packages/qwen-live',
        deps: [],
        hasTestCi: true,
      },
    ];
    const files = [
      { path: 'package.json', blob: 'root-pkg' },
      { path: 'packages/settings/src/index.ts', blob: 'settings-src' },
      { path: 'packages/audio-capture/src/index.ts', blob: 'audio-src' },
      { path: 'packages/node-repl/src/index.ts', blob: 'repl-src' },
      { path: 'packages/qwen-live/src/index.ts', blob: 'live-src' },
    ];
    const arm64Ctx = {
      platform: 'linux',
      arch: 'arm64',
      nodeVersion: 'v22.14.0',
      nodeMajor: 22,
      shard: '1/2',
      coverage: false,
    };
    const x64Ctx = {
      platform: 'linux',
      arch: 'x64',
      nodeVersion: 'v22.22.3',
      nodeMajor: 22,
      shard: '1/2',
      coverage: false,
    };

    const arm64Sigs = computeWorkspaceTestSignatures(workspaces, files, {
      context: arm64Ctx,
      extraInputs: {},
    });
    const x64Sigs = computeWorkspaceTestSignatures(workspaces, files, {
      context: x64Ctx,
      extraInputs: {},
    });
    const allTargets = resolveWorkspaceTargets(workspaces, []);

    // Record on X64 (as push: main does on the persistent ecs-qwen fleet).
    recordPassedWorkspaces(cacheFile, allTargets, x64Sigs, x64Ctx);

    // Filter on an ARM64 fork-PR runner: pure JS/TS settings hits; native
    // audio-capture, node-repl, and qwen-live fail closed and remain pending.
    const loadedOnArm64 = readTestCache(cacheFile, arm64Ctx);
    assert.equal(loadedOnArm64.valid, true);
    const filteredOnArm64 = filterPassedWorkspaces(
      allTargets,
      arm64Sigs,
      loadedOnArm64,
    );
    assert.deepEqual(
      filteredOnArm64.skipped.map((entry) => entry.dir),
      ['packages/settings'],
    );
    assert.deepEqual(filteredOnArm64.pending.map((entry) => entry.dir).sort(), [
      'packages/audio-capture',
      'packages/node-repl',
      'packages/qwen-live',
    ]);

    // Filter on the X64 arch that recorded: all four hit.
    const loadedOnX64 = readTestCache(cacheFile, x64Ctx);
    assert.equal(loadedOnX64.valid, true);
    const filteredOnX64 = filterPassedWorkspaces(
      allTargets,
      x64Sigs,
      loadedOnX64,
    );
    assert.deepEqual(filteredOnX64.pending, []);
    assert.deepEqual(filteredOnX64.skipped.map((entry) => entry.dir).sort(), [
      'packages/audio-capture',
      'packages/node-repl',
      'packages/qwen-live',
      'packages/settings',
    ]);
  });

  it('accumulates passing workspaces across recordPassedWorkspaces calls', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'ws-test-cache-accum-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const cacheFile = join(dir, 'nested', 'passed.json');

    const sigs = computeWorkspaceTestSignatures(sampleWorkspaces, sampleFiles, {
      context: sampleContext,
      extraInputs: {},
    });
    const coreTarget = resolveWorkspaceTargets(sampleWorkspaces, [
      'packages/core',
    ]);
    const cliTarget = resolveWorkspaceTargets(sampleWorkspaces, ['@test/cli']);

    recordPassedWorkspaces(cacheFile, coreTarget, sigs, sampleContext);
    recordPassedWorkspaces(cacheFile, cliTarget, sigs, sampleContext);

    const loaded = readTestCache(cacheFile, sampleContext);
    assert.equal(loaded.valid, true);
    const allTargets = resolveWorkspaceTargets(sampleWorkspaces, []);
    const filtered = filterPassedWorkspaces(allTargets, sigs, loaded);
    assert.deepEqual(filtered.skipped.map((entry) => entry.dir).sort(), [
      'packages/cli',
      'packages/core',
    ]);
    assert.deepEqual(filtered.pending.map((entry) => entry.dir).sort(), [
      'packages/channels/base',
      'packages/channels/base/nested',
    ]);
  });
});

describe('workspace-test-cache CLI end-to-end', () => {
  function createFixtureRepo(t) {
    const root = mkdtempSync(join(tmpdir(), 'ws-test-cache-cli-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));

    const write = (rel, content) => {
      const full = join(root, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content, 'utf8');
    };

    write(
      'package.json',
      JSON.stringify({
        name: 'fixture-root',
        private: true,
        workspaces: ['packages/*'],
      }),
    );
    write('.gitignore', 'dist/\n.cache/\n');
    write('vitest.config.ts', 'export default {};\n');
    write(
      'packages/core/package.json',
      JSON.stringify({
        name: '@fixture/core',
        scripts: { 'test:ci': 'vitest run' },
      }),
    );
    write('packages/core/src/index.ts', 'export const v = 1;\n');
    write('packages/core/src/index.test.ts', 'export const t = 1;\n');
    write('packages/core/vitest.config.ts', 'export default {};\n');

    write(
      'packages/cli/package.json',
      JSON.stringify({
        name: '@fixture/cli',
        dependencies: { '@fixture/core': 'workspace:*' },
        scripts: { 'test:ci': 'vitest run' },
      }),
    );
    write('packages/cli/src/index.ts', 'export const c = 1;\n');
    write('packages/cli/src/index.test.ts', 'export const ct = 1;\n');
    write('packages/cli/vitest.config.ts', 'export default {};\n');

    write(
      'packages/docs-only/package.json',
      JSON.stringify({ name: '@fixture/docs-only' }),
    );
    write('packages/docs-only/index.ts', 'export {};\n');

    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], {
      cwd: root,
    });
    execFileSync('git', ['add', '-A'], { cwd: root });
    execFileSync(
      'git',
      [
        '-c',
        'core.hooksPath=/dev/null',
        'commit',
        '--no-verify',
        '-q',
        '-m',
        'init',
      ],
      { cwd: root },
    );

    const cli = (...args) =>
      spawnSync(process.execPath, [scriptPath, ...args], {
        cwd: root,
        env: { ...process.env, WORKSPACE_TEST_CACHE_ROOT: root },
        encoding: 'utf8',
      });

    return { root, write, cli };
  }

  it('supports hash, filter-passed, and record-passed across edits and --at HEAD', (t) => {
    const { root, write, cli } = createFixtureRepo(t);
    const cacheFile = join(root, '.cache', 'test-passed.json');

    // hash lists test:ci workspaces by default, and --all includes non-test:ci ones
    const hashRes = cli('hash');
    assert.equal(hashRes.status, 0, hashRes.stderr);
    const hashJson = JSON.parse(hashRes.stdout);
    assert.deepEqual(Object.keys(hashJson.workspaces).sort(), [
      'packages/cli',
      'packages/core',
    ]);
    const hashAll = JSON.parse(cli('hash', '--all').stdout);
    assert.deepEqual(Object.keys(hashAll.workspaces).sort(), [
      'packages/cli',
      'packages/core',
      'packages/docs-only',
    ]);

    // Cold filter-passed returns all test:ci workspaces
    const cold = cli('filter-passed', cacheFile);
    assert.equal(cold.status, 0, cold.stderr);
    assert.deepEqual(cold.stdout.trim().split('\n'), [
      'packages/cli',
      'packages/core',
    ]);

    // record-passed accepts package names and dirs
    const rec = cli(
      'record-passed',
      cacheFile,
      '@fixture/core',
      'packages/cli',
    );
    assert.equal(rec.status, 0, rec.stderr);

    // Warm filter-passed skips both
    const warm = cli('filter-passed', cacheFile, '--json');
    assert.equal(warm.status, 0, warm.stderr);
    const warmJson = JSON.parse(warm.stdout);
    assert.equal(warmJson.cacheValid, true);
    assert.deepEqual(warmJson.pending, []);
    assert.deepEqual(warmJson.skipped, ['packages/cli', 'packages/core']);

    // Unstaged docs edit preserves cache hits
    write('README.md', '# untouched tests\n');
    assert.equal(cli('filter-passed', cacheFile).stdout.trim(), '');

    // Unstaged test edit in core invalidates ONLY core (cli stays skipped)
    write('packages/core/src/index.test.ts', 'export const t = 2;\n');
    assert.deepEqual(
      cli('filter-passed', cacheFile).stdout.trim().split('\n'),
      ['packages/core'],
    );
    // --at HEAD ignores dirty worktree edits and still hits the cached HEAD signatures
    assert.equal(
      cli('filter-passed', cacheFile, '--at', 'HEAD').stdout.trim(),
      '',
    );

    // Unstaged source edit in core invalidates BOTH core and dependent cli
    write('packages/core/src/index.ts', 'export const v = 2;\n');
    assert.deepEqual(
      cli('filter-passed', cacheFile).stdout.trim().split('\n'),
      ['packages/cli', 'packages/core'],
    );

    // Re-record both, then add an untracked test file in cli -> invalidates cli
    assert.equal(
      cli('record-passed', cacheFile, 'packages/core', 'packages/cli').status,
      0,
    );
    assert.equal(cli('filter-passed', cacheFile).stdout.trim(), '');
    write('packages/cli/src/extra.test.ts', 'export const extra = 1;\n');
    assert.deepEqual(
      cli('filter-passed', cacheFile).stdout.trim().split('\n'),
      ['packages/cli'],
    );

    // Deleting the untracked test file restores cache hit cleanly
    unlinkSync(join(root, 'packages/cli/src/extra.test.ts'));
    assert.equal(cli('filter-passed', cacheFile).stdout.trim(), '');

    // Explicit caller workspace tokens are preserved in filter-passed output
    write('packages/cli/vitest.config.ts', 'export default { test: {} };\n');
    assert.deepEqual(
      cli('filter-passed', cacheFile, '@fixture/cli', '@fixture/core')
        .stdout.trim()
        .split('\n'),
      ['@fixture/cli'],
    );
  });

  it('keeps workspace digests unchanged when .qwen-unit-test-cache/passed.json exists in repo root', (t) => {
    const { root, cli } = createFixtureRepo(t);
    // Note: fixture .gitignore deliberately omits `.qwen-unit-test-cache/` to
    // prove collectRepoFiles() ignores it even when unignored in git!
    const beforeHash = JSON.parse(cli('hash').stdout);
    const inRepoCache = join(root, '.qwen-unit-test-cache', 'passed.json');

    const rec = cli(
      'record-passed',
      inRepoCache,
      'packages/core',
      'packages/cli',
    );
    assert.equal(rec.status, 0, rec.stderr);
    assert.equal(existsSync(inRepoCache), true);

    const afterHash = JSON.parse(cli('hash').stdout);
    assert.deepEqual(afterHash.workspaces, beforeHash.workspaces);

    const filtered = JSON.parse(
      cli('filter-passed', inRepoCache, '--json').stdout,
    );
    assert.equal(filtered.cacheValid, true);
    assert.deepEqual(filtered.pending, []);
    assert.deepEqual(filtered.skipped, ['packages/cli', 'packages/core']);
  });

  it('fails loudly on invalid CLI arguments or unknown workspaces', (t) => {
    const { root, cli } = createFixtureRepo(t);
    const cacheFile = join(root, '.cache', 'test-passed.json');

    assert.notEqual(cli('unknown-mode').status, 0);
    assert.notEqual(cli('filter-passed').status, 0);
    assert.notEqual(cli('record-passed', cacheFile).status, 0);
    assert.notEqual(cli('hash', 'packages/does-not-exist').status, 0);
    assert.notEqual(cli('hash', '--unknown-flag').status, 0);
  });
});

describe('repository integration invariants', () => {
  it('discovers real repo workspaces and verifies all extra/shared input paths exist', () => {
    const workspaces = discoverWorkspaces(repoRoot);
    const testCiDirs = workspaces.filter((w) => w.hasTestCi).map((w) => w.dir);
    assert.ok(testCiDirs.includes('packages/core'));
    assert.ok(testCiDirs.includes('packages/cli'));
    assert.ok(testCiDirs.includes('packages/web-shell'));
    assert.ok(testCiDirs.includes('packages/audio-capture'));

    for (const [wsDir, extraPaths] of Object.entries(
      EXTRA_WORKSPACE_TEST_INPUTS,
    )) {
      assert.ok(
        workspaces.some((w) => w.dir === wsDir),
        `Unknown workspace in EXTRA_WORKSPACE_TEST_INPUTS: ${wsDir}`,
      );
      for (const relPath of extraPaths) {
        assert.equal(
          existsSync(join(repoRoot, relPath)),
          true,
          `Missing EXTRA_WORKSPACE_TEST_INPUTS path: ${relPath}`,
        );
      }
    }

    for (const [wsDir, depDirs] of Object.entries(EXTRA_WORKSPACE_TEST_DEPS)) {
      assert.ok(
        workspaces.some((w) => w.dir === wsDir),
        `Unknown workspace in EXTRA_WORKSPACE_TEST_DEPS: ${wsDir}`,
      );
      for (const depDir of depDirs) {
        assert.ok(
          workspaces.some((w) => w.dir === depDir),
          `Unknown dep workspace in EXTRA_WORKSPACE_TEST_DEPS[${wsDir}]: ${depDir}`,
        );
      }
    }

    for (const archDir of ARCH_SENSITIVE_WORKSPACES) {
      assert.ok(
        workspaces.some((w) => w.dir === archDir),
        `Unknown workspace in ARCH_SENSITIVE_WORKSPACES: ${archDir}`,
      );
    }

    for (const sharedPath of [
      'vitest.config.ts',
      'scripts/vitest-global-setup.js',
      'scripts/vitest-qwen-home-pin.ts',
      'scripts/ci/linux-unit-sequencer.ts',
      'scripts/ci/linux-unit-weights.json',
      'scripts/ci/workspace-test-cache.mjs',
    ]) {
      assert.equal(SHARED_VITEST_INPUTS.has(sharedPath), true);
      assert.equal(
        existsSync(join(repoRoot, sharedPath)),
        true,
        `Missing SHARED_VITEST_INPUTS path: ${sharedPath}`,
      );
    }
  });
});
