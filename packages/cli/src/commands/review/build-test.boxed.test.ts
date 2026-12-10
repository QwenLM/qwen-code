/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run, runBuildTest } from './build-test.js';
import {
  CONTAINER_COREPACK_HOME,
  CONTAINER_HOME,
  EPHEMERAL_COREPACK_HOME,
  containerCommandEnv,
} from './lib/sandboxed-exec.js';

// `run()` on its boxed branch: a sandboxed review is how `/review` runs a
// PR's own commands, and no runtime is needed to see the argv it is handed.
const mocks = vi.hoisted(() => ({
  spawnSync: vi.fn(),
  mountRoot: '',
  verdict: { kind: 'container', runtime: 'docker' } as
    | { kind: 'container'; runtime: 'docker' }
    | { kind: 'bwrap'; bwrapPath: string },
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    default: { ...actual, spawnSync: mocks.spawnSync },
    spawnSync: mocks.spawnSync,
  };
});

vi.mock('./lib/sandboxed-exec.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./lib/sandboxed-exec.js')>();
  return {
    ...actual,
    sandboxVerdict: () => mocks.verdict,
    mountRootFor: () => mocks.mountRoot,
    containerPathFor: () => '/workspace/review-pr-9',
    runtimeIsRootless: () => false,
    reviewSandboxImage: () => 'example/image:tag',
  };
});

