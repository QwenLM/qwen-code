/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Always-run boxed-path tests for `test-efficacy`'s `runProbeSuite` bwrap
// branch (R2-6): proves `runProbeSuite` hands `bwrap` the allowlisted
// `boxed.env` (never host credentials via `runtimeClientEnv`), runs offline
// with PID isolation, and records `'clean'` teardown on `SIGKILL` timeout
// without calling `reapContainer`.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CONTAINER_HOME } from './lib/sandboxed-exec.js';

const mocks = vi.hoisted(() => ({
  spawnSync: vi.fn(),
  mountRoot: '',
  probeTreePath: '',
  reapContainer: vi.fn(),
  verdict: { kind: 'bwrap', bwrapPath: '/usr/bin/bwrap' } as
    | { kind: 'bwrap'; bwrapPath: string }
    | { kind: 'container'; runtime: 'docker' },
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
    containerPathFor: () => mocks.probeTreePath,
    reapContainer: mocks.reapContainer,
  };
});

import { runProbeSuite } from './test-efficacy.js';
import { PROBE_REPORTER } from './test-efficacy-probe-reporter.js';
import { shellQuotePath } from './lib/shell-quote.js';

describe('test-efficacy runProbeSuite boxed bwrap branch (always-run, R2-6)', () => {
  let root: string;
  let probeTree: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'eff-boxed-'));
    const tmpDir = join(root, '.qwen', 'tmp');
    probeTree = join(tmpDir, 'review-pr-9-probe');
    const vitestDir = join(probeTree, 'node_modules', 'vitest');
    mkdirSync(vitestDir, { recursive: true });
    writeFileSync(
      join(vitestDir, 'package.json'),
      JSON.stringify({
        name: 'vitest',
        version: '3.0.0',
        bin: { vitest: 'cli.mjs' },
      }),
    );
    writeFileSync(join(vitestDir, 'cli.mjs'), 'export {};\n');

    mocks.mountRoot = tmpDir;
    mocks.probeTreePath = probeTree;
    mocks.verdict = { kind: 'bwrap', bwrapPath: '/usr/bin/bwrap' };
    mocks.spawnSync.mockReset();
    mocks.reapContainer.mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it('spawns bwrap with allowlisted env (stripping host secrets) and offline PID-isolated args', () => {
    vi.stubEnv('OPENAI_API_KEY', 'sk-efficacy-secret-must-not-leak');
    vi.stubEnv('GH_TOKEN', 'ghp_efficacy_secret_must_not_leak');

    const vitestJson = JSON.stringify({
      testResults: [
        {
          name: join(probeTree, 'src', 'a.test.ts'),
          status: 'passed',
          assertionResults: [{ status: 'passed', fullName: 'passes' }],
        },
      ],
    });
    mocks.spawnSync.mockReturnValue({
      status: 0,
      signal: null,
      stdout: vitestJson,
      stderr: '',
    });

    const out = runProbeSuite(probeTree, ['src/a.test.ts']);
    expect(out.perFile).toHaveLength(1);
    expect(out.perFile[0]?.verdict).toBe('inert');

    expect(mocks.spawnSync).toHaveBeenCalledTimes(1);
    const [file, args, opts] = mocks.spawnSync.mock.calls[0]! as [
      string,
      string[],
      { env: NodeJS.ProcessEnv; killSignal: string },
    ];
    expect(file).toBe('/usr/bin/bwrap');
    expect(args).toContain('--unshare-net');
    expect(args.at(-1)).toContain(
      `run --reporter=json ${shellQuotePath(PROBE_REPORTER)} 'src/a.test.ts'`,
    );
    expect(args).toContain('--unshare-pid');
    expect(args).toContain('--die-with-parent');
    expect(opts.killSignal).toBe('SIGKILL');
    expect(opts.env['HOME']).toBe(CONTAINER_HOME);
    expect(opts.env['OPENAI_API_KEY']).toBeUndefined();
    expect(opts.env['GH_TOKEN']).toBeUndefined();
    expect(mocks.reapContainer).not.toHaveBeenCalled();
  });

  it('records clean PID-namespace teardown on SIGKILL timeout without invoking reapContainer', () => {
    mocks.spawnSync.mockReturnValue({
      status: null,
      signal: 'SIGKILL',
      error: Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }),
      stdout: '',
      stderr: '',
    });

    const teardowns: string[] = [];
    expect(() =>
      runProbeSuite(
        probeTree,
        ['src/a.test.ts'],
        undefined,
        Date.now,
        probeTree,
        undefined,
        (status) => teardowns.push(status),
      ),
    ).toThrow();

    expect(teardowns).toEqual(['clean']);
    expect(mocks.reapContainer).not.toHaveBeenCalled();
  });

  it('canonicalises a symlinked dependencyRoot before farming node_modules under bwrap (R3-5)', () => {
    const depBase = mkdtempSync(join(tmpdir(), 'teff-dep-real-'));
    const depLinkDir = mkdtempSync(join(tmpdir(), 'teff-dep-link-'));
    try {
      const realDepRoot = realpathSync(depBase);
      mkdirSync(join(realDepRoot, 'node_modules', 'vitest'), {
        recursive: true,
      });
      writeFileSync(
        join(realDepRoot, 'node_modules', 'vitest', 'package.json'),
        JSON.stringify({
          name: 'vitest',
          version: '1.0.0',
          bin: { vitest: 'vitest.mjs' },
        }),
      );
      writeFileSync(
        join(realDepRoot, 'node_modules', 'vitest', 'vitest.mjs'),
        '#!/usr/bin/env node\n',
      );
      const symlinkedDepRoot = join(depLinkDir, 'dep-alias');
      symlinkSync(realDepRoot, symlinkedDepRoot);

      // Remove probeTree's own node_modules so `exposeDependencies` farms a
      // symlink pointing at `farmRoot/node_modules`.
      rmSync(join(probeTree, 'node_modules'), { recursive: true, force: true });

      let observedFarmTarget: string | undefined;
      mocks.spawnSync.mockImplementation(() => {
        const farmedPkgPath = join(probeTree, 'node_modules', 'vitest');
        if (lstatSync(farmedPkgPath).isSymbolicLink()) {
          observedFarmTarget = readlinkSync(farmedPkgPath);
        }
        return {
          status: 0,
          signal: null,
          error: undefined,
          stdout: JSON.stringify({
            success: true,
            testResults: [
              {
                name: join(probeTree, 'src', 'a.test.ts'),
                status: 'passed',
                assertionResults: [{ title: 't', status: 'passed' }],
              },
            ],
          }),
          stderr: '',
        };
      });

      const out = runProbeSuite(
        probeTree,
        ['src/a.test.ts'],
        undefined,
        Date.now,
        symlinkedDepRoot,
      );
      expect(out.perFile).toHaveLength(1);
      // Farm link target MUST resolve under canonical `realDepRoot`, never the
      // lexical `symlinkedDepRoot` spelling (which is outside bwrap's tmpDir mount).
      expect(observedFarmTarget).toBe(
        join(realDepRoot, 'node_modules', 'vitest'),
      );
      expect(observedFarmTarget).not.toContain(depLinkDir);
    } finally {
      rmSync(depBase, { recursive: true, force: true });
      rmSync(depLinkDir, { recursive: true, force: true });
    }
  });
});
