/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { getConfigHomeDir } from '@qwen-code/core';
import { createQwenFramework } from '../framework-factory.js';
import { holdCliHistoryOwner } from './history-owner.js';

vi.mock('@qwen-code/core', () => ({ getConfigHomeDir: vi.fn() }));
vi.mock('@qwen-code/cli/framework', () => ({
  CommandAppFramework: class {},
  HeadlessAppFramework: class {},
}));

function temporaryHome() {
  const root = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-cli-owner-')),
  );
  const listeners = new Set(process.listeners('exit'));
  onTestFinished(() => {
    for (const listener of process.listeners('exit')) {
      if (!listeners.has(listener)) process.off('exit', listener);
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

function sha256(value: string) {
  return createHash('sha256')
    .update(process.platform === 'win32' ? value.toLowerCase() : value)
    .digest('hex');
}

function expectedDomain() {
  let boot: string | null = null;
  let namespace: number | null = null;
  if (process.platform === 'linux') {
    try {
      boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      namespace = fs.statSync('/proc/self/ns/pid').ino;
    } catch {
      return 'unknown';
    }
  }
  return sha256(JSON.stringify([os.hostname(), boot, namespace]));
}

function expectOwner(root: string, cwd: string) {
  const key = sha256(cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  const name = fs
    .readdirSync(root)
    .find((entry) => entry.startsWith('.history-' + key + '.'));
  const match =
    /^\.history-[a-f0-9]{64}\.owner-([a-f0-9]{64}|unknown)-([1-9]\d*)-[a-zA-Z0-9]{6}$/.exec(
      name ?? '',
    );
  expect(match?.[2]).toBe(String(process.pid));
  expect(match?.[1]).toBe(expectedDomain());
  return path.join(root, name!);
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

it('claims both workspace paths and releases only its own directories on exit', () => {
  const root = temporaryHome();
  const real = path.join(root, 'project');
  const link = path.join(root, 'link');
  fs.mkdirSync(real);
  fs.symlinkSync(real, link, 'junction');
  const before = new Set(process.listeners('exit'));
  holdCliHistoryOwner(root, link);
  const plain = expectOwner(root, link);
  const canonical = expectOwner(root, real);
  fs.renameSync(canonical, canonical + '.old');
  fs.mkdirSync(canonical);
  for (const release of process.listeners('exit')) {
    if (!before.has(release)) release(0);
  }
  expect(fs.existsSync(plain)).toBe(false);
  expect(fs.statSync(canonical).isDirectory()).toBe(true);
});
