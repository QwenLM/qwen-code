/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { hashWorkspaces } from '../../../scripts/ci-build-cache.mjs';
import {
  MANAGED_HOST_TARGETS,
  restoreWorkspaceDists,
  writeGitHubOutputs,
} from './restore-workspace-dists.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../../..');

const FIXTURE_WORKSPACES = [
  {
    name: '@qwen-code/network-policy',
    dir: 'packages/network-policy',
    deps: [],
  },
  { name: '@qwen-code/acp-protocol', dir: 'packages/acp-protocol', deps: [] },
  {
    name: '@qwen-code/qwen-code-core',
    dir: 'packages/core',
    deps: ['@qwen-code/network-policy'],
  },
  {
    name: '@qwen-code/acp-bridge',
    dir: 'packages/acp-bridge',
    deps: ['@qwen-code/acp-protocol', '@qwen-code/qwen-code-core'],
  },
  {
    name: '@qwen-code/sdk-protocol',
    dir: 'packages/sdk-protocol',
    deps: ['@qwen-code/acp-bridge', '@qwen-code/qwen-code-core'],
  },
  {
    name: '@qwen-code/sdk',
    dir: 'packages/sdk-typescript',
    deps: [
      '@qwen-code/acp-bridge',
      '@qwen-code/qwen-code-core',
      '@qwen-code/sdk-protocol',
    ],
  },
];

const BASE_FILES = [
  { path: 'package.json', blob: 'root-blob-1' },
  { path: 'packages/network-policy/src/index.ts', blob: 'np-1' },
  { path: 'packages/acp-protocol/src/index.ts', blob: 'ap-1' },
  { path: 'packages/core/src/index.ts', blob: 'core-1' },
  { path: 'packages/acp-bridge/src/index.ts', blob: 'bridge-1' },
  { path: 'packages/sdk-protocol/src/index.ts', blob: 'proto-1' },
  { path: 'packages/sdk-typescript/src/index.ts', blob: 'sdk-1' },
];

