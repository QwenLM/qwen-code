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
import {
  type Config,
  getConfigHomeDir,
  type HookRunner,
} from '@qwen-code/core';
import { createQwenFramework } from '../framework-factory.js';
import { holdCliHistoryOwner, withHistoryOwners } from './history-owner.js';

vi.mock('@qwen-code/core', () => ({
  // framework-factory statically imports a transport that extends this class.
  ChatCompletionsTransport: class {},
  createCustomModelProviders: vi.fn(() => []),
  getConfigHomeDir: vi.fn(),
  HookRunner: class {},
  PluginManager: class {},
}));
vi.mock('@qwen-code/cli/framework', () => ({
  CommandAppFramework: class {},
  HeadlessAppFramework: class {},
  TuiAppFramework: class {},
  SdkAppFramework: class {},
  DaemonAppFramework: class {},
  RemoteWorkerAppFramework: class {},
}));
vi.mock('../acp/qwen-acp-app-framework.js', () => ({
  QwenAcpAppFramework: class {},
}));
vi.mock('./legacy-resume-plugin.js', () => ({
  LegacyResumeAppPlugin: class {},
}));

function temporaryHome() {
  const root = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-cli-owner-')),
  );
  const listeners = new Set(process.listeners('exit'));
  onTestFinished(() => {
    for (const listener of process.listeners('exit')) {
      if (!listeners.has(listener)) listener(0);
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

it.each([
  'command',
  'acp',
  'daemon',
  'sdk',
  'remoteWorker',
  'headless',
  'tui',
] as const)(
  'only claims a resolved single-session workspace at %s startup',
  async (mode) => {
    const root = temporaryHome();
    const workspaceRoot = path.join(root, 'project');
    vi.mocked(getConfigHomeDir).mockReturnValue(root);
    await createQwenFramework(
      new AbortController().signal,
      {} as Parameters<typeof createQwenFramework>[1],
      mode,
      { workspaceRoot, argv: {} } as Parameters<typeof createQwenFramework>[3],
    );
    if (mode === 'headless' || mode === 'tui') expectOwner(root, workspaceRoot);
    else expect(fs.readdirSync(root)).toEqual([]);
  },
);

it('hands startup over to each persistent session until its own disposal', () => {
  const root = temporaryHome();
  const start = path.join(root, 'startup');
  const project = path.join(root, 'project');
  vi.mocked(getConfigHomeDir).mockReturnValue(root);
  const runner = {} as HookRunner;
  const input = withHistoryOwners(
    {
      argv: {},
      createHookRunner: () => runner,
    } as Parameters<typeof createQwenFramework>[3],
    start,
  );
  const open = (projectRoot: string, persist = true) => {
    const onDispose = vi.fn();
    const config = {
      getSessionPersistence: () => persist,
      getBuiltinSessionContext: () => ({ projectRoot, onDispose }),
    } as unknown as Config;
    expect(input.createHookRunner!(config)).toBe(runner);
    return onDispose;
  };
  const startup = expectOwner(root, start);
  expect(open(project, false)).not.toHaveBeenCalled();
  expect(fs.existsSync(startup)).toBe(true);
  const first = open(project);
  expect(fs.existsSync(startup)).toBe(false);
  const claim = expectOwner(root, project);
  const second = open(project);
  const other = open(start);
  expect(fs.readdirSync(root)).toHaveLength(3);
  first.mock.calls[0][0]();
  expect(fs.existsSync(claim)).toBe(false);
  expectOwner(root, project);
  second.mock.calls[0][0]();
  expectOwner(root, start);
  other.mock.calls[0][0]();
  expect(fs.readdirSync(root)).toEqual([]);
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
