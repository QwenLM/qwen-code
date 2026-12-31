/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Incremental `prepare` build for CI.
//
//   key [--at <commit>]  print a hash of every workspace's build inputs, in
//                 the worktree or, with --at, in a commit's tree (the cache key
//                 a pull request's base saved under)
//   family        compatible restore prefix for this scope and global inputs
//   build <dir>   build the tree, reusing what <dir> holds from an earlier
//                 run: only workspaces whose inputs changed rebuild
//   pack <dir>    store the built tree and its input hashes in <dir>
//   paths         print the built paths, NUL-separated, for `tar -T -`
//   host-assets   after unpacking a tree built on another host, recopy the
//                 bundle's platform-specific assets for this host
//
// A workspace's shared hash covers its tracked build inputs, the
// global inputs every build shares, and the hashes of the
// workspaces it depends on, so a change rebuilds its dependents too.

import { execFileSync, execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CLI_RUNNER_INPUT_PATHS } from './runner-assets.mjs';

// The archive step in ci.yml shares `builtPaths()` with `pack` through the
// `paths` mode, so the tree the shards unpack is defined once. The override
// exists so the mode tests can point the script at a fixture repository.
const root = resolve(
  process.env.CI_BUILD_CACHE_ROOT ?? join(import.meta.dirname, '..'),
);
const TREE = 'tree.tgz';
const HASHES = 'hashes.json';
const splitOutputs = ['core', 'cli', 'web-shell'];

// Not built by the root build, as in scripts/build.js.
const UNBUILT = new Set(['@qwen-code/mobile-mcp']);

// These builds compile test sources into the shared tree. Core and CLI
// instead include tests in their separate output keys.
const compiledTestDirs = new Set([
  'packages/acp-bridge',
  'packages/acp-protocol',
  'packages/audio-capture',
  'packages/harness/cli',
  'packages/harness/core',
  'packages/harness/resource',
  'packages/serve',
  'packages/settings',
]);

export const isTestFile = (file) =>
  // These channels compile spec files and helpers under __tests__ too.
  /^packages\/channels\/(aone|msteams|base|github)\/src\//.test(file)
    ? file.endsWith('.test.ts')
    : /\.(test|spec)\.[cm]?[jt]sx?$/.test(file) ||
      /(^|\/)(__tests__|__snapshots__)\//.test(file);

// Shared root-level files and build scripts every workspace build or the CI
// bundle/cache pipeline reads. Keep this an explicit allowlist so edits to
// root docs, linter/formatter configs, or non-build helper scripts under
// `scripts/` do not invalidate every workspace and force a full rebuild.
export const GLOBAL_ROOT_FILES = new Set([
  '.gitignore',
  '.npmrc',
  '.nvmrc',
  '.pnpmfile.mjs',
  'esbuild.config.js',
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
]);

export const GLOBAL_BUILD_SCRIPTS = new Set([
  'scripts/build.js',
  'scripts/build_package.js',
  'scripts/ci-build-cache.mjs',
  'scripts/runner-assets.mjs',
  'scripts/copy_bundle_assets.js',
  'scripts/copy_files.js',
  'scripts/esbuild-shims.js',
  'scripts/generate-git-commit-info.js',
  'scripts/generate-settings-schema.ts',
  'scripts/managed-build.js',
  'scripts/managed-maven.js',
  'scripts/prepare.js',
  'scripts/sdk-node-exporter-stub.js',
]);

export const isGlobalInput = (file) =>
  GLOBAL_ROOT_FILES.has(file) ||
  /^tsconfig(?:\.[^/]+)?\.json$/.test(file) ||
  file.startsWith('patches/') ||
  GLOBAL_BUILD_SCRIPTS.has(file);

// The same digest must partition fallback downloads and invalidate builds.
function globalInputHash(files) {
  const hash = createHash('sha256');
  for (const { path, blob } of files) {
    if (!isTestFile(path) && isGlobalInput(path))
      hash.update(`${path}\0${blob}\n`);
  }
  return hash.digest('hex');
}

/**
 * @param {{name: string, dir: string, deps: string[]}[]} workspaces
 * @param {{path: string, blob: string}[]} files tracked files and blob ids
 * @param {boolean} [includeTests] Isolated builds can typecheck test sources.
 * @returns {Record<string, string>} workspace name -> input hash
 */
