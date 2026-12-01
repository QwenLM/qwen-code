/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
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
      'npm rebuild --no-audit --no-fund',
    );

    expect(lockfileInstallCommand('pnpm')).toBe(
      'corepack pnpm install --frozen-lockfile --reporter=append-only',
    );
    expect(lockfileInstallCommand('pnpm', { ignoreScripts: true })).toBe(
      'corepack pnpm install --frozen-lockfile --ignore-scripts --reporter=append-only',
    );
    expect(lockfileOfflineRebuildCommand('pnpm')).toBe(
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

  it('runs online --ignore-scripts under kind=install then offline rebuild under kind=build for npm and pnpm', () => {
    for (const [lockfile, marker, expectedInstall, expectedRebuild] of [
      [
        'package-lock.json',
        '.package-lock.json',
        'npm ci --no-audit --no-fund --ignore-scripts',
        'npm rebuild --no-audit --no-fund',
      ],
      [
        'pnpm-lock.yaml',
        '.modules.yaml',
        'corepack pnpm install --frozen-lockfile --ignore-scripts --reporter=append-only',
        'corepack pnpm rebuild -r --reporter=append-only',
      ],
    ] as const) {
      rmSync(join(root, 'package-lock.json'), { force: true });
      rmSync(join(root, 'pnpm-lock.yaml'), { force: true });
      rmSync(join(root, 'node_modules'), { recursive: true, force: true });
      writeFileSync(join(root, lockfile), '{}');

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
    }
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
    expect(report.timedOut).toContain('npm rebuild --no-audit --no-fund');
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
  });
});
