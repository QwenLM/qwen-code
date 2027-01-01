/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { GlobalSettingsLayersSnapshot } from '@qwen-code/settings/config/settings.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createServeBackups } from './run-qwen-serve-backup.js';

const mocks = vi.hoisted(() => ({
  loadTargets: vi.fn(),
  createScheduler: vi.fn(),
  scheduler: { list: vi.fn(), start: vi.fn(), close: vi.fn() },
}));

vi.mock('./backup/owner-config.js', () => ({
  loadOwnerBackupTargets: mocks.loadTargets,
}));
vi.mock('./backup/targets.js', async (original) => ({
  ...(await original<typeof import('./backup/targets.js')>()),
  createBackupScheduler: mocks.createScheduler,
}));

let base: string;

beforeEach(async () => {
  base = await mkdtemp(
    path.join(await realpath(tmpdir()), 'serve-backup-life-'),
  );
  vi.clearAllMocks();
  mocks.loadTargets.mockResolvedValue([
    { id: 'disk', name: 'Disk', type: 'directory', intervalMinutes: 1 },
  ]);
  mocks.scheduler.list.mockReturnValue([{}]);
  mocks.scheduler.close.mockResolvedValue(undefined);
  mocks.createScheduler.mockReturnValue(mocks.scheduler);
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

async function makeInput(overrides: Record<string, unknown> = {}) {
  const qwenHome = path.join(base, 'home');
  const memory = path.join(base, 'memory');
  const session = path.join(base, 'session');
  for (const dir of [qwenHome, memory, session]) {
    await mkdir(dir, { recursive: true });
  }
  const layers = (fileName?: string) => ({
    settings: fileName ? { context: { fileName } } : {},
  });
  let resolveReady!: () => void;
  const readyPromise = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });
  const deferred = { promise: readyPromise, resolve: resolveReady };
  return {
    input: {
      core: {
        Storage: { getGlobalQwenDir: () => qwenHome },
        getMemoryBaseDir: () => memory,
      } as unknown as typeof import('./core-runtime.js'),
      globalSettings: {
        system: layers(),
        user: layers(),
        systemDefaults: layers(),
      } as unknown as GlobalSettingsLayersSnapshot,
      conversationsRoot: path.join(base, 'conversations'),
      primarySessionRuntimeBaseDir: session,
      runtimeEffectiveEnv: {},
      boundWorkspace: path.join(base, 'ws1'),
      workspaceInputs: [
        { cwd: path.join(base, 'ws1') },
        { cwd: path.join(base, 'ws2') },
      ],
      runtimeReady: deferred.promise,
      warn: vi.fn(),
      ...overrides,
    },
    qwenHome,
    memory,
    session,
    deferred,
  };
}

it('is default-off and refuses non-loopback, hosted-harness or sandboxed modes', () => {
  expect(createServeBackups(undefined, '0.0.0.0', true, true)).toBeUndefined();
  for (const [host, hosted, sandbox] of [
    ['0.0.0.0', false, false],
    ['127.0.0.1', true, false],
    ['127.0.0.1', false, true],
  ] as const) {
    expect(() => createServeBackups('/cfg', host, hosted, sandbox)).toThrow(
      /--backup-config requires a local unsandboxed daemon/,
    );
  }
});

it('derives runtimeRoot from the primary session runtime and ignores any legacy history base', async () => {
  const { input, session } = await makeInput();
  const extra = { historyRuntimeBaseDir: path.join(base, 'unrelated') };
  const backups = createServeBackups('/cfg', '127.0.0.1', false, false)!;
  await backups.initialize({ ...input, ...extra });
  const roots = mocks.createScheduler.mock.calls[0]![1] as Record<
    string,
    string
  >;
  expect(roots['runtimeRoot']).toBe(session);
  expect(roots['sessionRoot']).toBe(session);
  await backups.close();
});

