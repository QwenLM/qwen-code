/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { getConfigHomeDir } from '@qwen-code/core';
import { createQwenFramework } from '../framework-factory.js';
import { getProjectHash, sanitizeLegacyCwd } from './legacy-paths.js';
import { holdCliHistoryOwner } from './history-owner.js';

vi.mock('@qwen-code/core', () => ({ getConfigHomeDir: vi.fn() }));
vi.mock('@qwen-code/cli/framework', () => ({
  CommandAppFramework: class {},
  HeadlessAppFramework: class {},
}));

function temporaryHome() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-cli-owner-'));
  const listeners = new Set(process.listeners('exit'));
  onTestFinished(() => {
    for (const listener of process.listeners('exit')) {
      if (!listeners.has(listener)) process.off('exit', listener);
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

function expectOwner(root: string, cwd: string) {
  const key = getProjectHash(sanitizeLegacyCwd(cwd));
  const name = fs
    .readdirSync(root)
    .find((entry) => entry.startsWith('.history-' + key + '.'));
  const match =
    /^\.history-[a-f0-9]{64}\.owner-([a-f0-9]{64}|unknown)-([1-9]\d*)-[a-zA-Z0-9]{6}$/.exec(
      name ?? '',
    );
  expect(match?.[2]).toBe(String(process.pid));
  if (
    process.platform !== 'linux' ||
    (fs.existsSync('/proc/sys/kernel/random/boot_id') &&
      fs.existsSync('/proc/self/ns/pid'))
  ) {
    expect(match?.[1]).not.toBe('unknown');
  }
}

it('publishes the plain workspace claim even if realpath fails', () => {
  const root = temporaryHome();
  const cwd = path.join(root, 'missing');
  holdCliHistoryOwner(root, cwd);
  expectOwner(root, cwd);
  expect(fs.existsSync(cwd)).toBe(false);
});

it('claims the configured home for a headless framework but skips commands', async () => {
  const root = temporaryHome();
  vi.mocked(getConfigHomeDir).mockReturnValue(root);
  const start = (mode: 'command' | 'headless') =>
    createQwenFramework(
      new AbortController().signal,
      {} as Parameters<typeof createQwenFramework>[1],
      mode,
      {} as Parameters<typeof createQwenFramework>[3],
    );
  await start('command');
  expect(fs.readdirSync(root)).toEqual([]);
  await start('headless');
  expectOwner(root, process.cwd());
});
