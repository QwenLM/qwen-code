/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import {
  GLOBAL_BUILD_SCRIPTS,
  GLOBAL_ROOT_FILES,
  changedWorkspaces,
  hashWorkspaces,
  isGlobalInput,
  isTestFile,
} from '../ci-build-cache.mjs';
import { getWorkspacePackageJsonPaths } from '../workspaces.js';

const workspaces = [
  { name: 'core', dir: 'packages/core', deps: ['vitest'] },
  { name: 'cli', dir: 'packages/cli', deps: ['core'] },
  { name: 'channel', dir: 'packages/channels/base', deps: [] },
  { name: 'nested', dir: 'packages/channels/base/nested', deps: [] },
];
const files = [
  { path: 'package.json', blob: 'a1' },
  { path: 'scripts/build_package.js', blob: 'a2' },
  { path: 'packages/core/src/index.ts', blob: 'b1' },
  { path: 'packages/cli/src/index.ts', blob: 'c1' },
  { path: 'packages/channels/base/src/index.ts', blob: 'd1' },
  { path: 'packages/channels/base/nested/src/index.ts', blob: 'e1' },
];
const hashAfter = (path, blob) =>
  hashWorkspaces(
    workspaces,
    files.some((file) => file.path === path)
      ? files.map((file) => (file.path === path ? { path, blob } : file))
      : [...files, { path, blob }],
  );
const changedBy = (path, blob = 'changed') =>
  changedWorkspaces(hashAfter(path, blob), hashWorkspaces(workspaces, files));

// `build.js` shells out to these best-effort sandbox steps, which are not part
// of the shared workspace build the global allowlist tracks.
const sandboxOnlyScripts = new Set([
  'scripts/sandbox_command.js',
  'scripts/build_sandbox.js',
]);