export function hashWorkspaces(workspaces, files, includeTests = false) {
  const globalHash = globalInputHash(files);
  const own = new Map(workspaces.map((w) => [w.name, createHash('sha256')]));
  // Longest directory first, so a nested workspace claims its own files.
  const byDir = [...workspaces].sort((a, b) => b.dir.length - a.dir.length);
  for (const { path, blob } of files) {
    // The CLI copies these modules from outside its workspace.
    const owner = CLI_RUNNER_INPUT_PATHS.includes(path)
      ? byDir.find((w) => w.dir === 'packages/cli')
      : byDir.find((w) => path.startsWith(`${w.dir}/`));
    if (!owner) continue;
    // The companion checks tests. Tailwind scans Web Shell tests for CSS
    // that web-templates embeds in the exported transcript.
    if (
      !includeTests &&
      isTestFile(path) &&
      owner.dir !== 'packages/web-shell' &&
      owner.dir !== 'packages/vscode-ide-companion' &&
      !(compiledTestDirs.has(owner.dir) && path.startsWith(`${owner.dir}/src/`))
    )
      continue;
    own.get(owner.name).update(`${path}\0${blob}\n`);
  }
  const byName = new Map(workspaces.map((w) => [w.name, w]));
  const hashes = {};
  const visit = (name) => {
    if (hashes[name]) return hashes[name];
    const hash = createHash('sha256')
      .update(globalHash)
      .update(own.get(name).copy().digest('hex'));
    for (const dep of [...byName.get(name).deps].sort()) {
      if (byName.has(dep)) hash.update(`${dep}\0${visit(dep)}\n`);
    }
    return (hashes[name] = hash.digest('hex'));
  };
  for (const { name } of workspaces) visit(name);
  return hashes;
}

/** Workspaces whose hash differs from the stored one, or has none. */
export const changedWorkspaces = (current, stored) =>
  Object.keys(current).filter((name) => current[name] !== stored?.[name]);

function listWorkspaces() {
  const listed = JSON.parse(
    execSync('corepack pnpm ls -r --depth -1 --json', {
      cwd: root,
      encoding: 'utf8',
    }),
  );
  return listed
    .filter((w) => resolve(w.path) !== root && !UNBUILT.has(w.name))
    .map((w) => {
      const manifest = JSON.parse(
        readFileSync(join(w.path, 'package.json'), 'utf8'),
      );
      const deps = Object.keys({
        ...manifest.dependencies,
        ...manifest.devDependencies,
        ...manifest.peerDependencies,
        ...manifest.optionalDependencies,
      });
      const dir = w.path
        .slice(root.length + 1)
        .split('\\')
        .join('/');
      return { name: w.name, dir, deps };
    });
}

// `ls-files -s` prints `<mode> <blob> <stage>`, `ls-tree -r` prints
// `<mode> <type> <blob>`: the same blob ids, so a commit's tree hashes exactly
// as the worktree did when that commit was checked out.
function trackedFiles(commit) {
  const [args, blobField] = commit
    ? [['ls-tree', '-r', '-z', '--full-tree', commit], 2]
    : [['ls-files', '-s', '-z'], 1];
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  })
    .split('\0')
    .filter(Boolean)
    .map((line) => {
      const [meta, path] = line.split('\t');
      return { path, blob: meta.split(' ')[blobField] };
    });
}

