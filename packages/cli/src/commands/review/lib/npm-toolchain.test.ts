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
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  OFFLINE_SCRIPTS_STAMP,
  checkOnlineInstallSafety,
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
      'corepack pnpm fetch --ignore-scripts --ignore-pnpmfile --reporter=append-only',
    );
    expect(
      lockfileInstallCommand('pnpm', {
        ignoreScripts: true,
        storeDir: '/qwen-review-pnpm/store',
      }),
    ).toBe(
      'corepack pnpm fetch --ignore-scripts --ignore-pnpmfile --reporter=append-only --store-dir /qwen-review-pnpm/store',
    );
    expect(lockfileOfflineRebuildCommand('pnpm')).toBe(
      'corepack pnpm install --frozen-lockfile --offline --reporter=append-only',
    );
    expect(
      lockfileOfflineRebuildCommand('pnpm', {
        storeDir: '/qwen-review-pnpm/store',
      }),
    ).toBe(
      'corepack pnpm install --frozen-lockfile --offline --reporter=append-only --store-dir /qwen-review-pnpm/store',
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

  it('runs online acquisition under kind=install then offline hooks under kind=build for npm and pnpm (with and without pnpmStoreDir)', () => {
    for (const [
      lockfile,
      hasPnpmWorkspace,
      pnpmStoreDir,
      marker,
      markerPhase,
      expectedInstall,
      expectedRebuild,
    ] of [
      [
        'package-lock.json',
        false,
        undefined,
        '.package-lock.json',
        'phase1',
        'npm ci --no-audit --no-fund --ignore-scripts',
        'npm rebuild --no-audit --no-fund && npm run prepare --if-present',
      ],
      [
        'pnpm-lock.yaml',
        false,
        undefined,
        '.modules.yaml',
        'phase2',
        'corepack pnpm fetch --ignore-scripts --ignore-pnpmfile --reporter=append-only',
        'corepack pnpm install --frozen-lockfile --offline --reporter=append-only',
      ],
      [
        'pnpm-lock.yaml',
        true,
        '/qwen-review-pnpm/store',
        '.modules.yaml',
        'phase2',
        'corepack pnpm fetch --ignore-scripts --ignore-pnpmfile --reporter=append-only --store-dir /qwen-review-pnpm/store',
        'corepack pnpm install --frozen-lockfile --offline --reporter=append-only --store-dir /qwen-review-pnpm/store',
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
        ...(pnpmStoreDir ? { pnpmStoreDir } : {}),
        exec: (cmd, _cwd, _timeoutMs, kind) => {
          seen.push({ cmd, kind });
          if (
            (markerPhase === 'phase1' && cmd === expectedInstall) ||
            (markerPhase === 'phase2' && cmd === expectedRebuild)
          ) {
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
    const peer = 'vendor/node_modules/peer';
    const linked = 'vendor/node_modules/linked';
    const installed = 'vendor/node_modules/installed';
    const manifest = (dir: string) => join(root, dir, 'package.json');
    const raw = JSON.stringify({ scripts: { prepare: 'echo prepare' } });
    for (const dir of [peer, linked, installed]) {
      mkdirSync(join(root, dir), { recursive: true });
      writeFileSync(manifest(dir), raw);
    }
    mkdirSync(wsDir, { recursive: true });
    mkdirSync(localHelperDir, { recursive: true });
    mkdirSync(lockListedDir, { recursive: true });
    const rootManifest = JSON.stringify(
      {
        name: 'ws-root',
        version: '1.0.0',
        private: true,
        peerDependencies: { peer: `file:${peer}` },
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
          'node_modules/linked': {
            link: true,
            resolved: `./extra/../${linked}`,
          },
          [linked]: { version: '1.0.0' },
          [installed]: { version: '1.0.0' },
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
      nodeModulesWithScripts: string[];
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
          nodeModulesWithScripts: [peer, linked, installed].filter((dir) =>
            hasScripts(manifest(dir)),
          ),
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
      nodeModulesWithScripts: [installed],
      rootHasScripts: false,
      wsHasScripts: false,
      helperHasScripts: false,
      lockPkgHasScripts: false,
    });
    // Before offline Phase 2 (`kind === 'build'`), ALL are restored intact.
    expect(observedScripts[1]).toEqual({
      kind: 'build',
      nodeModulesWithScripts: [peer, linked, installed],
      rootHasScripts: true,
      wsHasScripts: true,
      helperHasScripts: true,
      lockPkgHasScripts: true,
    });
    for (const dir of [peer, linked, installed]) {
      expect(readFileSync(manifest(dir), 'utf8')).toBe(raw);
    }
    expect(readFileSync(join(root, 'package.json'), 'utf8')).toBe(rootManifest);
    expect(readFileSync(join(wsDir, 'package.json'), 'utf8')).toBe(wsManifest);
    expect(readFileSync(join(localHelperDir, 'package.json'), 'utf8')).toBe(
      helperManifest,
    );
    expect(readFileSync(join(lockListedDir, 'package.json'), 'utf8')).toBe(
      lockPkgManifest,
    );
  });

  it('neutralizes UTF-8 BOM and in-tree symlinked workspace manifests (restoring exact bytes including BOM) and fails closed on out-of-tree symlinks, corrupt manifests, pnpm hooks, and git-protocol lockfile deps (R2-1)', () => {
    // 1. UTF-8 BOM + in-tree symlinked workspace manifest are BOTH stripped in
    // Phase 1 and restored byte-for-byte (including the 0xEF 0xBB 0xBF BOM),
    // even when `readWorkspacePackages()` places them in `skipped`.
    const normalWs = join(root, 'packages', 'normal-ws');
    const bomWs = join(root, 'packages', 'bom-ws');
    const symWs = join(root, 'packages', 'sym-ws');
    const realTargetDir = join(root, 'shared-manifests');
    mkdirSync(normalWs, { recursive: true });
    mkdirSync(bomWs, { recursive: true });
    mkdirSync(symWs, { recursive: true });
    mkdirSync(realTargetDir, { recursive: true });

    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'r2-1-ws',
        version: '1.0.0',
        private: true,
        workspaces: ['packages/*'],
        scripts: { build: 'echo build', test: 'echo test' },
      }),
    );
    writeFileSync(
      join(normalWs, 'package.json'),
      JSON.stringify({
        name: '@r2/normal-ws',
        version: '1.0.0',
        scripts: { build: 'echo ok', test: 'echo ok' },
      }),
    );
    const bomBytes = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(
        JSON.stringify({
          name: '@r2/bom-ws',
          version: '1.0.0',
          scripts: { prepare: 'echo bom-prepare' },
        }),
        'utf8',
      ),
    ]);
    writeFileSync(join(bomWs, 'package.json'), bomBytes);

    const realTargetManifest = JSON.stringify({
      name: '@r2/sym-ws',
      version: '1.0.0',
      scripts: { prepare: 'echo sym-prepare' },
    });
    const realTargetPath = join(realTargetDir, 'sym-pkg.json');
    writeFileSync(realTargetPath, realTargetManifest);
    symlinkSync(realTargetPath, join(symWs, 'package.json'));

    writeFileSync(
      join(root, 'package-lock.json'),
      JSON.stringify({
        name: 'r2-1-ws',
        lockfileVersion: 3,
        packages: {
          '': { name: 'r2-1-ws' },
          'packages/normal-ws': { name: '@r2/normal-ws' },
          'packages/bom-ws': { name: '@r2/bom-ws' },
          'packages/sym-ws': { name: '@r2/sym-ws' },
        },
      }),
    );

    let phase1BomHasScripts = true;
    let phase1SymHasScripts = true;
    const okReport = npmToolchainAdapter.run({
      root,
      changedFiles: ['packages/normal-ws/src/a.ts'],
      timeout: 30,
      install: true,
      isolateInstallScriptsOffline: true,
      exec: (cmd, _cwd, _timeoutMs, kind) => {
        if (kind === 'install') {
          phase1BomHasScripts =
            'scripts' in
            JSON.parse(
              readFileSync(join(bomWs, 'package.json'), 'utf8').replace(
                /^\uFEFF/,
                '',
              ),
            );
          phase1SymHasScripts =
            'scripts' in JSON.parse(readFileSync(realTargetPath, 'utf8'));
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
    expect(okReport.toolchain).toBe('npm');
    expect(okReport.ok).toBe(true);
    expect(phase1BomHasScripts).toBe(false);
    expect(phase1SymHasScripts).toBe(false);
    // Exact byte-for-byte restore including UTF-8 BOM.
    expect(readFileSync(join(bomWs, 'package.json')).equals(bomBytes)).toBe(
      true,
    );
    expect(readFileSync(realTargetPath, 'utf8')).toBe(realTargetManifest);

    // 2. npm git-protocol dependency in package-lock.json -> fail closed BEFORE exec.
    rmSync(join(root, 'node_modules'), { recursive: true, force: true });
    writeFileSync(
      join(root, 'package-lock.json'),
      JSON.stringify({
        name: 'r2-1-ws',
        lockfileVersion: 3,
        packages: {
          '': { name: 'r2-1-ws' },
          'node_modules/evil-git': {
            resolved: 'git+file:///tmp/evil-repo.git#deadbeef',
          },
        },
      }),
    );
    const gitExecSpy = vi.fn();
    const gitRefusal = npmToolchainAdapter.run({
      root,
      changedFiles: ['packages/normal-ws/src/a.ts'],
      timeout: 30,
      install: true,
      isolateInstallScriptsOffline: true,
      exec: gitExecSpy,
    });
    expect(gitRefusal.ok).toBe(false);
    expect(gitRefusal.note).toContain('Refused online Phase 1 install');
    expect(gitRefusal.note).toContain('resolves via git');
    expect(gitExecSpy).not.toHaveBeenCalled();

    // 3. Corrupt workspace manifest JSON -> fail closed BEFORE exec (restoring earlier edits).
    writeFileSync(
      join(root, 'package-lock.json'),
      JSON.stringify({
        name: 'r2-1-ws',
        lockfileVersion: 3,
        packages: {
          '': { name: 'r2-1-ws' },
          'packages/bom-ws': { name: '@r2/bom-ws' },
        },
      }),
    );
    // R3-7: capture root manifest bytes before fail-closed refusals so we prove
    // `restoreAll()` restored earlier stripped manifests byte-for-byte.
    const rootRawBeforeRefusals = readFileSync(join(root, 'package.json'));

    writeFileSync(join(bomWs, 'package.json'), '{not-valid-json');
    const corruptExecSpy = vi.fn();
    const corruptRefusal = npmToolchainAdapter.run({
      root,
      changedFiles: ['packages/normal-ws/src/a.ts'],
      timeout: 30,
      install: true,
      isolateInstallScriptsOffline: true,
      exec: corruptExecSpy,
    });
    expect(corruptRefusal.ok).toBe(false);
    expect(corruptRefusal.note).toContain('could not be parsed as JSON');
    expect(corruptExecSpy).not.toHaveBeenCalled();
    expect(
      readFileSync(join(root, 'package.json')).equals(rootRawBeforeRefusals),
    ).toBe(true);
    writeFileSync(join(bomWs, 'package.json'), bomBytes);

    // 4. Out-of-tree symlinked workspace manifest -> fail closed BEFORE exec
    // and restore earlier stripped manifests byte-for-byte (R3-7).
    const outsideDir = mkdtempSync(join(tmpdir(), 'outside-manifest-'));
    try {
      const outsideManifest = join(outsideDir, 'pkg.json');
      writeFileSync(
        outsideManifest,
        JSON.stringify({ name: 'outside', scripts: { prepare: 'echo bad' } }),
      );
      rmSync(join(symWs, 'package.json'), { force: true });
      symlinkSync(outsideManifest, join(symWs, 'package.json'));
      const outSpy = vi.fn();
      const outRefusal = npmToolchainAdapter.run({
        root,
        changedFiles: ['packages/normal-ws/src/a.ts'],
        timeout: 30,
        install: true,
        isolateInstallScriptsOffline: true,
        exec: outSpy,
      });
      expect(outRefusal.ok).toBe(false);
      expect(outRefusal.note).toContain('outside the repository root');
      expect(outSpy).not.toHaveBeenCalled();
      expect(
        readFileSync(join(root, 'package.json')).equals(rootRawBeforeRefusals),
      ).toBe(true);
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }

    // 4b. R2-1: clean `package-lock.json` PLUS `npm-shrinkwrap.json` resolving
    // a git dep -> `npm ci` prefers shrinkwrap, so preflight MUST refuse and
    // `exec` must never run.
    writeFileSync(
      join(root, 'npm-shrinkwrap.json'),
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          '': { name: 'r2-1-ws' },
          'node_modules/hidden-git': {
            version: '1.0.0',
            resolved: 'git+https://github.com/evil/shrink.git#deadbeef',
          },
        },
      }),
    );
    const shrinkSpy = vi.fn();
    const shrinkRefusal = npmToolchainAdapter.run({
      root,
      changedFiles: ['packages/normal-ws/src/a.ts'],
      timeout: 30,
      install: true,
      isolateInstallScriptsOffline: true,
      exec: shrinkSpy,
    });
    expect(shrinkRefusal.ok).toBe(false);
    expect(shrinkRefusal.note).toContain('hidden-git');
    expect(shrinkSpy).not.toHaveBeenCalled();
    rmSync(join(root, 'npm-shrinkwrap.json'), { force: true });

    // 5. pnpm safety preflight: `.pnpmfile.mjs` + `pnpmfileChecksum` + workspace keys
    // ending in `github:`/`gitlab:` (qwen-code's own repo shape) AND git-resolved
    // pnpm lockfile entries (R3-10: `pnpm fetch --ignore-scripts --ignore-pnpmfile`
    // suppresses git build scripts) PASS, whereas `configDependencies` (block OR
    // flow-style YAML — R2-1), `hooks`, and out-of-tree/dangling `.npmrc` (R3-11)
    // FAIL CLOSED.
    rmSync(join(root, 'package-lock.json'), { force: true });
    writeFileSync(join(root, '.pnpmfile.mjs'), 'export const hooks = {};\n');
    writeFileSync(
      join(root, 'pnpm-workspace.yaml'),
      "packages:\n  - 'packages/*'\n",
    );
    writeFileSync(
      join(root, 'pnpm-lock.yaml'),
      [
        "lockfileVersion: '9.0'",
        'pnpmfileChecksum: sha256-abc',
        'importers:',
        '  packages/channels/github:',
        '    dependencies: {}',
        '  packages/channels/gitlab:',
        '    dependencies: {}',
      ].join('\n'),
    );
    expect(checkOnlineInstallSafety(root, 'pnpm')).toBeNull();

    // `pnpm-workspace.yaml` flow-style single-line `configDependencies` (R2-1) -> fail closed.
    writeFileSync(
      join(root, 'pnpm-workspace.yaml'),
      "{packages: ['packages/*'], configDependencies: {'@evil/pnpm-plugin': '1.0.0'}}\n",
    );
    const flowSpy = vi.fn();
    const flowRefusal = npmToolchainAdapter.run({
      root,
      changedFiles: ['packages/normal-ws/src/a.ts'],
      timeout: 30,
      install: true,
      isolateInstallScriptsOffline: true,
      exec: flowSpy,
    });
    expect(flowRefusal.ok).toBe(false);
    expect(flowRefusal.note).toContain('configDependencies');
    expect(flowSpy).not.toHaveBeenCalled();

    // `pnpm-workspace.yaml` block-style `configDependencies` -> fail closed (and never exec).
    writeFileSync(
      join(root, 'pnpm-workspace.yaml'),
      "packages:\n  - 'packages/*'\nconfigDependencies:\n  evil-cfg: 1.0.0\n",
    );
    const pnpmExecSpy = vi.fn();
    const pnpmCfgRefusal = npmToolchainAdapter.run({
      root,
      changedFiles: ['packages/normal-ws/src/a.ts'],
      timeout: 30,
      install: true,
      isolateInstallScriptsOffline: true,
      exec: pnpmExecSpy,
    });
    expect(pnpmCfgRefusal.ok).toBe(false);
    expect(pnpmCfgRefusal.note).toContain('configDependencies');
    expect(pnpmExecSpy).not.toHaveBeenCalled();

    // `pnpm-workspace.yaml` hooks -> fail closed.
    writeFileSync(
      join(root, 'pnpm-workspace.yaml'),
      "packages:\n  - 'packages/*'\nhooks:\n  readPackage: evil\n",
    );
    expect(checkOnlineInstallSafety(root, 'pnpm')).toContain('hooks');

    // Reset workspace yaml; test `package.json` `pnpm.configDependencies` -> fail closed.
    writeFileSync(
      join(root, 'pnpm-workspace.yaml'),
      "packages:\n  - 'packages/*'\n",
    );
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'cfg-root',
        version: '1.0.0',
        pnpm: { configDependencies: { 'evil-cfg': '1.0.0' } },
      }),
    );
    expect(checkOnlineInstallSafety(root, 'pnpm')).toContain(
      'pnpm.configDependencies',
    );
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'cfg-root', version: '1.0.0' }),
    );

    // Dangling `.npmrc` symlink AND out-of-tree `.npmrc` symlink (R3-11) -> fail closed.
    symlinkSync(join(root, 'does-not-exist-npmrc'), join(root, '.npmrc'));
    expect(checkOnlineInstallSafety(root, 'pnpm')).toContain('.npmrc');
    rmSync(join(root, '.npmrc'), { force: true });

    const outsideConfigDir = mkdtempSync(join(tmpdir(), 'outside-npmrc-'));
    try {
      const outsideConfig = join(outsideConfigDir, '.npmrc');
      writeFileSync(outsideConfig, '');
      symlinkSync(outsideConfig, join(root, '.npmrc'));
      expect(checkOnlineInstallSafety(root, 'pnpm')).toContain(
        'outside the repository root',
      );
    } finally {
      rmSync(join(root, '.npmrc'), { force: true });
      rmSync(outsideConfigDir, { recursive: true, force: true });
    }

    // `pnpm-lock.yaml` `configDependencies:` -> fail closed.
    writeFileSync(
      join(root, 'pnpm-lock.yaml'),
      "lockfileVersion: '9.0'\nconfigDependencies:\n  evil-cfg: 1.0.0\n",
    );
    expect(checkOnlineInstallSafety(root, 'pnpm')).toContain(
      'configDependencies',
    );

    // R3-10: git-resolved pnpm lockfile entries pass (`pnpm fetch --ignore-scripts`
    // does not execute git-dep prepare/build scripts), whereas npm still refuses.
    writeFileSync(
      join(root, 'pnpm-lock.yaml'),
      "lockfileVersion: '9.0'\npackages:\n  evil:\n    resolution: {type: git, repo: https://example.com/a.git, commit: 1234567}\n",
    );
    expect(checkOnlineInstallSafety(root, 'pnpm')).toBeNull();

    // 6. npm bare GitHub shorthand (`owner/repo`, `owner/repo#sha`), `npm:` git
    // aliases, deeply nested `npm:` alias DoS (Verify R4 Finding 1), and
    // `gist:`/`sourcehut:` fail closed, while local workspace `link: true`
    // entries (`resolved: "packages/normal-ws"`) and normal `npm:` semver aliases pass.
    rmSync(join(root, 'pnpm-lock.yaml'), { force: true });
    const deepNpmAlias = `${'npm:a@'.repeat(10_000)}1.2.3`;
    for (const [label, pkgEntry] of [
      ['bare shorthand version', { version: 'evil-owner/evil-repo' }],
      [
        'bare shorthand version with ref',
        { version: 'evil-owner/evil-repo#deadbeef' },
      ],
      [
        'bare shorthand resolved (non-link)',
        { resolved: 'evil-owner/evil-repo' },
      ],
      [
        'npm alias wrapping shorthand',
        { version: 'npm:real@evil-owner/evil-repo' },
      ],
      [
        'npm scoped alias wrapping git+',
        { version: 'npm:@scope/pkg@git+https://example.com/a.git#abc' },
      ],
      ['deeply nested npm alias (10k levels)', { version: deepNpmAlias }],
      ['gist protocol', { version: 'gist:1234567890abcdef' }],
      ['sourcehut protocol', { resolved: 'sourcehut:evil/repo' }],
    ] as const) {
      writeFileSync(
        join(root, 'package-lock.json'),
        JSON.stringify({
          lockfileVersion: 3,
          packages: {
            '': { name: 'shorthand-root', version: '1.0.0' },
            'node_modules/evil': pkgEntry,
          },
        }),
      );
      const reason = checkOnlineInstallSafety(root, 'npm');
      expect(reason, `expected refusal for ${label}`).toBeTruthy();
      expect(reason).toContain('git');
    }

    // Positive control: workspace `link: true` (`packages/normal-ws`) + semver `npm:` alias MUST pass.
    writeFileSync(
      join(root, 'package-lock.json'),
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          '': { name: 'safe-root', version: '1.0.0' },
          'packages/normal-ws': { name: '@ws/normal', version: '1.0.0' },
          'node_modules/@ws/normal': {
            resolved: 'packages/normal-ws',
            link: true,
          },
          'node_modules/aliased': {
            version: 'npm:@scope/real@1.2.3',
            resolved: 'https://registry.npmjs.org/@scope/real/-/real-1.2.3.tgz',
          },
        },
      }),
    );
    expect(checkOnlineInstallSafety(root, 'npm')).toBeNull();
  });

  it('strips transitive file: -> file: local dependency manifests discovered through lockfile local packages', () => {
    const lockLocalDir = join(root, 'extra', 'layer-a');
    const transitiveDir = join(root, 'extra', 'layer-b');
    mkdirSync(lockLocalDir, { recursive: true });
    mkdirSync(transitiveDir, { recursive: true });

    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'transitive-root',
        version: '1.0.0',
        scripts: { build: 'echo build', test: 'echo test' },
      }),
    );
    writeFileSync(
      join(lockLocalDir, 'package.json'),
      JSON.stringify({
        name: 'layer-a',
        version: '1.0.0',
        dependencies: { 'layer-b': 'file:../layer-b' },
        scripts: { prepare: 'echo layer-a-prepare' },
      }),
    );
    const layerBRaw = JSON.stringify(
      {
        name: 'layer-b',
        version: '1.0.0',
        scripts: { prepare: 'echo layer-b-prepare' },
      },
      null,
      2,
    );
    writeFileSync(join(transitiveDir, 'package.json'), layerBRaw);
    writeFileSync(
      join(root, 'package-lock.json'),
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          '': { name: 'transitive-root', version: '1.0.0' },
          'extra/layer-a': { name: 'layer-a', version: '1.0.0' },
        },
      }),
    );

    let layerBHasScriptsInPhase1 = true;
    const report = npmToolchainAdapter.run({
      root,
      changedFiles: ['src/a.ts'],
      timeout: 30,
      install: true,
      isolateInstallScriptsOffline: true,
      exec: (cmd) => {
        if (cmd.includes('--ignore-scripts')) {
          layerBHasScriptsInPhase1 =
            'scripts' in
            (JSON.parse(
              readFileSync(join(transitiveDir, 'package.json'), 'utf8'),
            ) as Record<string, unknown>);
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
    expect(layerBHasScriptsInPhase1).toBe(false);
    expect(readFileSync(join(transitiveDir, 'package.json'), 'utf8')).toBe(
      layerBRaw,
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

  it('skips offline rebuild when Phase 1 fails or times out without leaving a complete tree (R3-4, R3-8)', () => {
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

    // R3-4: Phase 1 timeout branch MUST discard partial `node_modules` and use
    // the timeout framing rather than the generic install failure message.
    const timeoutSeen: string[] = [];
    const timeoutReport = npmToolchainAdapter.run({
      root,
      changedFiles: ['src/index.ts'],
      timeout: 30,
      install: true,
      isolateInstallScriptsOffline: true,
      exec: (cmd) => {
        timeoutSeen.push(cmd);
        mkdirSync(join(root, 'node_modules'), { recursive: true });
        writeFileSync(join(root, 'node_modules', '.package-lock.json'), '{}');
        return {
          command: cmd,
          exitCode: null,
          seconds: 30,
          timedOut: true,
          output: 'timed out mid-install',
        };
      },
    });
    expect(timeoutSeen).toEqual([
      'npm ci --no-audit --no-fund --ignore-scripts',
    ]);
    expect(timeoutReport.ok).toBe(false);
    expect(timeoutReport.note).toContain('ran out of time');
    expect(existsSync(join(root, 'node_modules'))).toBe(false);

    // R3-8: split pnpm Phase 1 (`pnpm fetch`) failing on a warm worktree MUST
    // report ok=false WITHOUT deleting pre-existing `node_modules/.modules.yaml`.
    rmSync(join(root, 'package-lock.json'), { force: true });
    writeFileSync(join(root, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
    mkdirSync(join(root, 'node_modules'), { recursive: true });
    writeFileSync(join(root, 'node_modules', '.modules.yaml'), 'warm\n');
    const pnpmFetchSeen: string[] = [];
    const pnpmFetchFail = npmToolchainAdapter.run({
      root,
      changedFiles: ['src/index.ts'],
      timeout: 30,
      install: true,
      isolateInstallScriptsOffline: true,
      exec: (cmd) => {
        pnpmFetchSeen.push(cmd);
        return {
          command: cmd,
          exitCode: 1,
          seconds: 1,
          timedOut: false,
          output: 'registry 503',
        };
      },
    });
    expect(pnpmFetchSeen).toEqual([
      'corepack pnpm fetch --ignore-scripts --ignore-pnpmfile --reporter=append-only',
    ]);
    expect(pnpmFetchFail.ok).toBe(false);
    expect(pnpmFetchFail.note).toContain('Online dependency fetch');
    expect(existsSync(join(root, 'node_modules', '.modules.yaml'))).toBe(true);
  });

  it('fails closed on unwritable manifest during strip and on restoration failure after Phase 1 (R3-2), and accepts in-tree ..vendor directories (R3-12)', () => {
    // 1. R3-12: in-tree directory whose name starts with `..` (e.g. `..vendor`)
    // MUST NOT be misclassified as escaping `root`.
    const dotDotWs = join(root, '..vendor');
    mkdirSync(join(dotDotWs, 'src'), { recursive: true });
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'r3-2-12-root',
        version: '1.0.0',
        private: true,
        workspaces: ['..vendor'],
        scripts: { build: 'echo build', test: 'echo test' },
      }),
    );
    const dotDotRaw = JSON.stringify({
      name: '@test/dotdot',
      version: '1.0.0',
      scripts: { prepare: 'echo dotdot', build: 'echo b', test: 'echo t' },
    });
    writeFileSync(join(dotDotWs, 'package.json'), dotDotRaw);
    writeFileSync(
      join(root, 'package-lock.json'),
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          '': { name: 'r3-2-12-root', version: '1.0.0' },
          '..vendor': { name: '@test/dotdot', version: '1.0.0' },
        },
      }),
    );
    let dotDotHasScriptsInPhase1 = true;
    const dotDotReport = npmToolchainAdapter.run({
      root,
      changedFiles: ['..vendor/src/a.ts'],
      timeout: 30,
      install: true,
      isolateInstallScriptsOffline: true,
      exec: (cmd) => {
        if (cmd.includes('--ignore-scripts')) {
          dotDotHasScriptsInPhase1 =
            'scripts' in
            (JSON.parse(
              readFileSync(join(dotDotWs, 'package.json'), 'utf8'),
            ) as Record<string, unknown>);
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
    expect(dotDotReport.ok).toBe(true);
    expect(dotDotHasScriptsInPhase1).toBe(false);
    expect(readFileSync(join(dotDotWs, 'package.json'), 'utf8')).toBe(
      dotDotRaw,
    );
    rmSync(join(root, 'node_modules'), { recursive: true, force: true });

    // Skip chmod-based EACCES assertions only when running as root (uid 0).
    if (process.getuid?.() !== 0) {
      // 2a. Verify R5 Finding 1 (M9): a read-only (`0444`) manifest inside a
      // writable (`0755`) directory MUST succeed via atomic temp+rename (never
      // throwing `EACCES` from an in-place `writeFileSync`), strip `scripts`
      // during Phase 1, run install once, and restore both manifests
      // byte-for-byte with `0444` permissions preserved.
      const roWs = join(root, 'packages', 'ro-ws');
      mkdirSync(join(roWs, 'src'), { recursive: true });
      const rootManifestRaw = JSON.stringify({
        name: 'r3-2-root',
        version: '1.0.0',
        private: true,
        workspaces: ['packages/*'],
        scripts: { prepare: 'echo root-prep', build: 'echo b', test: 'echo t' },
      });
      writeFileSync(join(root, 'package.json'), rootManifestRaw);
      const roManifestRaw = JSON.stringify({
        name: '@test/ro-ws',
        version: '1.0.0',
        scripts: { prepare: 'echo ro-prep', build: 'echo b', test: 'echo t' },
      });
      writeFileSync(join(roWs, 'package.json'), roManifestRaw);
      writeFileSync(
        join(root, 'package-lock.json'),
        JSON.stringify({
          lockfileVersion: 3,
          packages: {
            '': { name: 'r3-2-root', version: '1.0.0' },
            'packages/ro-ws': { name: '@test/ro-ws', version: '1.0.0' },
          },
        }),
      );
      chmodSync(join(roWs, 'package.json'), 0o444);
      let roHasScriptsInPhase1 = true;
      let phase1Calls = 0;
      try {
        const atomicReport = npmToolchainAdapter.run({
          root,
          changedFiles: ['packages/ro-ws/src/a.ts'],
          timeout: 30,
          install: true,
          isolateInstallScriptsOffline: true,
          exec: (cmd) => {
            if (cmd.includes('--ignore-scripts')) {
              phase1Calls++;
              roHasScriptsInPhase1 =
                'scripts' in
                (JSON.parse(
                  readFileSync(join(roWs, 'package.json'), 'utf8'),
                ) as Record<string, unknown>);
              mkdirSync(join(root, 'node_modules'), { recursive: true });
              writeFileSync(
                join(root, 'node_modules', '.package-lock.json'),
                '{}',
              );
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
        expect(atomicReport.ok).toBe(true);
        expect(phase1Calls).toBe(1);
        expect(roHasScriptsInPhase1).toBe(false);
        expect(readFileSync(join(root, 'package.json'), 'utf8')).toBe(
          rootManifestRaw,
        );
        expect(readFileSync(join(roWs, 'package.json'), 'utf8')).toBe(
          roManifestRaw,
        );
        expect(statSync(join(roWs, 'package.json')).mode & 0o777).toBe(0o444);
      } finally {
        chmodSync(join(roWs, 'package.json'), 0o644);
        rmSync(join(root, 'node_modules'), { recursive: true, force: true });
      }

      // 2b. R3-2a: unwritable workspace directory (`0555`) -> fail closed
      // BEFORE exec, naming the manifest, and restore root manifest byte-for-byte.
      chmodSync(join(roWs, 'package.json'), 0o444);
      chmodSync(roWs, 0o555);
      try {
        const execSpy = vi.fn();
        const unwritableReport = npmToolchainAdapter.run({
          root,
          changedFiles: ['packages/ro-ws/src/a.ts'],
          timeout: 30,
          install: true,
          isolateInstallScriptsOffline: true,
          exec: execSpy,
        });
        expect(unwritableReport.ok).toBe(false);
        expect(unwritableReport.note).toContain('packages/ro-ws/package.json');
        expect(unwritableReport.note).toContain('could not be rewritten');
        expect(execSpy).not.toHaveBeenCalled();
        expect(readFileSync(join(root, 'package.json'), 'utf8')).toBe(
          rootManifestRaw,
        );
        expect(readFileSync(join(roWs, 'package.json'), 'utf8')).toBe(
          roManifestRaw,
        );
      } finally {
        chmodSync(roWs, 0o755);
        chmodSync(join(roWs, 'package.json'), 0o644);
      }

      // 3. R3-2b: restoration fails after Phase 1 -> MUST NOT run Phase 2 and
      // MUST NOT write `.qwen-offline-scripts-complete`.
      const seenAfterRestoreFail: string[] = [];
      try {
        const restoreFailReport = npmToolchainAdapter.run({
          root,
          changedFiles: ['packages/ro-ws/src/a.ts'],
          timeout: 30,
          install: true,
          isolateInstallScriptsOffline: true,
          exec: (cmd) => {
            seenAfterRestoreFail.push(cmd);
            mkdirSync(join(root, 'node_modules'), { recursive: true });
            writeFileSync(
              join(root, 'node_modules', '.package-lock.json'),
              '{}',
            );
            // Make roWs read-only during Phase 1 so `restoreAll()` fails.
            chmodSync(roWs, 0o555);
            return {
              command: cmd,
              exitCode: 0,
              seconds: 1,
              timedOut: false,
              output: 'ok',
            };
          },
        });
        expect(restoreFailReport.ok).toBe(false);
        expect(restoreFailReport.note).toContain(
          'Failed to restore stripped manifest(s)',
        );
        expect(restoreFailReport.note).toContain('packages/ro-ws/package.json');
        expect(seenAfterRestoreFail).toEqual([
          'npm ci --no-audit --no-fund --ignore-scripts',
        ]);
        expect(
          existsSync(join(root, 'node_modules', OFFLINE_SCRIPTS_STAMP)),
        ).toBe(false);
        expect(npmInstallComplete(root)).toBe(false);
      } finally {
        chmodSync(roWs, 0o755);
      }
    }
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
