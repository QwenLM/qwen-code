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
      expect.stringContaining('Managed workspace paths changed since startup'),
    );
    expect(run).not.toHaveBeenCalled();
  } finally {
    stderr.mockRestore();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
