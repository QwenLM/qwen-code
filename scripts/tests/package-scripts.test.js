/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  hostileLaneEnvPatch,
  withLaneEnvPollution,
} from './lane-env-test-helper.mjs';
import { createVitest, parseCLI } from 'vitest/node';
import { parse, stringify } from 'yaml';

import { hooks as pnpmHooks, workspacePackageNames } from '../../.pnpmfile.mjs';
import { checkReleaseTarballExecBits } from '../check-release-tarball-exec-bits.mjs';
import { getPinnedPnpmPackage } from '../pnpm-package.js';
import { getTestCiWorkspacePackageJsonPaths } from '../workspaces.js';
import {
  CORE_NATIVE_PLATFORM_SPECS,
  INDEPENDENT_PACKAGES,
  NATIVE_PLATFORM_PACKAGES,
  NATIVE_PLATFORM_SPECS,
  NATIVE_VENDOR_TOOLS,
} from '../release-packages.mjs';
import {
  isSessionScanPlatformSupported,
  setupRipgrepBinaries,
  setupSessionScanBinary,
} from '../../packages/core/scripts/postinstall.js';
import { arePermissionBitsEnforced } from '../../packages/serve/src/support/test-utils/permission-bits.js';

import { getWorkflowJob, getWorkflowStep } from './workflow-helpers.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../..');
const huskyTestEnv = {
  HUSKY: '1',
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: 'core.hooksPath',
  GIT_CONFIG_VALUE_0: '.husky/_',
};
// The lane script scopes workspaces from these CI job variables; the lane
// fixtures pin full-lane behavior, so no spawn may inherit them.
const ciSelectionEnv = {
  GITHUB_EVENT_NAME: '',
  QWEN_CI_WORKSPACE: '',
  QWEN_CI_AFFECTED_WORKSPACES: '',
  QWEN_CI_EXTRA_TESTS: '',
  QWEN_CI_SKIP_UNIT_TESTS: '',
  QWEN_CI_SKIP_WORKFLOW_TESTS: '',
  QWEN_CI_UNIT_TEST_ONLY: '',
  QWEN_CI_TEST_CACHE_FILE: '',
  QWEN_CI_AFFECTED_TESTS_FILE: '',
};

function readPackageJson() {
  return JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
}

function readWorkflow(relativePath) {
  return readFileSync(path.join(root, relativePath), 'utf8');
}

const heapCap = (value) => value?.match(/--max-old-space-size=(\d+)/)?.[1];

/**
 * Writes a throwaway package shaped like the generated CLI for the
 * vendored-binary packing cases: `vendor/ripgrep/<platform>/rg` (or `rg.exe`
 * for a `-win32` platform) at the given modes, the manifest entry that makes
 * a packer pick the tree up, and optionally
 * `vendor/landlock-run/<platform>/qwen-landlock-run` binaries.
 */
function writeVendoredBinaryFixture(
  directory,
  platforms,
  landlock = {},
  sessionScan = {},
) {
  writeFileSync(
    path.join(directory, 'package.json'),
    JSON.stringify({
      name: 'vendored-binary-fixture',
      version: '1.0.0',
      files: ['vendor'],
    }),
  );
  const binaries = [];
  for (const [platform, mode] of Object.entries(platforms)) {
    binaries.push([
      `vendor/ripgrep/${platform}/${platform.endsWith('-win32') ? 'rg.exe' : 'rg'}`,
      mode,
    ]);
  }
  for (const [platform, mode] of Object.entries(landlock)) {
    binaries.push([`vendor/landlock-run/${platform}/qwen-landlock-run`, mode]);
  }
  for (const [platform, mode] of Object.entries(sessionScan)) {
    binaries.push([
      `vendor/session-scan/${platform}/${platform.endsWith('-win32') ? 'qwen-session-scan.exe' : 'qwen-session-scan'}`,
      mode,
    ]);
  }
  for (const [relative, mode] of binaries) {
    const binary = path.join(directory, relative);
    mkdirSync(path.dirname(binary), { recursive: true });
    writeFileSync(binary, '#!/bin/sh\n');
    chmodSync(binary, mode);
  }
  return directory;
}

const releaseStepScript = readWorkflow('.github/scripts/run-release-step.sh');