it('refuses missing active roots at startup and canonicalizes roots with symlinked ancestors', async () => {
  const missingMemory = path.join(base, 'missing-memory');
  const missing = await makeInput();
  (
    missing.input.core as unknown as { getMemoryBaseDir: () => string }
  ).getMemoryBaseDir = () => missingMemory;
  const first = createServeBackups('/cfg', '127.0.0.1', false, false)!;
  await expect(first.initialize(missing.input)).rejects.toThrow(/ENOENT/);
  expect(mocks.loadTargets).not.toHaveBeenCalled();

  const realMemory = path.join(base, 'real-memory');
  await mkdir(realMemory);
  const aliasParent = path.join(base, 'alias');
  await symlink(path.dirname(realMemory), aliasParent);
  const linked = await makeInput();
  linked.input.core.getMemoryBaseDir = () =>
    path.join(aliasParent, 'real-memory');
  const second = createServeBackups('/cfg', '127.0.0.1', false, false)!;
  await expect(second.initialize(linked.input)).resolves.toBeUndefined();
  await second.close();
});

it('requires sessionRoot to exist when any target enables session collection', async () => {
  const missingSession = path.join(base, 'absent-session');
  const { input } = await makeInput({
    primarySessionRuntimeBaseDir: missingSession,
  });
  mocks.loadTargets.mockResolvedValueOnce([
    {
      id: 'disk',
      name: 'Disk',
      type: 'directory',
      intervalMinutes: 1,
      includeSessions: true,
    },
  ]);
  const backups = createServeBackups('/cfg', '127.0.0.1', false, false)!;
  await expect(backups.initialize(input)).rejects.toThrow(/ENOENT/);
  expect(mocks.createScheduler).not.toHaveBeenCalled();
});

it.each(['qwenHome', 'memory', 'session'] as const)(
  'rejects a regular file as the active %s root before scheduling',
  async (root) => {
    const fixture = await makeInput();
    await rm(fixture[root], { recursive: true });
    await writeFile(fixture[root], 'not a directory');
    mocks.loadTargets.mockResolvedValue([{ includeSessions: true }]);
    const backups = createServeBackups('/cfg', '127.0.0.1', false, false)!;
    await expect(backups.initialize(fixture.input)).rejects.toThrow(
      /directory/,
    );
    expect(mocks.createScheduler).not.toHaveBeenCalled();
  },
);

it('allows an absent runtime without sessions but rejects a file where imported memory would be read', async () => {
  const { input, session } = await makeInput();
  await rm(session, { recursive: true });
  const backups = createServeBackups('/cfg', '127.0.0.1', false, false)!;
  await backups.initialize(input);
  await backups.close();

  await writeFile(session, 'file');
  const retry = createServeBackups('/cfg', '127.0.0.1', false, false)!;
  await expect(retry.initialize(input)).rejects.toThrow(/directory/);
});

it('rejects when global settings are unavailable', async () => {
  const { input } = await makeInput({ globalSettings: undefined });
  const backups = createServeBackups('/cfg', '127.0.0.1', false, false)!;
  await expect(backups.initialize(input)).rejects.toThrow(
    /Cannot determine data roots/,
  );
});

it('passes all protected roots including managed, conversations, logs and secondary workspaces to exclusion', async () => {
  const managed = path.join(base, 'managed');
  const conversations = path.join(base, 'conversations');
  const logs = path.join(base, 'logs');
  await Promise.all([managed, conversations, logs].map((d) => mkdir(d)));
  const { input, memory } = await makeInput({
    managedRoot: managed,
    conversationsRoot: conversations,
    openaiLoggingDir: logs,
  });
  const backups = createServeBackups('/cfg', '127.0.0.1', false, false)!;
  await backups.initialize(input);
  expect(mocks.loadTargets).toHaveBeenCalledOnce();
  const [configFile, excluded] = mocks.loadTargets.mock.calls[0]!;
  expect(configFile).toBe('/cfg');
  for (const dir of [
    path.join(base, 'ws1'),
    path.join(base, 'ws2'),
    managed,
    conversations,
    logs,
    memory,
    path.join(memory, 'memories'),
  ]) {
    expect(excluded).toContain(dir);
  }
  expect(mocks.createScheduler.mock.calls[0]![1]).toMatchObject({
    managedRoot: managed,
    conversationsRoot: conversations,
    openaiLogRoots: [logs],
  });
  await backups.close();
});