describe('run (boxed): the declared heap reaches the container', () => {
  let root: string;
  beforeEach(() => {
    mocks.verdict = { kind: 'container', runtime: 'docker' };
    root = mkdtempSync(join(tmpdir(), 'bt-boxed-'));
    mocks.mountRoot = root;
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'r',
        scripts: {
          build: 'cross-env NODE_OPTIONS="--max-old-space-size=6144" node b.js',
        },
      }),
    );
    mocks.spawnSync.mockReset();
    // The host asks npm for the tree's own node-options; the runtime runs
    // the command.
    mocks.spawnSync.mockImplementation((file: string) => ({
      status: 0,
      signal: null,
      stdout:
        file === 'npm'
          ? '--require=/w/preload.cjs --max-old-space-size=512\n'
          : '',
      stderr: '',
    }));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const callsOf = (file: string): unknown[][] =>
    mocks.spawnSync.mock.calls.filter((c) => c[0] === file);
  const envEntries = (): string[] => {
    const args = callsOf('docker')[0]![1] as string[];
    return args.filter((_, i) => args[i - 1] === '--env');
  };

  it('hands a build and an install the heap, and a test none', () => {
    for (const kind of ['build', 'install'] as const) {
      mocks.spawnSync.mockClear();
      run('npm run build', root, 30_000, kind);
      expect(callsOf('docker')).toHaveLength(1);
      expect(envEntries()).toContain('NODE_OPTIONS=--max-old-space-size=6144');
      // The tree's own npm options, raised and kept whole.
      expect(envEntries()).toContain(
        'npm_config_node_options=--require=/w/preload.cjs --max-old-space-size=6144',
      );
    }
    mocks.spawnSync.mockClear();
    run('npm test', root, 30_000, 'test');
    expect(
      envEntries().some(
        (e) =>
          e.startsWith('NODE_OPTIONS=') ||
          e.startsWith('npm_config_node_options='),
      ),
    ).toBe(false);
  });

  it("asks npm what the container sees: the tree's .npmrc, no user or global file, no host variable", () => {
    vi.stubEnv('npm_config_node_options', '--max-old-space-size=700');
    vi.stubEnv('QWEN_BT_SECRET', 'host-secret');
    try {
      run('npm run build', root, 30_000, 'build');
      const [, args, opts] = callsOf('npm')[0]! as [
        string,
        string[],
        { cwd: string; env: NodeJS.ProcessEnv },
      ];
      expect(args.slice(0, 3)).toEqual(['config', 'get', 'node-options']);
      expect(args).toContain('--userconfig');
      expect(args).toContain('--globalconfig');
      expect(opts.cwd).toBe(root);
      // The container's own environment, where npm expands a `${VAR}` — and
      // of the host's, only what npm needs to start.
      const startup = ['path', 'pathext', 'systemroot', 'comspec'];
      const own = containerCommandEnv({
        tmpDir: root,
        kind: 'build',
        heapMb: 6144,
      }).map((e) => e.slice(0, e.indexOf('=')));
      expect(
        Object.keys(opts.env).filter((k) => !startup.includes(k.toLowerCase())),
      ).toEqual(expect.arrayContaining([...own, 'PWD']));
      expect(
        Object.keys(opts.env).every(
          (k) =>
            startup.includes(k.toLowerCase()) || own.includes(k) || k === 'PWD',
        ),
      ).toBe(true);
      expect(opts.env['PWD']).toBe('/workspace/review-pr-9');
      expect(opts.env['HOME']).toBe(CONTAINER_HOME);
      // A stand-in, so no preload runs on the host.
      expect(opts.env['NODE_OPTIONS']).not.toContain('--max-old-space-size');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('spawns bwrap with allowlist env, heap options, and clean PID-ns teardown on SIGKILL timeout', () => {
    mocks.verdict = { kind: 'bwrap', bwrapPath: '/usr/bin/bwrap' };
    vi.stubEnv('OPENAI_API_KEY', 'sk-secret-must-not-reach-bwrap');
    try {
      run('npm run build', root, 30_000, 'build');
      const bwrapCalls = callsOf('/usr/bin/bwrap');
      expect(bwrapCalls).toHaveLength(1);
      const [, args, opts] = bwrapCalls[0]! as [
        string,
        string[],
        { env: NodeJS.ProcessEnv; killSignal: string },
      ];
      expect(args).toContain('--unshare-net');
      expect(args).toContain('--unshare-pid');
      expect(args).toContain('--die-with-parent');
      expect(opts.killSignal).toBe('SIGKILL');
      expect(opts.env['OPENAI_API_KEY']).toBeUndefined();
      expect(opts.env['HOME']).toBe(CONTAINER_HOME);
      expect(opts.env['NODE_OPTIONS']).toBe('--max-old-space-size=6144');
      expect(opts.env['npm_config_node_options']).toBe(
        '--require=/w/preload.cjs --max-old-space-size=6144',
      );

      // Timeout SIGKILL reports clean teardown (kernel reaps PID namespace)
      // without invoking docker/podman reap.
      mocks.spawnSync.mockReset();
      mocks.spawnSync.mockImplementation(() => ({
        status: null,
        signal: 'SIGKILL',
        error: Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }),
        stdout: '',
        stderr: '',
      }));
      const timedOut = run('npm test', root, 1_000, 'test');
      expect(timedOut.timedOut).toBe(true);
      expect(timedOut.teardownStatus).toBe('clean');
      expect(callsOf('docker')).toHaveLength(0);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('wires isolateInstallScriptsOffline for container runs: online --ignore-scripts under install then offline rebuild under build (R1-12)', () => {
    mocks.verdict = { kind: 'container', runtime: 'docker' };
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'container-twophase-fixture',
        version: '1.0.0',
        scripts: { build: 'echo build', test: 'echo test' },
      }),
    );
    writeFileSync(join(root, 'package-lock.json'), '{}');
    const planPath = join(root, 'plan.json');
    writeFileSync(
      planPath,
      JSON.stringify({
        pr: 12,
        head: 'h',
        base: 'b',
        mergeBase: 'b',
        isCrossRepository: false,
        authorAssociation: 'MEMBER',
        diffStat: { files: 1, added: 1, deleted: 0 },
        files: [{ path: 'src/a.ts', added: 1, deleted: 0, mode: '100644' }],
        worktree: root,
      }),
    );

    const seen: Array<{ cmd: string; kind: string | undefined }> = [];
    const report = runBuildTest({
      plan: planPath,
      worktree: root,
      out: join(root, 'out.json'),
      timeout: 30,
      install: true,
      buildOnly: false,
      exec: (cmd, _cwd, _timeoutMs, kind) => {
        seen.push({ cmd, kind });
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
    expect(report.executionBoundary?.backend).toBe('container');
    expect(seen.slice(0, 2)).toEqual([
      { cmd: 'npm ci --no-audit --no-fund --ignore-scripts', kind: 'install' },
      {
        cmd: 'npm rebuild --no-audit --no-fund && npm run prepare --if-present',
        kind: 'build',
      },
    ]);
  });

  it('creates a host-owned per-run corepackDir (RW on install, RO on build/test) and deletes it in finally (R2-6)', () => {
    mocks.verdict = { kind: 'container', runtime: 'docker' };
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'corepack-lifecycle-fixture',
        version: '1.0.0',
        scripts: { build: 'echo build', test: 'echo test' },
      }),
    );
    writeFileSync(join(root, 'package-lock.json'), '{}');
    const planPath = join(root, 'plan.json');
    writeFileSync(
      planPath,
      JSON.stringify({
        pr: 26,
        head: 'h',
        base: 'b',
        mergeBase: 'b',
        isCrossRepository: false,
        authorAssociation: 'MEMBER',
        diffStat: { files: 1, added: 1, deleted: 0 },
        files: [{ path: 'src/a.ts', added: 1, deleted: 0, mode: '100644' }],
        worktree: root,
      }),
    );

    const dockerArgvs: string[][] = [];
    mocks.spawnSync.mockImplementation((file: string, args?: string[]) => {
      if (file === 'npm') {
        return { status: 0, stdout: 'undefined\n', stderr: '' };
      }
      if (file === 'docker' && args) {
        dockerArgvs.push(args);
        const cmd = args[args.length - 1] ?? '';
        if (cmd.includes('--ignore-scripts')) {
          mkdirSync(join(root, 'node_modules'), { recursive: true });
          writeFileSync(join(root, 'node_modules', '.package-lock.json'), '{}');
        }
      }
      return { status: 0, stdout: 'ok', stderr: '' };
    });

    const report = runBuildTest({
      plan: planPath,
      worktree: root,
      out: join(root, 'out.json'),
      timeout: 30,
      install: true,
      buildOnly: false,
    });
    expect(report.ok).toBe(true);
    expect(dockerArgvs.length).toBeGreaterThanOrEqual(2);

    const extractCorepackVol = (argv: string[]): string | undefined =>
      argv.find((a) => a.includes(`:${CONTAINER_COREPACK_HOME}:`));
    const phase1Vol = extractCorepackVol(dockerArgvs[0]!);
    const phase2Vol = extractCorepackVol(dockerArgvs[1]!);
    expect(phase1Vol).toBeDefined();
    expect(phase2Vol).toBeDefined();
    expect(phase1Vol!.endsWith(`:${CONTAINER_COREPACK_HOME}:rw`)).toBe(true);
    expect(phase2Vol!.endsWith(`:${CONTAINER_COREPACK_HOME}:ro`)).toBe(true);
    const hostCorepackDir = phase1Vol!.slice(
      0,
      phase1Vol!.indexOf(`:${CONTAINER_COREPACK_HOME}:`),
    );
    expect(hostCorepackDir).not.toContain(mocks.mountRoot);
    // Cleanup in `finally` removed the host-owned directory after runBuildTest returned.
    expect(existsSync(hostCorepackDir)).toBe(false);
  });

  it('creates a host-owned per-run pnpmStageDir for pnpm repos (mounted on Phase 1 fetch & Phase 2 offline install, omitted on test, deleted in finally)', () => {
    mocks.verdict = { kind: 'container', runtime: 'docker' };
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'pnpm-stage-lifecycle-fixture',
        version: '1.0.0',
        scripts: { build: 'echo build', test: 'echo test' },
      }),
    );
    writeFileSync(join(root, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
    writeFileSync(join(root, '.pnpmfile.mjs'), 'export const hooks = {};\n');
    const planPath = join(root, 'plan.json');
    writeFileSync(
      planPath,
      JSON.stringify({
        pr: 27,
        head: 'h',
        base: 'b',
        mergeBase: 'b',
        isCrossRepository: false,
        authorAssociation: 'MEMBER',
        diffStat: { files: 1, added: 1, deleted: 0 },
        files: [{ path: 'src/a.ts', added: 1, deleted: 0, mode: '100644' }],
        worktree: root,
      }),
    );

    const dockerArgvs: string[][] = [];
    mocks.spawnSync.mockImplementation((file: string, args?: string[]) => {
      if (file === 'npm') {
        return { status: 0, stdout: 'undefined\n', stderr: '' };
      }
      if (file === 'docker' && args) {
        dockerArgvs.push(args);
        const cmd = args[args.length - 1] ?? '';
        if (cmd.includes('--offline')) {
          mkdirSync(join(root, 'node_modules'), { recursive: true });
          writeFileSync(join(root, 'node_modules', '.modules.yaml'), 'ok\n');
        }
      }
      return { status: 0, stdout: 'ok', stderr: '' };
    });

    const report = runBuildTest({
      plan: planPath,
      worktree: root,
      out: join(root, 'out.json'),
      timeout: 30,
      install: true,
      buildOnly: false,
    });
    expect(report.ok).toBe(true);
    expect(dockerArgvs.length).toBeGreaterThanOrEqual(4);

    // Phase 1: online `pnpm fetch --ignore-scripts --ignore-pnpmfile --store-dir /qwen-review-pnpm/store`
    expect(dockerArgvs[0]![dockerArgvs[0]!.length - 1]).toContain(
      'corepack pnpm fetch --ignore-scripts --ignore-pnpmfile --reporter=append-only --store-dir /qwen-review-pnpm/store',
    );
    expect(dockerArgvs[0]!).not.toContain('--network');
    // Phase 2: offline `pnpm install --frozen-lockfile --offline --store-dir /qwen-review-pnpm/store`
    expect(dockerArgvs[1]![dockerArgvs[1]!.length - 1]).toContain(
      'corepack pnpm install --frozen-lockfile --offline --reporter=append-only --store-dir /qwen-review-pnpm/store',
    );
    expect(dockerArgvs[1]!).toContain('--network');

    const pnpmVol = dockerArgvs[0]!.find((a) =>
      a.endsWith(':/qwen-review-pnpm:rw'),
    );
    expect(pnpmVol).toBeDefined();
    expect(dockerArgvs[1]!).toContain(pnpmVol);
    // Test command does NOT mount `/qwen-review-pnpm`.
    const testArgv = dockerArgvs[dockerArgvs.length - 1]!;
    expect(testArgv.some((a) => a.includes('/qwen-review-pnpm'))).toBe(false);

    const hostStageDir = pnpmVol!.slice(
      0,
      pnpmVol!.indexOf(':/qwen-review-pnpm:rw'),
    );
    expect(hostStageDir).not.toContain(mocks.mountRoot);
    expect(existsSync(hostStageDir)).toBe(false);
  });

  it('falls back to ephemeral COREPACK_HOME instead of throwing when TMPDIR is unwritable/missing (R2-4)', () => {
    mocks.verdict = { kind: 'container', runtime: 'docker' };
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'missing-tmpdir-fixture',
        version: '1.0.0',
        scripts: { build: 'echo build', test: 'echo test' },
      }),
    );
    const planPath = join(root, 'plan.json');
    writeFileSync(
      planPath,
      JSON.stringify({
        pr: 24,
        head: 'h',
        base: 'b',
        mergeBase: 'b',
        isCrossRepository: false,
        authorAssociation: 'MEMBER',
        diffStat: { files: 1, added: 1, deleted: 0 },
        files: [{ path: 'src/a.ts', added: 1, deleted: 0, mode: '100644' }],
        worktree: root,
      }),
    );

    vi.stubEnv('TMPDIR', join(root, 'definitely-missing-tmpdir'));
    try {
      const report = runBuildTest({
        plan: planPath,
        worktree: root,
        out: join(root, 'out.json'),
        timeout: 30,
        install: false,
        buildOnly: true,
      });
      expect(report.ok).toBe(true);
      const dockerCalls = callsOf('docker');
      expect(dockerCalls.length).toBeGreaterThanOrEqual(1);
      const dockerArgs = dockerCalls[0]![1] as string[];
      expect(dockerArgs).toContain(`COREPACK_HOME=${EPHEMERAL_COREPACK_HOME}`);
      expect(
        dockerArgs.some((a) => a.includes(`:${CONTAINER_COREPACK_HOME}:`)),
      ).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('refuses pnpm two-phase install fail-closed before Phase 1 when TMPDIR is missing/unwritable (R2-4)', () => {
    mocks.verdict = { kind: 'container', runtime: 'docker' };
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'pnpm-tmpdir-refusal-fixture',
        version: '1.0.0',
        scripts: { build: 'echo build', test: 'echo test' },
      }),
    );
    writeFileSync(join(root, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
    const planPath = join(root, 'plan.json');
    writeFileSync(
      planPath,
      JSON.stringify({
        pr: 28,
        head: 'h',
        base: 'b',
        mergeBase: 'b',
        isCrossRepository: false,
        authorAssociation: 'MEMBER',
        diffStat: { files: 1, added: 1, deleted: 0 },
        files: [{ path: 'src/a.ts', added: 1, deleted: 0, mode: '100644' }],
        worktree: root,
      }),
    );

    vi.stubEnv('TMPDIR', join(root, 'definitely-missing-pnpm-tmpdir'));
    try {
      const report = runBuildTest({
        plan: planPath,
        worktree: root,
        out: join(root, 'out.json'),
        timeout: 30,
        install: true,
        buildOnly: false,
      });
      expect(report.ok).toBe(false);
      expect(report.install).toBeNull();
      expect(report.note).toContain('pnpm staging directory');
      expect(report.note).toContain('TMPDIR');
      // Neither `pnpm fetch` nor `pnpm install --offline` ran inside Docker.
      expect(callsOf('docker')).toHaveLength(0);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