// The build's outputs: ignored, untracked paths outside node_modules.
function builtPaths(dirs = []) {
  return execFileSync(
    'git',
    [
      'ls-files',
      '-z',
      '--others',
      '--ignored',
      '--exclude-standard',
      '--directory',
      '--',
      ...dirs.map((dir) => `${dir}/`),
    ],
    { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  )
    .split('\0')
    .filter((path) => path && !/(^|\/)node_modules\/$/.test(path));
}

const run = (command, env = process.env) => {
  const start = performance.now();
  try {
    execSync(command, { cwd: root, stdio: 'inherit', env });
  } finally {
    const seconds = ((performance.now() - start) / 1000).toFixed(1);
    console.log(`Build timing: ${seconds}s (${command})`);
  }
};

/** One key for the whole tree, from the per-workspace hashes. */
export function combinedKey(hashes) {
  const combined = createHash('sha256');
  for (const name of Object.keys(hashes).sort()) {
    combined.update(`${name}\0${hashes[name]}\n`);
  }
  return combined.digest('hex');
}

function workspaceName(workspaces, scope) {
  const workspace = workspaces.find((w) => w.dir === scope);
  if (!workspace) throw new Error(`Unknown CI workspace: ${scope}`);
  return workspace.name;
}

function selectedWorkspaces(scope) {
  const workspaces = listWorkspaces();
  if (!scope) return workspaces;
  const byName = new Map(workspaces.map((w) => [w.name, w]));
  const selected = new Set();
  function visit(name) {
    const workspace = byName.get(name);
    if (!workspace || selected.has(workspace)) return;
    selected.add(workspace);
    for (const dep of workspace.deps) visit(dep);
  }
  visit(workspaceName(workspaces, scope));
  return [...selected];
}

// The shards always consume a complete current tree. The fallback cache
// omits the CLI bundle (rebuilt every time) and independently keyed outputs.
// The companion's development bundles are validated but never run in CI.
function archivePaths(dirs, split = false) {
  return builtPaths(dirs).filter(
    (path) =>
      !path.startsWith('packages/vscode-ide-companion/dist/') &&
      !(
        split &&
        (path.startsWith('dist/') ||
          splitOutputs.some((dir) => path.startsWith(`packages/${dir}/dist/`)))
      ),
  );
}

export async function main(argv) {
  const [mode, dir] = argv;
  const scope = process.env.QWEN_CI_WORKSPACE;
  const hits = scope ? undefined : process.env.QWEN_CI_DIST_HITS?.split(' ');
  if (mode === 'family') {
    const family = globalInputHash(trackedFiles());
    console.log(
      scope ? `leaf-${scope.replaceAll('/', '-')}-${family}` : `full-${family}`,
    );
    return;
  }
  if (mode === 'key') {
    if (argv[1] !== undefined && (argv[1] !== '--at' || !argv[2])) {
      throw new Error('usage: ci-build-cache.mjs key [--at <commit>]');
    }
    // The workspace graph comes from the worktree either way; a commit whose
    // graph differed changed a package.json, which its own hash covers.
    const workspaces = selectedWorkspaces(scope);
    const files = trackedFiles(argv[2]);
    const hashes = hashWorkspaces(workspaces, files, Boolean(scope));
    if (!scope && !argv[2] && process.env.QWEN_CI_KEYS_OUTPUT) {
      // Core and CLI compile tests into dist without affecting dependents.
      // Web Shell already includes its tests in the shared hash.
      const keys = Object.fromEntries(
        splitOutputs.map((dir) => {
          const name = workspaceName(workspaces, `packages/${dir}`);
          if (dir === 'web-shell') return [dir, hashes[name]];
          const hash = createHash('sha256').update(hashes[name]);
          for (const { path, blob } of files) {
            if (path.startsWith(`packages/${dir}/`) && isTestFile(path))
              hash.update(`${path}\0${blob}\n`);
          }
          return [dir, hash.digest('hex')];
        }),
      );
      appendFileSync(
        process.env.QWEN_CI_KEYS_OUTPUT,
        `parts=${JSON.stringify(keys)}\n`,
      );
    }
    // A leaf's digest already includes the hashes of its transitive dependencies.
    console.log(
      scope ? hashes[workspaceName(workspaces, scope)] : combinedKey(hashes),
    );
    return;
  }
  if (mode === 'host-assets') {
    // Every built path is JavaScript except the renderer's native library,
    // which the bundle copies for the platform it was installed on.
    if (existsSync(join(root, 'dist', 'cli.js'))) {
      const { copyOpenTuiAssets } = await import('./copy_bundle_assets.js');
      copyOpenTuiAssets({ root, distDir: join(root, 'dist') });
    }
    return;
  }
  if (mode === 'paths') {
    process.stdout.write(
      archivePaths(scope ? selectedWorkspaces(scope).map((w) => w.dir) : [])
        .map((path) => `${path}\0`)
        .join(''),
    );
    return;
  }
  if (!dir || (mode !== 'build' && mode !== 'pack')) {
    throw new Error(
      'usage: ci-build-cache.mjs key [--at <commit>] | family | build <dir> | pack <dir> | paths | host-assets',
    );
  }
  const cacheDir = resolve(dir);
  const workspaces = selectedWorkspaces(scope);
  const hashes = hashWorkspaces(workspaces, trackedFiles(), Boolean(scope));

  if (mode === 'pack') {
    mkdirSync(cacheDir, { recursive: true });
    const paths = archivePaths(
      scope ? workspaces.map((w) => w.dir) : [],
      Boolean(hits),
    );
    if (hits) {
      // A fallback can never prove that a separately cached dist exists.
      for (const dir of splitOutputs)
        delete hashes[workspaceName(workspaces, `packages/${dir}`)];
    }
    execFileSync('tar', ['-czf', join(cacheDir, TREE), '--null', '-T', '-'], {
      cwd: root,
      input: paths.join('\0'),
      stdio: ['pipe', 'inherit', 'inherit'],
    });
    writeFileSync(join(cacheDir, HASHES), JSON.stringify(hashes, null, 2));
    return;
  }

  // `scripts/build.js` guards the ink patch its typecheck depends on, but the
  // cached branch below deliberately does not run that file — it rebuilds only
  // the changed workspaces. Without this, the same missing
  // `frame-controller.d.ts` self-heals or explains itself on a cache miss and
  // surfaces as ~50 tsc errors inside ink's declarations on a hit.
  run('node scripts/build.js --preflight');

  const testTreeEnv = { ...process.env, QWEN_CI_TEST_TREE: '1' };
  const hashFile = join(cacheDir, HASHES);
  // Interrupted restores can leave both files on disk. Local builds have
  // no Actions restore step and still reuse manually populated caches.
  const hasCache =
    process.env.QWEN_CI_TREE_RESTORED !== 'false' &&
    existsSync(hashFile) &&
    existsSync(join(cacheDir, TREE));
  if (scope) {
    const name = workspaceName(workspaces, scope);
    if (
      hasCache &&
      JSON.parse(readFileSync(hashFile, 'utf8'))[name] === hashes[name]
    ) {
      console.log(`Restoring exact workspace build: ${scope}`);
      execFileSync('tar', ['-xzf', join(cacheDir, TREE)], { cwd: root });
    } else {
      console.log(`Building ${scope} and its dependencies`);
      // The closure can reach the CLI, whose tsc reads the git-ignored
      // `src/generated/git-commit.ts` that only `npm run generate` writes.
      run('npm run generate');
      execFileSync(
        'corepack',
        [
          'pnpm',
          '-r',
          '--filter',
          `{./${scope}}...`,
          '--fail-if-no-match',
          'run',
          'build',
        ],
        {
          cwd: root,
          stdio: 'inherit',
          env: testTreeEnv,
        },
      );
    }
    return;
  }
  const stored = hasCache ? JSON.parse(readFileSync(hashFile, 'utf8')) : {};
  if (hasCache) run(`tar -xzf "${join(cacheDir, TREE)}"`);
  if (hits) {
    const outcomes = [];
    for (const dir of splitOutputs) {
      const name = workspaceName(workspaces, `packages/${dir}`);
      if (
        hits.includes(dir) &&
        existsSync(join(root, 'packages', dir, 'dist'))
      ) {
        stored[name] = hashes[name];
      } else {
        delete stored[name];
      }
      outcomes.push(`${dir}=${Number(Object.hasOwn(stored, name))}`);
    }
    if (
      process.env.GITHUB_JOB === 'test_build' &&
      process.env.GITHUB_EVENT_NAME === 'pull_request'
    ) {
      console.log(`::notice title=CI workspace cache::${outcomes.join(' ')}`);
    }
  }
  if (!Object.keys(stored).length) {
    console.log('No cached build; building every workspace.');
    run('npm run build', testTreeEnv);
    run('npm run bundle');
    return;
  }
  const changed = changedWorkspaces(hashes, stored);
  console.log(
    `Cached build restored; ${changed.length} of ${workspaces.length} workspaces changed${changed.length ? `: ${changed.join(', ')}` : ''}.`,
  );
  // Remove a changed workspace's stale outputs, then rebuild it in
  // dependency order; the rest keep the restored outputs.
  const dirs = workspaces
    .filter((w) => changed.includes(w.name))
    .map((w) => w.dir);
  const stale = dirs.length ? builtPaths(dirs) : [];
  if (stale.length) {
    execFileSync('rm', ['-rf', '--', ...stale], { cwd: root });
  }
  run('npm run generate');
  if (changed.length) {
    // By directory: the repository root shares the CLI's package name, and
    // selecting the root runs scripts/build.js, every workspace again.
    const filters = dirs.map((dir) => `--filter "{./${dir}}"`).join(' ');
    // The heap `npm run build` gives the same pnpm run.
    run(`corepack pnpm -r ${filters} run build`, {
      ...testTreeEnv,
      NODE_OPTIONS: '--max-old-space-size=6144',
    });
  }
  run('npm run bundle');
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await main(process.argv.slice(2));
}