function writeFile(root, rel, content) {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function buildArchiveFixture(t, { dotSlash = false, hashesOverride } = {}) {
  const scratch = mkdtempSync(join(tmpdir(), 'restore-ws-dists-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const stage = join(scratch, 'stage');
  const root = join(scratch, 'root');
  const cacheDir = join(root, '.qwen-build-cache');
  mkdirSync(stage, { recursive: true });
  mkdirSync(cacheDir, { recursive: true });

  const outputs = [
    ['packages/network-policy/dist/index.js', 'export const np = 1;\n'],
    ['packages/acp-protocol/dist/index.js', 'export const ap = 1;\n'],
    ['packages/acp-bridge/dist/index.js', 'export const bridge = 1;\n'],
    [
      'packages/acp-bridge/dist/index.d.ts',
      'export declare const bridge: number;\n',
    ],
    [
      'packages/sdk-protocol/dist/sdk-protocol/src/index.js',
      'export const proto = 1;\n',
    ],
    [
      'packages/sdk-protocol/dist/sdk-protocol/src/index.d.ts',
      'export declare const proto: number;\n',
    ],
    [
      'packages/sdk-typescript/dist/daemon/index.js',
      'export const daemon = 1;\n',
    ],
    ['packages/sdk-typescript/dist/index.mjs', 'export const sdk = 1;\n'],
  ];
  for (const [rel, body] of outputs) {
    writeFile(stage, rel, body);
  }
  const archiveDirs = [
    'packages/network-policy/dist',
    'packages/acp-protocol/dist',
    'packages/acp-bridge/dist',
    'packages/sdk-protocol/dist',
    'packages/sdk-typescript/dist',
  ].map((dir) => (dotSlash ? `./${dir}` : dir));
  execFileSync('tar', ['-czf', join(cacheDir, 'tree.tgz'), ...archiveDirs], {
    cwd: stage,
  });

  const hashes =
    hashesOverride ?? hashWorkspaces(FIXTURE_WORKSPACES, BASE_FILES, false);
  writeFileSync(join(cacheDir, 'hashes.json'), JSON.stringify(hashes, null, 2));
  return { root, cacheDir, hashes };
}

describe('restore-workspace-dists.mjs', () => {
  it('restores all four upstream dists on an exact cache hit', (t) => {
    const { root, cacheDir } = buildArchiveFixture(t);
    writeFile(root, 'packages/core/dist/index.js', 'export const core = 1;\n');
    writeFile(
      root,
      'packages/core/dist/index.d.ts',
      'export declare const core: number;\n',
    );

    const warnings = [];
    const results = restoreWorkspaceDists({
      root,
      cacheDir,
      coreCacheHit: true,
      treeRestored: true,
      listWorkspaces: () => FIXTURE_WORKSPACES,
      trackedFiles: () => BASE_FILES,
      warn: (msg) => warnings.push(msg),
    });

    assert.deepEqual(warnings, []);
    assert.deepEqual(results, {
      core_hit: true,
      acp_bridge_hit: true,
      sdk_protocol_hit: true,
      sdk_hit: true,
    });
    assert.equal(
      existsSync(join(root, 'packages/acp-bridge/dist/index.js')),
      true,
    );
    assert.equal(
      existsSync(join(root, 'packages/acp-protocol/dist/index.js')),
      true,
    );
    assert.equal(
      existsSync(join(root, 'packages/network-policy/dist/index.js')),
      true,
    );
    assert.equal(
      existsSync(
        join(root, 'packages/sdk-protocol/dist/sdk-protocol/src/index.js'),
      ),
      true,
    );
    assert.equal(
      existsSync(join(root, 'packages/sdk-typescript/dist/daemon/index.js')),
      true,
    );
  });

  it('supports ./-prefixed tar archive entries cleanly', (t) => {
    const { root, cacheDir } = buildArchiveFixture(t, { dotSlash: true });
    const results = restoreWorkspaceDists({
      root,
      cacheDir,
      coreCacheHit: false,
      treeRestored: true,
      listWorkspaces: () => FIXTURE_WORKSPACES,
      trackedFiles: () => BASE_FILES,
      warn: () => {},
    });
    assert.deepEqual(results, {
      core_hit: false,
      acp_bridge_hit: true,
      sdk_protocol_hit: true,
      sdk_hit: true,
    });
  });

  it('invalidates only changed leaf workspace when sdk-typescript changes', (t) => {
    const { root, cacheDir } = buildArchiveFixture(t);
    writeFile(root, 'packages/core/dist/index.js', 'export const core = 1;\n');
    writeFile(
      root,
      'packages/core/dist/index.d.ts',
      'export declare const core: number;\n',
    );
    const changedFiles = BASE_FILES.map((entry) =>
      entry.path === 'packages/sdk-typescript/src/index.ts'
        ? { ...entry, blob: 'sdk-2' }
        : entry,
    );

    const results = restoreWorkspaceDists({
      root,
      cacheDir,
      coreCacheHit: true,
      treeRestored: true,
      listWorkspaces: () => FIXTURE_WORKSPACES,
      trackedFiles: () => changedFiles,
      warn: () => {},
    });

    assert.deepEqual(results, {
      core_hit: true,
      acp_bridge_hit: true,
      sdk_protocol_hit: true,
      sdk_hit: false,
    });
    assert.equal(existsSync(join(root, 'packages/sdk-typescript/dist')), false);
  });

  it('transitively invalidates all downstream workspaces when core changes', (t) => {
    const { root, cacheDir } = buildArchiveFixture(t);
    const changedFiles = BASE_FILES.map((entry) =>
      entry.path === 'packages/core/src/index.ts'
        ? { ...entry, blob: 'core-2' }
        : entry,
    );

    const results = restoreWorkspaceDists({
      root,
      cacheDir,
      coreCacheHit: false,
      treeRestored: true,
      listWorkspaces: () => FIXTURE_WORKSPACES,
      trackedFiles: () => changedFiles,
      warn: () => {},
    });

    assert.deepEqual(results, {
      core_hit: false,
      acp_bridge_hit: false,
      sdk_protocol_hit: false,
      sdk_hit: false,
    });
  });

  it('fails closed on missing sentinels, corrupt manifest, unsafe paths, or tar errors', (t) => {
    const { root, cacheDir } = buildArchiveFixture(t);

    // Direct cache hit with empty sentinel file must fail closed and clean dist.
    writeFile(root, 'packages/core/dist/index.js', '');
    writeFile(root, 'packages/core/dist/index.d.ts', 'export {};\n');
    const warnings = [];
    const badCore = restoreWorkspaceDists({
      root,
      cacheDir,
      coreCacheHit: true,
      treeRestored: false,
      listWorkspaces: () => FIXTURE_WORKSPACES,
      trackedFiles: () => BASE_FILES,
      warn: (msg) => warnings.push(msg),
    });
    assert.equal(badCore.core_hit, false);
    assert.equal(existsSync(join(root, 'packages/core/dist')), false);
    assert.ok(warnings.some((w) => w.includes('@qwen-code/qwen-code-core')));

    // Unsafe path traversal entry must be rejected before extraction.
    const unsafeWarnings = [];
    const unsafe = restoreWorkspaceDists({
      root,
      cacheDir,
      coreCacheHit: false,
      treeRestored: true,
      listWorkspaces: () => FIXTURE_WORKSPACES,
      trackedFiles: () => BASE_FILES,
      listTarEntries: () => ['packages/acp-bridge/dist/index.js', '../escape'],
      extractTarEntries: () => {
        throw new Error('must not extract unsafe archive');
      },
      warn: (msg) => unsafeWarnings.push(msg),
    });
    assert.deepEqual(unsafe, {
      core_hit: false,
      acp_bridge_hit: false,
      sdk_protocol_hit: false,
      sdk_hit: false,
    });
    assert.ok(unsafeWarnings.some((w) => w.includes('unsafe entry paths')));

    // Corrupt hashes.json must fail closed without throwing.
    writeFileSync(join(cacheDir, 'hashes.json'), '{not-json');
    const corrupt = restoreWorkspaceDists({
      root,
      cacheDir,
      coreCacheHit: false,
      treeRestored: true,
      listWorkspaces: () => FIXTURE_WORKSPACES,
      trackedFiles: () => BASE_FILES,
      warn: () => {},
    });
    assert.deepEqual(corrupt, {
      core_hit: false,
      acp_bridge_hit: false,
      sdk_protocol_hit: false,
      sdk_hit: false,
    });

    // Output writer emits deterministic key=true|false lines.
    const outFile = join(root, 'github-output');
    writeGitHubOutputs(outFile, {
      core_hit: true,
      acp_bridge_hit: false,
      sdk_protocol_hit: true,
      sdk_hit: false,
    });
    assert.equal(
      readFileSync(outFile, 'utf8'),
      'core_hit=true\nacp_bridge_hit=false\nsdk_protocol_hit=true\nsdk_hit=false\n',
    );
  });

  it('targets match every upstream package built by web-shell-managed-host.yml', () => {
    assert.deepEqual(
      MANAGED_HOST_TARGETS.map((target) => target.outputKey),
      ['core_hit', 'acp_bridge_hit', 'sdk_protocol_hit', 'sdk_hit'],
    );
  });
});

describe('cross-workflow build deduplication contracts', () => {
  const sdkJava = parse(
    readFileSync(join(repoRoot, '.github/workflows/sdk-java.yml'), 'utf8'),
  );
  const managedHost = parse(
    readFileSync(
      join(repoRoot, '.github/workflows/web-shell-managed-host.yml'),
      'utf8',
    ),
  );
  const harnessCi = parse(
    readFileSync(join(repoRoot, '.github/workflows/harness-ci.yml'), 'utf8'),
  );

  it('sdk-java.yml builds the CLI bundle once and reuses it across all four full-tier consumers', () => {
    assert.deepEqual(sdkJava.permissions, { contents: 'read' });
    const builder = sdkJava.jobs['build-cli-bundle'];
    assert.ok(builder, 'build-cli-bundle job must exist');
    assert.equal(builder.if, "${{ inputs.tier != 'fast' }}");
    assert.equal(
      builder['runs-on'],
      sdkJava.jobs['mysql-integration']['runs-on'],
    );
    assert.equal(builder.env.DISK_FLOOR_MIN_FREE_KB, '8388608');
    assert.equal(sdkJava.jobs.test.needs, undefined);
    assert.equal(sdkJava.jobs['flyway-migrations'].needs, undefined);

    const upload = builder.steps.find((s) =>
      String(s.uses ?? '').startsWith('actions/upload-artifact@'),
    );
    assert.ok(upload, 'build-cli-bundle must upload the built tree artifact');
    assert.equal(upload.with.name, 'sdk-java-built-tree');
    assert.equal(upload.with['compression-level'], 0);

    const buildStep = builder.steps.find(
      (s) => s.name === 'Build and bundle CLI',
    );
    assert.ok(
      buildStep,
      'build-cli-bundle must have Build and bundle CLI step',
    );
    assert.match(buildStep.run, /node scripts\/ci-build-cache\.mjs build/);
    assert.match(buildStep.run, /npm run build/);
    assert.match(buildStep.run, /npm run bundle/);

    const consumers = [
      'mysql-integration',
      'hosted-harness-mysql',
      'hosted-failover-e2e',
      'event-transport-multi-node',
    ];
    for (const name of consumers) {
      const job = sdkJava.jobs[name];
      assert.deepEqual(job.needs, ['build-cli-bundle'], `${name} needs`);
      const download = job.steps.find(
        (s) =>
          String(s.uses ?? '').startsWith('actions/download-artifact@') &&
          s.with?.name === 'sdk-java-built-tree',
      );
      const unpack = job.steps.find((s) => s.name === 'Unpack the built tree');
      assert.ok(download, `${name} must download sdk-java-built-tree`);
      assert.ok(unpack, `${name} must unpack sdk-java-built-tree`);
      assert.ok(
        job.steps.indexOf(download) < job.steps.indexOf(unpack),
        `${name} must unpack after downloading`,
      );
      const pnpmInstalls = job.steps.filter((s) =>
        String(s.run ?? '').includes('pnpm install'),
      );
      if (name === 'event-transport-multi-node') {
        assert.equal(
          pnpmInstalls.length,
          0,
          'event-transport-multi-node needs only dist/cli.js, not pnpm install',
        );
      } else {
        assert.equal(pnpmInstalls.length, 1, `${name} pnpm install count`);
        assert.equal(
          pnpmInstalls[0].env?.QWEN_SKIP_PREPARE,
          '1',
          `${name} must skip prepare during pnpm install`,
        );
      }
    }
  });

  it('web-shell-managed-host.yml reuses upstream caches on PRs and builds clean on push', () => {
    const steps = managedHost.jobs.build.steps;
    const hashStep = steps.find((s) => s.id === 'upstream_cache');
    const restoreStep = steps.find((s) => s.id === 'cached_dists');
    assert.equal(hashStep.if, "${{ github.event_name != 'push' }}");
    assert.equal(restoreStep.if, "${{ github.event_name != 'push' }}");
    assert.equal(
      restoreStep.run,
      'node .github/scripts/ci/restore-workspace-dists.mjs .qwen-build-cache',
    );
    const expectedGates = [
      ['Build core for the managed host entry', 'core_hit'],
      ['Build acp-bridge for the SDK reference build', 'acp_bridge_hit'],
      ['Build sdk-protocol for the SDK reference build', 'sdk_protocol_hit'],
      ['Build the SDK for the managed host entry', 'sdk_hit'],
    ];
    for (const [name, key] of expectedGates) {
      const step = steps.find((s) => s.name === name);
      assert.equal(
        step.if,
        `\${{ steps.cached_dists.outputs.${key} != 'true' }}`,
        name,
      );
    }
    const hostEntry = steps.find(
      (s) => s.name === 'Build the managed host entry',
    );
    assert.equal(hostEntry.if, undefined);
  });

  it('harness-ci.yml excludes serve/settings tests and docs without excluding qwen or harness', () => {
    const patterns = harnessCi.on.pull_request.paths;
    const globToRegex = (glob) => {
      let out = '';
      for (let i = 0; i < glob.length; i++) {
        if (glob.startsWith('**/', i)) {
          out += '(?:.+/)?';
          i += 2;
        } else if (glob.startsWith('**', i)) {
          out += '.*';
          i += 1;
        } else if (glob[i] === '*') {
          out += '[^/]*';
        } else if (/[.+^${}()|[\]\\]/.test(glob[i])) {
          out += `\\${glob[i]}`;
        } else {
          out += glob[i];
        }
      }
      return new RegExp(`^${out}$`);
    };
    const matchesPaths = (file) => {
      let matched = false;
      for (const raw of patterns) {
        const negate = raw.startsWith('!');
        const re = globToRegex(negate ? raw.slice(1) : raw);
        if (re.test(file)) matched = !negate;
      }
      return matched;
    };

    // Must SKIP (serve/settings tests, snapshots, and Markdown):
    for (const skipped of [
      'packages/serve/src/server.test.ts',
      'packages/serve/src/routes/foo.spec.ts',
      'packages/serve/src/__snapshots__/bar.snap',
      'packages/serve/src/__tests__/helper.ts',
      'packages/serve/README.md',
      'packages/settings/src/schema.test.ts',
      'packages/settings/src/foo.spec.ts',
      'packages/settings/src/__snapshots__/x.snap',
      'packages/settings/README.md',
    ]) {
      assert.equal(matchesPaths(skipped), false, `should skip ${skipped}`);
    }

    // Must TRIGGER (serve/settings prod code + all acp-protocol/qwen/harness files including tests & SKILL.md):
    for (const triggered of [
      'packages/acp-protocol/src/child/methods.ts',
      'packages/acp-protocol/conformance/cases/lifecycle.conformance.ts',
      'packages/serve/src/server.ts',
      'packages/settings/src/config/storage-paths-lite.ts',
      'packages/qwen/src/main.ts',
      'packages/qwen/src/serve/index.test.ts',
      'packages/qwen/e2e/serve.e2e.test.ts',
      'packages/harness/cli/src/index.ts',
      'packages/harness/cli/src/config/config.test.ts',
      'packages/harness/core/src/skills/builtin/skill-creator/SKILL.md',
      '.github/workflows/harness-ci.yml',
    ]) {
      assert.equal(
        matchesPaths(triggered),
        true,
        `should trigger ${triggered}`,
      );
    }
  });
});
