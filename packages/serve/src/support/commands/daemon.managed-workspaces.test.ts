/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { DaemonDiscoveryRecord } from '../../daemon-discovery.js';
import { validateManagedWorkspaces } from '../../managed-local-serve.js';
import { buildDaemonRestartPlan, runDaemonRestart } from './daemon.js';

it.skipIf(process.platform === 'win32')(
  'keeps the POSIX root when normalizing the leaf of /.',
  () => {
    expect(validateManagedWorkspaces(['/.'], true)).toEqual(['/']);
  },
);

it.skipIf(process.platform === 'win32')(
  'rejects a symbolic link hidden behind a trailing /. leaf',
  () => {
    const root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'replay-leaf-')),
    );
    try {
      fs.mkdirSync(path.join(root, 'a', 'sub'), { recursive: true });
      fs.mkdirSync(path.join(root, 'alias'));
      fs.symlinkSync(path.join(root, 'a', 'sub'), path.join(root, 'link'));
      fs.symlinkSync(path.join(root, 'alias'), path.join(root, 'a', 'alias'));
      expect(() =>
        validateManagedWorkspaces([`${root}/link/../alias/.`], true),
      ).toThrow(/symbolic link/u);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

it('replays explicit Managed paths on a successful restart without legacy validation', async () => {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'replay-ok-')),
  );
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  vi.stubEnv('QWEN_RUNTIME_DIR', root);
  try {
    const a = path.join(root, 'a');
    const b = path.join(root, 'b');
    const internal = path.join(root, 'workspaces');
    fs.mkdirSync(a);
    fs.mkdirSync(b);
    const record: DaemonDiscoveryRecord = {
      v: 1,
      pid: 6170,
      port: 4170,
      hostname: '127.0.0.1',
      url: 'http://127.0.0.1:4170',
      auth: 'bearer',
      startedAt: new Date().toISOString(),
      web: true,
      requireAuth: true,
      managedLocal: { enabled: true, dataDirectory: root, managedOnly: true },
      workspaces: [internal],
      primaryWorkspace: internal,
      startupWorkspaces: [internal],
      managedOnlyWorkspaces: [a, b],
    };
    const plan = buildDaemonRestartPlan(
      record,
      {},
      '/opt/qwen/index.js',
      [],
      {},
    );
    const run = vi.fn(() => ({ status: 0 }));
    const validateWorkspaces = vi.fn(async () => undefined);
    const validateManaged = vi.fn(async (entries: readonly string[]) =>
      validateManagedWorkspaces(entries, true),
    );
    const restarted = {
      ...record,
      pid: 9999,
      startedAt: new Date(Date.parse(record.startedAt) + 1000).toISOString(),
    };
    await expect(
      runDaemonRestart(record, plan, {
        run,
        entries: () => [{ path: '/tmp/daemon-4170.json', record: restarted }],
        hostedBy: () => false,
        validateWorkspaces,
        validateManagedWorkspaces: validateManaged,
        rejectsToken: async () => false,
      }),
    ).resolves.toBe(0);
    expect(validateWorkspaces).not.toHaveBeenCalled();
    expect(validateManaged).toHaveBeenCalledWith([a, b]);
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[0]).toEqual([plan.command, plan.stopArgs, plan.env]);
    expect(run.mock.calls[1]).toEqual([plan.command, plan.startArgs, plan.env]);
    expect(plan.startArgs?.slice(-5)).toEqual([
      '--managed-only',
      '--workspace',
      a,
      '--workspace',
      b,
    ]);
  } finally {
    stderr.mockRestore();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('refuses restart when a redirected workspace resolves to another recorded workspace', async () => {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'replay-collision-')),
  );
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  try {
    const a = path.join(root, 'a');
    const parent = path.join(root, 'parent');
    const b = path.join(parent, 'a');
    fs.mkdirSync(a);
    fs.mkdirSync(b, { recursive: true });
    const internal = path.join(root, 'workspaces');
    const record: DaemonDiscoveryRecord = {
      v: 1,
      pid: 6170,
      port: 4170,
      hostname: '127.0.0.1',
      url: 'http://127.0.0.1:4170',
      auth: 'bearer',
      startedAt: new Date().toISOString(),
      web: true,
      requireAuth: true,
      managedLocal: { enabled: true, dataDirectory: root, managedOnly: true },
      workspaces: [internal],
      primaryWorkspace: internal,
      startupWorkspaces: [internal],
      managedOnlyWorkspaces: [a, b],
    };
    const plan = buildDaemonRestartPlan(
      record,
      {},
      '/opt/qwen/index.js',
      [],
      {},
    );
    const run = vi.fn(() => ({ status: 0 }));
    fs.renameSync(parent, path.join(root, 'moved'));
    fs.symlinkSync(
      root,
      parent,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    await expect(
      runDaemonRestart(record, plan, {
        run,
        entries: () => [],
        hostedBy: () => false,
        validateWorkspaces: vi.fn(),
        rejectsToken: async () => false,
      }),
    ).resolves.toBe(1);
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining('Managed workspace paths changed since startup'),
    );
    expect(run).not.toHaveBeenCalled();
  } finally {
    stderr.mockRestore();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('replays only explicit Managed paths and refuses missing or redirected directories before stop', async () => {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'replay-')),
  );
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  try {
    const a = path.join(root, 'a');
    const parent = path.join(root, 'parent');
    const b = path.join(parent, 'b');
    fs.mkdirSync(a);
    fs.mkdirSync(b, { recursive: true });
    const internal = path.join(root, 'workspaces');
    const record: DaemonDiscoveryRecord = {
      v: 1,
      pid: 6170,
      port: 4170,
      hostname: '127.0.0.1',
      url: 'http://127.0.0.1:4170',
      auth: 'bearer',
      startedAt: new Date().toISOString(),
      web: true,
      requireAuth: true,
      managedLocal: { enabled: true, dataDirectory: root, managedOnly: true },
      workspaces: [internal],
      primaryWorkspace: internal,
      startupWorkspaces: [internal],
      managedOnlyWorkspaces: [a, b],
    };
    const plan = buildDaemonRestartPlan(
      record,
      {},
      '/opt/qwen/index.js',
      [],
      {},
    );
    expect(plan.workspaces).toEqual([a, b]);
    expect(plan.startArgs?.slice(-5)).toEqual([
      '--managed-only',
      '--workspace',
      a,
      '--workspace',
      b,
    ]);
    const run = vi.fn(() => ({ status: 0 }));
    const restart = (validateManagedDatabase?: () => Promise<void>) =>
      runDaemonRestart(record, plan, {
        run,
        validateManagedDatabase,
        entries: () => [],
        hostedBy: () => false,
        validateWorkspaces: vi.fn(),
        rejectsToken: async () => false,
      });
    expect(
      await restart(async () => {
        fs.renameSync(parent, path.join(root, 'moved'));
      }),
    ).toBe(1);
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining(b));
    expect(run).not.toHaveBeenCalled();
    stderr.mockClear();
    expect(await restart()).toBe(1);
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining(b));
    expect(run).not.toHaveBeenCalled();
    stderr.mockClear();
    fs.symlinkSync(path.join(root, 'moved'), parent, 'junction');
    expect(await restart()).toBe(1);
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining(
        `Managed workspace "${b}" now resolves to "${path.join(root, 'moved', 'b')}"`,
      ),
    );
    expect(run).not.toHaveBeenCalled();
  } finally {
    stderr.mockRestore();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
