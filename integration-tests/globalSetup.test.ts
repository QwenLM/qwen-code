/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setup, teardown } from './globalSetup.js';

it('isolates the Vitest worker and its children before local setup', () => {
  const scratch = dirname(tmpdir());
  expect(basename(scratch)).toMatch(/^qwen-e2e-home-/);
  const home = join(scratch, 'home');
  expect(homedir()).toBe(home);
  expect(process.env['HOME']).toBe(home);
  expect(process.env['QWEN_HOME']).toBe(join(home, '.qwen'));
  expect(process.env['QWEN_RUNTIME_DIR']).toBe(join(scratch, 'runtime'));
  expect(process.env['QWEN_CODE_MEMORY_BASE_DIR']).toBeUndefined();
  execFileSync(process.execPath, [
    '-e',
    `const assert = require('node:assert/strict');
     const { join } = require('node:path');
     const home = join(process.argv[1], 'home');
     assert.equal(process.env.HOME, home);
     assert.equal(process.env.QWEN_HOME, join(home, '.qwen'));
     assert.equal(process.env.QWEN_RUNTIME_DIR, join(process.argv[1], 'runtime'));`,
    scratch,
  ]);
});

describe('globalSetup isolation', () => {
  let root: string;
  let host: string;
  let pinned: string;
  let runtime: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'qwen-globalsetup-test-'));
    host = join(root, 'host');
    pinned = join(root, 'pinned');
    runtime = join(root, 'runtime');
    await mkdir(join(host, '.qwen'), { recursive: true });
    await mkdir(pinned);
    await mkdir(runtime);
    vi.stubEnv('HOME', host);
    vi.stubEnv('USERPROFILE', host);
    vi.stubEnv('QWEN_HOME', pinned);
    vi.stubEnv('QWEN_RUNTIME_DIR', runtime);
    vi.stubEnv('TMPDIR', root);
    vi.stubEnv('TMP', root);
    vi.stubEnv('TEMP', root);
    vi.stubEnv('KEEP_OUTPUT', 'false');
    vi.stubEnv('QWEN_CODE_MODELS_DEV_REFRESH', 'on');
    vi.stubEnv('QWEN_USAGE_STATISTICS_ENABLED', 'true');
  });

  afterEach(async () => {
    await teardown();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  it.each([undefined, '0'])(
    'keeps Playwright browser lookup stable with PLAYWRIGHT_BROWSERS_PATH=%s',
    async (configured) => {
      vi.stubEnv('PLAYWRIGHT_BROWSERS_PATH', configured);
      for (const key of [
        'XDG_CACHE_HOME',
        'LOCALAPPDATA',
        'npm_config_playwright_browsers_path',
        'npm_package_config_playwright_browsers_path',
      ]) {
        vi.stubEnv(key, undefined);
      }
      const chromiumPath = () =>
        execFileSync(
          process.execPath,
          [
            '-e',
            "process.stdout.write(require('playwright').chromium.executablePath())",
          ],
          { encoding: 'utf8' },
        );
      const before = chromiumPath();
      await setup();
      expect(homedir()).not.toBe(host);
      expect(chromiumPath()).toBe(before);
      await teardown();
      expect(process.env['PLAYWRIGHT_BROWSERS_PATH']).toBe(configured);
    },
  );

  it('shares a relative temp directory with children in other working directories', async () => {
    for (const key of ['TMPDIR', 'TEMP', 'TMP']) vi.stubEnv(key, '.');
    await setup();
    const temp = tmpdir();
    execFileSync(
      process.execPath,
      [
        '-e',
        `const file = require('node:path').join(require('node:os').tmpdir(), 'marker');
         require('node:fs').writeFileSync(file, 'child');`,
      ],
      { cwd: host },
    );
    expect(await readFile(join(temp, 'marker'), 'utf8')).toBe('child');
    await teardown();
    expect(existsSync(temp)).toBe(false);
  });

  it('isolates inherited auto-memory in child processes and restores the override', async () => {
    const base = join(host, 'memory-base');
    await mkdir(base);
    await writeFile(join(base, 'sentinel'), 'host');
    vi.stubEnv('QWEN_CODE_MEMORY_BASE_DIR', base);
    await setup();
    const runtime = process.env['QWEN_RUNTIME_DIR']!;
    execFileSync(process.execPath, [
      '-e',
      `const base = process.env.QWEN_CODE_MEMORY_BASE_DIR || process.env.QWEN_RUNTIME_DIR;
       require('node:assert/strict').equal(base, process.argv[1]);
       require('node:fs').writeFileSync(require('node:path').join(base, 'sentinel'), 'child');`,
      runtime,
    ]);
    expect(await readFile(join(base, 'sentinel'), 'utf8')).toBe('host');
    expect(await readFile(join(runtime, 'sentinel'), 'utf8')).toBe('child');
    expect(process.env['QWEN_CODE_MEMORY_BASE_DIR']).toBeUndefined();
    await teardown();
    expect(process.env['QWEN_CODE_MEMORY_BASE_DIR']).toBe(base);
    expect(existsSync(runtime)).toBe(false);
    expect(await readFile(join(base, 'sentinel'), 'utf8')).toBe('host');
  });

  it('isolates inherited paths and preserves concurrent host memory edits', async () => {
    const memory = join(pinned, 'QWEN.md');
    await writeFile(memory, 'original');
    await writeFile(join(runtime, 'sentinel'), 'host');
    await setup();

    const home = process.env['HOME']!;
    const qwenHome = process.env['QWEN_HOME']!;
    const runRuntime = process.env['QWEN_RUNTIME_DIR']!;
    const temp = tmpdir();
    expect(homedir()).toBe(home);
    expect(qwenHome).toBe(join(home, '.qwen'));
    expect(process.env['QWEN_CODE_MODELS_DEV_REFRESH']).toBe('off');
    expect(process.env['QWEN_USAGE_STATISTICS_ENABLED']).toBe('false');
    for (const dir of [home, qwenHome, runRuntime, temp]) {
      expect(dir.startsWith(join(root, 'qwen-e2e-home-'))).toBe(true);
      await writeFile(join(dir, 'sentinel'), 'test');
    }
    await writeFile(join(qwenHome, 'QWEN.md'), 'test');
    await writeFile(memory, 'concurrent');
    await teardown();

    expect(homedir()).toBe(host);
    expect(process.env['QWEN_HOME']).toBe(pinned);
    expect(process.env['QWEN_RUNTIME_DIR']).toBe(runtime);
    expect(process.env['QWEN_CODE_MEMORY_BASE_DIR']).toBeUndefined();
    expect(process.env['QWEN_CODE_MODELS_DEV_REFRESH']).toBe('on');
    expect(process.env['QWEN_USAGE_STATISTICS_ENABLED']).toBe('true');
    expect(tmpdir()).toBe(root);
    expect((await readdir(root)).sort()).toEqual(['host', 'pinned', 'runtime']);
    expect(await readFile(memory, 'utf8')).toBe('concurrent');
    expect(await readFile(join(runtime, 'sentinel'), 'utf8')).toBe('host');
    expect(await readdir(join(host, '.qwen'))).toEqual([]);
  });

  it.each(['true', undefined])(
    'does not import host files with CI=%s',
    async (ci) => {
      vi.stubEnv('CI', ci);
      vi.stubEnv('QWEN_HOME', undefined);
      vi.stubEnv('QWEN_RUNTIME_DIR', undefined);
      const config = join(host, '.qwen');
      await writeFile(join(config, 'settings.json'), '{}');
      await writeFile(join(config, 'oauth_creds.json'), 'sentinel');
      await setup();
      expect(await readdir(process.env['QWEN_HOME']!)).toEqual([]);
      await writeFile(join(config, 'QWEN.md'), 'new');
      await teardown();
      expect(await readFile(join(config, 'QWEN.md'), 'utf8')).toBe('new');
      expect(process.env['QWEN_HOME']).toBeUndefined();
      expect(process.env['QWEN_RUNTIME_DIR']).toBeUndefined();
    },
  );

  it('leaves stale scratch directories and other runs alone', async () => {
    const stale = join(root, 'qwen-e2e-home-acp-stale');
    await mkdir(stale);
    await utimes(stale, 1, 1);
    vi.stubEnv('QWEN_HOME', undefined);
    await setup();
    const outputs = [
      process.env['INTEGRATION_TEST_FILE_DIR']!,
      process.env['E2E_TEST_FILE_DIR']!,
    ];
    const parent = dirname(outputs[0]);
    const siblings: string[] = [];
    try {
      for (const prefix of ['0-', 'sdk-e2e-0-']) {
        for (let i = 0; i < 6; i++) {
          siblings.push(await mkdtemp(join(parent, prefix)));
        }
      }
      await teardown();
      await setup();
      await teardown();
      for (const dir of outputs) expect(existsSync(dir)).toBe(false);
      for (const dir of [stale, ...siblings])
        expect(existsSync(dir)).toBe(true);
    } finally {
      for (const dir of siblings)
        await rm(dir, { recursive: true, force: true });
    }
  });

  it('warns without failing teardown when scratch cleanup fails', async () => {
    const parent = join(root, 'temp');
    await mkdir(parent);
    for (const key of ['TMPDIR', 'TEMP', 'TMP']) vi.stubEnv(key, parent);
    await setup();
    const scratch = dirname(tmpdir());
    // Force ENOTDIR deterministically, even when running as root.
    await rename(parent, join(root, 'moved'));
    await writeFile(parent, 'not a directory');
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(teardown()).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledWith(
        `Warning: could not remove ${scratch}:`,
        expect.anything(),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('keeps only the requested outputs, even after a second teardown', async () => {
    vi.stubEnv('KEEP_OUTPUT', 'true');
    await setup();
    const scratch = dirname(tmpdir());
    const outputs = [
      process.env['INTEGRATION_TEST_FILE_DIR']!,
      process.env['E2E_TEST_FILE_DIR']!,
    ];
    try {
      await teardown();
      vi.stubEnv('KEEP_OUTPUT', 'false');
      await teardown();
      expect(existsSync(scratch)).toBe(false);
      for (const dir of outputs) expect(existsSync(dir)).toBe(true);
    } finally {
      for (const dir of outputs)
        await rm(dir, { recursive: true, force: true });
    }
  });
});
