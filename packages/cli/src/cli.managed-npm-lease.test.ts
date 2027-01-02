/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Topic split from cli.test.ts (which is at the repository's test-file size
// ceiling): the managed-version lease the CLI bootstrap publishes. Only
// `qwen serve` acquired one before, so a live interactive session running an
// older version had no lease and the daemon pruner could delete the tree its
// next lazy import() reads.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCliEntry } from './cli.js';

const mocks = vi.hoisted(() => ({
  main: vi.fn(),
  tryRunServeFastPath: vi.fn(),
  installBundledChunkResolver: vi.fn(),
  initStartupProfiler: vi.fn(),
  initializeAcpStartupProfiler: vi.fn(),
  markAcpStartup: vi.fn(),
  initCpuProfiler: vi.fn(),
  installManagedNpmUpdate: vi.fn(),
  ensureProcessManagedNpmVersionLease: vi.fn(async () => null),
}));

vi.mock('./llm.js', () => ({ main: mocks.main }));
vi.mock('@qwen-code/serve/fast-path.js', () => ({
  tryRunServeFastPath: mocks.tryRunServeFastPath,
}));
vi.mock('./utils/bundled-chunk-resolver.js', () => ({
  installBundledChunkResolver: mocks.installBundledChunkResolver,
}));
vi.mock('@qwen-code/serve/support/utils/startupProfiler.js', () => ({
  initStartupProfiler: mocks.initStartupProfiler,
}));
vi.mock('./utils/acp-startup-profiler.js', () => ({
  initializeAcpStartupProfiler: mocks.initializeAcpStartupProfiler,
  markAcpStartup: mocks.markAcpStartup,
}));
vi.mock('./utils/cpuProfiler.js', () => ({
  initCpuProfiler: mocks.initCpuProfiler,
}));
vi.mock('./utils/managed-npm-update.js', () => ({
  installManagedNpmUpdate: mocks.installManagedNpmUpdate,
  ensureProcessManagedNpmVersionLease:
    mocks.ensureProcessManagedNpmVersionLease,
}));

const PIN_KEY = 'QWEN_CODE_MANAGED_NPM_PIN';

describe('CLI bootstrap managed-version lease', () => {
  let savedPin: string | undefined;
  let savedExitCode: typeof process.exitCode;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.tryRunServeFastPath.mockResolvedValue(false);
    savedPin = process.env[PIN_KEY];
    savedExitCode = process.exitCode;
    delete process.env[PIN_KEY];
  });

  afterEach(() => {
    process.exitCode = savedExitCode;
    if (savedPin === undefined) {
      delete process.env[PIN_KEY];
    } else {
      process.env[PIN_KEY] = savedPin;
    }
  });

  it('publishes the lease for a pinned CLI process', async () => {
    process.env[PIN_KEY] = JSON.stringify({
      bootstrap: '/repo/packages/cli/dist/index.js',
      version: '0.29.1',
      updateRoot: '/repo/updates/npm',
    });

    await runCliEntry([]);

    await vi.waitFor(() =>
      expect(mocks.ensureProcessManagedNpmVersionLease).toHaveBeenCalledOnce(),
    );
  });

  it('does not publish a lease for the short-lived version route', async () => {
    process.env[PIN_KEY] = JSON.stringify({
      bootstrap: '/repo/packages/cli/dist/index.js',
      version: '0.29.1',
      updateRoot: '/repo/updates/npm',
    });
    const stdout: string[] = [];
    const writeSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation((chunk) => {
        stdout.push(String(chunk));
        return true;
      });
    try {
      await runCliEntry(['--version']);
    } finally {
      writeSpy.mockRestore();
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mocks.ensureProcessManagedNpmVersionLease).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'no pin at all', pin: undefined },
    {
      label: 'plain npm install (null version)',
      pin: JSON.stringify({
        bootstrap: '/repo/packages/cli/dist/index.js',
        version: null,
      }),
    },
    { label: 'malformed pin', pin: '{not json' },
  ])(
    'does not load the update module without a pinned version ($label)',
    async ({ pin }) => {
      if (pin === undefined) {
        delete process.env[PIN_KEY];
      } else {
        process.env[PIN_KEY] = pin;
      }

      await runCliEntry([]);

      // Let the entry finish dispatching, then yield once more so a wrongly
      // started dynamic import would have resolved before the assertion.
      await vi.waitFor(() => expect(mocks.main).toHaveBeenCalled());
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(mocks.ensureProcessManagedNpmVersionLease).not.toHaveBeenCalled();
    },
  );
});