// A build script can reach another through a literal `scripts/…` reference
// (`node scripts/foo.js`, `path.resolve('scripts/…')`) or a relative import.
// This extracts every relative import specifier — static, dynamic, and
// side-effect-only — so the parity test follows the build graph transitively
// instead of trusting one level of references.
function relativeImportSpecifiers(source) {
  const specifiers = [];
  // The `import … from` / `export … from` span must stop at the statement's
  // semicolon; otherwise an `export const` above a side-effect `import` is
  // consumed up to the next `from` and silently drops the side-effect import.
  const re =
    /\bimport\s*(?:\(\s*)?['"]([^'"]+)['"]|\b(?:import|export)\s[^;]*?\bfrom\s*['"]([^'"]+)['"]/g;
  for (const match of source.matchAll(re)) {
    const spec = match[1] ?? match[2];
    if (spec?.startsWith('.')) specifiers.push(spec);
  }
  return specifiers;
}

// Every `scripts/…` file reachable from `roots` through literal references and
// relative imports, followed transitively. `readSource(file)` returns a
// repo-relative file's text. Bare specifiers (npm packages / builtins) and
// paths outside `scripts/` (workspace sources, root configs) are not followed:
// those are hashed by the workspace or root allowlist, not this shared graph.
function reachableBuildScripts(roots, readSource) {
  const reachable = new Set();
  const seen = new Set();
  const visit = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    const source = readSource(file)
      .replace(/\/\/.*$/gm, '')
      .replace(/\/\*[\s\S]*?\*\//g, '');
    const refs = new Set();
    for (const [, ref] of source.matchAll(
      /\b(scripts\/[a-zA-Z0-9._/-]+\.[cm]?[jt]s)\b/g,
    )) {
      refs.add(ref);
    }
    for (const spec of relativeImportSpecifiers(source)) {
      const resolved = join(dirname(file), spec).split(sep).join('/');
      if (resolved.startsWith('scripts/')) refs.add(resolved);
    }
    for (const ref of refs) {
      if (ref.startsWith('scripts/tests/') || sandboxOnlyScripts.has(ref)) {
        continue;
      }
      reachable.add(ref);
      visit(ref);
    }
  };
  for (const root of roots) visit(root);
  return reachable;
}

describe('ci-build-cache', () => {
  it('rebuilds a changed workspace and every workspace depending on it', () => {
    expect(changedBy('packages/core/src/index.ts')).toEqual(['core', 'cli']);
    expect(changedBy('packages/cli/src/index.ts')).toEqual(['cli']);
  });

  it('tracks test inputs compiled into the shared tree', () => {
    const graph = [
      { name: 'audio', dir: 'packages/audio-capture', deps: [] },
      { name: 'github', dir: 'packages/channels/github', deps: [] },
    ];
    const changed = (path) =>
      changedWorkspaces(
        hashWorkspaces(graph, [{ path, blob: 'changed' }]),
        hashWorkspaces(graph, []),
      );
    expect(changed('packages/audio-capture/src/platform.test.ts')).toEqual([
      'audio',
    ]);
    expect(
      changed(
        'packages/channels/github/src/__tests__/github-adapter-fixture.ts',
      ),
    ).toEqual(['github']);
    expect(changed('packages/channels/github/src/index.test.ts')).toEqual([]);
  });

  it('invalidates the exported transcript CSS when Tailwind scans a changed test', () => {
    const graph = [
      { name: 'web-shell', dir: 'packages/web-shell', deps: [] },
      {
        name: 'web-templates',
        dir: 'packages/web-templates',
        deps: ['web-shell'],
      },
    ];
    const test = {
      path: 'packages/web-shell/client/components/panels/EnvironmentPanel.css.test.ts',
      blob: 'changed',
    };
    expect(
      changedWorkspaces(
        hashWorkspaces(graph, [test]),
        hashWorkspaces(graph, []),
      ),
    ).toEqual(['web-shell', 'web-templates']);
  });

  it('gives a nested workspace its own files', () => {
    expect(changedBy('packages/channels/base/nested/src/index.ts')).toEqual([
      'nested',
    ]);
    expect(changedBy('packages/channels/base/src/index.ts')).toEqual([
      'channel',
    ]);
  });

  it('rebuilds everything when a shared build input changes', () => {
    // Named explicitly (not derived from the allowlist) so dropping an entry
    // leaves its pin behind and reds the suite instead of silently narrowing
    // the classifier.
    for (const file of [
      '.gitignore',
      '.npmrc',
      '.nvmrc',
      '.pnpmfile.mjs',
      'esbuild.config.js',
      'package.json',
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
      'tsconfig.json',
      'tsconfig.build.json',
      'scripts/build.js',
      'scripts/build_package.js',
      'scripts/ci-build-cache.mjs',
      'scripts/copy_bundle_assets.js',
      'scripts/copy_files.js',
      'scripts/esbuild-shims.js',
      'scripts/generate-git-commit-info.js',
      'scripts/generate-settings-schema.ts',
      'scripts/prepare.js',
      'scripts/sdk-node-exporter-stub.js',
    ]) {
      expect(changedBy(file), file).toEqual(workspaces.map((w) => w.name));
    }
  });

  it('ignores tests and paths no build reads', () => {
    expect(changedBy('packages/core/src/index.test.ts')).toEqual([]);
    expect(changedBy('packages/cli/src/__snapshots__/a.snap')).toEqual([]);
    expect(changedBy('scripts/tests/build.test.js')).toEqual([]);
    expect(changedBy('scripts/publish-export-renderer-oss.js')).toEqual([]);
    expect(changedBy('scripts/verify-pr-guard.mjs')).toEqual([]);
    expect(changedBy('scripts/ci/ephemeral-runner/manager.mjs')).toEqual([]);
    expect(changedBy('docs/guide.md')).toEqual([]);
    expect(changedBy('.github/workflows/ci.yml')).toEqual([]);
    expect(changedBy('CONTRIBUTING.md')).toEqual([]);
    expect(changedBy('SECURITY.md')).toEqual([]);
    expect(changedBy('README.md')).toEqual([]);
    expect(changedBy('AGENTS.md')).toEqual([]);
    expect(changedBy('CLAUDE.md')).toEqual([]);
    expect(changedBy('eslint.config.js')).toEqual([]);
    expect(changedBy('.oxlintrc.json')).toEqual([]);
    expect(changedBy('.prettierrc.json')).toEqual([]);
    expect(changedBy('vitest.config.ts')).toEqual([]);
    expect(changedBy('Dockerfile')).toEqual([]);
  });

  it('rebuilds everything when nothing was stored', () => {
    expect(changedWorkspaces(hashWorkspaces(workspaces, files), null)).toEqual(
      workspaces.map((w) => w.name),
    );
  });

  it('classifies test files and shared build inputs', () => {
    expect(isTestFile('src/a.test.tsx')).toBe(true);
    expect(isTestFile('src/a.spec.mjs')).toBe(true);
    expect(isTestFile('src/__tests__/helper.ts')).toBe(true);
    expect(isTestFile('src/testing.ts')).toBe(false);
    expect(isTestFile('packages/channels/aone/src/index.test.ts')).toBe(true);
    expect(isTestFile('packages/channels/aone/src/index.spec.ts')).toBe(false);
    expect(isTestFile('packages/channels/aone/src/__tests__/helper.ts')).toBe(
      false,
    );
    expect(isGlobalInput('pnpm-lock.yaml')).toBe(true);
    expect(isGlobalInput('tsconfig.json')).toBe(true);
    expect(isGlobalInput('tsconfig.base.json')).toBe(true);
    expect(isGlobalInput('patches/ink+7.0.3.patch')).toBe(true);
    expect(isGlobalInput('scripts/copy_files.js')).toBe(true);
    expect(isGlobalInput('scripts/tests/a.test.js')).toBe(false);
    expect(isGlobalInput('scripts/check-i18n.ts')).toBe(false);
    expect(isGlobalInput('scripts/verify-pr-check.mjs')).toBe(false);
    expect(isGlobalInput('AGENTS.md')).toBe(false);
    expect(isGlobalInput('eslint.config.js')).toBe(false);
    expect(isGlobalInput('docs/a.md')).toBe(false);
  });

  it('keeps global build input allowlists in sync with the repository build graph', () => {
    const repoRoot = join(import.meta.dirname, '..', '..');

    for (const file of [...GLOBAL_ROOT_FILES, ...GLOBAL_BUILD_SCRIPTS]) {
      expect(existsSync(join(repoRoot, file)), file).toBe(true);
    }

    const rootPkg = JSON.parse(
      readFileSync(join(repoRoot, 'package.json'), 'utf8'),
    );
    for (const scriptName of [
      'generate',
      'generate:settings-schema',
      'build',
      'bundle',
      'prepare',
    ]) {
      const cmd = rootPkg.scripts[scriptName] ?? '';
      for (const [, ref] of cmd.matchAll(/\b(scripts\/[^\s'"]+)/g)) {
        expect(isGlobalInput(ref), `package.json:${scriptName} -> ${ref}`).toBe(
          true,
        );
      }
    }

    // Follow every shared build script's references and imports transitively,
    // so a script wired into the build graph but omitted from the allowlist is
    // caught whether it is reached directly or through another script's
    // (possibly side-effect-only) import.
    for (const ref of reachableBuildScripts(
      ['esbuild.config.js', ...GLOBAL_BUILD_SCRIPTS],
      (file) => readFileSync(join(repoRoot, file), 'utf8'),
    )) {
      expect(isGlobalInput(ref), ref).toBe(true);
    }

    const manifests = getWorkspacePackageJsonPaths(
      repoRoot,
      rootPkg.workspaces,
    );
    for (const manifestPath of manifests) {
      const pkg = JSON.parse(
        readFileSync(join(repoRoot, manifestPath), 'utf8'),
      );
      const buildCmd = pkg.scripts?.build ?? '';
      const dir = manifestPath.slice(0, manifestPath.lastIndexOf('/'));
      for (const [, rel] of buildCmd.matchAll(
        /((?:\.\.\/)+scripts\/[^\s'"]+)/g,
      )) {
        const resolved = join(dir, rel).replace(/\\/g, '/');
        if (resolved.startsWith('scripts/')) {
          expect(
            isGlobalInput(resolved),
            `${manifestPath}:build -> ${resolved}`,
          ).toBe(true);
        }
      }
    }
  });

  it('follows transitive and side-effect-only shared build imports', () => {
    const sources = {
      'scripts/build.js': "import './copy_files.js';\n",
      'scripts/copy_files.js': "import { helper } from './helper.js';\n",
      'scripts/helper.js': 'export const helper = 1;\n',
    };
    expect(
      [
        ...reachableBuildScripts(['scripts/build.js'], (f) => sources[f]),
      ].sort(),
    ).toEqual(['scripts/copy_files.js', 'scripts/helper.js']);
  });

  it('keeps a side-effect import distinct from a preceding export statement', () => {
    const sources = {
      'scripts/build.js':
        "export const x = 1;\nimport './side-effect.js';\nimport { y } from './named.js';\n",
      'scripts/side-effect.js': 'export {};\n',
      'scripts/named.js': 'export const y = 1;\n',
    };
    expect(
      [
        ...reachableBuildScripts(['scripts/build.js'], (f) => sources[f]),
      ].sort(),
    ).toEqual(['scripts/named.js', 'scripts/side-effect.js']);
  });
});

// The three modes that run in CI call git, pnpm, npm and tar, so they are
// exercised as the real CLI against a fixture repository with those binaries
// stubbed. The pure-helper tests above never reach `main()`, so a broken
// `builtPaths()` filter — the one both `pack` and the `rm -rf` purge use —
// could take every shard down while the unit suite stayed green.
const scriptPath = join(import.meta.dirname, '..', 'ci-build-cache.mjs');
// The line patches/chokidar+4.0.3.patch adds to both handler copies. The
// preflight in scripts/build.js looks for it; the fixture writes it, and
// scripts/tests/package-scripts.test.js pins it to the patch file.
const patchedChokidarHandler =
  'if (closer && !initialAdd && !target && !tracked) {}\n';

function makeFixture(workspaceNames = ['a', 'a-live']) {
  const fixtureDir = mkdtempSync(join(tmpdir(), 'ci-build-cache-fixture-'));
  const repo = join(fixtureDir, 'repo');
  const shims = join(repo, '.shims');
  // Keep observations outside the tree that `pack` archives and `build` restores.
  const calls = join(fixtureDir, '.calls');
  const workspacesJson = join(repo, '.workspaces.json');

  for (const name of workspaceNames) {
    const workspace = join(repo, 'packages', name);
    mkdirSync(join(workspace, 'src'), { recursive: true });
    mkdirSync(join(workspace, 'dist'), { recursive: true });
    writeFileSync(
      join(workspace, 'package.json'),
      `{"name":"${name}","version":"1.0.0"}\n`,
    );
    writeFileSync(join(workspace, 'src/index.ts'), 'export {};\n');
    writeFileSync(join(workspace, 'dist/out.js'), `${name} built\n`);
  }
  mkdirSync(join(repo, 'node_modules/x'), { recursive: true });
  mkdirSync(shims, { recursive: true });
  // `.cache/` is deliberately not ignored — CI's cache directory is not
  // ignored either, and an ignored one lands in `builtPaths()` and gets
  // tarred into itself.
  writeFileSync(join(repo, '.gitignore'), 'dist/\nnode_modules/\n');
  writeFileSync(join(repo, 'package.json'), '{"name":"root","private":true}\n');
  writeFileSync(join(repo, 'node_modules/x/index.js'), 'dep\n');
  writeFileSync(
    workspacesJson,
    JSON.stringify(
      workspaceNames.map((name) => ({
        name,
        path: join(repo, 'packages', name),
      })),
    ),
  );

  const shim = (name, body) => {
    const path = join(shims, name);
    writeFileSync(
      path,
      `#!/bin/sh
if [ "$QWEN_CI_TEST_TREE" = 1 ]; then printf 'test-tree ' >> "$CALLS"; fi
${body}
`,
    );
    chmodSync(path, 0o755);
  };
  // A postinstall stands in for patch-package reapplying the vendored patches.
  // Only the self-heal case asks it to succeed: elsewhere the patch stays
  // unapplied so the preflight reports the failure.
  shim(
    'npm',
    'printf \'npm %s\\n\' "$*" >> "$CALLS"\n' +
      'if [ "$1 $2" = "run postinstall" ] && [ -n "$REPAIR_PATCH" ]; then\n' +
      '  mkdir -p node_modules/chokidar/esm\n' +
      '  for f in handler.js esm/handler.js; do\n' +
      `    printf '%s' '${patchedChokidarHandler}' > "node_modules/chokidar/$f"\n` +
      '  done\n' +
      'fi',
  );
  shim('node', 'printf \'node %s\\n\' "$*" >> "$CALLS"');
  shim(
    'corepack',
    'printf \'corepack %s\\n\' "$*" >> "$CALLS"\n' +
      'case "$*" in *"ls -r"*) cat "$WORKSPACES" ;; esac',
  );

  execFileSync('git', ['init', '-q', '.'], { cwd: repo });
  execFileSync('git', ['add', '-A'], { cwd: repo });

  const env = {
    ...process.env,
    QWEN_CI_TEST_TREE: '',
    CI_BUILD_CACHE_ROOT: repo,
    PATH: `${shims}:${process.env.PATH}`,
    CALLS: calls,
    WORKSPACES: workspacesJson,
  };
  const run = (...argv) => {
    writeFileSync(calls, '');
    const stdout = execFileSync(process.execPath, [scriptPath, ...argv], {
      cwd: repo,
      env,
      encoding: 'utf8',
    });
    return { stdout, calls: readFileSync(calls, 'utf8') };
  };
  return {
    repo,
    env,
    calls,
    run,
    cleanup: () => rmSync(fixtureDir, { recursive: true, force: true }),
  };
}

describe('ci-build-cache CLI', () => {
  it('keys and restores a standalone tree independently of its sibling', () => {
    const fixture = makeFixture();
    const { run, repo, env } = fixture;
    try {
      env.QWEN_CI_WORKSPACE = 'packages/a';
      const cache = join(repo, '.cache');
      const stage = (file) => {
        writeFileSync(join(repo, file), '// changed');
        execFileSync('git', ['add', file], { cwd: repo });
      };
      const key = run('key').stdout;
      const family = run('family').stdout;
      expect(family).toMatch(/^leaf-packages-a-/);
      const cold = run('build', cache).calls;
      expect(cold).toContain(
        'test-tree corepack pnpm -r --filter {./packages/a}... --fail-if-no-match run build',
      );
      // A scoped closure can reach the CLI, whose tsc reads the generated
      // git-commit module, so the cold build has to generate it first.
      expect(cold).toContain('npm run generate');
      expect(cold.indexOf('npm run generate')).toBeLessThan(
        cold.indexOf('corepack pnpm -r --filter {./packages/a}...'),
      );
      expect(cold).not.toContain('npm run bundle');
      run('pack', cache);
      const outputs = execFileSync('tar', ['-tzf', join(cache, 'tree.tgz')], {
        encoding: 'utf8',
      });
      expect(outputs).toContain('packages/a/dist/out.js');
      expect(outputs).not.toContain('packages/a-live');
      stage('packages/a-live/src/index.ts');
      expect(run('key').stdout).toBe(key);
      rmSync(join(repo, 'packages/a/dist'), { recursive: true });
      expect(run('build', cache).calls).not.toContain('run build');
      expect(readFileSync(join(repo, 'packages/a/dist/out.js'), 'utf8')).toBe(
        'a built\n',
      );
      stage('packages/a/src/index.test.ts');
      const testKey = run('key').stdout;
      expect(testKey).not.toBe(key);
      expect(run('build', cache).calls).toContain('run build');
      stage('packages/a/src/index.ts');
      expect(run('key').stdout).not.toBe(testKey);
      expect(run('build', cache).calls).toContain('run build');
      expect(run('family').stdout).toBe(family);
      stage('tsconfig.json');
      expect(run('family').stdout).not.toBe(family);
      env.QWEN_CI_TREE_RESTORED = 'false';
      writeFileSync(join(cache, 'hashes.json'), '{');
      expect(run('build', cache).calls).toContain('run build');
    } finally {
      fixture.cleanup();
    }
  });

  it('rebuilds the companion on a full cache restore after mixed test and source edits', () => {
    const fixture = makeFixture(['vscode-ide-companion', 'other', 'unchanged']);
    const { repo, run } = fixture;
    const cache = join(repo, '.cache');
    try {
      const test = 'packages/vscode-ide-companion/src/index.test.ts';
      writeFileSync(join(repo, test), '// original');
      execFileSync('git', ['add', test], { cwd: repo });
      run('pack', cache);

      const source = 'packages/other/src/index.ts';
      writeFileSync(join(repo, test), '// changed test');
      writeFileSync(join(repo, source), '// changed source');
      execFileSync('git', ['add', test, source], { cwd: repo });
      const { calls } = run('build', cache);
      expect(calls).toContain('--filter {./packages/vscode-ide-companion}');
      expect(calls).toContain('--filter {./packages/other}');
      expect(calls).not.toContain('--filter {./packages/unchanged}');
    } finally {
      fixture.cleanup();
    }
  });

  it('keeps exact workspace hits independent from the fallback tree', () => {
    const fixture = makeFixture(['core', 'cli', 'web-shell', 'other']);
    const { repo, env, run } = fixture;
    const cache = join(repo, '.cache');
    try {
      const keysFile = join(dirname(repo), 'parts');
      env.QWEN_CI_KEYS_OUTPUT = keysFile;
      writeFileSync(
        join(repo, 'packages/cli/package.json'),
        JSON.stringify({ name: 'cli', dependencies: { core: 'workspace:*' } }),
      );
      execFileSync('git', ['add', 'packages/cli/package.json'], { cwd: repo });
      const keys = () => {
        writeFileSync(keysFile, '');
        run('key');
        return JSON.parse(readFileSync(keysFile, 'utf8').split('=')[1]);
      };
      const first = keys();
      writeFileSync(
        join(repo, 'packages/core/src/index.ts'),
        '// new implementation',
      );
      execFileSync('git', ['add', 'packages/core/src/index.ts'], { cwd: repo });
      const next = keys();
      expect(next.core).not.toBe(first.core);
      expect(next.cli).not.toBe(first.cli);
      expect(next['web-shell']).toBe(first['web-shell']);
      writeFileSync(
        join(repo, 'packages/core/src/index.test.ts'),
        '// changed test',
      );
      execFileSync('git', ['add', 'packages/core/src/index.test.ts'], {
        cwd: repo,
      });
      const testsOnly = keys();
      expect(testsOnly.core).not.toBe(next.core);
      expect(testsOnly.cli).toBe(next.cli);
      expect(testsOnly['web-shell']).toBe(next['web-shell']);
      writeFileSync(
        join(repo, 'packages/cli/src/index.test.ts'),
        '// changed cli test',
      );
      execFileSync('git', ['add', 'packages/cli/src/index.test.ts'], {
        cwd: repo,
      });
      const cliTestOnly = keys();
      expect(cliTestOnly.cli).not.toBe(testsOnly.cli);
      expect(cliTestOnly.core).toBe(testsOnly.core);
      expect(cliTestOnly['web-shell']).toBe(testsOnly['web-shell']);
      const webTest = 'packages/web-shell/client/App.custom-sidebar.test.tsx';
      mkdirSync(dirname(join(repo, webTest)), { recursive: true });
      writeFileSync(join(repo, webTest), '// -scale-x-100');
      execFileSync('git', ['add', webTest], { cwd: repo });
      const webTestOnly = keys();
      expect(webTestOnly['web-shell']).not.toBe(cliTestOnly['web-shell']);
      expect(webTestOnly.cli).toBe(cliTestOnly.cli);
      expect(webTestOnly.core).toBe(cliTestOnly.core);
      writeFileSync(
        join(repo, 'packages/web-shell/src/index.ts'),
        '// changed web-shell source',
      );
      execFileSync('git', ['add', 'packages/web-shell/src/index.ts'], {
        cwd: repo,
      });
      const webSource = keys();
      expect(webSource['web-shell']).not.toBe(webTestOnly['web-shell']);
      expect(webSource.core).toBe(cliTestOnly.core);
      expect(webSource.cli).toBe(cliTestOnly.cli);
      for (const dir of ['dist', 'packages/vscode-ide-companion/dist']) {
        mkdirSync(join(repo, dir), { recursive: true });
        writeFileSync(join(repo, dir, 'bundle.js'), 'bundle');
      }
      // A tracked manifest keeps Git from folding the entire parent into
      // a single ignored directory entry when listing build outputs.
      const companion = 'packages/vscode-ide-companion/package.json';
      writeFileSync(join(repo, companion), '{}');
      execFileSync('git', ['add', companion], { cwd: repo });
      env.QWEN_CI_DIST_HITS = 'none';
      run('pack', cache);
      const archive = execFileSync('tar', ['-tzf', join(cache, 'tree.tgz')], {
        encoding: 'utf8',
      });
      expect(archive).toContain('packages/other/dist/out.js');
      expect(archive).not.toMatch(
        /packages\/(core|cli|web-shell|vscode-ide-companion)\/|^dist\//m,
      );
      // Fallback hashes must omit the split outputs excluded from tree.tgz so
      // a later restore never treats missing dist directories as up to date.
      expect(
        Object.keys(
          JSON.parse(readFileSync(join(cache, 'hashes.json'), 'utf8')),
        ),
      ).toEqual(['other']);
      const shard = run('paths').stdout.split('\0');
      expect(shard).toEqual(
        expect.arrayContaining([
          'dist/',
          'packages/cli/dist/',
          'packages/core/dist/',
          'packages/web-shell/dist/',
        ]),
      );
      expect(shard).not.toContain('packages/vscode-ide-companion/dist/');
      // An exact hit with no extracted output cannot suppress a rebuild.
      rmSync(join(repo, 'packages/cli/dist'), { recursive: true });
      env.QWEN_CI_DIST_HITS = 'core cli web-shell';
      env.GITHUB_JOB = 'test_build';
      env.GITHUB_EVENT_NAME = 'pull_request';
      const { calls: warm, stdout } = run('build', cache);
      expect(stdout).toContain(
        '::notice title=CI workspace cache::core=1 cli=0 web-shell=1',
      );
      expect(warm).toContain('pnpm -r --filter {./packages/cli} run build');
      expect(warm).not.toContain('generate-settings-schema');
      expect(warm).toContain('npm run bundle');
      const ci = parse(readFileSync('.github/workflows/ci.yml', 'utf8'));
      const build = ci.jobs.test_build.steps.find(
        (step) => step.name === 'Build',
      );
      expect(build.env.QWEN_CI_TREE_RESTORED).toBe(
        "${{ steps.build_cache.outcome == 'success' && steps.build_cache.outputs.cache-matched-key != '' }}",
      );
      env.QWEN_CI_TREE_RESTORED = 'false';
      writeFileSync(join(cache, 'tree.tgz'), 'truncated');
      const partial = run('build', cache).calls;
      expect(partial).toEqual(run('build', join(repo, '.missing')).calls);
      expect(partial).toContain(
        'pnpm -r --filter {./packages/cli} --filter {./packages/other} run build',
      );
      expect(partial).not.toContain('npm run build');
    } finally {
      fixture.cleanup();
    }
  });

  it.skipIf(process.platform === 'win32')(
    'uses only exact dist hits and keeps main pushes clean',
    () => {
      const action = parse(
        readFileSync(
          '.github/actions/cache-workspace-outputs/action.yml',
          'utf8',
        ),
      );
      const steps = action.runs.steps;
      expect(steps.slice(0, -1).map(({ with: args }) => args.path)).toEqual([
        'packages/core/dist',
        'packages/cli/dist',
        'packages/web-shell/dist',
      ]);
      for (const { with: args } of steps.slice(0, -1)) {
        expect(args['lookup-only']).toContain("github.event_name == 'push'");
        expect(args['restore-keys']).toBeUndefined();
      }
      const dir = mkdtempSync(join(tmpdir(), 'workspace-cache-'));
      try {
        for (const event of ['pull_request', 'push']) {
          const output = join(dir, event);
          execFileSync('bash', ['-eu', '-c', steps.at(-1).run], {
            env: {
              ...process.env,
              GITHUB_EVENT_NAME: event,
              GITHUB_ENV: output,
              HITS: 'core cli',
            },
          });
          expect(readFileSync(output, 'utf8').trim()).toBe(
            'QWEN_CI_DIST_HITS=' + (event === 'push' ? 'none' : 'core cli'),
          );
        }
      } finally {
        rmSync(dir, { force: true, recursive: true });
      }
    },
  );

  it('ships current runtime outputs without CLI/core/serve test copies or compiler state', () => {
    const fixture = makeFixture(['cli', 'core', 'serve', 'other']);
    const { repo } = fixture;
    try {
      const ci = parse(readFileSync('.github/workflows/ci.yml', 'utf8'));
      const archive = ci.jobs.test_build.steps.find(
        (step) => step.name === 'Archive the built tree',
      );
      const files = [
        'index.js',
        'index.js.map',
        'index.d.ts',
        'index.d.ts.map',
      ];
      const outputDirs = [
        'packages/cli/dist/src/nested',
        'packages/core/dist/src/nested',
        'packages/serve/dist',
        'packages/serve/dist/nested',
      ];
      for (const outputDir of outputDirs) {
        const dir = join(repo, outputDir);
        mkdirSync(dir, { recursive: true });
        for (const file of files) {
          writeFileSync(join(dir, file), 'runtime');
          writeFileSync(
            join(dir, file.replace('index.', 'index.test.')),
            'test',
          );
        }
        writeFileSync(join(dir, 'tsconfig.tsbuildinfo'), 'state');
      }
      const otherTest = 'packages/other/dist/src/index.test.js';
      mkdirSync(dirname(join(repo, otherTest)));
      writeFileSync(join(repo, otherTest), 'other');
      fixture.run('pack', join(repo, '.qwen-build-cache'));
      writeFileSync(join(repo, 'packages/cli/dist/out.js'), 'rebuilt');
      mkdirSync(join(repo, 'scripts'));
      copyFileSync(scriptPath, join(repo, 'scripts/ci-build-cache.mjs'));
      const runnerTemp = dirname(repo);
      execFileSync('bash', ['-eo', 'pipefail', '-c', archive.run], {
        cwd: repo,
        env: { ...process.env, RUNNER_TEMP: runnerTemp },
      });
      const artifact = join(runnerTemp, 'unit-test-tree.tar.xz');
      const listed = execFileSync('tar', ['-tJf', artifact], {
        encoding: 'utf8',
      }).split('\n');
      expect(listed.some((p) => p.endsWith('.tsbuildinfo'))).toBe(false);
      expect(listed.filter((p) => p.includes('.test.'))).toEqual([otherTest]);
      for (const outputDir of outputDirs) {
        for (const file of files)
          expect(listed).toContain(`${outputDir}/${file}`);
      }
      expect(
        execFileSync('tar', ['-xOJf', artifact, 'packages/cli/dist/out.js'], {
          encoding: 'utf8',
        }),
      ).toBe('rebuilt');
    } finally {
      fixture.cleanup();
    }
  });

  it('packs the built tree without node_modules or target', () => {
    const fixture = makeFixture();
    try {
      writeFileSync(
        join(fixture.repo, '.gitignore'),
        'dist/\nnode_modules/\ntarget/\n',
      );
      mkdirSync(join(fixture.repo, 'packages/a/target/debug'), {
        recursive: true,
      });
      writeFileSync(
        join(fixture.repo, 'packages/a/target/debug/leftover'),
        'fixture',
      );
      const cache = join(fixture.repo, '.cache');
      fixture.run('pack', cache);
      expect(existsSync(join(cache, 'hashes.json'))).toBe(true);
      const listed = execFileSync('tar', ['-tzf', join(cache, 'tree.tgz')], {
        encoding: 'utf8',
      })
        .split('\n')
        .filter(Boolean);
      expect(listed).toContain('packages/a/dist/');
      // The filter feeds both this archive and the `rm -rf` purge of a changed
      // workspace: if it stops matching, the cache entry carries every
      // node_modules tree and the incremental build deletes one it still needs.
      expect(listed.some((path) => path.startsWith('node_modules'))).toBe(
        false,
      );
      expect(listed.some((path) => path.startsWith('packages/a/target'))).toBe(
        false,
      );
    } finally {
      fixture.cleanup();
    }
  });

  it('restores a cache hit, rebuilds nothing, and still runs the build preflight', () => {
    const fixture = makeFixture();
    try {
      const cache = join(fixture.repo, '.cache');
      fixture.run('pack', cache);
      rmSync(join(fixture.repo, 'packages/a/dist'), {
        recursive: true,
        force: true,
      });

      const { calls } = fixture.run('build', cache);
      expect(calls).toContain('node scripts/build.js --preflight');
      expect(calls).toContain('npm run generate');
      expect(calls).toContain('npm run bundle');
      // The cached branch rebuilds only changed workspaces; `npm run build`
      // would rebuild every one of them.
      expect(calls).not.toContain('npm run build');
      expect(calls).not.toMatch(/corepack pnpm -r .*run build/);
      // The preflight guards the ink patch packages/cli typechecks against,
      // and this branch never reaches scripts/build.js otherwise.
      expect(calls.indexOf('node scripts/build.js --preflight')).toBeLessThan(
        calls.indexOf('npm run generate'),
      );
      expect(existsSync(join(fixture.repo, 'packages/a/dist/out.js'))).toBe(
        true,
      );
    } finally {
      fixture.cleanup();
    }
  });

  it('builds everything when no cache was stored', () => {
    const fixture = makeFixture();
    try {
      const { calls } = fixture.run('build', join(fixture.repo, '.missing'));
      expect(calls).toContain('test-tree npm run build');
      expect(calls).toContain('npm run bundle');
      expect(calls).not.toContain('test-tree npm run bundle');
    } finally {
      fixture.cleanup();
    }
  });

  it('purges the changed workspace and preserves its same-prefix sibling on a cache hit', () => {
    const fixture = makeFixture();
    try {
      const cache = join(fixture.repo, '.cache');
      fixture.run('pack', cache);
      writeFileSync(
        join(fixture.repo, 'packages/a/src/index.ts'),
        'export {}; // changed\n',
      );
      // The hash reads the index, so the edit counts only once staged.
      execFileSync('git', ['add', '-A'], { cwd: fixture.repo });

      const { calls } = fixture.run('build', cache);
      expect(calls).toMatch(
        /test-tree corepack pnpm -r --filter \{\.\/packages\/a\} run build/,
      );
      expect(calls).not.toContain('npm run build');
      // `stale` purges the changed workspace before rebuilding it and leaves
      // the untouched one alone. Widening builtPaths(dirs) to builtPaths()
      // deletes every restored workspace's dist, and two shards then run
      // against a tree missing the outputs the cache restored.
      expect(existsSync(join(fixture.repo, 'packages/a/dist/out.js'))).toBe(
        false,
      );
      expect(
        existsSync(join(fixture.repo, 'packages/a-live/dist/out.js')),
      ).toBe(true);
    } finally {
      fixture.cleanup();
    }
  });

  it('runs the build preflight on demand and nothing else', () => {
    const fixture = makeFixture();
    try {
      mkdirSync(join(fixture.repo, 'scripts'), { recursive: true });
      copyFileSync(
        join(import.meta.dirname, '..', 'build.js'),
        join(fixture.repo, 'scripts', 'build.js'),
      );
      mkdirSync(join(fixture.repo, 'node_modules/ink/build'), {
        recursive: true,
      });
      writeFileSync(
        join(fixture.repo, 'node_modules/ink/build/frame-controller.d.ts'),
        'export {};\n',
      );
      mkdirSync(join(fixture.repo, 'node_modules/chokidar/esm'), {
        recursive: true,
      });
      for (const file of ['handler.js', 'esm/handler.js']) {
        writeFileSync(
          join(fixture.repo, 'node_modules/chokidar', file),
          patchedChokidarHandler,
        );
      }
      writeFileSync(fixture.calls, '');

      // The cached branch of ci-build-cache.mjs depends on this exact
      // contract: exit 0 with no generate, workspace build or schema step.
      // Renaming the flag or dropping its early exit falls through to the
      // full build, which records those calls here.
      execFileSync(
        process.execPath,
        [join(fixture.repo, 'scripts', 'build.js'), '--preflight'],
        { cwd: fixture.repo, env: fixture.env, encoding: 'utf8' },
      );
      expect(readFileSync(fixture.calls, 'utf8')).toBe('');
      const preflight = (env = fixture.env) =>
        spawnSync(
          process.execPath,
          [join(fixture.repo, 'scripts', 'build.js'), '--preflight'],
          { cwd: fixture.repo, env, encoding: 'utf8' },
        );
      // An install that skipped lifecycle scripts leaves chokidar 4.0.3
      // present but unpatched. Only the content check catches it, and both
      // module copies have to decide the outcome: patch-package patches them
      // independently.
      for (const file of ['handler.js', 'esm/handler.js']) {
        const handler = join(fixture.repo, 'node_modules/chokidar', file);
        writeFileSync(handler, 'const untouched = true;\n');
        const unpatched = preflight();
        expect(unpatched.status).toBe(1);
        expect(unpatched.stderr).toContain('patches/chokidar+4.0.3.patch');
        writeFileSync(handler, patchedChokidarHandler);
      }
      rmSync(join(fixture.repo, 'node_modules/chokidar/esm/handler.js'));
      const missingPatch = preflight();
      expect(missingPatch.status).toBe(1);
      expect(missingPatch.stderr).toContain('patches/chokidar+4.0.3.patch');
      // Three preflights ran above (one per chokidar copy, then the removed
      // copy) and the fixture's npm shim APPENDS, so the budget is exactly one
      // line per preflight: nothing here reached generate, the workspace build
      // or the schema step.
      expect(readFileSync(fixture.calls, 'utf8')).toBe(
        'npm run postinstall\n'.repeat(3),
      );

      // The repair this preflight exists for: postinstall restores the patch
      // and the re-check after it must observe the repaired files. Reusing the
      // pre-execSync evaluation instead exits 1 on a tree npm just fixed.
      writeFileSync(
        join(fixture.repo, 'node_modules/chokidar/esm/handler.js'),
        patchedChokidarHandler,
      );
      writeFileSync(
        join(fixture.repo, 'node_modules/chokidar/handler.js'),
        'const untouched = true;\n',
      );
      // From here the shim's postinstall restores the patch, as patch-package
      // would, so the re-check after it has to observe the repaired files.
      writeFileSync(fixture.calls, '');
      const healed = preflight({ ...fixture.env, REPAIR_PATCH: '1' });
      expect(healed.status).toBe(0);
      expect(healed.stderr).toBe('');
      expect(readFileSync(fixture.calls, 'utf8')).toBe('npm run postinstall\n');
    } finally {
      fixture.cleanup();
    }
  });

  it('prints one key per tracked tree', () => {
    const fixture = makeFixture();
    try {
      const first = fixture.run('key').stdout.trim();
      expect(first).toMatch(/^[0-9a-f]{64}$/);
      expect(fixture.run('key').stdout.trim()).toBe(first);
      // The key reads the index, so the fixture restages after the edit.
      writeFileSync(
        join(fixture.repo, 'packages/a/src/index.ts'),
        'export {}; //x\n',
      );
      execFileSync('git', ['add', '-A'], { cwd: fixture.repo });
      expect(fixture.run('key').stdout.trim()).not.toBe(first);
    } finally {
      fixture.cleanup();
    }
  });

  it('keys a commit exactly as the worktree keyed it at that commit', () => {
    // A pull request restores the build its base saved: `key --at <base>`
    // has to reproduce the key the base's own run computed from its index.
    const fixture = makeFixture();
    const git = (...args) =>
      execFileSync(
        'git',
        ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
        { cwd: fixture.repo, encoding: 'utf8' },
      ).trim();
    try {
      git('commit', '-qm', 'base');
      const base = git('rev-parse', 'HEAD');
      const baseKey = fixture.run('key').stdout.trim();
      expect(fixture.run('key', '--at', base).stdout.trim()).toBe(baseKey);

      writeFileSync(
        join(fixture.repo, 'packages/a-live/src/index.ts'),
        'export const b = 1;\n',
      );
      git('add', '-A');
      git('commit', '-qm', 'head');
      expect(fixture.run('key').stdout.trim()).not.toBe(baseKey);
      expect(fixture.run('key', '--at', base).stdout.trim()).toBe(baseKey);
      expect(fixture.run('key', '--at', 'HEAD').stdout.trim()).toBe(
        fixture.run('key').stdout.trim(),
      );
    } finally {
      fixture.cleanup();
    }
  });

  it('rejects a key request without a commit after --at', () => {
    const fixture = makeFixture();
    try {
      expect(() => fixture.run('key', '--at')).toThrow();
      expect(() => fixture.run('key', 'HEAD')).toThrow();
    } finally {
      fixture.cleanup();
    }
  });

  it('leaves an unbundled tree alone when recopying host assets', () => {
    const fixture = makeFixture();
    try {
      fixture.run('host-assets');
      expect(existsSync(join(fixture.repo, 'dist'))).toBe(false);
    } finally {
      fixture.cleanup();
    }
  });
});
