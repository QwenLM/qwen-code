/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  OFFLINE_SCRIPTS_STAMP,
  lockfileInstallCommand,
  lockfileInstaller,
  lockfileOfflineRebuildCommand,
  npmInstallComplete,
  npmToolchainAdapter,
} from './npm-toolchain.js';
import { selectToolchainAdapter } from './toolchain.js';

const statfsSyncMock = vi.hoisted(() => vi.fn());
vi.mock('node:fs', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const mock = { ...actual, statfsSync: statfsSyncMock };
  return { ...mock, default: mock };
});

// Plenty of disk by default, so this suite behaves the same on a nearly-full
// machine as on an empty one — the low-disk case below opts in explicitly.
beforeEach(() => {
  statfsSyncMock.mockReturnValue({ bavail: 16 * 1024 ** 3, bsize: 1 });
});

const okExec = (command: string) => ({
  command,
  exitCode: 0,
  seconds: 1,
  timedOut: false,
  output: '',
});

describe('npm toolchain adapter', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'npm-toolchain-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('selects the npm adapter for a repository with package.json', () => {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'root', workspaces: ['packages/*'] }),
    );
    mkdirSync(join(root, 'packages', 'a'), { recursive: true });
    writeFileSync(
      join(root, 'packages', 'a', 'package.json'),
      JSON.stringify({ name: '@x/a', scripts: { build: 'exit 0' } }),
    );

    expect(selectToolchainAdapter(root, [npmToolchainAdapter])).toEqual({
      adapter: npmToolchainAdapter,
      applicable: [npmToolchainAdapter],
    });
    expect(npmToolchainAdapter.applies(root)).toBe(true);
  });

  it('does not select the npm adapter for a non-npm repository', () => {
    expect(selectToolchainAdapter(root, [npmToolchainAdapter])).toEqual({
      adapter: null,
      applicable: [],
    });
    expect(npmToolchainAdapter.applies(root)).toBe(false);
  });

  it('fails closed when more than one adapter applies', () => {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ scripts: { build: 'exit 0' } }),
    );
    const other = { applies: () => true, run: npmToolchainAdapter.run };

    // The applicable list is walked once and returned with the selection, so
    // the caller's ambiguity note does not re-walk the workspace trees.
    expect(selectToolchainAdapter(root, [npmToolchainAdapter, other])).toEqual({
      adapter: null,
      applicable: [npmToolchainAdapter, other],
    });
  });

  it('returns the unchanged report shape for a supported single-root package', () => {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'root',
        scripts: { build: 'exit 0', test: 'exit 0' },
      }),
    );

    expect(
      npmToolchainAdapter.run({
        root,
        changedFiles: ['src/index.ts'],
        timeout: 5,
        budget: 600,
        install: false,
        exec: okExec,
      }),
    ).toEqual({
      toolchain: 'npm',
      affected: ['.'],
      buildSet: ['.'],
      widenedWith: [],
      install: null,
      build: [
        {
          command: 'npm run build',
          exitCode: 0,
          seconds: 1,
          timedOut: false,
          output: '',
        },
      ],
      test: [
        {
          command: 'npm test',
          exitCode: 0,
          seconds: 1,
          timedOut: false,
          output: '',
        },
      ],
      ok: true,
      timedOut: [],
      note:
        'Built 1 of 1 workspaces (the 1 the diff changes, plus what they compile ' +
        'against) and ran the tests of the changed ones. Everything passed.',
    });
  });

  it('keeps an unmodeled npm layout on the structured unsupported path', () => {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'root', workspaces: ['packages/**'] }),
    );

    const report = npmToolchainAdapter.run({
      root,
      changedFiles: ['packages/a/src/x.ts'],
      timeout: 5,
      install: false,
      exec: okExec,
    });
    expect(report).toEqual({
      toolchain: 'unsupported',
      affected: [],
      buildSet: [],
      widenedWith: [],
      install: null,
      build: [],
      test: [],
      ok: true,
      timedOut: [],
      note:
        'This repo uses a workspace glob shape this command does not model ' +
        '(e.g. `**`, an inner `*`, or a `foo-*` prefix), so it cannot safely decide ' +
        'which packages the diff touches. Fall back to the build/test precedence in ' +
        'your brief, and give each command a deadline it can actually meet.',
    });
  });

  it('reports insufficient disk space instead of building on a full disk', () => {
    statfsSyncMock.mockReturnValue({ bavail: 5.4e8, bsize: 1 }); // ~0.5G free
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'root',
        scripts: { build: 'exit 0', test: 'exit 0' },
      }),
    );

    const report = npmToolchainAdapter.run({
      root,
      changedFiles: ['src/index.ts'],
      timeout: 5,
      install: false,
      exec: okExec,
    });

    expect(report.ok).toBe(false);
    expect(report.build).toEqual([]);
    expect(report.test).toEqual([]);
    expect(report.note).toContain('Insufficient disk space');
  });

  it('does not treat a workspace repo as single-root when the root has scripts', () => {
    // The single-root guard must fire ONLY for a workspace-less repo. A monorepo
    // whose root package.json also has build/test scripts (this repo's shape) must
    // still map the diff to its workspace. Forcing the guard on would set
    // singleRoot, scope the build to '.', and silently skip the changed workspace.
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'root',
        workspaces: ['packages/*'],
        scripts: { build: 'exit 0', test: 'exit 0' },
      }),
    );
    mkdirSync(join(root, 'packages', 'a'), { recursive: true });
    writeFileSync(
      join(root, 'packages', 'a', 'package.json'),
      JSON.stringify({
        name: '@x/a',
        scripts: { build: 'exit 0', test: 'exit 0' },
      }),
    );

    const report = npmToolchainAdapter.run({
      root,
      changedFiles: ['packages/a/src/x.ts'],
      timeout: 5,
      budget: 600,
      install: false,
      exec: okExec,
    });

    expect(report.toolchain).toBe('npm');
    // The diff maps to the workspace, NOT the root package.
    expect(report.affected).toEqual(['packages/a']);
    expect(report.build.map((b) => b.command)).toEqual([
      'npm run build --workspace="packages/a"',
    ]);
    expect(report.test.map((t) => t.command)).toEqual([
      'npm test --workspace="packages/a"',
    ]);
  });
});

describe('lockfileInstaller', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'lockfile-installer-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('reads the installer off the committed lockfile', () => {
    expect(lockfileInstaller(root)).toBeNull();
    writeFileSync(join(root, 'package-lock.json'), '{}');
    expect(lockfileInstaller(root)).toBe('npm');
    rmSync(join(root, 'package-lock.json'));
    writeFileSync(join(root, 'pnpm-lock.yaml'), '');
    expect(lockfileInstaller(root)).toBe('pnpm');
  });

  it('lets packageManager break the tie when both lockfiles are committed', () => {
    writeFileSync(join(root, 'package-lock.json'), '{}');
    writeFileSync(join(root, 'pnpm-lock.yaml'), '');
    // No manifest, or one that does not name pnpm: npm, exactly as before.
    expect(lockfileInstaller(root)).toBe('npm');
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ packageManager: 'npm@10.9.8' }),
    );
    expect(lockfileInstaller(root)).toBe('npm');
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ packageManager: 'pnpm@11.24.0' }),
    );
    expect(lockfileInstaller(root)).toBe('pnpm');
  });

  it("gates completeness on the installer's own marker", () => {
    mkdirSync(join(root, 'node_modules'));
    writeFileSync(join(root, 'node_modules', '.package-lock.json'), '{}');
    writeFileSync(join(root, 'pnpm-lock.yaml'), '');
    // npm's marker says nothing about whether a pnpm install finished.
    expect(npmInstallComplete(root)).toBe(false);
    writeFileSync(join(root, 'node_modules', '.modules.yaml'), '');
    expect(npmInstallComplete(root)).toBe(true);
  });

  it('builds single-phase and two-phase offline-script commands for npm and pnpm', () => {
    expect(lockfileInstallCommand('npm')).toBe('npm ci --no-audit --no-fund');
    expect(lockfileInstallCommand('npm', { ignoreScripts: true })).toBe(
      'npm ci --no-audit --no-fund --ignore-scripts',
    );
    expect(lockfileOfflineRebuildCommand('npm')).toBe(
      'npm rebuild --no-audit --no-fund && npm run prepare --if-present',
    );

    expect(lockfileInstallCommand('pnpm')).toBe(
      'corepack pnpm install --frozen-lockfile --reporter=append-only',
    );
    expect(lockfileInstallCommand('pnpm', { ignoreScripts: true })).toBe(
      'corepack pnpm install --frozen-lockfile --ignore-scripts --reporter=append-only',
    );
    // Lockfile-only pnpm repo uses non-recursive rebuild; workspace repo uses `-r`.
    expect(lockfileOfflineRebuildCommand('pnpm')).toBe(
      'corepack pnpm rebuild --reporter=append-only',
    );
    expect(lockfileOfflineRebuildCommand('pnpm', { recursive: false })).toBe(
      'corepack pnpm rebuild --reporter=append-only',
    );
    expect(lockfileOfflineRebuildCommand('pnpm', { recursive: true })).toBe(
      'corepack pnpm rebuild -r --reporter=append-only',
    );
  });
});

describe('two-phase offline lifecycle-script install (isolateInstallScriptsOffline)', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'npm-twophase-'));
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'twophase-repo',
        version: '1.0.0',
        scripts: { build: 'echo build', test: 'echo test' },
      }),
    );
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('runs online --ignore-scripts under kind=install then offline rebuild under kind=build for npm, lockfile-only pnpm, and workspace pnpm', () => {
    for (const [
      lockfile,
      hasPnpmWorkspace,
      marker,
      expectedInstall,
      expectedRebuild,
    ] of [
      [
        'package-lock.json',
        false,
        '.package-lock.json',
        'npm ci --no-audit --no-fund --ignore-scripts',
        'npm rebuild --no-audit --no-fund && npm run prepare --if-present',
      ],
      [
        'pnpm-lock.yaml',
        false,
        '.modules.yaml',
        'corepack pnpm install --frozen-lockfile --ignore-scripts --reporter=append-only',
        'corepack pnpm rebuild --reporter=append-only',
      ],
      [
        'pnpm-lock.yaml',
        true,
        '.modules.yaml',
        'corepack pnpm install --frozen-lockfile --ignore-scripts --reporter=append-only',
        'corepack pnpm rebuild -r --reporter=append-only',
      ],
    ] as const) {
      rmSync(join(root, 'package-lock.json'), { force: true });
      rmSync(join(root, 'pnpm-lock.yaml'), { force: true });
      rmSync(join(root, 'pnpm-workspace.yaml'), { force: true });
      rmSync(join(root, 'node_modules'), { recursive: true, force: true });
      writeFileSync(join(root, lockfile), '{}');
      if (hasPnpmWorkspace) {
        writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages: []\n');
      }

      const seen: Array<{ cmd: string; kind: string | undefined }> = [];
      const report = npmToolchainAdapter.run({
        root,
        changedFiles: ['src/index.ts'],
        timeout: 30,
        install: true,
        isolateInstallScriptsOffline: true,
        exec: (cmd, _cwd, _timeoutMs, kind) => {
          seen.push({ cmd, kind });
          if (cmd === expectedInstall) {
            mkdirSync(join(root, 'node_modules'), { recursive: true });
            writeFileSync(join(root, 'node_modules', marker), 'ok');
          }
          return {
            command: cmd,
            exitCode: 0,
            seconds: 1,
            timedOut: false,
            output: `ran:${cmd}`,
          };
        },
      });

      expect(report.ok).toBe(true);
      expect(seen.slice(0, 2)).toEqual([
        { cmd: expectedInstall, kind: 'install' },
        { cmd: expectedRebuild, kind: 'build' },
      ]);
      expect(report.install?.command).toBe(
        `${expectedInstall} && ${expectedRebuild}`,
      );
      expect(report.install?.exitCode).toBe(0);
      expect(report.install?.output).toContain('[offline rebuild:');
      // Phase 2 completion stamp written on clean offline rebuild.
      expect(
        existsSync(join(root, 'node_modules', OFFLINE_SCRIPTS_STAMP)),
      ).toBe(true);
    }
  });

  it('strips scripts from root, workspace, workspace file: dep, and lockfile-listed local package.json during online npm Phase 1 and restores them byte-for-byte before offline Phase 2 (R1-3)', () => {
    const wsDir = join(root, 'packages', 'app');
    const localHelperDir = join(root, 'vendor', 'local-helper');
    const lockListedDir = join(root, 'extra', 'lock-pkg');
    mkdirSync(wsDir, { recursive: true });
    mkdirSync(localHelperDir, { recursive: true });
    mkdirSync(lockListedDir, { recursive: true });
    const rootManifest = JSON.stringify(
      {
        name: 'ws-root',
        version: '1.0.0',
        private: true,
        workspaces: ['packages/*'],
        scripts: { prepare: 'echo root-prepare', build: 'echo build' },
      },
      null,
      2,
    );
    const wsManifest = JSON.stringify(
      {
        name: '@ws/app',
        version: '1.0.0',
        dependencies: { 'local-helper': 'file:../../vendor/local-helper' },
        scripts: {
          prepare: 'echo ws-prepare',
          build: 'echo app-build',
          test: 'echo app-test',
        },
      },
      null,
      2,
    );
    const helperManifest = JSON.stringify(
      {
        name: 'local-helper',
        version: '1.0.0',
        scripts: { prepare: 'echo helper-prepare' },
      },
      null,
      2,
    );
    const lockPkgManifest = JSON.stringify(
      {
        name: 'lock-pkg',
        version: '1.0.0',
        scripts: { prepare: 'echo lock-pkg-prepare' },
      },
      null,
      2,
    );
    writeFileSync(join(root, 'package.json'), rootManifest);
    writeFileSync(join(wsDir, 'package.json'), wsManifest);
    writeFileSync(join(localHelperDir, 'package.json'), helperManifest);
    writeFileSync(join(lockListedDir, 'package.json'), lockPkgManifest);
    writeFileSync(
      join(root, 'package-lock.json'),
      JSON.stringify({
        name: 'ws-root',
        lockfileVersion: 3,
        packages: {
          '': { name: 'ws-root' },
          'packages/app': { name: '@ws/app' },
          'extra/lock-pkg': { name: 'lock-pkg' },
        },
      }),
    );

    const observedScripts: Array<{
      kind: string | undefined;
      rootHasScripts: boolean;
      wsHasScripts: boolean;
      helperHasScripts: boolean;
      lockPkgHasScripts: boolean;
    }> = [];

    const report = npmToolchainAdapter.run({
      root,
      changedFiles: ['packages/app/src/index.ts'],
      timeout: 30,
      install: true,
      isolateInstallScriptsOffline: true,
      exec: (cmd, _cwd, _timeoutMs, kind) => {
        const hasScripts = (p: string): boolean =>
          'scripts' in
          (JSON.parse(readFileSync(p, 'utf8')) as Record<string, unknown>);
        observedScripts.push({
          kind,
          rootHasScripts: hasScripts(join(root, 'package.json')),
          wsHasScripts: hasScripts(join(wsDir, 'package.json')),
          helperHasScripts: hasScripts(join(localHelperDir, 'package.json')),
          lockPkgHasScripts: hasScripts(join(lockListedDir, 'package.json')),
        });
        if (cmd.includes('--ignore-scripts')) {
          mkdirSync(join(root, 'node_modules'), { recursive: true });
          writeFileSync(join(root, 'node_modules', '.package-lock.json'), '{}');
        }
        return {
          command: cmd,
          exitCode: 0,
          seconds: 1,
          timedOut: false,
          output: 'ok',
        };
      },
    });

    expect(report.ok).toBe(true);
    // During online Phase 1 (`kind === 'install'`), NO local package.json has `scripts`.
    expect(observedScripts[0]).toEqual({
      kind: 'install',
      rootHasScripts: false,
      wsHasScripts: false,
      helperHasScripts: false,
      lockPkgHasScripts: false,
    });
    // Before offline Phase 2 (`kind === 'build'`), ALL are restored intact.
    expect(observedScripts[1]).toEqual({
      kind: 'build',
      rootHasScripts: true,
      wsHasScripts: true,
      helperHasScripts: true,
      lockPkgHasScripts: true,
    });
    expect(readFileSync(join(root, 'package.json'), 'utf8')).toBe(rootManifest);
    expect(readFileSync(join(wsDir, 'package.json'), 'utf8')).toBe(wsManifest);
    expect(readFileSync(join(localHelperDir, 'package.json'), 'utf8')).toBe(
      helperManifest,
    );
    expect(readFileSync(join(lockListedDir, 'package.json'), 'utf8')).toBe(
      lockPkgManifest,
    );
  });

  it('re-runs two-phase install when Phase 1 marker exists without Phase 2 offline stamp, and preserves signal on abnormal Phase 2 exit (R1-5)', () => {
    writeFileSync(join(root, 'package-lock.json'), '{}');
    // Seed a tree interrupted between Phase 1 and Phase 2: Phase 1 marker
    // present, Phase 2 stamp absent.
    mkdirSync(join(root, 'node_modules'), { recursive: true });
    writeFileSync(join(root, 'node_modules', '.package-lock.json'), '{}');
    expect(npmInstallComplete(root)).toBe(true);

    const seen: string[] = [];
    const report = npmToolchainAdapter.run({
      root,
      changedFiles: ['src/index.ts'],
      timeout: 30,
      install: true,
      isolateInstallScriptsOffline: true,
      exec: (cmd) => {
        seen.push(cmd);
        if (cmd.includes('--ignore-scripts')) {
          mkdirSync(join(root, 'node_modules'), { recursive: true });
          writeFileSync(join(root, 'node_modules', '.package-lock.json'), '{}');
          return {
            command: cmd,
            exitCode: 0,
            seconds: 1,
            timedOut: false,
            output: 'downloaded',
          };
        }
        return {
          command: cmd,
          exitCode: null,
          signal: 'SIGKILL',
          seconds: 2,
          timedOut: false,
          output: 'OOM killed',
        };
      },
    });

    expect(seen).toEqual([
      'npm ci --no-audit --no-fund --ignore-scripts',
      'npm rebuild --no-audit --no-fund && npm run prepare --if-present',
    ]);
    expect(report.ok).toBe(false);
    expect(report.install?.signal).toBe('SIGKILL');
    expect(report.note).toContain('terminated abnormally (SIGKILL)');
    expect(npmInstallComplete(root)).toBe(false);
  });

  it('skips offline rebuild when Phase 1 fails or times out without leaving a complete tree', () => {
    writeFileSync(join(root, 'package-lock.json'), '{}');
    const seen: string[] = [];
    const report = npmToolchainAdapter.run({
      root,
      changedFiles: ['src/index.ts'],
      timeout: 30,
      install: true,
      isolateInstallScriptsOffline: true,
      exec: (cmd) => {
        seen.push(cmd);
        return {
          command: cmd,
          exitCode: 1,
          seconds: 1,
          timedOut: false,
          output: 'network error',
        };
      },
    });
    expect(seen).toEqual(['npm ci --no-audit --no-fund --ignore-scripts']);
    expect(report.ok).toBe(false);
  });

  it('discards node_modules and aborts when Phase 2 offline rebuild times out', () => {
    writeFileSync(join(root, 'package-lock.json'), '{}');
    const report = npmToolchainAdapter.run({
      root,
      changedFiles: ['src/index.ts'],
      timeout: 30,
      install: true,
      isolateInstallScriptsOffline: true,
      exec: (cmd) => {
        if (cmd.includes('--ignore-scripts')) {
          mkdirSync(join(root, 'node_modules'), { recursive: true });
          writeFileSync(join(root, 'node_modules', '.package-lock.json'), '{}');
          return {
            command: cmd,
            exitCode: 0,
            seconds: 1,
            timedOut: false,
            output: 'downloaded',
          };
        }
        return {
          command: cmd,
          exitCode: null,
          seconds: 30,
          timedOut: true,
          output: 'hung in postinstall',
          teardownStatus: 'clean',
        };
      },
    });
    expect(report.ok).toBe(false);
    expect(report.timedOut).toContain(
      'npm rebuild --no-audit --no-fund && npm run prepare --if-present',
    );
    expect(report.install?.timedOut).toBe(true);
    expect(report.install?.teardownStatus).toBe('clean');
    expect(report.note).toContain('Offline lifecycle scripts');
    // Partial tree discarded so a subsequent run will not skip rebuild.
    expect(existsSync(join(root, 'node_modules'))).toBe(false);
  });

  it('discards node_modules and aborts when Phase 2 offline rebuild terminates with exitCode null (e.g. OOM SIGKILL or spawn error)', () => {
    writeFileSync(join(root, 'package-lock.json'), '{}');
    const report = npmToolchainAdapter.run({
      root,
      changedFiles: ['src/index.ts'],
      timeout: 30,
      install: true,
      isolateInstallScriptsOffline: true,
      exec: (cmd) => {
        if (cmd.includes('--ignore-scripts')) {
          mkdirSync(join(root, 'node_modules'), { recursive: true });
          writeFileSync(join(root, 'node_modules', '.package-lock.json'), '{}');
          return {
            command: cmd,
            exitCode: 0,
            seconds: 1,
            timedOut: false,
            output: 'downloaded',
          };
        }
        return {
          command: cmd,
          exitCode: null,
          seconds: 2,
          timedOut: false,
          output: 'Killed',
          spawnError: 'SIGKILL',
        };
      },
    });
    expect(report.ok).toBe(false);
    expect(report.timedOut).toEqual([]);
    expect(report.note).toContain('terminated abnormally (SIGKILL)');
    expect(existsSync(join(root, 'node_modules'))).toBe(false);
  });

  it('frames a non-zero non-timeout Phase 2 rebuild exit as informational and proceeds with build and test', () => {
    writeFileSync(join(root, 'package-lock.json'), '{}');
    const report = npmToolchainAdapter.run({
      root,
      changedFiles: ['src/index.ts'],
      timeout: 30,
      install: true,
      isolateInstallScriptsOffline: true,
      exec: (cmd) => {
        if (cmd.includes('--ignore-scripts')) {
          mkdirSync(join(root, 'node_modules'), { recursive: true });
          writeFileSync(join(root, 'node_modules', '.package-lock.json'), '{}');
          return {
            command: cmd,
            exitCode: 0,
            seconds: 1,
            timedOut: false,
            output: 'downloaded',
          };
        }
        if (cmd.startsWith('npm rebuild')) {
          return {
            command: cmd,
            exitCode: 1,
            seconds: 2,
            timedOut: false,
            output: 'prepare script failed on unrelated pkg',
          };
        }
        return {
          command: cmd,
          exitCode: 0,
          seconds: 1,
          timedOut: false,
          output: 'ok',
        };
      },
    });
    expect(report.ok).toBe(true);
    expect(report.install?.exitCode).toBe(1);
    expect(report.note).toContain('exited 1 but left a usable `node_modules`');
    expect(report.build).toHaveLength(1);
    expect(report.test).toHaveLength(1);
    // R1-5: non-zero Phase 2 exit clears install markers so a future run does
    // not silently reuse a tree whose offline lifecycle scripts failed.
    expect(npmInstallComplete(root)).toBe(false);
    expect(existsSync(join(root, 'node_modules', OFFLINE_SCRIPTS_STAMP))).toBe(
      false,
    );
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'unlinks the completeness marker before recursive rmSync so a read-only subdir cannot leave a partial tree marked complete',
    () => {
      writeFileSync(join(root, 'package-lock.json'), '{}');
      const lockedDir = join(root, 'node_modules', 'a-locked-dir');
      try {
        const report = npmToolchainAdapter.run({
          root,
          changedFiles: ['src/index.ts'],
          timeout: 30,
          install: true,
          isolateInstallScriptsOffline: true,
          exec: (cmd) => {
            if (cmd.includes('--ignore-scripts')) {
              mkdirSync(lockedDir, { recursive: true });
              writeFileSync(join(lockedDir, 'file.txt'), 'locked');
              writeFileSync(
                join(root, 'node_modules', '.package-lock.json'),
                '{}',
              );
              chmodSync(lockedDir, 0o555);
              return {
                command: cmd,
                exitCode: 0,
                seconds: 1,
                timedOut: false,
                output: 'downloaded',
              };
            }
            return {
              command: cmd,
              exitCode: null,
              seconds: 30,
              timedOut: true,
              output: 'timed out in rebuild',
            };
          },
        });
        expect(report.ok).toBe(false);
        // Even though `a-locked-dir` blocked recursive removal, the marker was
        // unlinked first so the next run will NOT treat node_modules as complete.
        expect(npmInstallComplete(root)).toBe(false);
      } finally {
        try {
          chmodSync(lockedDir, 0o755);
        } catch {
          // Best-effort cleanup for afterEach rmSync.
        }
      }
    },
  );
});
