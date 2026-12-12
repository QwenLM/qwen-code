/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The darwin branch of the local-mount probe only runs on macOS, which PR CI
// never schedules, so its contract is pinned here against a stubbed /bin/df.
// Kept out of turn-readers.test.ts so that file's real-df case stays real.
const df = vi.hoisted(() => ({
  calls: [] as Array<{ file: string; args: string[]; options: unknown }>,
  warnings: [] as string[],
  failure: null as null | Record<string, unknown>,
}));

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFileSync: (file: string, args: string[], options: unknown) => {
    df.calls.push({ file, args, options });
    if (df.failure) throw Object.assign(new Error('df failed'), df.failure);
    return Buffer.from('');
  },
}));

vi.mock('../utils/debugLogger.js', () => ({
  createDebugLogger: () => ({
    warn: (...args: unknown[]) => df.warnings.push(args.join(' ')),
  }),
}));

const realPlatform = process.platform;
const tempDirs: string[] = [];

// The device cache is module state, so every case needs a fresh registry.
async function loadAsDarwin() {
  Object.defineProperty(process, 'platform', {
    value: 'darwin',
    configurable: true,
  });
  vi.resetModules();
  return await import('./turn-readers.js');
}

async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-darwin-probe-'));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  df.calls = [];
  df.warnings = [];
  df.failure = null;
});

afterEach(async () => {
  Object.defineProperty(process, 'platform', {
    value: realPlatform,
    configurable: true,
  });
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('darwin local-mount probe', () => {
  it('runs df -l once per device and caches the positive answer', async () => {
    const { supportsLocalExtensionTurnStore } = await loadAsDarwin();
    const root = await tempDir();
    const nested = path.join(root, 'extension-store');
    await fs.mkdir(nested);

    expect(supportsLocalExtensionTurnStore(root)).toBe(true);
    expect(supportsLocalExtensionTurnStore(nested)).toBe(true);
    expect(df.calls).toEqual([
      {
        file: '/bin/df',
        args: ['-l', root],
        options: { stdio: 'ignore', timeout: 2_000 },
      },
    ]);
  });

  it('caches a clean exit 1 as definitive without warning', async () => {
    const { supportsLocalExtensionTurnStore } = await loadAsDarwin();
    const root = await tempDir();
    df.failure = { status: 1 };

    expect(supportsLocalExtensionTurnStore(root)).toBe(false);
    expect(supportsLocalExtensionTurnStore(root)).toBe(false);
    expect(df.calls).toHaveLength(1);
    expect(df.warnings).toEqual([]);
  });

  it.each([
    ['a df timeout', { status: null, signal: 'SIGTERM' }],
    ['a missing /bin/df', { code: 'ENOENT' }],
    ['a denied exec', { code: 'EACCES' }],
  ])(
    'leaves %s inconclusive: re-probed and warned, never cached',
    async (_label, failure) => {
      const { supportsLocalExtensionTurnStore } = await loadAsDarwin();
      const root = await tempDir();
      df.failure = failure;

      expect(supportsLocalExtensionTurnStore(root)).toBe(false);
      expect(supportsLocalExtensionTurnStore(root)).toBe(false);
      expect(df.calls).toHaveLength(2);
      expect(df.warnings).toHaveLength(2);
      expect(df.warnings[0]).toContain('Local mount probe failed');
    },
  );

  it('recovers to a cached positive answer after an inconclusive probe', async () => {
    const { supportsLocalExtensionTurnStore } = await loadAsDarwin();
    const root = await tempDir();
    df.failure = { status: null, signal: 'SIGTERM' };

    expect(supportsLocalExtensionTurnStore(root)).toBe(false);
    df.failure = null;
    expect(supportsLocalExtensionTurnStore(root)).toBe(true);
    expect(supportsLocalExtensionTurnStore(root)).toBe(true);
    expect(df.calls).toHaveLength(2);
  });

  it('walks up to the nearest existing ancestor, so df never sees a missing path', async () => {
    const { supportsLocalExtensionTurnStore } = await loadAsDarwin();
    const root = await tempDir();

    expect(
      supportsLocalExtensionTurnStore(
        path.join(root, 'not-yet-created', 'extension-store'),
      ),
    ).toBe(true);
    expect(df.calls.map((call) => call.args)).toEqual([['-l', root]]);
  });

  it('admits, holds and releases turn readers on a local mount', async () => {
    const { assertNoExtensionTurnReaders, createExtensionTurnReader } =
      await loadAsDarwin();
    const root = await tempDir();

    const release = await createExtensionTurnReader(root);
    await expect(assertNoExtensionTurnReaders(root)).rejects.toMatchObject({
      code: 'extension_store_in_use',
    });
    await release();
    await expect(assertNoExtensionTurnReaders(root)).resolves.toBeUndefined();
    expect(df.calls.map((call) => call.args)).toEqual([['-l', root]]);
  });
});