describe('package scripts', () => {
  it('runs Oxlint in every package-local lint script that delegates to ESLint', () => {
    // The root flat config hands the rules in `.oxlintrc.json` to Oxlint and
    // disables them in ESLint, so an ESLint-only package script reports a clean
    // run without enforcing them. Packages that ship their own flat config
    // never load that block and stay ESLint-only.
    const manifests = new Set();
    for (const pattern of readPackageJson().workspaces ?? []) {
      if (pattern.startsWith('!')) continue;
      if (!pattern.endsWith('/*')) {
        manifests.add(path.join(root, pattern, 'package.json'));
        continue;
      }
      const parent = path.join(root, pattern.slice(0, -2));
      if (!existsSync(parent)) continue;
      for (const entry of readdirSync(parent, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          manifests.add(path.join(parent, entry.name, 'package.json'));
        }
      }
    }

    const offenders = [];
    for (const manifest of [...manifests].filter(existsSync)) {
      const directory = path.dirname(manifest);
      if (readdirSync(directory).some((n) => /^eslint\.config\./.test(n))) {
        continue;
      }
      const { scripts = {} } = JSON.parse(readFileSync(manifest, 'utf8'));
      for (const name of ['lint', 'lint:fix']) {
        const script = scripts[name];
        if (!script || !/\beslint\b/.test(script)) continue;
        if (!/\boxlint\b/.test(script)) offenders.push(`${manifest}:${name}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('keeps documented CI variable defaults in sync with workflows', () => {
    const guide = readWorkflow('docs/developers/development/ci-variables.md');
    const docRows = new Map(
      [
        ...guide.matchAll(
          /^\|\s*`(QWEN_\w+)`\s*\|\s*`([^`]+)`\s*\|\s*([^|]+)\s*\|/gm,
        ),
      ].map(([, name, value, usedIn]) => [
        name,
        {
          defaultVal: value,
          files: [...usedIn.matchAll(/`([^`]+\.yml)`/g)].map(([, f]) => f),
        },
      ]),
    );

    // These variables are documented below the test-execution table.
    const excludedNonTestVariables = new Set([
      'QWEN_RELEASE_STATIC_TIMEOUT_MINUTES',
      'QWEN_RELEASE_BUILD_TIMEOUT_MINUTES',
    ]);
    const relatedRows = new Map(
      [...guide.matchAll(/`(QWEN_RELEASE_\w+)` \(default `([^`]+)`/g)].map(
        ([, name, value]) => [name, value],
      ),
    );

    const workflowFiles = ['ci.yml', 'release.yml'];
    const workflowVars = new Map();

    for (const file of workflowFiles) {
      const workflow = readWorkflow(`.github/workflows/${file}`);
      for (const [, name] of workflow.matchAll(/vars\.(QWEN_\w+)/g)) {
        if (!workflowVars.has(name)) {
          workflowVars.set(name, { fallbacks: new Set(), files: new Set() });
        }
        const entry = workflowVars.get(name);
        entry.files.add(file);
      }
      for (const [, name, fallback] of workflow.matchAll(
        /vars\.(QWEN_\w+)\s*\|\|\s*'([^']+)'/g,
      )) {
        workflowVars.get(name).fallbacks.add(fallback);
      }
    }

    // Every workflow variable must have a known fallback and a matching doc.
    for (const [name, info] of workflowVars.entries()) {
      expect(info.fallbacks.size, `No fallback found for ${name}`).toBe(1);
      const [fallback] = info.fallbacks;
      if (excludedNonTestVariables.has(name)) {
        expect(info.files, `Unexpected workflow for ${name}`).toEqual(
          new Set(['release.yml']),
        );
        expect(relatedRows.get(name), `Related variable ${name} drifted`).toBe(
          fallback,
        );
        expect(docRows.has(name), `${name} is outside the test table`).toBe(
          false,
        );
        continue;
      }
      const docEntry = docRows.get(name);
      expect(
        docEntry,
        `Workflow variable ${name} missing from docs`,
      ).toBeDefined();
      expect(docEntry.defaultVal, `Default mismatch for ${name}`).toBe(
        fallback,
      );
      expect(new Set(docEntry.files), `Used-in mismatch for ${name}`).toEqual(
        info.files,
      );
    }

    // A deleted workflow variable must not linger in the documentation.
    for (const [name, docEntry] of docRows.entries()) {
      expect(
        workflowVars.has(name),
        `Documented variable ${name} not found in test workflows`,
      ).toBe(true);
      expect(
        docEntry.files.length,
        `No workflow listed for ${name}`,
      ).toBeGreaterThan(0);
    }
    for (const name of excludedNonTestVariables) {
      expect(workflowVars.has(name), `Missing related variable ${name}`).toBe(
        true,
      );
    }
  });

  it('accepts only an exact pnpm package-manager version', () => {
    expect(getPinnedPnpmPackage({ packageManager: 'pnpm@11.24.0' })).toBe(
      'pnpm@11.24.0',
    );
    // `corepack use pnpm@x.y.z` appends the tarball's integrity hash; the
    // bootstrap must accept the string corepack itself writes.
    const hashed =
      'pnpm@11.24.0+sha512.bd27e345e976dcb0be0b7a1228217b049a817e21b1f355c90dbe7dc46671895a8bc1e6d06c24554505ea93ea0b45f489a27ec1bfbc8de6a9659fca0f16fa0000';
    expect(getPinnedPnpmPackage({ packageManager: hashed })).toBe(hashed);
    expect(() =>
      getPinnedPnpmPackage({ packageManager: 'pnpm@latest' }),
    ).toThrow('packageManager must pin an exact pnpm version');
    expect(() =>
      getPinnedPnpmPackage({
        packageManager: 'pnpm@11.24.0+sha512.not-hex',
      }),
    ).toThrow('packageManager must pin an exact pnpm version');
  });

  it('pins pnpm with the corepack integrity hash', () => {
    expect(readPackageJson().packageManager).toMatch(
      /^pnpm@\d+\.\d+\.\d+\+sha512\.[0-9a-f]{128}$/,
    );
  });

  it('keeps internal pnpm workspaces independent of manifest versions', () => {
    const packageJson = {
      dependencies: {
        '@qwen-code/qwen-code-core': 'file:../core',
        '@qwen-code/channel-base': '0.22.4',
        fixture: 'file:../fixture',
      },
      devDependencies: {
        '@qwen-code/acp-bridge': 'file:../acp-bridge',
      },
      optionalDependencies: {
        '@qwen-code/sdk': '0.22.4',
      },
    };

    expect(pnpmHooks.readPackage(packageJson)).toEqual({
      dependencies: {
        '@qwen-code/qwen-code-core': 'workspace:*',
        '@qwen-code/channel-base': 'workspace:*',
        fixture: 'file:../fixture',
      },
      devDependencies: {
        '@qwen-code/acp-bridge': 'workspace:*',
      },
      optionalDependencies: {
        '@qwen-code/sdk': 'workspace:*',
      },
    });
  });

  it('keeps the pnpm rewrite set in sync with the workspace manifests', () => {
    const { workspaces } = readPackageJson();
    const negated = workspaces
      .filter((entry) => entry.startsWith('!'))
      .map((entry) => entry.slice(1));
    const directories = [];
    for (const pattern of workspaces) {
      if (pattern.startsWith('!')) continue;
      if (pattern.endsWith('/*')) {
        const parent = pattern.slice(0, -2);
        for (const entry of readdirSync(path.join(root, parent))) {
          directories.push(`${parent}/${entry}`);
        }
      } else {
        directories.push(pattern);
      }
    }
    const names = directories
      .filter((directory) => !negated.includes(directory))
      .map((directory) => {
        const manifestPath = path.join(root, directory, 'package.json');
        if (!existsSync(manifestPath)) return undefined;
        return JSON.parse(readFileSync(manifestPath, 'utf8')).name;
      })
      .filter((name) => name !== undefined);

    // A member missing from the set keeps its release version or file:
    // specifier under pnpm, which is exactly the lockfile staleness the
    // rewrite exists to prevent.
    expect([...workspacePackageNames].sort()).toEqual(
      [...new Set(names)].sort(),
    );
  });

  it('mirrors the npm workspace boundaries in pnpm-workspace.yaml', () => {
    const workspace = parse(readWorkflow('pnpm-workspace.yaml'));

    expect([...workspace.packages].sort()).toEqual(
      [...readPackageJson().workspaces].sort(),
    );
  });

  it('mirrors npm overrides in pnpm-workspace.yaml', () => {
    const workspace = parse(readWorkflow('pnpm-workspace.yaml'));
    const { cliui, ...npmOverrides } = readPackageJson().overrides;

    expect(workspace.overrides).toMatchObject({
      ...npmOverrides,
      'cliui>wrap-ansi': cliui['wrap-ansi'],
    });
  });

  it('preserves the registry retry policy under pnpm', () => {
    const workspace = parse(readWorkflow('pnpm-workspace.yaml'));

    expect(workspace).toMatchObject({
      fetchRetries: 5,
      fetchRetryMintimeout: 20000,
      fetchRetryMaxtimeout: 120000,
      fetchTimeout: 300000,
    });
  });

  it('checks the pnpm lockfile for integrity and Playwright parity', () => {
    const result = spawnSync(
      process.execPath,
      [path.join(root, 'scripts/check-lockfile.js')],
      { cwd: root, encoding: 'utf8' },
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('pnpm lockfile check passed.');
    // Pins the Playwright parity block's existence and happy path: deleting it,
    // or returning before it, goes red here. Its drift arms live in
    // check-lockfile.test.js, which runs the script against perturbed fixtures.
    expect(result.stdout).toContain('Playwright parity check passed.');
  });

  describe('check-lockfile failure branches', () => {
    // Each case runs the real script against a temp root holding copies of
    // the committed lockfiles with one mutation, so the detectors — not
    // today's lockfile data — are what the assertions pin.
    function runCheckLockfile(mutate) {
      const fixtureRoot = mkdtempSync(path.join(tmpdir(), 'check-lockfile-'));
      try {
        // The Playwright parity section reads the pinned manifests as
        // well as the lockfiles, so the fixture carries them too: without
        // them the run dies on a missing package.json before reaching the
        // branch under test.
        for (const file of [
          'pnpm-lock.yaml',
          'pnpm-workspace.yaml',
          'package.json',
          'packages/web-shell/package.json',
        ]) {
          const to = path.join(fixtureRoot, file);
          mkdirSync(path.dirname(to), { recursive: true });
          copyFileSync(path.join(root, file), to);
        }
        mutate(fixtureRoot);
        return spawnSync(
          process.execPath,
          [path.join(root, 'scripts/check-lockfile.js')],
          {
            encoding: 'utf8',
            env: { ...process.env, CHECK_LOCKFILE_ROOT: fixtureRoot },
          },
        );
      } finally {
        rmSync(fixtureRoot, { recursive: true, force: true });
      }
    }

    function mutatePnpmLock(fixtureRoot, mutate) {
      const file = path.join(fixtureRoot, 'pnpm-lock.yaml');
      const lock = parse(readFileSync(file, 'utf8'));
      mutate(lock);
      writeFileSync(file, stringify(lock));
    }

    it('fails closed when pnpm-lock.yaml has no packages section', () => {
      const result = runCheckLockfile((fixtureRoot) => {
        writeFileSync(
          path.join(fixtureRoot, 'pnpm-lock.yaml'),
          "lockfileVersion: '9.0'\n",
        );
      });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('has no packages section');
    });

    it('accepts a git dependency pnpm keys by source instead of version', () => {
      const resolved = 'git+https://github.com/example/git-dep.git#7ae66ab2';
      const result = runCheckLockfile((fixtureRoot) =>
        mutatePnpmLock(fixtureRoot, (lock) => {
          lock.packages[`git-dep@${resolved}`] = {
            resolution: { type: 'git' },
          };
        }),
      );

      expect(result.status).toBe(0);
      expect(result.stdout).toContain('pnpm lockfile check passed.');
    });

    it('fails when a registry package loses its integrity hash', () => {
      const result = runCheckLockfile((fixtureRoot) =>
        mutatePnpmLock(fixtureRoot, (lock) => {
          lock.packages['left-pad@1.3.0'] = { resolution: {} };
        }),
      );

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('missing "resolution.integrity"');
      expect(result.stderr).toContain('- left-pad@1.3.0');
    });
  });

  it('checks undeclared imports in web-shell shipped sources', () => {
    // web-shell is published and keeps its shipped sources in client/, so the
    // src/ globs reach none of it. Pinning the glob inside this block keeps a
    // published package from silently dropping out of the check.
    const config = readFileSync(path.join(root, 'eslint.config.js'), 'utf8');
    const start = config.indexOf(
      'A package must declare what its own sources import',
    );
    const end = config.indexOf('export-html and insight carry', start);

    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    expect(config.slice(start, end)).toContain(
      "'packages/web-shell/client/**/*.{ts,tsx}'",
    );
  });

  it('keeps the internal release-age exception independent of the version', () => {
    const workspace = parse(
      readFileSync(path.join(root, 'pnpm-workspace.yaml'), 'utf8'),
    );

    expect(workspace.minimumReleaseAgeExclude).toEqual([
      '@qwen-code/channel-base',
    ]);
  });

  it('imports packages without hard links so patch-package cannot corrupt the store', () => {
    const workspace = parse(
      readFileSync(path.join(root, 'pnpm-workspace.yaml'), 'utf8'),
    );

    // The root postinstall rewrites node_modules files in place. Under
    // 'auto' or 'hardlink' those files are hard links into the
    // content-addressable store, so the rewrite corrupts the store entry and
    // every later worktree misses its --offline stage.
    expect(readPackageJson().scripts.postinstall).toBe('patch-package');
    expect(['clone-or-copy', 'copy', 'clone']).toContain(
      workspace.packageImportMethod,
    );
  });

  it('keeps the pnpm lockfile out of prettier so formatting cannot fight pnpm', () => {
    const ignored = readFileSync(path.join(root, '.prettierignore'), 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '' && !line.startsWith('#'));

    expect(ignored).toContain('pnpm-lock.yaml');
  });

  it('keeps channel workspace lock entries independent of release versions', () => {
    const lockfile = parse(
      readFileSync(path.join(root, 'pnpm-lock.yaml'), 'utf8'),
    );
    const specifiers = Object.values(lockfile.importers).flatMap((importer) =>
      ['dependencies', 'devDependencies', 'optionalDependencies'].flatMap(
        (field) => {
          const entry = importer[field]?.['@qwen-code/channel-base'];
          return entry ? [entry.specifier] : [];
        },
      ),
    );

    expect(specifiers.length).toBeGreaterThan(0);
    expect(new Set(specifiers)).toEqual(new Set(['workspace:*']));
  });

  it('bootstraps worktrees and preserves explicit hook settings', () => {
    const binDir = mkdtempSync(path.join(tmpdir(), 'qwen-worktree-setup-'));
    const commandDir = path.join(binDir, 'runner bin');
    const logFile = path.join(binDir, 'corepack.log');
    mkdirSync(commandDir);
    // The stub husky has to leave the wrapper the bootstrap verifies. It is
    // confined to `.husky/_` and removed again unless a real Husky install
    // already put one there.
    const stubHooksDir = path.join(root, '.husky', '_');
    const hadStubHooksDir = existsSync(stubHooksDir);

    const runSetup = (envOverride = {}) => {
      writeFileSync(logFile, '');
      return spawnSync(
        process.execPath,
        [path.join(root, 'scripts/setup-worktree.js')],
        {
          cwd: root,
          encoding: 'utf8',
          env: {
            ...process.env,
            ...huskyTestEnv,
            ...envOverride,
            PATH: `${commandDir}${path.delimiter}${process.env.PATH ?? ''}`,
            WORKTREE_SETUP_LOG: logFile,
          },
        },
      );
    };

    try {
      if (process.platform === 'win32') {
        writeFileSync(
          path.join(commandDir, 'corepack.cmd'),
          '@echo %QWEN_SKIP_PREPARE% %QWEN_SKIP_NOTICE_GENERATION% %*>>"%WORKTREE_SETUP_LOG%"\r\n@if not "%2"=="exec" exit /b 0\r\n@if exist ".husky\\_\\pre-commit" exit /b 0\r\n@if not exist ".husky\\_" mkdir ".husky\\_"\r\n@type nul > ".husky\\_\\pre-commit"\r\n',
        );
      } else {
        writeFileSync(
          path.join(commandDir, 'corepack'),
          '#!/bin/sh\necho "$QWEN_SKIP_PREPARE $QWEN_SKIP_NOTICE_GENERATION $*" >> "$WORKTREE_SETUP_LOG"\n[ "$2" = "exec" ] || exit 0\n[ -e .husky/_/pre-commit ] && exit 0\nmkdir -p .husky/_\n: > .husky/_/pre-commit\n',
        );
        chmodSync(path.join(commandDir, 'corepack'), 0o755);
      }

      const result = runSetup();

      expect(result.status).toBe(0);
      expect(readFileSync(logFile, 'utf8').trim().split(/\r?\n/)).toEqual([
        '1 1 pnpm install --frozen-lockfile --offline',
        '1 1 pnpm exec husky',
      ]);
      expect(runSetup({ HUSKY: '0' }).status).toBe(0);
      expect(readFileSync(logFile, 'utf8').trim()).toBe(
        '1 1 pnpm install --frozen-lockfile --offline',
      );
      expect(runSetup({ GIT_CONFIG_VALUE_0: '/custom/hooks' }).status).toBe(0);
      expect(readFileSync(logFile, 'utf8').trim()).toBe(
        '1 1 pnpm install --frozen-lockfile --offline',
      );

      // The pin above proves an explicit HUSKY value is honoured, but the
      // state every real shell and CI job is in is unset. Deleting the key
      // must still reach husky, so a gate that treats unset as disabled
      // (e.g. `!== '1'`) goes red on the missing exec line.
      const unsetEnv = {
        ...process.env,
        ...huskyTestEnv,
        PATH: `${commandDir}${path.delimiter}${process.env.PATH ?? ''}`,
        WORKTREE_SETUP_LOG: logFile,
      };
      for (const key of Object.keys(unsetEnv)) {
        if (key.toUpperCase() === 'HUSKY') delete unsetEnv[key];
      }
      writeFileSync(logFile, '');
      const unsetResult = spawnSync(
        process.execPath,
        [path.join(root, 'scripts/setup-worktree.js')],
        { cwd: root, encoding: 'utf8', env: unsetEnv },
      );
      expect(unsetResult.status).toBe(0);
      expect(readFileSync(logFile, 'utf8').trim().split(/\r?\n/)).toEqual([
        '1 1 pnpm install --frozen-lockfile --offline',
        '1 1 pnpm exec husky',
      ]);
    } finally {
      if (!hadStubHooksDir) {
        rmSync(stubHooksDir, { recursive: true, force: true });
      }
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  /**
   * The hook logic reads `core.hooksPath` from git and asks git which root owns
   * the config husky would write. Neither is reachable from the injected
   * `GIT_CONFIG_*` constant above: it pins the value for the child's whole
   * lifetime, so the unset state — the only one where husky is asked to write —
   * cannot come from it, and ownership comes from `git rev-parse`, which
   * answers only for a real layout. These cases build throwaway trees with real
   * git commands instead: a primary checkout (`.git` directory), a linked
   * worktree and a `--separate-git-dir` clone (both `.git` files, only the
   * clone owning its config), and a directory with no repository at all. The
   * stub husky lets each case choose what husky writes and what it exits with.
   */
  it('installs hooks only where the checkout owns the repository config', () => {
    const sandbox = mkdtempSync(path.join(tmpdir(), 'qwen-worktree-hooks-'));
    const commandDir = path.join(sandbox, 'bin');
    const primary = path.join(sandbox, 'primary');
    const linked = path.join(sandbox, 'linked');
    const separate = path.join(sandbox, 'separate');
    const separateGitDir = path.join(sandbox, 'separate-git');
    const noRepo = path.join(sandbox, 'no-repo');
    const logFile = path.join(sandbox, 'corepack.log');
    const emptyConfig = path.join(sandbox, 'empty-config');
    const gitEnv = {
      ...process.env,
      GIT_CONFIG_COUNT: '0',
      GIT_CONFIG_GLOBAL: emptyConfig,
      GIT_CONFIG_SYSTEM: emptyConfig,
    };
    const installLine = '1 1 pnpm install --frozen-lockfile --offline';
    const huskyLine = '1 1 pnpm exec husky';

    try {
      mkdirSync(commandDir, { recursive: true });
      writeFileSync(emptyConfig, '');

      // Stands in for husky: logs the invocation like the neighbouring stubs,
      // then writes what husky writes and exits as the case asks.
      const stub =
        process.platform === 'win32'
          ? '@echo %QWEN_SKIP_PREPARE% %QWEN_SKIP_NOTICE_GENERATION% %*>>"%WORKTREE_SETUP_LOG%"\r\n@if not "%2"=="exec" exit /b 0\r\n@if not "%STUB_HUSKY_EXIT%"=="" exit /b %STUB_HUSKY_EXIT%\r\n@if "%STUB_HUSKY_SETS_HOOKS_PATH%"=="1" git config core.hooksPath .husky/_\r\n@if not "%STUB_HUSKY_WRITES_HOOKS%"=="1" exit /b 0\r\n@if not exist ".husky\\_" mkdir ".husky\\_"\r\n@type nul > ".husky\\_\\pre-commit"\r\n'
          : '#!/bin/sh\necho "$QWEN_SKIP_PREPARE $QWEN_SKIP_NOTICE_GENERATION $*" >> "$WORKTREE_SETUP_LOG"\n[ "$2" = "exec" ] || exit 0\n[ -z "$STUB_HUSKY_EXIT" ] || exit "$STUB_HUSKY_EXIT"\n[ "$STUB_HUSKY_SETS_HOOKS_PATH" = "1" ] && git config core.hooksPath .husky/_\n[ "$STUB_HUSKY_WRITES_HOOKS" = "1" ] && mkdir -p .husky/_ && : > .husky/_/pre-commit\nexit 0\n';
      writeFileSync(
        path.join(
          commandDir,
          process.platform === 'win32' ? 'corepack.cmd' : 'corepack',
        ),
        stub,
      );
      if (process.platform !== 'win32') {
        chmodSync(path.join(commandDir, 'corepack'), 0o755);
      }

      const seedCheckout = (checkout) => {
        mkdirSync(path.join(checkout, 'scripts'), { recursive: true });
        writeFileSync(
          path.join(checkout, 'package.json'),
          `${JSON.stringify({ packageManager: 'pnpm@11.24.0' }, null, 2)}\n`,
        );
        for (const script of ['setup-worktree.js', 'pnpm-package.js']) {
          writeFileSync(
            path.join(checkout, 'scripts', script),
            readFileSync(path.join(root, 'scripts', script), 'utf8'),
          );
        }
      };
      const git = (args, cwd) =>
        spawnSync('git', args, { cwd, encoding: 'utf8', env: gitEnv });
      const identity = [
        '-c',
        'user.name=fixture',
        '-c',
        'user.email=fixture@example.com',
      ];

      seedCheckout(primary);
      expect(git(['init', '--quiet', primary], sandbox).status).toBe(0);
      expect(git(['add', '--all'], primary).status).toBe(0);
      expect(
        git([...identity, 'commit', '--quiet', '-m', 'fixture'], primary)
          .status,
      ).toBe(0);
      expect(
        git(['worktree', 'add', '--quiet', '--detach', linked], primary).status,
      ).toBe(0);
      expect(
        git(
          [
            'clone',
            '--quiet',
            '--separate-git-dir',
            separateGitDir,
            primary,
            separate,
          ],
          sandbox,
        ).status,
      ).toBe(0);
      seedCheckout(noRepo);

      const runSetup = (checkout, huskyStub = {}) => {
        writeFileSync(logFile, '');
        return spawnSync(
          process.execPath,
          [path.join(checkout, 'scripts', 'setup-worktree.js')],
          {
            cwd: checkout,
            encoding: 'utf8',
            env: {
              ...process.env,
              HUSKY: '1',
              STUB_HUSKY_SETS_HOOKS_PATH: huskyStub.setsHooksPath ? '1' : '0',
              STUB_HUSKY_WRITES_HOOKS: huskyStub.writesHooks ? '1' : '0',
              STUB_HUSKY_EXIT: huskyStub.exit ?? '',
              PATH: `${commandDir}${path.delimiter}${process.env.PATH ?? ''}`,
              WORKTREE_SETUP_LOG: logFile,
              // Read and write the throwaway trees' own config rather than the
              // host checkout's, which already carries `core.hooksPath`.
              GIT_CONFIG_COUNT: '0',
              GIT_CONFIG_GLOBAL: emptyConfig,
              GIT_CONFIG_SYSTEM: emptyConfig,
            },
          },
        );
      };
      const hooksPathIsSet = (checkout) =>
        git(['config', '--get', 'core.hooksPath'], checkout).status === 0;
      const resetPrimaryHooks = () => {
        git(['config', '--unset', 'core.hooksPath'], primary);
        rmSync(path.join(primary, '.husky'), { recursive: true, force: true });
      };

      // A linked worktree with the key unset must not let husky add it to the
      // config every worktree of the repository shares.
      const linkedRun = runSetup(linked, {
        setsHooksPath: true,
        writesHooks: true,
      });
      expect(linkedRun.status).toBe(0);
      expect(linkedRun.stdout).toContain('skipping Husky');
      // The skip leaves the worktree hook-less until it is re-run after the
      // primary installs, so the notice must carry that recovery path.
      expect(linkedRun.stdout).toContain(
        'Re-run this script here once hooks are installed in the primary checkout.',
      );
      expect(readFileSync(logFile, 'utf8').trim()).toBe(installLine);
      expect(hooksPathIsSet(primary)).toBe(false);
      expect(existsSync(path.join(linked, '.husky'))).toBe(false);

      // The primary checkout owns the config husky writes, so the same unset
      // key installs hooks there.
      const primaryRun = runSetup(primary, {
        setsHooksPath: true,
        writesHooks: true,
      });
      expect(primaryRun.status).toBe(0);
      expect(readFileSync(logFile, 'utf8').trim().split(/\r?\n/)).toEqual([
        installLine,
        huskyLine,
      ]);
      expect(hooksPathIsSet(primary)).toBe(true);
      expect(existsSync(path.join(primary, '.husky', '_', 'pre-commit'))).toBe(
        true,
      );

      // A `.git` file does not by itself mean another root owns the config: a
      // `--separate-git-dir` clone owns its own, so hooks install there.
      const separateRun = runSetup(separate, {
        setsHooksPath: true,
        writesHooks: true,
      });
      expect(separateRun.status).toBe(0);
      expect(readFileSync(logFile, 'utf8').trim().split(/\r?\n/)).toEqual([
        installLine,
        huskyLine,
      ]);
      expect(hooksPathIsSet(separate)).toBe(true);

      // With no repository at all there is no config to write, so husky is
      // skipped rather than run into its `.git can't be found` soft failure.
      const noRepoRun = runSetup(noRepo, {
        setsHooksPath: true,
        writesHooks: true,
      });
      expect(noRepoRun.status).toBe(0);
      expect(noRepoRun.stdout).toContain('skipping Husky');
      expect(readFileSync(logFile, 'utf8').trim()).toBe(installLine);
      expect(existsSync(path.join(noRepo, '.husky'))).toBe(false);

      // A husky that configures the hooks path but writes no wrappers still
      // ships a hook-less checkout, so the on-disk half fires on its own.
      resetPrimaryHooks();
      const configOnly = runSetup(primary, { setsHooksPath: true });
      expect(configOnly.status).toBe(1);
      expect(configOnly.stderr).toContain('Husky did not install hooks');

      // A husky that exits 0 having written nothing fails closed too.
      resetPrimaryHooks();
      const hookless = runSetup(primary);
      expect(hookless.status).toBe(1);
      expect(hookless.stderr).toContain('Husky did not install hooks');

      // A husky that fails outright decides the exit code, not the install
      // result that preceded it.
      const failing = runSetup(primary, { exit: '7' });
      expect(failing.status).toBe(7);
      expect(readFileSync(logFile, 'utf8').trim().split(/\r?\n/)).toEqual([
        installLine,
        huskyLine,
      ]);

      // A git that answers but refuses to read the config (a shared pool's
      // dubious-ownership exit 128, a config error) is not "key unset": the
      // read failure must surface rather than land on a skip branch with a
      // green exit. A script stub cannot shadow git.exe on Windows.
      if (process.platform !== 'win32') {
        writeFileSync(path.join(commandDir, 'git'), '#!/bin/sh\nexit 128\n');
        chmodSync(path.join(commandDir, 'git'), 0o755);
        const unreadable = runSetup(primary, {
          setsHooksPath: true,
          writesHooks: true,
        });
        expect(unreadable.status).toBe(1);
        expect(unreadable.stdout).not.toContain('skipping Husky');
        expect(unreadable.stderr).toContain('could not read core.hooksPath');
      }
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'win32')(
    'resolves the path variable under its native Windows casing',
    () => {
      const binDir = mkdtempSync(path.join(tmpdir(), 'qwen-worktree-path-'));
      const commandDir = path.join(binDir, 'runner bin');
      const logFile = path.join(binDir, 'corepack.log');
      mkdirSync(commandDir);

      try {
        writeFileSync(
          path.join(commandDir, 'corepack.cmd'),
          '@echo %QWEN_SKIP_PREPARE% %QWEN_SKIP_NOTICE_GENERATION% %*>>"%WORKTREE_SETUP_LOG%"\r\n',
        );

        // Native shells expose the path variable as `Path`; a case-sensitive
        // `env.PATH` read on the spread object would miss it and report
        // Corepack unavailable.
        const env = {
          ...process.env,
          ...huskyTestEnv,
          WORKTREE_SETUP_LOG: logFile,
        };
        delete env.PATH;
        delete env.Path;
        delete env.HUSKY;
        env.Path = `${commandDir}${path.delimiter}${process.env.Path ?? process.env.PATH ?? ''}`;
        env.Husky = '0';

        const result = spawnSync(
          process.execPath,
          [path.join(root, 'scripts/setup-worktree.js')],
          {
            cwd: root,
            encoding: 'utf8',
            env,
          },
        );

        expect(result.status).toBe(0);
        expect(readFileSync(logFile, 'utf8').trim()).toBe(
          '1 1 pnpm install --frozen-lockfile --offline',
        );
      } finally {
        rmSync(binDir, { recursive: true, force: true });
      }
    },
  );

  it('fails closed when Corepack is unavailable', () => {
    const binDir = mkdtempSync(
      path.join(tmpdir(), 'qwen-worktree-no-corepack-'),
    );
    const env = { ...process.env, PATH: binDir };
    for (const name of Object.keys(env)) {
      if (name !== 'PATH' && name.toUpperCase() === 'PATH') delete env[name];
    }

    try {
      const result = spawnSync(
        process.execPath,
        [path.join(root, 'scripts/setup-worktree.js')],
        { cwd: root, encoding: 'utf8', env },
      );

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('Corepack is required');
    } finally {
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')(
    'ignores a PATH entry that cannot be executed',
    () => {
      // A `corepack` left without its exec bit by a half-removed toolchain
      // used to be chosen anyway, and the spawn then died with EACCES instead
      // of the actionable message below.
      const binDir = mkdtempSync(path.join(tmpdir(), 'qwen-worktree-noexec-'));
      const env = { ...process.env, PATH: binDir };

      try {
        writeFileSync(path.join(binDir, 'corepack'), '#!/bin/sh\nexit 0\n');
        chmodSync(path.join(binDir, 'corepack'), 0o644);

        const result = spawnSync(
          process.execPath,
          [path.join(root, 'scripts/setup-worktree.js')],
          { cwd: root, encoding: 'utf8', env },
        );

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('Corepack is required');
      } finally {
        rmSync(binDir, { recursive: true, force: true });
      }
    },
  );

  it('falls back to registry access when the pnpm store is incomplete', () => {
    const binDir = mkdtempSync(path.join(tmpdir(), 'qwen-worktree-fallback-'));
    const logFile = path.join(binDir, 'corepack.log');

    try {
      if (process.platform === 'win32') {
        writeFileSync(
          path.join(binDir, 'corepack.cmd'),
          '@echo %QWEN_SKIP_PREPARE% %QWEN_SKIP_NOTICE_GENERATION% %*>>"%WORKTREE_SETUP_LOG%"\r\n@if "%4"=="--offline" exit /b 1\r\n',
        );
      } else {
        writeFileSync(
          path.join(binDir, 'corepack'),
          '#!/bin/sh\necho "$QWEN_SKIP_PREPARE $QWEN_SKIP_NOTICE_GENERATION $*" >> "$WORKTREE_SETUP_LOG"\n[ "$4" != "--offline" ]\n',
        );
        chmodSync(path.join(binDir, 'corepack'), 0o755);
      }

      const result = spawnSync(
        process.execPath,
        [path.join(root, 'scripts/setup-worktree.js')],
        {
          cwd: root,
          encoding: 'utf8',
          // `PATH` holds only the stub directory, so the fallback stays pinned
          // as needing no ambient tooling: with no git to resolve a repository
          // the hook step reports itself skipped rather than failing an install
          // that succeeded.
          env: {
            ...process.env,
            HUSKY: '1',
            PATH: binDir,
            WORKTREE_SETUP_LOG: logFile,
          },
        },
      );

      expect(result.status).toBe(0);
      expect(result.stdout).toContain('skipping Husky');
      expect(readFileSync(logFile, 'utf8').trim().split(/\r?\n/)).toEqual([
        '1 1 pnpm install --frozen-lockfile --offline',
        '1 1 pnpm install --frozen-lockfile --prefer-offline',
      ]);
    } finally {
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  it('preserves a worktree bootstrap interrupt status', () => {
    const binDir = mkdtempSync(path.join(tmpdir(), 'qwen-worktree-signal-'));
    const logFile = path.join(binDir, 'corepack.log');

    try {
      if (process.platform === 'win32') {
        writeFileSync(
          path.join(binDir, 'corepack.cmd'),
          '@echo called>>"%WORKTREE_SETUP_LOG%"\r\n@exit /b 130\r\n',
        );
      } else {
        writeFileSync(
          path.join(binDir, 'corepack'),
          '#!/bin/sh\necho called >> "$WORKTREE_SETUP_LOG"\nkill -INT $$\n',
        );
        chmodSync(path.join(binDir, 'corepack'), 0o755);
      }

      const result = spawnSync(
        process.execPath,
        [path.join(root, 'scripts/setup-worktree.js')],
        {
          cwd: root,
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
            WORKTREE_SETUP_LOG: logFile,
          },
        },
      );

      expect(result.status).toBe(130);
      expect(readFileSync(logFile, 'utf8').trim()).toBe('called');
    } finally {
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  it('does not couple Node REPL to Qwen release versions', () => {
    const versionScript = readFileSync(
      path.join(root, 'scripts/version.js'),
      'utf8',
    );

    expect(versionScript).toContain('INDEPENDENT_PACKAGES.map((name)');
    expect(INDEPENDENT_PACKAGES).toContain('@qwen-code/node-repl-mcp');
  });

  it('smoke-tests the real worktree bootstrap on every supported host', () => {
    const workflow = parse(
      readWorkflow('.github/workflows/pnpm-worktree-smoke.yml'),
    );
    const job = workflow.jobs.install;

    expect(job.strategy.matrix.os).toBe(
      '${{ fromJSON((github.event_name == \'schedule\' || github.event_name == \'workflow_dispatch\') && \'["ubuntu-latest","macos-latest","windows-latest"]\' || \'["ubuntu-latest"]\') }}',
    );
    expect(workflow.on.schedule).toEqual([{ cron: '29 16 * * *' }]);
    expect(workflow.on).toHaveProperty('workflow_dispatch');
    expect(job.strategy['fail-fast']).toBe(false);
    expect(
      job.steps.find(
        (step) => step.name === 'Install frozen pnpm worktree dependencies',
      )?.run,
    ).toBe('node scripts/setup-worktree.js');

    // The pnpm linker only materializes declared dependencies, so a
    // workspace import that npm's hoisting hides breaks typecheck and tests
    // in the bootstrapped tree; resolve one through the worst offender.
    const resolveCheck = job.steps.find(
      (step) => step.name === 'Verify workspace links resolve',
    );
    expect(resolveCheck?.run).toContain(
      '@qwen-code/qwen-code-core/package.json',
    );
    expect(resolveCheck?.run).toContain('packages/vscode-ide-companion');

    // `git diff --exit-code` misses untracked files; the install must leave
    // the porcelain output empty on every host, including Windows (hence
    // the explicit POSIX shell).
    const cleanCheck = job.steps.find(
      (step) => step.name === 'Ensure bootstrap keeps the worktree clean',
    );
    expect(cleanCheck?.shell).toBe('bash');
    expect(cleanCheck?.run).toContain('git status --porcelain');

    // The checks only mean anything after the install; pin the order.
    const stepNames = job.steps.map((step) => step.name);
    expect(
      stepNames.indexOf('Install frozen pnpm worktree dependencies'),
    ).toBeLessThan(stepNames.indexOf('Verify workspace links resolve'));
    expect(stepNames.indexOf('Verify workspace links resolve')).toBeLessThan(
      stepNames.indexOf('Ensure bootstrap keeps the worktree clean'),
    );

    // A post-merge run is the only witness of a regression on main, so
    // consecutive merges must not cancel each other — neither in-progress nor
    // while queued (GitHub keeps only one pending run per concurrency group
    // regardless of cancel-in-progress).
    expect(workflow.concurrency.group).toBe(
      "${{ github.workflow }}-${{ github.event_name }}-${{ github.event.pull_request.number || (github.event_name == 'push' && github.sha) || github.ref }}",
    );
    expect(workflow.concurrency['cancel-in-progress']).toBe(
      "${{ github.event_name == 'pull_request' }}",
    );

    // Substring check on the raw job text: an exact `step.run` match is
    // bypassed by any other spelling of a build step (block scalar,
    // compound command).
    const installJob = getWorkflowJob(
      readWorkflow('.github/workflows/pnpm-worktree-smoke.yml'),
      'install',
    );
    expect(installJob).not.toContain('npm run build');
    expect(installJob).not.toContain('node scripts/build.js');
  });

  it('runs the pnpm smoke workflow when a dependency input changes', () => {
    const workflow = parse(
      readWorkflow('.github/workflows/pnpm-worktree-smoke.yml'),
    );
    // The install validates pnpm-lock.yaml against the workspace manifests,
    // so these are the inputs that can change its result.
    const expectedPaths = [
      '.github/workflows/pnpm-worktree-smoke.yml',
      '.npmrc',
      '.pnpmfile.mjs',
      'package.json',
      'packages/*/package.json',
      '!packages/desktop/package.json',
      '!packages/live-host/package.json',
      '!packages/mobile-shell/package.json',
      'packages/channels/*/package.json',
      'integrations/*/package.json',
      'patches/**',
      'packages/audio-capture/install.js',
      'packages/core/scripts/postinstall.js',
      'packages/vscode-ide-companion/scripts/generate-notices.js',
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
      'scripts/generate-git-commit-info.js',
      'scripts/prepare.js',
      'scripts/pnpm-package.js',
      'scripts/setup-worktree.js',
    ];

    expect(workflow.on.pull_request.paths).toEqual(expectedPaths);
    expect(workflow.on.push.paths).toEqual(expectedPaths);
  });

  it('includes the standalone qwen-live daemon in recursive root builds', () => {
    const buildScript = readFileSync(
      path.join(root, 'scripts/build.js'),
      'utf8',
    );

    expect(buildScript).toContain('corepack pnpm -r');
    expect(buildScript).not.toContain('!@qwen-code/qwen-live');
    expect(readPackageJson().workspaces).toContain('packages/*');
  });

  it('detects an unapplied ink patch by a file the patch creates', () => {
    const buildScript = readFileSync(
      path.join(root, 'scripts/build.js'),
      'utf8',
    );
    const sentinel = buildScript.match(
      /'node_modules\/ink\/build\/([^']+)'/,
    )?.[1];
    expect(sentinel).toBeDefined();
    expect(buildScript).toContain('npm run postinstall');

    const inkPatch = readdirSync(path.join(root, 'patches')).find((name) =>
      name.startsWith('ink+'),
    );
    expect(inkPatch).toBeDefined();
    const created = readFileSync(path.join(root, 'patches', inkPatch), 'utf8')
      .split(/^diff --git /m)
      .find((file) =>
        file.startsWith(`a/node_modules/ink/build/${sentinel} b/node_modules/`),
      );
    // The sentinel only proves the patch is missing if no published ink ships
    // it, i.e. the patch must create the file rather than edit an existing one.
    expect(created).toContain('new file mode');
  });

  it('keeps the chokidar preflight needle on an added line of every handler', () => {
    const buildScript = readFileSync(
      path.join(root, 'scripts/build.js'),
      'utf8',
    );
    const needle = buildScript.match(
      /const chokidarPatchNeedle =\n?\s*'([^']+)'/,
    )?.[1];
    expect(needle).toBeDefined();

    // Unlike the ink sentinel, the chokidar patch edits an existing file, so
    // the needle only proves the patch is applied while it is an added line.
    // Deriving it from the patch would not help: the preflight must not read
    // patches/, which CI build caches and fixture repositories lack.
    const addedLines = readFileSync(
      path.join(root, 'patches/chokidar+4.0.3.patch'),
      'utf8',
    )
      .split('\n')
      .filter((line) => line.startsWith('+'));
    expect(addedLines.filter((line) => line.includes(needle))).toHaveLength(2);
  });

  it('keeps the root build above the heap ceiling that broke the CLI compile', () => {
    const { build } = readPackageJson().scripts;
    const cap = heapCap(build);
    expect(cap).toBeDefined();
    // The CLI's TypeScript compile crossed the previous 4 GiB ceiling on the
    // shared pool and failed the Java daemon E2E leg before any test ran
    // (#14835). Keep the build-time cap at or above the 6144 MB that fixed it.
    expect(Number(cap)).toBeGreaterThanOrEqual(6144);
  });

  it('keeps the pnpm prepare build above the heap ceiling and the root build cap', () => {
    const { nodeOptions } = parse(readWorkflow('pnpm-workspace.yaml'));
    const pnpmCap = heapCap(nodeOptions);
    const buildCap = heapCap(readPackageJson().scripts.build);
    expect(pnpmCap).toBeDefined();
    expect(buildCap).toBeDefined();
    // The pnpm prepare path compiles the same CLI project that crossed the
    // 4 GiB ceiling in #14823; #14827 raised this cap, so pin it beside the
    // root build script instead of leaving one half of the fix unguarded.
    expect(Number(pnpmCap)).toBeGreaterThanOrEqual(6144);
    // pnpm replaces NODE_OPTIONS for every package script, so this cap — not
    // the root build script's — governs `tsc --build` on both the explicit
    // and install-time paths. A raise on the root entry point intended for
    // that compile must be mirrored here.
    expect(Number(pnpmCap)).toBeGreaterThanOrEqual(Number(buildCap));
  });

  it('routes hoisted tsc CLI calls to TypeScript 7 while keeping TypeScript 5.x JS API available', () => {
    const pkg = readPackageJson();
    expect(pkg.devDependencies?.['typescript-7']).toMatch(
      /^npm:typescript@7\./,
    );
    expect(pkg.devDependencies?.typescript).toBeUndefined();
    expect(pkg.dependencies?.typescript).toBeUndefined();

    const isWindows = process.platform === 'win32';
    const tscBin = isWindows
      ? '.\\node_modules\\.bin\\tsc.cmd'
      : path.join(root, 'node_modules', '.bin', 'tsc');
    const result = spawnSync(tscBin, ['--version'], {
      cwd: root,
      encoding: 'utf8',
      shell: isWindows,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toMatch(/^Version 7\./);

    const jsApiPkg = JSON.parse(
      readFileSync(
        path.join(root, 'node_modules', 'typescript', 'package.json'),
        'utf8',
      ),
    );
    expect(jsApiPkg.version).toMatch(/^5\./);
  });

  it('keeps the web-shell build heap cap wrapping the whole build chain', () => {
    const webshellPkg = JSON.parse(
      readFileSync(
        path.join(root, 'packages/web-shell', 'package.json'),
        'utf8',
      ),
    );
    const { build } = webshellPkg.scripts;
    const cap = heapCap(build);
    expect(cap).toBeDefined();
    // #16859: the v0.27.2 VSCode companion release OOMed on both macOS legs
    // (run 42884546167) — V8's default heap is 2 GiB on runners below 15 GB
    // of RAM, while the web-shell build peaks at ~2.05-2.25 GB. Repro
    // bracketed the minimum viable cap in (2048, 2176] MB; 4096 gives ~2x
    // headroom.
    expect(Number(cap)).toBeGreaterThanOrEqual(4096);
    // The cap must wrap the whole chain: cross-env only on the head of an
    // `a && b` script drops every later step back to the default heap, so
    // build must be exactly cross-env wrapping the build:steps delegate —
    // any inserted or appended step would escape the raised cap.
    expect(build).toMatch(
      /^cross-env NODE_OPTIONS="--max-old-space-size=\d+" npm run build:steps$/,
    );
    expect(webshellPkg.scripts['build:steps']).toBeDefined();
  });

  it('selects the CLI dependency closure without selecting the same-named root', () => {
    const buildScript = readFileSync(
      path.join(root, 'scripts/build.js'),
      'utf8',
    );
    const selector = buildScript.match(/\? '--filter "([^"]+)"/)?.[1];
    expect(selector).toBeDefined();
    const result = spawnSync(
      'corepack',
      ['pnpm', '--filter', selector, 'list', '--depth', '-1', '--json'],
      { cwd: root, encoding: 'utf8', shell: process.platform === 'win32' },
    );
    expect(result.status, result.stderr).toBe(0);
    const paths = JSON.parse(result.stdout).map((pkg) =>
      path.relative(root, pkg.path).replaceAll('\\', '/'),
    );
    expect(paths).toEqual(
      expect.arrayContaining([
        'packages/cli',
        'packages/core',
        'packages/browser-use',
        'packages/sdk-typescript',
        'packages/web-shell',
        'packages/web-templates',
      ]),
    );
    expect(paths).not.toContain('');
    expect(paths).not.toContain('packages/mobile-mcp');
    expect(paths).not.toContain('packages/vscode-ide-companion');
  });

  it('keeps the Mem0 and Teams extension manifests aligned with release versions', () => {
    const versionScript = readFileSync(
      path.join(root, 'scripts/version.js'),
      'utf8',
    );

    expect(versionScript).toContain(
      "'integrations/external-context-mem0/qwen-extension.json'",
    );
    expect(versionScript).toContain(
      "'packages/channels/msteams/qwen-extension.json'",
    );
    expect(versionScript).toContain('for (const manifestPath of [');
    expect(versionScript).toContain('const manifest = readJson(manifestPath);');
    expect(versionScript).toContain('manifest.version = newVersion');
    expect(versionScript).toContain('writeJson(manifestPath, manifest);');
    expect(versionScript).toContain(
      'run(`npx prettier --experimental-cli --write ${manifestPath}`);',
    );
  });

  it('lets the CI unit lane retry a contended attempt', () => {
    // Identical work measures 6.7min or 36min on this fleet depending only on
    // which host the job lands on, and the same commit run three times failed
    // three disjoint test sets (#10490). A retry lets that pass; a real break
    // still fails every attempt. The release lane already runs this way.
    const packageJson = readPackageJson();
    // `test:ci` ends in `&&`, so args appended to it would reach only
    // `test:scripts`. The workspaces half is its own script, ending in `--`,
    // so a flag appended to it reaches every workspace's vitest.
    expect(packageJson.scripts['test:ci:workspaces']).toMatch(/--$/);
    expect(packageJson.scripts['test:ci:workspaces']).toContain(
      'npm run test:ci --workspaces --if-present',
    );
    expect(packageJson.scripts['test:ci']).toBe(
      'npm run test:ci:workspaces && npm run test:scripts',
    );
    // test:scripts passes its args on to the scripts/tests Vitest run, which
    // CI's side lane runs as its own script.
    expect(packageJson.scripts['test:scripts']).toBe(
      'npm run test:standalone:runtimes:ci && npm run test:scripts:unit --',
    );
    expect(packageJson.scripts['test:scripts:unit']).toBe(
      'vitest run --config ./scripts/tests/vitest.config.ts',
    );

    const step = getWorkflowStep(
      getWorkflowJob(readWorkflow('.github/workflows/ci.yml'), 'test'),
      'Run tests and generate reports',
    );
    expect(step).toContain(
      'VITEST_RETRY: "${{ vars.QWEN_CI_VITEST_RETRY || \'2\' }}"',
    );
    // The lane's own retry is a separate lever from --retry above: it re-runs
    // a whole workspace suite whose every test passed and whose only unhandled
    // error was Vitest's worker RPC budget. The lane script's tests prove the
    // script obeys the knob; nothing else proves CI sets it, so dropping this
    // line while resolving a conflict silently pins the default forever.
    expect(step).toContain(
      'QWEN_CI_RPC_RETRY: "${{ vars.QWEN_CI_RPC_RETRY || \'1\' }}"',
    );
    // 'off' must omit the flag rather than pass --retry=0, which would
    // outrank a workspace's own config-level retry (sdk-typescript).
    expect(step).toContain('[ "${VITEST_RETRY}" != \'off\' ]');
    expect(step).toContain(
      'retry_arg=(--shard="${UNIT_TEST_SHARD}" --passWithNoTests)',
    );
    expect(step).toContain('retry_arg+=(--retry="${VITEST_RETRY}")');
    // The standalone runtime regression is the one suite that must run on
    // exactly one shard. The lane script's own test injects the variable into
    // its stub env, so it proves the script obeys it and nothing else proves
    // CI sets it: flipping this to a constant, inverting it, or dropping it
    // while resolving a conflict runs the regression on one wrong shard or
    // nowhere, and the only CI coverage of that suite goes with it.
    expect(step).toContain(
      "QWEN_CI_SKIP_STANDALONE_RUNTIMES: \"${{ matrix.shard != 1 && '1' || '' }}\"",
    );
    // The step hands the shard and the retry to the lane script, which
    // passes them to all three of its Vitest runs: the CLI, serve, and core suites in the main lane, and
    // the other workspaces and scripts/tests in the side lane.
    expect(step).toContain(
      '.github/scripts/ci/run-unit-test-lanes.sh "${retry_arg[@]}"',
    );
    const lanes = readWorkflow('.github/scripts/ci/run-unit-test-lanes.sh');
    // Both lanes hand their workspace list to run_lane_suites, which makes
    // npm's own batched call and re-runs only the workspaces whose report was
    // all-green but for the worker RPC timeout. The batching is unchanged; the
    // wrapper is what carries the shard and retry through to every call,
    // including the retry of a single workspace.
    expect(lanes).toContain(
      'run_lane_suites "${main_workspaces[@]/#/--workspace=}"',
    );
    expect(lanes).toContain('run_lane_suites "${side_workspaces[@]}"');
    expect(lanes).toContain(
      'npm run test:ci "$@" -- "${suite_args[@]}" 2>&1 | tee "$log"',
    );
    expect(lanes).toContain(
      'npm run test:ci "--workspace=${name}" -- "${suite_args[@]}"',
    );
    expect(lanes).toContain(
      'run_suite npm run test:scripts:unit -- "${suite_args[@]}"',
    );
    // The args reach every command through one array, so a suite cannot be
    // re-run with a different shard than it first ran.
    expect(lanes).toContain('suite_args=("$@")');
  });

  it('prints the side lane of a test step killed before its replay', () => {
    // The lane script replays the side lane only after the main lane ends,
    // so a timeout or a cancel would lose every suite but the CLI, serve, and core
    // ones. The step names the log outside the TMPDIR it removes, and the
    // next step prints whatever is left of it.
    const job = getWorkflowJob(
      readWorkflow('.github/workflows/ci.yml'),
      'test',
    );
    const log = '${{ runner.temp }}/side-lane-tests.log';
    expect(getWorkflowStep(job, 'Run tests and generate reports')).toContain(
      `SIDE_LANE_LOG: '${log}'`,
    );
    const print = getWorkflowStep(
      job,
      'Print the side lane of a killed test step',
    );
    expect(print).toContain("if: '${{ failure() || cancelled() }}'");
    expect(print).toContain('side_log="${RUNNER_TEMP}/side-lane-tests.log"');
    expect(print).toContain('cat "${side_log}"');
    // The script removes the log after every replay it reaches, so on an
    // ordinary red test job the guard is what keeps this step quiet.
    expect(print).toContain('if [ -f "${side_log}" ]; then');
    expect(
      job.indexOf("- name: 'Run tests and generate reports'"),
    ).toBeLessThan(
      job.indexOf("- name: 'Print the side lane of a killed test step'"),
    );
  });

  it('drops DAC capabilities for root unit tests on every CI command', () => {
    // The permission-bit probes in the workspaces and scripts/tests ask the
    // kernel, so on a root lane that keeps these capabilities every case
    // they gate skips, without failing.
    const step = getWorkflowStep(
      getWorkflowJob(readWorkflow('.github/workflows/ci.yml'), 'test'),
      'Run tests and generate reports',
    );
    // The step's code, one command per entry: indentation, blank lines and
    // comments do not change what runs, a commented-out line does.
    const code = step
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'));
    const setpriv =
      "test_runner=(setpriv '--bounding-set=-dac_override,-dac_read_search' '--inh-caps=-dac_override,-dac_read_search')";
    const branch = code.indexOf('if [ "$(id -u)" -eq 0 ]; then');
    expect(branch).toBeGreaterThan(0);
    expect(code.slice(branch - 1, branch + 5)).toEqual([
      'test_runner=()',
      'if [ "$(id -u)" -eq 0 ]; then',
      'chown -R 0 "$GITHUB_WORKSPACE" "$HOME"',
      "echo 'Dropping DAC override capabilities for root unit tests'",
      setpriv,
      'fi',
    ]);
    // Nothing else touches it (no unset, read or reset), and the lane script
    // runs under it, so every test command it starts inherits the dropped
    // capabilities; no test command runs beside it unwrapped.
    expect(code.filter((line) => /\btest_runner\b/.test(line))).toEqual([
      'test_runner=()',
      setpriv,
      '"${test_runner[@]}" .github/scripts/ci/run-unit-test-lanes.sh "${retry_arg[@]}"',
    ]);
    expect(code.filter((line) => /\bnpm run test:/.test(line))).toEqual([]);
  });

  // `tail --pid` is GNU; the script runs only in the Linux test job.
  it.runIf(process.platform === 'linux')(
    'runs every other suite beside the CLI, serve, and core suites',
    () => {
      // The CLI and core suites keep their workers busy for most of the step;
      // serve is in the main lane because its runtime tests came here from the
      // CLI suite and the rest of its suite is arriving. The other suites are
      // small or wait on a few files and the standalone regression starts one
      // runtime at a time, so the lane script runs all of those beside the CLI,
      // serve, and core suites. Run it
      // against a stub npm: each lane runs what it should, beside the other,
      // every failure reaches the exit code, and the side lane's log comes
      // out whole after the main lane's.
      const lanes = path.join(
        root,
        '.github/scripts/ci/run-unit-test-lanes.sh',
      );
      const heap = heapCap(readPackageJson().scripts['test:ci:workspaces']);
      expect(heap).toBe('3072');

      const realNpm = spawnSync('sh', ['-c', 'command -v npm'], {
        encoding: 'utf8',
      }).stdout.trim();
      expect(realNpm).not.toBe('');

      const dir = mkdtempSync(path.join(tmpdir(), 'ci-side-lane-'));
      try {
        const bin = path.join(dir, 'bin');
        mkdirSync(bin);
        writeFileSync(
          path.join(bin, 'npm'),
          [
            '#!/bin/sh',
            'if [ "$1 $2" = "pkg get" ]; then',
            '  if [ -n "$STUB_REAL_NPM" ]; then exec "$STUB_REAL_NPM" "$@"; fi',
            '  printf "%s" "$STUB_WORKSPACES"; exit "$STUB_PKG_GET_RC"',
            'fi',
            'echo "npm $* heap=$NODE_OPTIONS workers=$VITEST_MAX_FORKS/$VITEST_MAX_THREADS" >> "$STUB_CALLS"',
            // The main lane's suites and the side lane's workspaces each wait
            // for the other to start, so a side lane run before or after the
            // main lane, rather than beside it, fails here.
            'meet() {',
            '  touch "$STUB_CALLS.$1"; i=0',
            '  while [ ! -e "$STUB_CALLS.$2" ] && [ "$i" -lt 100 ]; do sleep 0.1; i=$((i + 1)); done',
            '  [ -e "$STUB_CALLS.$2" ] || { echo "$1 lane ran alone"; exit 9; }',
            '}',
            'case "$*" in',
            '  *--workspace=@qwen-code/qwen-code-core*) meet main side ;;',
            '  *--workspace=@qwen-code/web-shell*) meet side main ;;',
            'esac',
            'echo "output of npm $*"',
            // A suite can be told to emit a real Vitest report shape and a
            // matching npm failure line, so the retry's evidence rules are
            // exercised against the text CI actually produces rather than a
            // paraphrase of it. STUB_REPORT_ONCE makes only the first attempt
            // report that way, which is how a contention flake behaves.
            'if [ -n "$STUB_REPORT" ] && echo "$*" | grep -qF -- "$STUB_REPORT_MATCH"; then',
            // Dedupe on the matched workspace, not the whole command line:
            // the retry re-runs that workspace alone, so the arguments differ
            // while the workspace is the one that already reported.
            '  if [ -z "$STUB_REPORT_ONCE" ] || ! grep -qxF -- "$STUB_REPORT_MATCH" "$STUB_REPORT_SAW" 2>/dev/null; then',
            '    echo "$STUB_REPORT_MATCH" >> "$STUB_REPORT_SAW"',
            '    printf "%s\\n" "$STUB_REPORT"',
            '    exit "${STUB_REPORT_RC:-1}"',
            '  fi',
            'fi',
            'if [ -n "$STUB_FAIL" ] && echo "$*" | grep -qF -- "$STUB_FAIL"; then exit 7; fi',
            'if [ -n "$STUB_HANG" ] && echo "$*" | grep -qF -- "$STUB_HANG"; then sleep 30; fi',
            // scripts/tests runs `npm run test:scripts:unit`, the lane script
            // again, one level deep. Its args mark its output, so a test can
            // tell the nested lane's lines from the outer one's.
            'if [ -n "$STUB_NESTED" ] && [ -z "${STUB_NESTED_DONE:-}" ] && echo "$*" | grep -qF "test:scripts:unit"; then',
            '  printf "%s" "${SIDE_LANE_LOG-<unset>}" > "$STUB_NESTED_SAW"',
            '  STUB_NESTED_DONE=1 bash "$LANES" --nested',
            'fi',
            '',
          ].join('\n'),
        );
        chmodSync(path.join(bin, 'npm'), 0o755);
        const allWorkspaces = {
          '@qwen-code/acp-bridge': 'vitest run',
          '@qwen-code/qwen-code': 'vitest run',
          '@qwen-code/serve': 'vitest run',
          '@qwen-code/qwen-code-core': 'vitest run',
          '@qwen-code/web-shell': 'vitest run --config vitest.config.ts',
          '@qwen-code/web-templates': {},
          '@qwen-code/sdk': 'vitest run',
        };
        // Kills the script's process group once the side lane has run its
        // last suite, while the main lane still hangs: a step timeout or
        // cancel that lands before the replay.
        const killBeforeReplay = [
          'setsid bash "$LANES" --retry=2 &',
          'pid=$!',
          'i=0',
          'until grep -q "output of npm run test:scripts:unit" "$SIDE_LANE_LOG" 2>/dev/null || [ "$i" -ge 100 ]; do sleep 0.1; i=$((i + 1)); done',
          'kill -KILL -- "-$pid"',
          'wait "$pid"',
        ].join('\n');
        const run = (
          name,
          {
            workspaces = allWorkspaces,
            pkgGet = JSON.stringify(workspaces),
            pkgGetRc = 0,
            realListing = false,
            fail = '',
            tmp = dir,
            // ci.yml sets both to the same cap; apart, they show which is which.
            forks = '4',
            threads = '6',
            sideLog = '',
            killed = false,
            nested = false,
            skipStandalone = '',
            report = '',
            reportMatch = '--workspace=@qwen-code/web-shell',
            reportRc = '1',
            reportOnce = true,
            rpcRetry = '',
          } = {},
        ) => {
          const calls = path.join(dir, `${name}.calls`);
          const args = killed ? ['-c', killBeforeReplay] : [lanes, '--retry=2'];
          const result = spawnSync('bash', args, {
            cwd: root,
            encoding: 'utf8',
            env: {
              ...process.env,
              PATH: `${bin}${path.delimiter}${process.env.PATH}`,
              TMPDIR: tmp,
              // The script sets the heap cap itself where it wants one; the
              // other commands run with no NODE_OPTIONS, not the caller's.
              NODE_OPTIONS: '',
              VITEST_MAX_FORKS: forks,
              VITEST_MAX_THREADS: threads,
              // In CI this suite runs inside the side lane, whose own log
              // ci.yml names here: never write to it.
              SIDE_LANE_LOG: sideLog,
              GITHUB_STEP_SUMMARY: '',
              // ci.yml sets it on every shard but the first, this suite's
              // own run included: the passing case needs it unset.
              QWEN_CI_SKIP_STANDALONE_RUNTIMES: skipStandalone,
              ...ciSelectionEnv,
              LANES: lanes,
              STUB_CALLS: calls,
              STUB_WORKSPACES: pkgGet,
              STUB_PKG_GET_RC: String(pkgGetRc),
              STUB_REAL_NPM: realListing ? realNpm : '',
              STUB_FAIL: fail,
              STUB_HANG: killed ? '--workspace=@qwen-code/qwen-code-core' : '',
              STUB_NESTED: nested ? '1' : '',
              STUB_NESTED_SAW: path.join(dir, `${name}.nested-saw`),
              STUB_REPORT: report,
              STUB_REPORT_MATCH: reportMatch,
              STUB_REPORT_RC: reportRc,
              STUB_REPORT_ONCE: reportOnce ? '1' : '',
              STUB_REPORT_SAW: path.join(dir, `${name}.report-saw`),
              QWEN_CI_RPC_RETRY: rpcRetry,
            },
          });
          // The replayed side log is removed once printed.
          expect(
            readdirSync(dir).filter((f) => f.startsWith('side-lane-tests.')),
          ).toEqual([]);
          return {
            stdout: result.stdout,
            stderr: result.stderr,
            rc: String(result.status),
            calls: existsSync(calls)
              ? readFileSync(calls, 'utf8').trim().split('\n')
              : [],
          };
        };
        const ehpaDisable = '--disable-warning=UNDICI-EHPA';
        const mainSuites = `npm run test:ci --workspace=@qwen-code/qwen-code --workspace=@qwen-code/serve --workspace=@qwen-code/qwen-code-core -- --retry=2 heap=--max-old-space-size=${heap} ${ehpaDisable} workers=4/6`;
        const sideWorkspaces = `npm run test:ci --workspace=@qwen-code/acp-bridge --workspace=@qwen-code/web-shell --workspace=@qwen-code/sdk -- --retry=2 heap=--max-old-space-size=${heap} ${ehpaDisable} workers=2/3`;
        const standalone = `npm run test:standalone:runtimes:ci heap=${ehpaDisable} workers=4/6`;
        const scriptsUnit = `npm run test:scripts:unit -- --retry=2 heap=${ehpaDisable} workers=2/3`;

        // The two lanes run at once, so only the side lane's order is fixed.
        const passing = run('passing');
        expect(passing.rc).toBe('0');
        expect([...passing.calls].sort()).toEqual(
          [mainSuites, sideWorkspaces, standalone, scriptsUnit].sort(),
        );
        const hostile = withLaneEnvPollution(hostileLaneEnvPatch(), () =>
          run('hostile-ambient'),
        );
        expect(hostile.rc).toBe('0');
        expect([...hostile.calls].sort()).toEqual([...passing.calls].sort());
        const order = (calls, line) => calls.indexOf(line);
        expect(order(passing.calls, sideWorkspaces)).toBeLessThan(
          order(passing.calls, standalone),
        );

        // Every shard but one leaves the standalone regression out.
        const otherShard = run('other-shard', { skipStandalone: '1' });
        expect(otherShard.rc).toBe('0');
        expect([...otherShard.calls].sort()).toEqual(
          [mainSuites, sideWorkspaces, scriptsUnit].sort(),
        );
        expect(order(passing.calls, standalone)).toBeLessThan(
          order(passing.calls, scriptsUnit),
        );
        const replay = passing.stdout.indexOf('Side lane output');
        const mainOutput = passing.stdout.indexOf(
          'output of npm run test:ci --workspace=@qwen-code/qwen-code ',
        );
        expect(mainOutput).toBeGreaterThanOrEqual(0);
        expect(mainOutput).toBeLessThan(replay);
        for (const side of [
          'output of npm run test:ci --workspace=@qwen-code/acp-bridge',
          'output of npm run test:standalone:runtimes:ci',
          'output of npm run test:scripts:unit',
        ]) {
          expect(replay).toBeLessThan(passing.stdout.indexOf(side));
        }

        // Each Vitest run applies the worker cap on its own, so the side
        // lane's runs take half of it, at least 1, beside the main lane's
        // full cap. With no cap set, as on the hosted runners, they take 2
        // rather than Vitest's default of all CPUs but one.
        for (const [cap, side] of [
          ['', '2'],
          ['1', '1'],
        ]) {
          const capped = run(`cap-${cap || 'unset'}`, {
            forks: cap,
            threads: cap,
          });
          expect(capped.rc).toBe('0');
          expect([...capped.calls].sort()).toEqual(
            [
              mainSuites.replace('workers=4/6', `workers=${cap}/${cap}`),
              sideWorkspaces.replace('workers=2/3', `workers=${side}/${side}`),
              standalone.replace('workers=4/6', `workers=${cap}/${cap}`),
              scriptsUnit.replace('workers=2/3', `workers=${side}/${side}`),
            ].sort(),
          );
        }

        // Against npm's real listing, the two lanes split every workspace the
        // release pins select (scripts/workspaces.js) between them, each one
        // in one lane.
        const real = run('real-listing', { realListing: true });
        expect(real.rc, real.stdout).toBe('0');
        const names = (call) =>
          call
            .split(' ')
            .filter((arg) => arg.startsWith('--workspace='))
            .map((arg) => arg.slice('--workspace='.length));
        const realWorkspaces = real.calls.filter((call) =>
          call.startsWith('npm run test:ci --workspace='),
        );
        expect(realWorkspaces).toContain(mainSuites);
        expect(realWorkspaces).toHaveLength(2);
        expect(realWorkspaces.flatMap(names).sort()).toEqual(
          getTestCiWorkspacePackageJsonPaths(root)
            .map(
              (packageJsonPath) =>
                JSON.parse(
                  readFileSync(path.join(root, packageJsonPath), 'utf8'),
                ).name,
            )
            .sort(),
        );

        // A failure in one side-lane suite still lets the others run, and a
        // main-lane failure still waits for the side lane and prints it.
        for (const [failing, fail] of [
          ['side-workspace', '--workspace=@qwen-code/web-shell'],
          ['standalone', 'test:standalone'],
          ['scripts', 'test:scripts:unit'],
          ['main', '--workspace=@qwen-code/qwen-code-core'],
        ]) {
          const failed = run(`${failing}-fails`, { fail });
          expect(failed.rc, failing).toBe('7');
          expect([...failed.calls].sort(), failing).toEqual(
            [...passing.calls].sort(),
          );
          expect(failed.stdout, failing).toContain('Side lane exited with');
          expect(failed.stdout, failing).toContain(
            'output of npm run test:scripts:unit',
          );
        }

        // With nothing left beside the CLI, serve, and core suites, the step fails
        // rather than fall back to the root's test:ci, which reruns every
        // suite.
        const nothingElse = run('nothing-else', {
          workspaces: {
            '@qwen-code/qwen-code': 'vitest run',
            '@qwen-code/serve': 'vitest run',
            '@qwen-code/qwen-code-core': 'vitest run',
            '@qwen-code/web-templates': {},
          },
        });
        expect(nothingElse.rc).toBe('1');
        expect(nothingElse.stdout).toContain(
          '::error::Found no workspaces to test beside the CLI, serve, and core suites.',
        );
        expect(nothingElse.calls).toEqual([]);

        // A failed listing says so instead of claiming there is nothing to
        // test, and runs no suites. A failing `npm pkg get --json` prints an
        // error object, which parses as a listing with no workspaces in it.
        const unlisted =
          '::error::Could not list the workspaces that define test:ci; the error is above.';
        for (const [name, options] of [
          [
            'pkg-get-fails',
            {
              pkgGet: JSON.stringify({ error: { code: 'EJSONPARSE' } }),
              pkgGetRc: 1,
            },
          ],
          ['pkg-get-garbled', { pkgGet: 'not json' }],
        ]) {
          const listingFails = run(name, options);
          expect(listingFails.rc).toBe('1');
          expect(listingFails.stdout).toContain(unlisted);
          expect(listingFails.stdout).not.toContain('Found no workspaces');
          expect(listingFails.calls).toEqual([]);
        }

        // The side lane's arguments are read one per line, so a workspace
        // name with a line break in it would split into other arguments,
        // flags among them.
        const splitName = run('name-with-newline', {
          workspaces: {
            ...allWorkspaces,
            '@qwen-code/evil\n--workspaces': 'vitest run',
          },
        });
        expect(splitName.rc).toBe('1');
        expect(splitName.stdout).toContain(unlisted);
        expect(splitName.stderr).toContain(
          'A workspace name holds whitespace: "@qwen-code/evil\\n--workspaces"',
        );
        expect(splitName.calls).toEqual([]);

        // A log the caller names is removed once replayed, like a temp one.
        const namedLog = path.join(dir, 'named.log');
        const named = run('named-log', { sideLog: namedLog });
        expect(named.rc).toBe('0');
        expect([...named.calls].sort()).toEqual([...passing.calls].sort());
        expect(named.stdout).toContain(
          'output of npm run test:scripts:unit -- --retry=2',
        );
        expect(existsSync(namedLog)).toBe(false);

        // scripts/tests runs `npm run test:scripts:unit`, which runs this
        // script again. A nested run must not inherit the caller's log: it
        // would truncate the outer side lane's log, replay it and remove it,
        // leaving the outer replay nothing to print.
        const nestedLog = path.join(dir, 'nested.log');
        const nested = run('nested-log', { sideLog: nestedLog, nested: true });
        expect(nested.rc).toBe('0');
        expect(
          nested.calls.filter((call) =>
            call.startsWith('npm run test:scripts:unit'),
          ),
        ).toHaveLength(2);
        // The nested run does not see the caller's log, so it cannot truncate,
        // replay or remove it.
        expect(
          readFileSync(path.join(dir, 'nested-log.nested-saw'), 'utf8'),
        ).toBe('<unset>');
        // The outer side lane's own lines still reached its replay. The
        // nested run's carry `--nested`, so its identical-looking output
        // cannot satisfy these.
        const nestedReplay = nested.stdout.indexOf('Side lane output');
        expect(nestedReplay).toBeGreaterThanOrEqual(0);
        for (const side of [
          'output of npm run test:ci --workspace=@qwen-code/acp-bridge --workspace=@qwen-code/web-shell --workspace=@qwen-code/sdk -- --retry=2',
          'output of npm run test:scripts:unit -- --retry=2',
        ]) {
          expect(nestedReplay).toBeLessThan(nested.stdout.indexOf(side));
        }
        expect(existsSync(nestedLog)).toBe(false);

        // A step killed before the replay leaves the named log behind with
        // everything the side lane ran, for ci.yml's next step to print.
        const killedLog = path.join(dir, 'killed.log');
        const killed = run('killed', { sideLog: killedLog, killed: true });
        expect(killed.stdout).not.toContain('Side lane output');
        expect(killed.calls).toContain(mainSuites);
        const leftover = readFileSync(killedLog, 'utf8');
        for (const side of [
          'output of npm run test:ci --workspace=@qwen-code/acp-bridge',
          'output of npm run test:standalone:runtimes:ci',
          'output of npm run test:scripts:unit',
        ]) {
          expect(leftover).toContain(side);
        }

        // Without a log file for the side lane, nothing runs.
        const noLog = run('named-log-missing', {
          sideLog: path.join(dir, 'missing', 'named.log'),
        });
        expect(noLog.rc).toBe('1');
        expect(noLog.stdout).toContain(
          `::error::Could not create the side lane's log file ${path.join(dir, 'missing', 'named.log')}; running no suites.`,
        );
        expect(noLog.calls).toEqual([]);
        const noTmp = run('no-tmpdir', { tmp: path.join(dir, 'missing') });
        expect(noTmp.rc).toBe('1');
        expect(noTmp.stdout).toContain(
          `::error::Could not create the side lane's log file under ${path.join(dir, 'missing')}; running no suites.`,
        );
        expect(noTmp.calls).toEqual([]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it('keeps every copy of the permission-bit probe identical', () => {
    // The probe is copied, not shared: each package that uses it keeps its
    // own copy, and serve, core and browser-use also keep its tests (wecom
    // inlines a smaller probe for its one case). A fix to one copy has to
    // reach the others, or the packages measure differently.
    const copies = {
      'permission-bits.ts': [
        'packages/serve/src/support/test-utils',
        'packages/core/src/test-utils',
        'packages/browser-use/src/test-utils',
        'packages/sdk-typescript/test/test-utils',
        'integrations/test-failure-explorer/src/test-utils',
      ],
      'permission-bits.test.ts': [
        'packages/serve/src/support/test-utils',
        'packages/core/src/test-utils',
        'packages/browser-use/src/test-utils',
      ],
      'permission-bits.mocked-fs.test.ts': [
        'packages/serve/src/support/test-utils',
        'packages/core/src/test-utils',
        'packages/browser-use/src/test-utils',
      ],
      'permission-bits.mocked-path.test.ts': [
        'packages/serve/src/support/test-utils',
        'packages/core/src/test-utils',
        'packages/browser-use/src/test-utils',
      ],
    };
    for (const [file, dirs] of Object.entries(copies)) {
      const [reference, ...others] = dirs.map((dir) =>
        readFileSync(path.join(root, dir, file), 'utf8'),
      );
      others.forEach((text, i) => {
        expect(text, `${file}: ${dirs[i + 1]} vs ${dirs[0]}`).toBe(reference);
      });
    }
  });
  // A lane harness for the retry-evidence cases: one stub npm, one lane run per
  // call, in its own temp tree. These cases used to share one giant test, so a
  // single contention stall could push that test toward the worker's 60 s RPC
  // budget. Each `it` below owns its own harness and stays in single digits of
  // lane spawns.
  function laneRetryHarness() {
    const dir = mkdtempSync(path.join(tmpdir(), 'ci-side-lane-retry-'));
    const bin = path.join(dir, 'bin');
    mkdirSync(bin);
    const lanes = path.join(root, '.github/scripts/ci/run-unit-test-lanes.sh');
    const allWorkspaces = {
      '@qwen-code/acp-bridge': 'vitest run',
      '@qwen-code/qwen-code': 'vitest run',
      '@qwen-code/serve': 'vitest run',
      '@qwen-code/qwen-code-core': 'vitest run',
      '@qwen-code/web-shell': 'vitest run --config vitest.config.ts',
      '@qwen-code/web-templates': {},
      '@qwen-code/sdk': 'vitest run',
    };
    writeFileSync(
      path.join(bin, 'npm'),
      [
        '#!/bin/sh',
        'if [ "$1 $2" = "pkg get" ]; then',
        '  printf "%s" "$STUB_WORKSPACES"; exit 0',
        'fi',
        'echo "npm $* heap=$NODE_OPTIONS workers=$VITEST_MAX_FORKS/$VITEST_MAX_THREADS" >> "$STUB_CALLS"',
        'echo "output of npm $*"',
        'if [ -n "$STUB_REPORT" ] && echo "$*" | grep -qF -- "$STUB_REPORT_MATCH"; then',
        '  if [ -z "$STUB_REPORT_ONCE" ] || ! grep -qxF -- "$STUB_REPORT_MATCH" "$STUB_REPORT_SAW" 2>/dev/null; then',
        '    echo "$STUB_REPORT_MATCH" >> "$STUB_REPORT_SAW"',
        '    printf "%s\\n" "$STUB_REPORT"',
        '    exit "${STUB_REPORT_RC:-1}"',
        '  fi',
        'fi',
        'if [ -n "$STUB_FAIL" ] && echo "$*" | grep -qF -- "$STUB_FAIL"; then exit 7; fi',
        '',
      ].join('\n'),
    );
    chmodSync(path.join(bin, 'npm'), 0o755);
    const heap = heapCap(readPackageJson().scripts['test:ci:workspaces']);
    const sideWorkspaces = `npm run test:ci --workspace=@qwen-code/acp-bridge --workspace=@qwen-code/web-shell --workspace=@qwen-code/sdk -- --retry=2 heap=--max-old-space-size=${heap} --disable-warning=UNDICI-EHPA workers=2/3`;
    const rpcReport = (workspace, version = '0.27.2') =>
      [
        `> ${workspace}@${version} test:ci`,
        '> vitest run --shard=2/2 --passWithNoTests --retry=2',
        '',
        '⎯⎯⎯⎯⎯⎯ Unhandled Errors ⎯⎯⎯⎯⎯⎯',
        'Vitest caught 1 unhandled error during the test run.',
        '⎯⎯⎯⎯⎯⎯ Unhandled Error ⎯⎯⎯⎯⎯⎯⎯',
        'Error: [vitest-worker]: Timeout calling "onTaskUpdate"',
        ' ❯ Object.onTimeoutError ../../../node_modules/vitest/dist/chunks/rpc.js:53:10',
        '',
        ' Test Files  2 passed (2)',
        '      Tests  902 passed (902)',
        '     Errors  1 error',
        '',
        'npm error Lifecycle script `test:ci` failed with error:',
        'npm error code 1',
        `npm error workspace ${workspace}@${version}`,
        'npm error command sh -c vitest run --shard=2/2',
      ].join('\n');
    const run = (
      name,
      {
        report = '',
        reportMatch = '--workspace=@qwen-code/web-shell',
        reportRc = '1',
        reportOnce = true,
        rpcRetry = '',
        fail = '',
        extraEnv = {},
      } = {},
    ) => {
      const calls = path.join(dir, `${name}.calls`);
      const result = spawnSync('bash', [lanes, '--retry=2'], {
        cwd: root,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          TMPDIR: dir,
          NODE_OPTIONS: '',
          VITEST_MAX_FORKS: '4',
          VITEST_MAX_THREADS: '6',
          SIDE_LANE_LOG: '',
          GITHUB_STEP_SUMMARY: '',
          QWEN_CI_SKIP_STANDALONE_RUNTIMES: '',
          ...ciSelectionEnv,
          STUB_CALLS: calls,
          STUB_WORKSPACES: JSON.stringify(allWorkspaces),
          STUB_FAIL: fail,
          STUB_REPORT: report,
          STUB_REPORT_MATCH: reportMatch,
          STUB_REPORT_RC: reportRc,
          STUB_REPORT_ONCE: reportOnce ? '1' : '',
          STUB_REPORT_SAW: path.join(dir, `${name}.report-saw`),
          QWEN_CI_RPC_RETRY: rpcRetry,
          ...extraEnv,
        },
      });
      return {
        stdout: result.stdout,
        stderr: result.stderr,
        rc: String(result.status),
        calls: existsSync(calls)
          ? readFileSync(calls, 'utf8').trim().split('\n')
          : [],
      };
    };
    const passing = run('passing');
    return {
      run,
      rpcReport,
      passing,
      sideWorkspaces,
      dispose: () => rmSync(dir, { recursive: true, force: true }),
    };
  }

  it.runIf(process.platform === 'linux')(
    'summarizes workspace durations without changing a failed batch result',
    () => {
      const harness = laneRetryHarness();
      const dir = mkdtempSync(path.join(tmpdir(), 'unit-times-'));
      try {
        const summary = path.join(dir, 'summary.md');
        const result = harness.run('timings', {
          report: [
            '> @qwen-code/acp-bridge@0.29.10 test:ci',
            '   Duration  12.34s (transform 1s, tests 45s)',
            '> @qwen-code/web-shell@0.29.10 test:ci',
            '   Duration  915ms (tests 400ms)',
          ].join('\n'),
          reportRc: '7',
          extraEnv: { GITHUB_STEP_SUMMARY: summary },
        });
        expect(result.rc).toBe('7');
        const table = readFileSync(summary, 'utf8');
        expect(table).toContain('| `@qwen-code/acp-bridge` | 12.34s |');
        expect(table).toContain('| `@qwen-code/web-shell` | 915ms |');
      } finally {
        harness.dispose();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.runIf(process.platform === 'linux')(
    'retries a workspace whose only failure is the RPC timeout',
    () => {
      const harness = laneRetryHarness();
      try {
        const { run, rpcReport, passing, sideWorkspaces } = harness;
        const hostile = withLaneEnvPollution(hostileLaneEnvPatch(), () =>
          run('hostile-ambient'),
        );
        expect(hostile.rc).toBe(passing.rc);
        expect([...hostile.calls].sort()).toEqual([...passing.calls].sort());
        // A suite whose every test passed can still exit non-zero because
        // Vitest's worker->main RPC budget expired on a contended host: main
        // runs 43018456551 and 43016357976 went red with 902 of 902 tests
        // passing in packages/channels/github. The lane re-runs that one
        // workspace, and the report shapes below are copied from run
        // 43016357976's log. The release lane already grants this same pass on
        // its own shards, so the evidence rules here are the ones
        // scripts/tests/release-workflow.test.js pins there: a count of
        // Vitest's own unhandled errors, never a reading of the crash header.

        const retried = run('rpc-retry', {
          report: rpcReport('@qwen-code/web-shell'),
        });
        expect(retried.rc, retried.stdout).toBe('0');
        expect(retried.stdout).toContain(
          'Every test passed but Vitest reported the worker RPC timeout',
        );
        // The first attempt keeps npm's own batching; only the affected
        // workspace is re-run, alone.
        expect(retried.calls.filter((call) => call === sideWorkspaces)).toEqual(
          [sideWorkspaces],
        );
        expect(
          retried.calls.filter(
            (call) =>
              call.startsWith(
                'npm run test:ci --workspace=@qwen-code/web-shell ',
              ) && !call.includes('--workspace=@qwen-code/sdk'),
          ),
        ).toHaveLength(1);
        expect([...retried.calls].sort()).toEqual(
          [
            ...passing.calls,
            sideWorkspaces
              .replace(
                '--workspace=@qwen-code/acp-bridge --workspace=@qwen-code/web-shell --workspace=@qwen-code/sdk',
                '--workspace=@qwen-code/web-shell',
              )
              .replace('workers=2/3', 'workers=1/1'),
          ].sort(),
        );

        // The same shape in the main lane, whose suites are the long ones.
        const mainRetried = run('rpc-retry-main', {
          report: rpcReport('@qwen-code/qwen-code-core'),
          reportMatch: '--workspace=@qwen-code/qwen-code-core',
        });
        expect(mainRetried.rc, mainRetried.stdout).toBe('0');
        expect(mainRetried.stdout).toContain(
          'Every test passed but Vitest reported the worker RPC timeout',
        );

        expect(
          mainRetried.calls.find((call) =>
            call.startsWith(
              'npm run test:ci --workspace=@qwen-code/qwen-code-core ',
            ),
          ),
        ).toContain('workers=2/3');

        // An operator can make the first failure stand without a PR.
        const retryOff = run('rpc-retry-off', {
          report: rpcReport('@qwen-code/web-shell'),
          rpcRetry: '0',
        });
        expect(retryOff.rc).toBe('1');
        expect(retryOff.stdout).not.toContain('Every test passed');
        expect([...retryOff.calls].sort()).toEqual([...passing.calls].sort());

        // `off` is the token the sibling lever in this step uses
        // (VITEST_RETRY); it must disable exactly like `0`, not fall through
        // to "enabled" without a word.
        const retryOffToken = run('rpc-retry-off-token', {
          report: rpcReport('@qwen-code/web-shell'),
          rpcRetry: 'off',
        });
        expect(retryOffToken.rc).toBe('1');
        expect(retryOffToken.stdout).not.toContain('Every test passed');
        expect([...retryOffToken.calls].sort()).toEqual(
          [...passing.calls].sort(),
        );

        // A workspace killed by a signal must not be retried on the strength
        // of a later workspace's status: npm exits with the LAST failing
        // workspace, so the batch status attributes the kill to the wrong
        // one. Only the RPC-only workspace is re-run here.
        const twoBlocks =
          rpcReport('@qwen-code/web-shell').replace(
            'npm error code 1',
            'npm error code 137',
          ) +
          '\n' +
          rpcReport('@qwen-code/sdk');
        const perWorkspace = run('rpc-retry-per-workspace', {
          report: twoBlocks,
        });
        expect(perWorkspace.rc, perWorkspace.stdout).toBe('1');
        expect(perWorkspace.stdout).toContain('Every test passed');
        expect(
          perWorkspace.calls.filter((call) =>
            call.includes('--workspace=@qwen-code/web-shell'),
          ).length,
        ).toBe(1);
        expect(
          perWorkspace.calls.filter((call) =>
            call.includes('--workspace=@qwen-code/sdk'),
          ).length,
        ).toBe(2);

        // npm prints one error stanza per failed script, so a workspace whose
        // test:ci chains another npm script (integrations/* run
        // `npm run build && vitest run`) can carry the inner build's stanza
        // before its own. The workspace's code is the one attached to its
        // LAST `npm error workspace <name>` line: taking the block's first
        // code would read 1 here and retry a run that was killed (137).
        const nestedStanza = [
          '> @qwen-code/web-shell@0.27.2 test:ci',
          '> npm run build && vitest run',
          '',
          '> @qwen-code/web-shell@0.27.2 build',
          '',
          'npm error Lifecycle script `build` failed with error:',
          'npm error code 1',
          'npm error workspace @qwen-code/web-shell@0.27.2',
          '',
          '⎯⎯⎯⎯⎯⎯ Unhandled Errors ⎯⎯⎯⎯⎯⎯',
          'Vitest caught 1 unhandled error during the test run.',
          'Error: [vitest-worker]: Timeout calling "onTaskUpdate"',
          '',
          ' Test Files  2 passed (2)',
          '      Tests  902 passed (902)',
          '     Errors  1 error',
          '',
          'npm error Lifecycle script `test:ci` failed with error:',
          'npm error code 137',
          'npm error workspace @qwen-code/web-shell@0.27.2',
          'npm error command sh -c npm run build && vitest run',
        ].join('\n');
        const nestedStanzaRun = run('rpc-retry-nested-stanza', {
          report: nestedStanza,
          reportRc: '137',
        });
        expect(nestedStanzaRun.rc, nestedStanzaRun.stdout).toBe('137');
        expect(nestedStanzaRun.stdout).not.toContain('Every test passed');
        expect([...nestedStanzaRun.calls].sort()).toEqual(
          [...passing.calls].sort(),
        );

        // Only Vitest's own unhandled-error block counts. A test's console
        // output is echoed at column 0, so a whole-text grep would let a
        // printed transport line license a retry for an unrelated error.
        const printedTransport =
          rpcReport('@qwen-code/web-shell').replace(
            'Error: [vitest-worker]: Timeout calling "onTaskUpdate"',
            'Error: TypeError: boom',
          ) + '\n[vitest-worker]: Timeout calling "onTaskUpdate"';
        const notRetriedPrinted = run('rpc-retry-printed', {
          report: printedTransport,
        });
        expect(notRetriedPrinted.rc).toBe('1');
        expect(notRetriedPrinted.stdout).not.toContain('Every test passed');
      } finally {
        harness.dispose();
      }
    },
  );

  // The two levers this suite owns — how many times the scripts lane re-runs,
  // and whether that count is validated — are separate cases. They shared one
  // body while the review measured the whole file at 44 s per worker on the
  // shared pool; each case here stays in the low single digits of lane spawns,
  // so a 5x slower host cannot push one past the worker's 60 s RPC budget.
  //
  // There is no time condition on a re-run: the guard that skipped one on a
  // spent step budget was removed (see the script's header).
  it.runIf(process.platform === 'linux')(
    'retries the scripts suite the configured number of times',
    () => {
      const harness = laneRetryHarness();
      try {
        const { run, rpcReport } = harness;
        // The scripts lane (`run_suite`) gets the same retry and needs its own
        // evidence: the workspace cases cannot reach it.
        const scriptsRetried = run('rpc-retry-scripts', {
          report: rpcReport('@qwen-code/qwen-code-scripts'),
          reportMatch: 'test:scripts:unit',
        });
        expect(scriptsRetried.rc, scriptsRetried.stdout).toBe('0');
        expect(scriptsRetried.stdout).toContain('Every test passed');
        expect(
          scriptsRetried.calls.filter((call) =>
            call.includes('test:scripts:unit'),
          ).length,
        ).toBe(2);
        const scriptsStuck = run('rpc-retry-scripts-stuck', {
          report: rpcReport('@qwen-code/qwen-code-scripts'),
          reportMatch: 'test:scripts:unit',
          reportOnce: false,
        });
        expect(scriptsStuck.rc).toBe('1');
        expect(scriptsStuck.stdout).toContain('Every test passed');
        // The lever is a count, like VITEST_RETRY next to it: two re-runs when
        // set to 2.
        const scriptsTwo = run('rpc-retry-scripts-two', {
          report: rpcReport('@qwen-code/qwen-code-scripts'),
          reportMatch: 'test:scripts:unit',
          reportOnce: false,
          rpcRetry: '2',
        });
        expect(
          scriptsTwo.calls.filter((call) => call.includes('test:scripts:unit'))
            .length,
        ).toBe(3);
        const scriptsOff = run('rpc-retry-scripts-off', {
          report: rpcReport('@qwen-code/qwen-code-scripts'),
          reportMatch: 'test:scripts:unit',
          rpcRetry: '0',
        });
        expect(scriptsOff.rc).toBe('1');
        expect(
          scriptsOff.calls.filter((call) => call.includes('test:scripts:unit'))
            .length,
        ).toBe(1);
      } finally {
        harness.dispose();
      }
    },
  );

  it.runIf(process.platform === 'linux')(
    'fails when a stall outlives every configured attempt',
    () => {
      const harness = laneRetryHarness();
      try {
        const { run, rpcReport } = harness;
        // The retry is a bounded count, not a loop that launders a permanent
        // break into green: a stall that outlives every attempt still fails.
        const retryStuck = run('rpc-retry-stuck', {
          report: rpcReport('@qwen-code/web-shell'),
          reportOnce: false,
        });
        expect(retryStuck.rc).toBe('1');
        expect(retryStuck.stdout).toContain('Every test passed');
      } finally {
        harness.dispose();
      }
    },
  );

  it.runIf(process.platform === 'linux')(
    'rejects an RPC retry count that is neither a count nor off',
    () => {
      const harness = laneRetryHarness();
      try {
        const { run, rpcReport } = harness;
        // A configuration error, not a silent fall-through to the default.
        const retryInvalid = run('rpc-retry-invalid', {
          report: rpcReport('@qwen-code/web-shell'),
          rpcRetry: 'false',
        });
        expect(retryInvalid.rc).not.toBe('0');
        expect(retryInvalid.stdout).toContain(
          'QWEN_CI_RPC_RETRY must be a non-negative integer',
        );
      } finally {
        harness.dispose();
      }
    },
  );

  it.runIf(process.platform === 'linux')(
    'ignores a printed near-miss of the unhandled-error header',
    () => {
      const harness = laneRetryHarness();
      try {
        const { run, rpcReport } = harness;
        // A printed near-miss of the section header must not open a
        // pseudo-section: the opener matches Vitest's ruler-shaped line, not
        // any line containing the words.
        const printedHeader = run('rpc-retry-printed-header', {
          report:
            rpcReport('@qwen-code/web-shell') +
            '\nUnhandled Errors: a test printed this\nError: [vitest-worker]: Timeout calling "printed"',
        });
        expect(printedHeader.rc, printedHeader.stdout).toBe('0');
        expect(printedHeader.stdout).toContain('Every test passed');
      } finally {
        harness.dispose();
      }
    },
  );

  it.runIf(process.platform === 'linux')(
    'leaves every non-transport failure standing',
    () => {
      const harness = laneRetryHarness();
      try {
        const { run, rpcReport, passing } = harness;
        // Every shape below is a real failure that must NOT be retried. The
        // Linux lanes keep unhandled errors fatal on purpose (#10438), so the
        // bar is a positive match on an all-green report, not the absence of
        // a familiar failure.
        const notRetried = [
          [
            'a failed test beside the RPC error',
            rpcReport('@qwen-code/web-shell').replace(
              '      Tests  902 passed (902)',
              '      Tests  1 failed | 901 passed (902)',
            ),
          ],
          [
            'a failed test file beside the RPC error',
            rpcReport('@qwen-code/web-shell').replace(
              ' Test Files  2 passed (2)',
              ' Test Files  1 failed | 1 passed (2)',
            ),
          ],
          // A truncated or interleaved block can keep Vitest's own `FAIL ` row
          // while dropping the `Tests N failed` / `Test Files N failed` line
          // the other checks read. That leaves the FAIL guard as the only
          // thing between this shape and a retry.
          [
            'a FAIL line without a failed count beside an all-green summary',
            rpcReport('@qwen-code/web-shell').replace(
              ' Test Files  2 passed (2)',
              ' FAIL  src/example.test.ts > fails for real\n Test Files  2 passed (2)',
            ),
          ],
          [
            'a second unhandled error the RPC timeout cannot account for',
            rpcReport('@qwen-code/web-shell').replace(
              '     Errors  1 error',
              '     Errors  2 errors',
            ),
          ],
          [
            'a different unhandled error',
            rpcReport('@qwen-code/web-shell').replace(
              'Error: [vitest-worker]: Timeout calling "onTaskUpdate"',
              'TypeError: cannot read properties of undefined',
            ),
          ],
          // The section's message, stack and code frames are producer-controlled.
          // A frame that merely quotes the transport prefix used to count as a
          // timeout, so one real error plus one quoting frame made the two
          // figures agree and bought a retry. Only the error's own header line
          // counts now.
          [
            'a code frame that quotes the transport prefix',
            rpcReport('@qwen-code/web-shell')
              .replace(
                'Error: [vitest-worker]: Timeout calling "onTaskUpdate"',
                'Error: boom',
              )
              .replace(
                // the stack line under the header, i.e. a frame, not a header
                ' ❯ Object.onTimeoutError ../../../node_modules/vitest/dist/chunks/rpc.js:53:10',
                ' ❯ Object.onTimeoutError ../../../node_modules/vitest/dist/chunks/rpc.js:53:10\n   [vitest-worker]: Timeout calling "onTaskUpdate"',
              ),
          ],
          [
            'a process that died before reporting anything',
            [
              '> @qwen-code/web-shell@0.27.2 test:ci',
              'FATAL ERROR: Ineffective mark-compacts near heap limit',
              'npm error workspace @qwen-code/web-shell@0.27.2',
            ].join('\n'),
          ],
          [
            "npm's own failure, with no workspace report at all",
            'npm error Missing script: "test:ci"',
          ],
          // The counts have to agree exactly, not merely be covered: the same
          // message on two lines against one counted error is an unexplained
          // failure, whatever the log looks like.
          [
            'the transport counted twice against one unhandled error',
            rpcReport('@qwen-code/web-shell').replace(
              'Error: [vitest-worker]: Timeout calling "onTaskUpdate"',
              'Error: [vitest-worker]: Timeout calling "onTaskUpdate"\nError: [vitest-worker]: Timeout calling "onTaskUpdate"',
            ),
          ],
          // A signal death is not the transport giving up, however green the
          // report printed before it. The stanza's code has to agree with the
          // stub's own 137 (below): the per-workspace extraction reads the
          // workspace's own code, not the batch status, so a stanza still
          // saying 1 would make this fixture model a different failure.
          [
            'a signal death after an all-green report',
            rpcReport('@qwen-code/web-shell').replace(
              'npm error code 1',
              'npm error code 137',
            ),
            '137',
          ],
          // Vitest echoes a test's console output at column 0, so a workspace
          // printing summary-shaped fixture data must not inflate the sum and
          // refuse a retry the run earned. Anchored on the section-line shape,
          // this shape still retries.
          [
            'the transport beside a summary-shaped line a test printed',
            rpcReport('@qwen-code/web-shell').replace(
              ' Test Files  2 passed (2)',
              'Errors 2 errors occurred in fixture data\n Test Files  2 passed (2)',
            ),
            '1',
            true,
          ],
        ];
        for (const [
          shape,
          report,
          code = '1',
          expectRetry = false,
        ] of notRetried) {
          const failed = run(`no-retry-${shape.replace(/[^a-z]+/g, '-')}`, {
            report,
            reportRc: code,
          });
          if (expectRetry) {
            expect(failed.rc, shape).toBe('0');
            expect(failed.stdout, shape).toContain('Every test passed');
          } else {
            expect(failed.rc, shape).toBe(code);
            expect(failed.stdout, shape).not.toContain('Every test passed');
            expect([...failed.calls].sort(), shape).toEqual(
              [...passing.calls].sort(),
            );
          }
        }
      } finally {
        harness.dispose();
      }
    },
  );

  it.runIf(process.platform === 'linux')(
    'attributes each workspace its own status and its own report',
    () => {
      const harness = laneRetryHarness();
      try {
        const { run, rpcReport } = harness;
        // One workspace's green report must not license another's retry: the
        // batch log holds every workspace's summary, and npm names the one
        // that actually failed. Judging per workspace still re-runs the
        // transport-only one — that retry is its own and cannot turn the lane
        // green — while the workspace with a real failed test is never re-run
        // and its failure keeps the lane red.
        const mixed = run('no-retry-mixed', {
          report: [
            rpcReport('@qwen-code/web-shell'),
            '',
            '> @qwen-code/sdk@0.27.2 test:ci',
            ' FAIL  src/index.test.ts > fails for real',
            ' Test Files  1 failed (1)',
            '      Tests  1 failed (1)',
            'npm error workspace @qwen-code/sdk@0.27.2',
          ].join('\n'),
        });
        expect(mixed.rc).toBe('1');
        expect(mixed.stdout).toContain('Every test passed');
        expect(
          mixed.calls.filter((call) =>
            call.includes('--workspace=@qwen-code/web-shell'),
          ).length,
        ).toBe(2);
        expect(
          mixed.calls.filter((call) =>
            call.includes('--workspace=@qwen-code/sdk'),
          ).length,
        ).toBe(1);

        // A workspace whose report never arrived must not borrow its
        // neighbour's: the whole batch log holds the neighbour's all-green
        // summary, and judging per workspace means the summary-less one is
        // never re-run while its transport-only neighbour may still be re-run
        // for itself. The lane stays red on the summary-less failure.
        const missingBlock = run('no-retry-missing-block', {
          report: [
            '> @qwen-code/sdk@0.27.2 test:ci',
            'FATAL ERROR: Ineffective mark-compacts near heap limit',
            'npm error workspace @qwen-code/sdk@0.27.2',
            '',
            rpcReport('@qwen-code/web-shell'),
          ].join('\n'),
        });
        expect(missingBlock.rc).toBe('1');
        expect(missingBlock.stdout).toContain('Every test passed');
        expect(
          missingBlock.calls.filter((call) =>
            call.includes('--workspace=@qwen-code/sdk'),
          ).length,
        ).toBe(1);
        expect(
          missingBlock.calls.filter((call) =>
            call.includes('--workspace=@qwen-code/web-shell'),
          ).length,
        ).toBe(2);
      } finally {
        harness.dispose();
      }
    },
  );

  it.runIf(process.platform === 'linux')(
    'retries only while the latest suite report proves an RPC timeout',
    () => {
      const harness = laneRetryHarness();
      try {
        const { run, rpcReport } = harness;
        // RPC_RETRY is a count: with 2, the affected workspace is attempted
        // three times (the batch plus two re-runs) and a stall that outlives
        // them still fails.
        const twoRounds = run('workspace-two-rounds', {
          report: rpcReport('@qwen-code/web-shell'),
          reportOnce: false,
          rpcRetry: '2',
        });
        expect(twoRounds.rc, twoRounds.stdout).toBe('1');
        expect(
          twoRounds.calls.filter((call) =>
            call.includes('--workspace=@qwen-code/web-shell'),
          ).length,
        ).toBe(3);

        for (const [name, match] of [
          ['workspace-error', '--workspace=@qwen-code/web-shell'],
          ['scripts-error', 'test:scripts:unit'],
        ]) {
          const failure = run(name, {
            report: rpcReport('@qwen-code/web-shell'),
            reportMatch: match,
            fail: match,
            rpcRetry: '2',
          });
          expect(failure.rc, failure.stdout).toBe('7');
          expect(
            failure.calls.filter((call) => call.includes(match)),
          ).toHaveLength(2);
        }
      } finally {
        harness.dispose();
      }
    },
  );

  it('keeps both copies of the slow-test-host predicate identical', () => {
    // The predicate is copied, not shared, and each copy's header says to keep
    // them in sync. The files are not byte-identical (only the serve copy also
    // exports slowHostBudgetMs), so compare the shared function itself. A
    // threshold tweak that reaches one copy and not the other silently splits
    // the suites the two packages put on the raised budgets.
    const copies = [
      'packages/serve/src/support/test-utils/slow-test-host.ts',
      'packages/core/src/test-utils/slow-test-host.ts',
    ];
    const bodies = copies.map((file) => {
      const text = readFileSync(path.join(root, file), 'utf8');
      const body = text.match(
        /export function isSlowTestHost\(\): boolean \{[\s\S]*?\n\}\n/,
      );
      expect(body, `${file}: isSlowTestHost not found`).not.toBeNull();
      return body[0];
    });
    const [reference, ...others] = bodies;
    others.forEach((body, i) => {
      expect(body, `${copies[i + 1]} vs ${copies[0]}`).toBe(reference);
    });
  });

  it('keeps both copies of latency-budget identical', () => {
    for (const [serveRel, coreRel] of [
      [
        'packages/serve/src/support/test-utils/latency-budget.ts',
        'packages/core/src/test-utils/latency-budget.ts',
      ],
      [
        'packages/serve/src/support/test-utils/latency-budget.test.ts',
        'packages/core/src/test-utils/latency-budget.test.ts',
      ],
    ]) {
      expect(readFileSync(path.join(root, coreRel), 'utf8')).toBe(
        readFileSync(path.join(root, serveRel), 'utf8'),
      );
    }
  });

  it('bounds the CI unit step so a hang fails instead of stalling', () => {
    // #10490's run 3 was cancelled at ~60 minutes, leaving behind
    // orphaned test processes; a stall reads as a timeout, not a failure.
    // A recent main shard finished in 54m58s. The 60-minute step cap leaves
    // five more minutes for loaded hosts, while the 75-minute job cap reserves
    // time for setup and diagnostics. See docs/developers/development/ci-variables.md.
    const job = getWorkflowJob(
      readWorkflow('.github/workflows/ci.yml'),
      'test',
    );
    const step = getWorkflowStep(job, 'Run tests and generate reports');
    expect(step).toContain('timeout-minutes: 60');
    // The step cap is the one that must fire: it fails the step and leaves
    // the job alive for the diagnostic steps below it, while a job timeout
    // cancels the job and skips them.
    const stepCap = Number(step.match(/timeout-minutes: (\d+)/)?.[1]);
    const jobCap = Number(job.match(/\n {4}timeout-minutes: (\d+)/)?.[1]);
    expect(stepCap).toBeLessThan(jobCap);
  });

  it('keeps the serve fast-path bundle check outside unit test scripts', () => {
    const packageJson = readPackageJson();

    expect(packageJson.scripts['test:ci']).not.toContain(
      'npm run check:serve-fast-path-bundle',
    );
    expect(packageJson.scripts.preflight).toContain(
      'npm run check:serve-fast-path-bundle',
    );
  });

  it('limits SDK integration tests through the forks pool', () => {
    const packageJson = readPackageJson();

    for (const script of [
      'test:integration:sdk:sandbox:none',
      'test:integration:sdk:sandbox:docker',
      'test:integration:sdk:release',
    ]) {
      expect(packageJson.scripts[script]).toContain(
        '--poolOptions.forks.maxForks 2',
      );
    }
  });

  it('selects exactly the named test file for each SDK release filter', async () => {
    const { scripts } = readPackageJson();
    const { filter, options } = parseCLI(
      scripts['test:integration:sdk:release'],
    );
    expect(filter.length).toBeGreaterThan(0);

    const suite = await createVitest('test', { ...options, watch: false });
    try {
      for (const entry of filter) {
        const files = await suite.globTestSpecifications([
          path.posix.normalize(entry),
        ]);
        expect(
          files.map(({ moduleId }) => path.normalize(moduleId)),
          entry,
        ).toEqual([path.resolve(root, 'integration-tests', entry)]);
      }
    } finally {
      await suite.close();
    }
  });

  it('cleans package build artifacts before checking the serve fast path bundle', () => {
    const packageJson = readPackageJson();

    expect(packageJson.scripts['check:serve-fast-path-bundle']).toBe(
      [
        'node scripts/clean-package-build-artifacts.js',
        '&& npm run build -- --cli-only',
        '&& cross-env DEV=true npm run bundle',
        '&& node scripts/check-serve-fast-path-bundle.js',
      ].join(' '),
    );
    expect(packageJson.scripts['check:serve-fast-path-bundle']).not.toContain(
      'npm run clean',
    );
  });

  it('defines a release test script that disables workspace coverage', () => {
    const packageJson = readPackageJson();

    expect(packageJson.scripts['test:release']).toBe(
      'npm run test:release:workspaces && npm run test:scripts',
    );
    expect(packageJson.scripts['test:release:workspaces']).toBe(
      [
        'cross-env NODE_OPTIONS="--max-old-space-size=3072"',
        'npm run test:ci --workspaces --if-present -- --coverage.enabled=false',
      ].join(' '),
    );

    // No workspace forces coverage from its test:ci script any more; the
    // configs decide, and only a post-merge run flips their switch on. A
    // reintroduced `--coverage` flag would override the switch on every
    // pull-request run.
    for (const workspace of [
      'packages/vscode-ide-companion',
      'packages/web-shell',
    ]) {
      const workspacePackageJson = JSON.parse(
        readFileSync(path.join(root, workspace, 'package.json'), 'utf8'),
      );
      expect(workspacePackageJson.scripts['test:ci']).not.toContain(
        '--coverage',
      );
      const vitestConfig = readFileSync(
        path.join(root, workspace, 'vitest.config.ts'),
        'utf8',
      );
      expect(vitestConfig).toContain(
        "enabled: process.env['QWEN_CI_COVERAGE'] === '1'",
      );
    }
  });

  it('skips build/bundle/husky but still generates git-commit info when CI builds explicitly', () => {
    const packageJson = readPackageJson();

    expect(packageJson.scripts.prepare).toBe('node scripts/prepare.js');

    const binDir = mkdtempSync(path.join(tmpdir(), 'qwen-prepare-skip-'));
    const logFile = path.join(binDir, 'commands.log');
    writeFileSync(logFile, '');

    try {
      if (process.platform === 'win32') {
        writeFileSync(
          path.join(binDir, 'husky.cmd'),
          '@echo(husky>>"%PREPARE_LOG_FILE%"\r\n',
        );
        writeFileSync(
          path.join(binDir, 'npm.cmd'),
          '@echo(npm %*>>"%PREPARE_LOG_FILE%"\r\n',
        );
      } else {
        writeFileSync(
          path.join(binDir, 'husky'),
          '#!/bin/sh\necho husky >> "$PREPARE_LOG_FILE"\n',
        );
        writeFileSync(
          path.join(binDir, 'npm'),
          '#!/bin/sh\necho "npm $*" >> "$PREPARE_LOG_FILE"\n',
        );
        chmodSync(path.join(binDir, 'husky'), 0o755);
        chmodSync(path.join(binDir, 'npm'), 0o755);
      }

      const result = spawnSync(
        process.execPath,
        [path.join(root, 'scripts/prepare.js')],
        {
          cwd: root,
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
            PREPARE_LOG_FILE: logFile,
            QWEN_SKIP_PREPARE: '1',
          },
        },
      );

      expect(result.status).toBe(0);
      expect(result.stdout).toContain('Skipping prepare');
      // git-commit info is still generated so a later per-workspace build or
      // typecheck (e.g. the review tooling's) doesn't fail on the missing
      // module; the heavy build/bundle/husky are skipped.
      expect(readFileSync(logFile, 'utf8').trim().split(/\r?\n/)).toEqual([
        'npm run generate',
      ]);
    } finally {
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  it('runs prepare steps in order when CI does not skip prepare', () => {
    const binDir = mkdtempSync(path.join(tmpdir(), 'qwen-prepare-bin-'));
    const logFile = path.join(binDir, 'commands.log');

    try {
      if (process.platform === 'win32') {
        writeFileSync(
          path.join(binDir, 'husky.cmd'),
          '@echo(husky>>"%PREPARE_LOG_FILE%"\r\n',
        );
        writeFileSync(
          path.join(binDir, 'npm.cmd'),
          '@echo(npm %*>>"%PREPARE_LOG_FILE%"\r\n',
        );
      } else {
        writeFileSync(
          path.join(binDir, 'husky'),
          '#!/bin/sh\necho husky >> "$PREPARE_LOG_FILE"\n',
        );
        writeFileSync(
          path.join(binDir, 'npm'),
          '#!/bin/sh\necho "npm $*" >> "$PREPARE_LOG_FILE"\n',
        );
        chmodSync(path.join(binDir, 'husky'), 0o755);
        chmodSync(path.join(binDir, 'npm'), 0o755);
      }

      const result = spawnSync(
        process.execPath,
        [path.join(root, 'scripts/prepare.js')],
        {
          cwd: root,
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
            PREPARE_LOG_FILE: logFile,
            QWEN_SKIP_PREPARE: '',
          },
        },
      );

      expect(result.status).toBe(0);
      expect(readFileSync(logFile, 'utf8').trim().split(/\r?\n/)).toEqual([
        'husky',
        'npm run build',
        'npm run bundle',
      ]);
    } finally {
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  it('exits when a prepare step fails', () => {
    const binDir = mkdtempSync(path.join(tmpdir(), 'qwen-prepare-fail-'));
    const logFile = path.join(binDir, 'commands.log');
    writeFileSync(logFile, '');

    try {
      if (process.platform === 'win32') {
        writeFileSync(path.join(binDir, 'husky.cmd'), '@exit /b 7\r\n');
        writeFileSync(
          path.join(binDir, 'npm.cmd'),
          '@echo npm %* >> "%PREPARE_LOG_FILE%"\r\n',
        );
      } else {
        writeFileSync(path.join(binDir, 'husky'), '#!/bin/sh\nexit 7\n');
        writeFileSync(
          path.join(binDir, 'npm'),
          '#!/bin/sh\necho "npm $*" >> "$PREPARE_LOG_FILE"\n',
        );
        chmodSync(path.join(binDir, 'husky'), 0o755);
        chmodSync(path.join(binDir, 'npm'), 0o755);
      }

      const result = spawnSync(
        process.execPath,
        [path.join(root, 'scripts/prepare.js')],
        {
          cwd: root,
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
            PREPARE_LOG_FILE: logFile,
            QWEN_SKIP_PREPARE: '',
          },
        },
      );

      expect(result.status).toBe(7);
      expect(result.stderr).toContain('prepare: husky exited with status 7');
      expect(readFileSync(logFile, 'utf8')).toBe('');
    } finally {
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  it('reports the failing prepare step after earlier steps succeed', () => {
    const binDir = mkdtempSync(path.join(tmpdir(), 'qwen-prepare-late-fail-'));
    const logFile = path.join(binDir, 'commands.log');
    writeFileSync(logFile, '');

    try {
      if (process.platform === 'win32') {
        writeFileSync(
          path.join(binDir, 'husky.cmd'),
          '@echo(husky>>"%PREPARE_LOG_FILE%"\r\n',
        );
        writeFileSync(
          path.join(binDir, 'npm.cmd'),
          [
            '@echo(npm %*>>"%PREPARE_LOG_FILE%"',
            '@if "%1 %2"=="run build" exit /b 7',
            '@exit /b 0',
            '',
          ].join('\r\n'),
        );
      } else {
        writeFileSync(
          path.join(binDir, 'husky'),
          '#!/bin/sh\necho husky >> "$PREPARE_LOG_FILE"\n',
        );
        writeFileSync(
          path.join(binDir, 'npm'),
          [
            '#!/bin/sh',
            'echo "npm $*" >> "$PREPARE_LOG_FILE"',
            'if [ "$1 $2" = "run build" ]; then exit 7; fi',
            '',
          ].join('\n'),
        );
        chmodSync(path.join(binDir, 'husky'), 0o755);
        chmodSync(path.join(binDir, 'npm'), 0o755);
      }

      const result = spawnSync(
        process.execPath,
        [path.join(root, 'scripts/prepare.js')],
        {
          cwd: root,
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
            PREPARE_LOG_FILE: logFile,
            QWEN_SKIP_PREPARE: '',
          },
        },
      );

      expect(result.status).toBe(7);
      expect(result.stderr).toContain(
        'prepare: npm run build exited with status 7',
      );
      expect(readFileSync(logFile, 'utf8').trim().split(/\r?\n/)).toEqual([
        'husky',
        'npm run build',
      ]);
    } finally {
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')(
    'reports when a prepare command is killed by a signal',
    () => {
      const binDir = mkdtempSync(path.join(tmpdir(), 'qwen-prepare-signal-'));

      try {
        writeFileSync(path.join(binDir, 'husky'), '#!/bin/sh\nkill -TERM $$\n');
        writeFileSync(path.join(binDir, 'npm'), '#!/bin/sh\nexit 0\n');
        chmodSync(path.join(binDir, 'husky'), 0o755);
        chmodSync(path.join(binDir, 'npm'), 0o755);

        const result = spawnSync(
          process.execPath,
          [path.join(root, 'scripts/prepare.js')],
          {
            cwd: root,
            encoding: 'utf8',
            env: {
              ...process.env,
              PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
              QWEN_SKIP_PREPARE: '',
            },
          },
        );

        expect(result.status).toBe(1);
        expect(result.stderr).toContain(
          'prepare: husky killed by signal SIGTERM',
        );
      } finally {
        rmSync(binDir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'reports when a prepare command cannot be spawned',
    () => {
      const missingBinDir = mkdtempSync(
        path.join(tmpdir(), 'qwen-prepare-missing-bin-'),
      );

      try {
        const result = spawnSync(
          process.execPath,
          [path.join(root, 'scripts/prepare.js')],
          {
            cwd: root,
            encoding: 'utf8',
            env: {
              ...process.env,
              PATH: missingBinDir,
              QWEN_SKIP_PREPARE: '',
            },
          },
        );

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('prepare: husky failed:');
      } finally {
        rmSync(missingBinDir, { recursive: true, force: true });
      }
    },
  );

  it('wires release quality checks to fast explicit validation steps', () => {
    const workflow = readWorkflow('.github/workflows/release.yml');
    const workspaceTestScript = readWorkflow(
      '.github/scripts/run-release-workspace-tests.sh',
    );
    const buildJob = getWorkflowJob(workflow, 'quality_build');
    const workspaceTestJob = getWorkflowJob(workflow, 'workspace_tests');
    const buildStep = getWorkflowStep(buildJob, 'Build Project');
    const serveFastPathStep = getWorkflowStep(
      buildJob,
      'Check Serve Fast Path Bundle',
    );
    const packStep = getWorkflowStep(buildJob, 'Pack Build Outputs');
    const uploadStep = getWorkflowStep(buildJob, 'Upload Build Outputs');
    const verifyPackageStep = getWorkflowStep(
      buildJob,
      'Verify Prepared Package',
    );
    const workspaceTestStep = getWorkflowStep(
      workspaceTestJob,
      'Run Workspace Tests',
    );
    const scriptsTestStep = getWorkflowStep(
      getWorkflowJob(workflow, 'quality_scripts'),
      'Run Script Tests',
    );

    expect(buildJob).toContain("name: 'Check Serve Fast Path Bundle'");
    expect(buildJob).not.toContain('npm run check:serve-fast-path-bundle');
    expect(serveFastPathStep).toContain("DEV: 'true'");
    expect(serveFastPathStep).toContain('npm run bundle');
    expect(serveFastPathStep).not.toContain('npm run build');
    expect(serveFastPathStep).not.toContain('scripts/build.js');
    expect(serveFastPathStep).toContain(
      'node scripts/check-serve-fast-path-bundle.js',
    );
    expect(buildJob.indexOf(buildStep)).toBeLessThan(
      buildJob.indexOf(serveFastPathStep),
    );
    expect(buildJob.indexOf(serveFastPathStep)).toBeLessThan(
      buildJob.indexOf(packStep),
    );
    expect(buildJob.indexOf(uploadStep)).toBeGreaterThan(
      buildJob.indexOf(packStep),
    );
    expect(buildJob.indexOf(verifyPackageStep)).toBeGreaterThan(
      buildJob.indexOf(uploadStep),
    );
    expect(verifyPackageStep).toContain('run-release-step.sh verify-package');
    expect(releaseStepScript).toContain('npm run bundle');
    expect(releaseStepScript).toContain('dist/review-sources.sha256');
    expect(releaseStepScript).toContain('npm run prepare:package');
    expect(workspaceTestStep).toContain(
      '.github/scripts/run-release-workspace-tests.sh',
    );
    expect(workspaceTestScript).toContain(
      "NODE_OPTIONS='--max-old-space-size=3072'",
    );
    expect(workspaceTestScript).toContain("'--coverage.enabled=false'");
    expect(workspaceTestScript).not.toContain('npm run test:ci --workspaces');
    expect(scriptsTestStep).toContain('npm run test:scripts');
    for (const cappedStep of [workspaceTestStep, scriptsTestStep]) {
      for (const name of ['VITEST_MAX_THREADS', 'VITEST_MAX_FORKS']) {
        expect(cappedStep).toContain(
          `${name}: "\${{ startsWith(runner.name, 'ecs-qwen-') && (vars.QWEN_CI_VITEST_MAX_WORKERS || '4') || '' }}"`,
        );
      }
      for (const name of ['VITEST_MIN_THREADS', 'VITEST_MIN_FORKS']) {
        expect(cappedStep).toContain(
          `${name}: "\${{ startsWith(runner.name, 'ecs-qwen-') && '1' || '' }}"`,
        );
      }
    }
  });

  it('skips release install-time prepare and builds before publish bundling', () => {
    const workflow = readWorkflow('.github/workflows/release.yml');
    expect(workflow.slice(0, workflow.indexOf('jobs:'))).not.toContain(
      'CI_BOT_PAT',
    );
    const installSteps =
      workflow.match(
        / {6}- (?:&[^\n]+\n {8})?name: 'Install Dependencies'[\s\S]*?(?=\n {6}- (?:&[^\n]+\n {8})?name: '|\n {4}[A-Za-z0-9_-]+:|$)/g,
      ) || [];

    // The validation jobs reuse the anchored install step; only the anchor
    // definition plus prepare and publish are textual copies.
    expect(installSteps.length).toBe(3);
    for (const installStep of installSteps.slice(0, 2)) {
      expect(installStep).toContain('npm run generate');
    }
    for (const installStep of installSteps) {
      expect(installStep).toContain(
        'corepack pnpm install --frozen-lockfile --ignore-scripts --prefer-offline --reporter=append-only',
      );
      expect(installStep).toContain('npm run postinstall');
      expect(installStep).not.toContain('QWEN_SKIP_PREPARE');
      expect(installStep).not.toContain('CI_BOT_PAT');
    }

    for (const jobName of ['integration_none', 'integration_docker']) {
      const integrationJob = getWorkflowJob(workflow, jobName);
      expect(integrationJob).toContain('- *download_release_build');
      expect(integrationJob).toContain('- *unpack_release_build');
      const buildStep = getWorkflowStep(integrationJob, 'Build Bundle');
      expect(buildStep).toContain('npm run bundle');
      expect(buildStep).not.toContain('npm run build');
    }

    const publishJob = getWorkflowJob(workflow, 'publish');
    expect(getWorkflowStep(publishJob, 'Install Dependencies')).not.toContain(
      'npm run generate',
    );
    expect(publishJob.slice(0, publishJob.indexOf('steps:'))).not.toContain(
      'CI_BOT_PAT',
    );
    const checkoutStep = getWorkflowStep(publishJob, 'Checkout');
    const releaseBranchStep = getWorkflowStep(
      publishJob,
      'Prepare release branch',
    );
    const pushReleaseBranchStep = getWorkflowStep(
      publishJob,
      'Conditionally push release branch',
    );
    const buildStep = getWorkflowStep(
      publishJob,
      'Build Bundle and Prepare Package',
    );

    expect(checkoutStep).toContain('persist-credentials: false');
    // The checkout only reads the release commit; a missing or rejected bot
    // PAT must not abort the release before the push step that needs it.
    expect(checkoutStep).not.toContain('CI_BOT_PAT');
    expect(checkoutStep).toContain("token: '${{ github.token }}'");
    expect(checkoutStep).not.toContain('secrets.');
    // Nothing before the push step may reintroduce the bot PAT either: the
    // job legitimately holds it later, so stop the slice at that step.
    expect(
      publishJob.slice(
        0,
        publishJob.indexOf("- name: 'Conditionally push release branch'"),
      ),
    ).not.toContain('CI_BOT_PAT');
    expect(releaseBranchStep).not.toContain('CI_BOT_PAT');
    expect(pushReleaseBranchStep).toContain(
      "CI_BOT_PAT: '${{ secrets.CI_BOT_PAT }}'",
    );
    expect(releaseStepScript).toContain('git config core.hooksPath .husky');
    expect(releaseStepScript).toContain('export GH_TOKEN="${CI_BOT_PAT}"');
    expect(releaseStepScript).toContain('gh auth setup-git');
    const exportTokenIdx = releaseStepScript.indexOf(
      'export GH_TOKEN="${CI_BOT_PAT}"',
    );
    const setupGitIdx = releaseStepScript.indexOf(
      'gh auth setup-git',
      exportTokenIdx,
    );
    expect(setupGitIdx).toBeGreaterThan(exportTokenIdx);
    expect(setupGitIdx).toBeLessThan(
      releaseStepScript.indexOf('git push --set-upstream'),
    );
    expect(buildStep).toContain('run-release-step.sh build-package');
  });

  it('skips npm packages whose release version is already published', () => {
    const workflow = readWorkflow('.github/workflows/release.yml');
    const publishJob = getWorkflowJob(workflow, 'publish');
    const publishStep = getWorkflowStep(publishJob, 'Publish npm packages');
    expect(publishStep).toContain(
      "RELEASE_VERSION: '${{ needs.prepare.outputs.release_version }}'",
    );
    expect(releaseStepScript).toContain(
      'package_name="$(node -p "require(\'./package.json\').name")"',
    );
    expect(releaseStepScript).toContain('publish_args+=(--dry-run)');
    expect(releaseStepScript).toContain(
      'npm view "${package_name}@${RELEASE_VERSION}" version',
    );
    expect(releaseStepScript).toContain('already published; skipping');
    expect(releaseStepScript).toContain('exit 0');
    expect(releaseStepScript).toContain(
      'npm publish --provenance "${publish_args[@]}"',
    );
    expect(releaseStepScript).toContain(
      'corepack pnpm -r publish "${publish_args[@]}"',
    );
  });

  it('publishes the generated CLI with a packer that keeps the ripgrep exec bit', () => {
    // #12668: pnpm's packer writes 0644 for every entry outside `bin`, so a CLI
    // published with it ships a vendored ripgrep that nobody can spawn. The
    // generated CLI is the only package carrying vendored binaries and the only
    // one `publish_package` is called for, so it alone goes back to npm.
    expect(releaseStepScript).toContain("publish_package 'dist'");
    expect(releaseStepScript).not.toContain('corepack pnpm publish');
    expect(releaseStepScript).toContain(
      'npm publish --provenance "${publish_args[@]}"',
    );

    // The gate runs in the arm that produces `dist`, before the publish step
    // consumes it, so no release can publish a tarball it never checked. It
    // runs from the workflow-pinned scripts: a release ref that predates it
    // would have no `scripts/check-release-tarball-exec-bits.mjs` of its own.
    const buildPackageArm = releaseStepScript.slice(
      releaseStepScript.indexOf('build-package)'),
      releaseStepScript.indexOf('build-archives)'),
    );
    expect(buildPackageArm).toContain(
      'node .release-workflow/scripts/check-release-tarball-exec-bits.mjs dist',
    );
  });

  it.skipIf(!arePermissionBitsEnforced())(
    'npm pack keeps the exec bit on every spawned vendored binary in the CLI tarball',
    () => {
      // The archive is where the bit is lost (#12668), so assert on its
      // recorded modes rather than on the staged tree. A `-win32` directory
      // ships a 0644 `rg.exe` by design and the gate excludes it structurally.
      const fixture = mkdtempSync(path.join(tmpdir(), 'cli-rg-exec-bit-'));
      try {
        writeVendoredBinaryFixture(
          fixture,
          {
            'x64-linux': 0o755,
            'arm64-darwin': 0o755,
            'x64-win32': 0o644,
          },
          { 'x64-linux': 0o755 },
          {
            'x64-linux': 0o755,
            'arm64-linux': 0o755,
            'arm64-darwin': 0o755,
            'x64-win32': 0o644,
          },
        );
        const { entries } = checkReleaseTarballExecBits(fixture);
        expect(entries.map(([name]) => name)).toEqual([
          'package/vendor/landlock-run/x64-linux/qwen-landlock-run',
          'package/vendor/ripgrep/arm64-darwin/rg',
          'package/vendor/ripgrep/x64-linux/rg',
          'package/vendor/session-scan/arm64-darwin/qwen-session-scan',
          'package/vendor/session-scan/arm64-linux/qwen-session-scan',
          'package/vendor/session-scan/x64-linux/qwen-session-scan',
        ]);
        for (const [name, mode] of entries) {
          expect(mode & 0o111, name).toBe(0o111);
        }
      } finally {
        rmSync(fixture, { force: true, recursive: true });
      }
    },
  );

  it.skipIf(!arePermissionBitsEnforced())(
    'release tarball gate rejects a spawned vendored binary without an exec bit',
    () => {
      const fixture = mkdtempSync(path.join(tmpdir(), 'cli-rg-gate-'));
      try {
        writeVendoredBinaryFixture(
          fixture,
          { 'x64-linux': 0o755 },
          { 'x64-linux': 0o644 },
          { 'x64-linux': 0o755 },
        );
        expect(() => checkReleaseTarballExecBits(fixture)).toThrow(
          /package\/vendor\/landlock-run\/x64-linux\/qwen-landlock-run: 0644 lacks an exec bit/,
        );

        // A platform directory whose binary was dropped during staging must
        // fail, not silently shrink the expected set.
        const shrunk = mkdtempSync(path.join(tmpdir(), 'cli-rg-missing-'));
        try {
          writeVendoredBinaryFixture(
            shrunk,
            { 'arm64-linux': 0o755 },
            { 'x64-linux': 0o755 },
            { 'x64-linux': 0o755 },
          );
          mkdirSync(path.join(shrunk, 'vendor', 'ripgrep', 'x64-linux'), {
            recursive: true,
          });
          expect(() => checkReleaseTarballExecBits(shrunk)).toThrow(
            /package\/vendor\/ripgrep\/x64-linux\/rg: missing from the packed tarball/,
          );
        } finally {
          rmSync(shrunk, { force: true, recursive: true });
        }

        // A package whose vendor trees ship no spawned binary must not pass
        // vacuously: the gate refuses before it ever packs.
        const empty = mkdtempSync(path.join(tmpdir(), 'cli-rg-none-'));
        try {
          mkdirSync(path.join(empty, 'vendor', 'ripgrep'), {
            recursive: true,
          });
          mkdirSync(path.join(empty, 'vendor', 'landlock-run'), {
            recursive: true,
          });
          mkdirSync(path.join(empty, 'vendor', 'session-scan'), {
            recursive: true,
          });
          expect(() => checkReleaseTarballExecBits(empty)).toThrow(
            /no spawned vendored executables under/,
          );
        } finally {
          rmSync(empty, { force: true, recursive: true });
        }
      } finally {
        rmSync(fixture, { force: true, recursive: true });
      }
    },
  );

  it.skipIf(!arePermissionBitsEnforced())(
    'release tarball gate verifies split dist-native platform packages and rejects leaked main binaries',
    () => {
      const workspace = mkdtempSync(path.join(tmpdir(), 'cli-split-gate-'));
      const distDir = path.join(workspace, 'dist');
      const nativeRoot = path.join(workspace, 'dist-native');
      try {
        mkdirSync(path.join(distDir, 'vendor', 'tree-sitter'), {
          recursive: true,
        });
        writeFileSync(
          path.join(distDir, 'vendor', 'tree-sitter', 'tree-sitter-bash.wasm'),
          'wasm',
        );
        writeFileSync(
          path.join(distDir, 'package.json'),
          JSON.stringify({
            name: '@qwen-code/qwen-code',
            version: '1.2.3',
            files: ['vendor'],
            optionalDependencies: Object.fromEntries(
              NATIVE_PLATFORM_PACKAGES.map((name) => [name, '1.2.3']),
            ),
          }),
        );
        for (const spec of NATIVE_PLATFORM_SPECS) {
          const pkgDir = path.join(nativeRoot, spec.id);
          mkdirSync(pkgDir, { recursive: true });
          writeFileSync(
            path.join(pkgDir, 'package.json'),
            JSON.stringify({
              name: spec.packageName,
              version: '1.2.3',
              os: [spec.os],
              cpu: [spec.cpu],
              files: ['vendor'],
            }),
          );
          for (const { tool, binaryName } of NATIVE_VENDOR_TOOLS) {
            if (!spec.requiredTools.includes(tool)) continue;
            const binPath = path.join(
              pkgDir,
              'vendor',
              tool,
              spec.vendorDir,
              binaryName(spec.os),
            );
            mkdirSync(path.dirname(binPath), { recursive: true });
            writeFileSync(binPath, '#!/bin/sh\n');
            chmodSync(binPath, spec.os === 'win32' ? 0o644 : 0o755);
          }
        }

        const { entries } = checkReleaseTarballExecBits(distDir);
        expect(entries.map(([name]) => name)).toContain(
          'linux-x64:package/vendor/ripgrep/x64-linux/rg',
        );
        expect(entries.map(([name]) => name)).toContain(
          'linux-riscv64:package/vendor/session-scan/riscv64-linux/qwen-session-scan',
        );
        expect(entries.map(([name]) => name)).toContain(
          'darwin-arm64:package/vendor/session-scan/arm64-darwin/qwen-session-scan',
        );
        for (const [name, mode] of entries) {
          expect(mode & 0o111, name).toBe(0o111);
        }

        // Dropping exec bit in a native package must fail.
        const linuxRg = path.join(
          nativeRoot,
          'linux-x64',
          'vendor',
          'ripgrep',
          'x64-linux',
          'rg',
        );
        chmodSync(linuxRg, 0o644);
        expect(() => checkReleaseTarballExecBits(distDir)).toThrow(
          /linux-x64: package\/vendor\/ripgrep\/x64-linux\/rg: 0644 lacks an exec bit/,
        );
        chmodSync(linuxRg, 0o755);

        // Missing or mismatched optionalDependencies pin in dist/package.json must fail.
        const distPkgPath = path.join(distDir, 'package.json');
        const originalDistPkg = readFileSync(distPkgPath, 'utf8');
        const badDistPkg = JSON.parse(originalDistPkg);
        badDistPkg.optionalDependencies['@qwen-code/native-darwin-arm64'] =
          '0.0.1';
        writeFileSync(distPkgPath, JSON.stringify(badDistPkg));
        expect(() => checkReleaseTarballExecBits(distDir)).toThrow(
          /darwin-arm64: main optionalDependencies\[@qwen-code\/native-darwin-arm64\] \(0\.0\.1\) !== 1\.2\.3/,
        );
        const extraNativePkg = JSON.parse(originalDistPkg);
        extraNativePkg.optionalDependencies['@qwen-code/native-freebsd-x64'] =
          '1.2.3';
        writeFileSync(distPkgPath, JSON.stringify(extraNativePkg));
        expect(() => checkReleaseTarballExecBits(distDir)).toThrow(
          /unexpected native optionalDependency in main package\.json: @qwen-code\/native-freebsd-x64/,
        );

        // A malformed 6-package manifest with an empty or mismatched RISC-V pin must fail.
        const emptyRiscvPin = JSON.parse(originalDistPkg);
        emptyRiscvPin.optionalDependencies['@qwen-code/native-linux-riscv64'] =
          '';
        writeFileSync(distPkgPath, JSON.stringify(emptyRiscvPin));
        expect(() => checkReleaseTarballExecBits(distDir)).toThrow(
          /linux-riscv64: main optionalDependencies\[@qwen-code\/native-linux-riscv64\] \(\) !== 1\.2\.3/,
        );

        // Removing the RISC-V directory while the 6-package manifest declares it must fail.
        writeFileSync(distPkgPath, originalDistPkg);
        const riscvDir = path.join(nativeRoot, 'linux-riscv64');
        const riscvBackup = path.join(workspace, 'linux-riscv64-backup');
        renameSync(riscvDir, riscvBackup);
        expect(() => checkReleaseTarballExecBits(distDir)).toThrow(
          /linux-riscv64: missing native package directory/,
        );

        // A historical 5-package commit (frozen to the literal 5 pre-riscv64
        // package names without linux-riscv64) must pass with all 10 Unix
        // executables verified (darwin-x64 ships session-scan since S3).
        const fivePkgManifest = {
          ...JSON.parse(originalDistPkg),
          optionalDependencies: {
            '@qwen-code/native-linux-x64': '1.2.3',
            '@qwen-code/native-linux-arm64': '1.2.3',
            '@qwen-code/native-darwin-arm64': '1.2.3',
            '@qwen-code/native-darwin-x64': '1.2.3',
            '@qwen-code/native-win32-x64': '1.2.3',
          },
        };
        writeFileSync(distPkgPath, JSON.stringify(fivePkgManifest));
        const fivePkgResult = checkReleaseTarballExecBits(distDir);
        expect(fivePkgResult.entries).toHaveLength(10);
        expect(
          fivePkgResult.entries.some(([name]) =>
            name.startsWith('linux-riscv64:'),
          ),
        ).toBe(false);

        // Dropping one of the 5 core platforms from a split manifest must still fail.
        const fourCoreManifest = JSON.parse(JSON.stringify(fivePkgManifest));
        delete fourCoreManifest.optionalDependencies[
          '@qwen-code/native-linux-x64'
        ];
        writeFileSync(distPkgPath, JSON.stringify(fourCoreManifest));
        expect(() => checkReleaseTarballExecBits(distDir)).toThrow(
          /linux-x64: main optionalDependencies\[@qwen-code\/native-linux-x64\] \(undefined\) !== 1\.2\.3/,
        );

        // Restore 6-package state before checking leaked binaries.
        renameSync(riscvBackup, riscvDir);
        writeFileSync(distPkgPath, originalDistPkg);
        expect(CORE_NATIVE_PLATFORM_SPECS).toHaveLength(5);

        // Leaking vendored binary back into dist/ must fail.
        const leakedRg = path.join(
          distDir,
          'vendor',
          'ripgrep',
          'x64-linux',
          'rg',
        );
        mkdirSync(path.dirname(leakedRg), { recursive: true });
        writeFileSync(leakedRg, '#!/bin/sh\n');
        chmodSync(leakedRg, 0o755);
        expect(() => checkReleaseTarballExecBits(distDir)).toThrow(
          /the CLI tarball still bundles split vendored binaries/,
        );
      } finally {
        rmSync(workspace, { force: true, recursive: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'core postinstall restores 0755 on linux/riscv64 session-scan helper and skips unsupported pairs',
    () => {
      expect(isSessionScanPlatformSupported('linux', 'x64')).toBe(true);
      expect(isSessionScanPlatformSupported('linux', 'arm64')).toBe(true);
      expect(isSessionScanPlatformSupported('linux', 'riscv64')).toBe(true);
      expect(isSessionScanPlatformSupported('darwin', 'x64')).toBe(true);
      expect(isSessionScanPlatformSupported('darwin', 'arm64')).toBe(true);
      expect(isSessionScanPlatformSupported('darwin', 'riscv64')).toBe(false);
      expect(isSessionScanPlatformSupported('win32', 'x64')).toBe(false);

      const tmp = mkdtempSync(path.join(tmpdir(), 'core-postinstall-riscv64-'));
      try {
        const riscvBin = path.join(tmp, 'riscv64-linux', 'qwen-session-scan');
        mkdirSync(path.dirname(riscvBin), { recursive: true });
        writeFileSync(riscvBin, '#!/bin/sh\n');
        chmodSync(riscvBin, 0o644);

        const darwinRiscvBin = path.join(
          tmp,
          'riscv64-darwin',
          'qwen-session-scan',
        );
        mkdirSync(path.dirname(darwinRiscvBin), { recursive: true });
        writeFileSync(darwinRiscvBin, '#!/bin/sh\n');
        chmodSync(darwinRiscvBin, 0o644);

        expect(
          setupSessionScanBinary({
            platform: 'linux',
            arch: 'riscv64',
            vendorDir: tmp,
          }),
        ).toBe(true);
        expect(statSync(riscvBin).mode & 0o777).toBe(0o755);

        expect(
          setupSessionScanBinary({
            platform: 'darwin',
            arch: 'riscv64',
            vendorDir: tmp,
          }),
        ).toBe(false);
        expect(statSync(darwinRiscvBin).mode & 0o777).toBe(0o644);
      } finally {
        rmSync(tmp, { force: true, recursive: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'core postinstall clears macOS quarantine via execFileSync without shell interpolation on hostile paths',
    () => {
      const postinstallSource = readFileSync(
        path.join(root, 'packages/core/scripts/postinstall.js'),
        'utf8',
      );
      expect(postinstallSource).not.toMatch(/\bexecSync\b/);

      const tmp = mkdtempSync(path.join(tmpdir(), 'core-postinstall-xattr-'));
      const originalPath = process.env.PATH;
      try {
        const marker = path.join(tmp, 'pwned-marker');
        const argsLog = path.join(tmp, 'xattr-args.log');
        const binDir = path.join(tmp, 'bin');
        mkdirSync(binDir, { recursive: true });
        const fakeXattr = path.join(binDir, 'xattr');
        writeFileSync(
          fakeXattr,
          `#!/bin/sh\nprintf '%s\\t%s\\t%s\\t%s\\n' "$#" "$1" "$2" "$3" >> ${JSON.stringify(argsLog)}\n`,
        );
        chmodSync(fakeXattr, 0o755);

        // Directory name containing $(...), backticks, and embedded double quotes
        // that would execute via /bin/sh if passed to execSync(`xattr ... "${path}"`).
        const hostileVendorDir = path.join(
          tmp,
          `dir-$(touch ${marker})-\`touch ${marker}\`-"quote"`,
        );
        const sessionBin = path.join(
          hostileVendorDir,
          'arm64-darwin',
          'qwen-session-scan',
        );
        const rgBin = path.join(hostileVendorDir, 'arm64-darwin', 'rg');
        mkdirSync(path.dirname(sessionBin), { recursive: true });
        writeFileSync(sessionBin, '#!/bin/sh\n');
        writeFileSync(rgBin, '#!/bin/sh\n');
        chmodSync(sessionBin, 0o644);
        chmodSync(rgBin, 0o644);

        process.env.PATH = `${binDir}${path.delimiter}${originalPath ?? ''}`;

        expect(
          setupSessionScanBinary({
            platform: 'darwin',
            arch: 'arm64',
            vendorDir: hostileVendorDir,
          }),
        ).toBe(true);
        expect(
          setupRipgrepBinaries({
            platform: 'darwin',
            arch: 'arm64',
            vendorDir: hostileVendorDir,
          }),
        ).toBe(true);

        expect(existsSync(marker)).toBe(false);
        expect(statSync(sessionBin).mode & 0o777).toBe(0o755);
        expect(statSync(rgBin).mode & 0o777).toBe(0o755);

        const lines = readFileSync(argsLog, 'utf8')
          .trim()
          .split('\n')
          .map((l) => l.split('\t'));
        expect(lines).toEqual([
          ['3', '-d', 'com.apple.quarantine', sessionBin],
          ['3', '-d', 'com.apple.quarantine', rgBin],
        ]);
      } finally {
        if (originalPath === undefined) {
          delete process.env.PATH;
        } else {
          process.env.PATH = originalPath;
        }
        rmSync(tmp, { force: true, recursive: true });
      }
    },
  );

  it('meets npm trusted publishing requirements', () => {
    for (const [workflowPath, jobName, publishStepName] of [
      ['.github/workflows/release.yml', 'publish', 'Publish npm packages'],
      [
        '.github/workflows/release-sdk.yml',
        'publish',
        'Publish @qwen-code/sdk',
      ],
      [
        '.github/workflows/cd-cua-driver.yml',
        'publish-browser',
        'Publish immutable Browser SDK tarball',
      ],
      [
        '.github/workflows/cd-cua-driver.yml',
        'publish-sdk',
        'Publish immutable SDK tarball',
      ],
      [
        '.github/workflows/cd-cua-driver.yml',
        'publish-node-repl',
        'Publish immutable Node REPL tarball',
      ],
      ['.github/workflows/cd-mobile-mcp.yml', 'build-and-publish', 'Publish'],
    ]) {
      const publishJob = getWorkflowJob(readWorkflow(workflowPath), jobName);
      const installStep = getWorkflowStep(publishJob, 'Install npm 11');
      const publishStep = getWorkflowStep(publishJob, publishStepName);
      const publishImplementation =
        workflowPath === '.github/workflows/release.yml'
          ? releaseStepScript
          : publishStep;
      expect(installStep).toContain('npm install --global npm@11.19.0');
      expect(publishJob).toContain("id-token: 'write'");
      expect(publishImplementation).toContain('--provenance');
      expect(publishJob).toContain("name: 'production-release'");
      expect(publishJob.indexOf(installStep)).toBeLessThan(
        publishJob.indexOf(publishStep),
      );
    }

    for (const packageDirectory of [
      'packages/audio-capture',
      'packages/cli',
      'packages/channels/base',
      'packages/channels/dingtalk',
      'packages/channels/dws',
      'packages/channels/feishu',
      'packages/channels/github',
      'packages/channels/msteams',
      'packages/channels/qqbot',
      'packages/channels/telegram',
      'packages/channels/wecom',
      'packages/channels/weixin',
      'packages/cua-driver/typescript',
      'packages/mobile-mcp',
      'packages/node-repl',
      'packages/sdk-typescript',
      'packages/web-shell',
    ]) {
      const packageJson = JSON.parse(
        readFileSync(path.join(root, packageDirectory, 'package.json'), 'utf8'),
      );
      expect(packageJson.repository?.url?.replace(/^git\+/, '')).toBe(
        'https://github.com/QwenLM/qwen-code.git',
      );
    }
  });

  it('fast-tracks trusted autofix issue triggers before LLM assessment', () => {
    const issueWorkflow = readWorkflow(
      '.github/workflows/qwen-autofix-issue.yml',
    );
    const scanJob = getWorkflowJob(issueWorkflow, 'scan');
    const scanStep = getWorkflowStep(scanJob, 'Find candidate issues');
    const fastTrackStep = getWorkflowStep(scanJob, 'Fast-track decision');
    const assessJob = getWorkflowJob(issueWorkflow, 'assess');

    expect(scanJob.indexOf(scanStep)).toBeLessThan(
      scanJob.indexOf(fastTrackStep),
    );
    expect(fastTrackStep).toContain("id: 'fasttrack'");
    expect(fastTrackStep).toContain('FAST_TRACK=false');
    expect(fastTrackStep).toContain('FAST_TRACK=true');
    expect(fastTrackStep).toContain('fast_tracked=false');
    expect(fastTrackStep).toContain('-n "${FORCED_ISSUE}"');
    expect(fastTrackStep).toContain(
      'Fast-tracked: trusted trigger bypasses LLM assessment.',
    );
    // Assessment moved to its own job in the issue-lane split, so "before
    // assessment" is now scan exporting the flag plus assess gating on it.
    expect(scanJob).toContain(
      "fast_tracked: '${{ steps.fasttrack.outputs.fast_tracked }}'",
    );
    expect(assessJob).toContain("needs: ['scan']");
    expect(assessJob).toContain("needs.scan.outputs.fast_tracked != 'true'");
    expect(assessJob).toContain("name: 'Assess candidates'");
  });

  it('skips autofix install-time prepare without disabling dependency scripts', () => {
    const workflow = readWorkflow('.github/workflows/qwen-autofix.yml');
    const issueWorkflow = readWorkflow(
      '.github/workflows/qwen-autofix-issue.yml',
    );

    // review-address restores the shared build-cli bundle instead of
    // compiling, so its install step is npm ci only; the other jobs
    // still build from sources. Husky hooks are re-armed after the
    // prepare-skip only where git commits happen (build-cli never commits).
    for (const [source, jobName, stepName, armsHooks] of [
      [issueWorkflow, 'assess', 'Install dependencies and build', true],
      [issueWorkflow, 'develop', 'Install dependencies and build', true],
      [workflow, 'build-cli', 'Install dependencies and build', false],
      [workflow, 'review-address', 'Install dependencies', true],
    ]) {
      const job = getWorkflowJob(source, jobName);
      const installStep = getWorkflowStep(job, stepName);

      expect(installStep).toContain("QWEN_SKIP_PREPARE: '1'");
      expect(installStep).toContain(
        'corepack pnpm install --frozen-lockfile --prefer-offline --reporter=append-only',
      );
      if (armsHooks) {
        expect(installStep).toContain('git config core.hooksPath .husky');
      }
      expect(installStep).not.toContain('--ignore-scripts');
    }
  });

  it('runs changed autofix tests instead of full touched-package suites', () => {
    const workflow = readWorkflow('.github/workflows/qwen-autofix.yml');
    const issueWorkflow = readWorkflow(
      '.github/workflows/qwen-autofix-issue.yml',
    );
    const reviewVerificationRunner = readWorkflow(
      '.github/scripts/run-autofix-review-verification.sh',
    );
    const reviewJob = getWorkflowJob(workflow, 'review-address');

    for (const verificationBody of [
      getWorkflowStep(
        getWorkflowJob(issueWorkflow, 'develop'),
        'Verification gate',
      ),
      reviewVerificationRunner,
    ]) {
      expect(verificationBody).toContain(
        'npm run test --workspace "${p}" --if-present -- --changed origin/main --passWithNoTests',
      );
      expect(verificationBody).toContain(
        'bash "${RUNNER_TEMP}/resolve-owning-packages.sh" --tests)',
      );
      expect(verificationBody).toContain('pkg.scripts?.test');
      expect(verificationBody).toContain('!= *vitest*');
      expect(verificationBody).not.toContain(
        'npm run test --workspace "${p}" --if-present\n',
      );
    }

    expect(getWorkflowStep(reviewJob, 'Verification gate')).toContain(
      'bash --norc "${RUNNER_TEMP}/run-autofix-review-verification.sh"',
    );
  });
});