it.each([undefined, '../override'])(
  'protects each workspace log directory with CLI override %s',
  async (override) => {
    const workspaceInputs = ['one', 'two'].map((name) => ({
      cwd: path.join(base, name, 'workspace'),
      openaiLoggingDir: '../logs',
    }));
    const { input } = await makeInput({
      workspaceInputs,
      openaiLoggingDir: override,
    });
    const backups = createServeBackups('/cfg', '127.0.0.1', false, false)!;
    await backups.initialize(input);
    const logs = ['one', 'two'].map((name) =>
      path.join(base, name, override ? 'override' : 'logs'),
    );
    expect(mocks.loadTargets.mock.calls[0]![1]).toEqual(
      expect.arrayContaining(logs),
    );
    expect(mocks.createScheduler.mock.calls[0]![1].openaiLogRoots).toEqual(
      logs,
    );
    await backups.close();
  },
);

it('ignores a workspace file named logs but protects a linked default log directory', async () => {
  const { input } = await makeInput();
  const [first, second] = input.workspaceInputs;
  const logs = path.join(base, 'logs');
  await mkdir(first!.cwd);
  await writeFile(path.join(first!.cwd, 'logs'), 'file');
  await mkdir(path.join(second!.cwd, 'logs'), { recursive: true });
  await mkdir(logs);
  await symlink(logs, path.join(second!.cwd, 'logs', 'openai'), 'dir');
  const backups = createServeBackups('/cfg', '127.0.0.1', false, false)!;
  await backups.initialize(input);
  const roots = mocks.createScheduler.mock.calls[0]![1].openaiLogRoots;
  expect(await Promise.all(roots.map((dir: string) => realpath(dir)))).toEqual([
    logs,
  ]);
  await backups.close();
});

it('applies context.fileName layer precedence', async () => {
  const layers = (fileName?: string | string[]) => ({
    settings: fileName === undefined ? {} : { context: { fileName } },
  });
  for (const [layer, expected] of [
    [
      {
        system: layers('SYS.md'),
        user: layers('U.md'),
        systemDefaults: layers('D.md'),
      },
      'SYS.md',
    ],
    [
      { user: layers(['U.md', 'CUSTOM.MD']), systemDefaults: layers('D.md') },
      ['U.md', 'CUSTOM.MD'],
    ],
    [{ systemDefaults: layers(['D1.md', 'D2.MD']) }, ['D1.md', 'D2.MD']],
  ] as Array<[Record<string, unknown>, string | string[]]>) {
    mocks.createScheduler.mockClear();
    const { input } = await makeInput({
      globalSettings: {
        system: layers(),
        user: layers(),
        systemDefaults: layers(),
        ...layer,
      },
    });
    const backups = createServeBackups('/cfg', '127.0.0.1', false, false)!;
    await backups.initialize(input);
    expect(mocks.createScheduler.mock.calls[0]![3]).toEqual(expected);
    await backups.close();
  }
});

it('warns on skipped schedules and starts only once after readiness unless already closed', async () => {
  mocks.scheduler.list.mockReturnValue([]);
  const { input, deferred } = await makeInput();
  const backups = createServeBackups('/cfg', '127.0.0.1', false, false)!;
  await backups.initialize(input);
  expect(input.warn).toHaveBeenCalledWith(
    'Invalid or duplicate backup schedules disabled',
  );
  expect(mocks.scheduler.start).not.toHaveBeenCalled();
  await backups.initialize(input);
  expect(mocks.loadTargets).toHaveBeenCalledOnce();
  deferred.resolve();
  await vi.waitFor(() => expect(mocks.scheduler.start).toHaveBeenCalledOnce());
  await backups.close();
  await backups.close();
  expect(mocks.scheduler.close).toHaveBeenCalled();

  mocks.createScheduler.mockClear();
  mocks.scheduler.start.mockClear();
  mocks.loadTargets.mockClear();
  const closedEarly = createServeBackups('/cfg', '127.0.0.1', false, false)!;
  const second = await makeInput();
  await closedEarly.close();
  await closedEarly.initialize(second.input);
  expect(mocks.loadTargets).not.toHaveBeenCalled();

  const neverStarts = createServeBackups('/cfg', '127.0.0.1', false, false)!;
  const third = await makeInput();
  await neverStarts.initialize(third.input);
  await neverStarts.close();
  third.deferred.resolve();
  await third.deferred.promise;
  await Promise.resolve();
  expect(mocks.scheduler.start).not.toHaveBeenCalled();
});
