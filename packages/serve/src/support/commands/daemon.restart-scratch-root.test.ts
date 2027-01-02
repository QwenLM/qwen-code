/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, realpathSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonDiscoveryRecord } from '../../daemon-discovery.js';
import {
  WorkspaceRegistrationStore,
  workspaceRegistrationId,
} from '../../workspace-registration-store.js';
import { buildDaemonRestartPlan, runDaemonRestart } from './daemon.js';

describe.each(['legacy', 'dual-track'])('%s restart scratch root', (mode) => {
  let dir: string;
  let storage: string;
  let root: string;
  let project: string;
  let other: string;
  let record: DaemonDiscoveryRecord;
  const run = vi.fn(
    (_command: string, _args: readonly string[], _env: NodeJS.ProcessEnv) => ({
      status: 0,
    }),
  );

  beforeEach(async () => {
    dir = realpathSync.native(await mkdtemp(join(tmpdir(), 'qwen-restart-')));
    vi.stubEnv('QWEN_RUNTIME_DIR', dir);
    vi.stubEnv('QWEN_HOME', dir);
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    run.mockReset();
    storage = join(dir, 'storage');
    root = join(storage, 'scratch');
    project = join(dir, 'project');
    other = join(dir, 'other');
    await mkdir(project);
    await mkdir(storage);
    record = {
      v: 1,
      pid: 5170,
      port: 4170,
      hostname: '127.0.0.1',
      url: 'http://127.0.0.1:4170',
      startedAt: '2026-10-19T00:00:00.000Z',
      auth: 'none',
      requireAuth: false,
      web: true,
      primaryWorkspace: project,
      startupWorkspaces: [project],
      workspaces: [project, other],
      scratchRoot: root,
      managedLocal:
        mode === 'dual-track'
          ? { enabled: true, dataDirectory: join(dir, 'managed') }
          : undefined,
    };
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  });

  async function restart(env: NodeJS.ProcessEnv = {}) {
    const plan = buildDaemonRestartPlan(record, {}, '/opt/qwen/index.js', [], {
      QWEN_HOME: dir,
      ...env,
    });
    expect(plan.error).toBeUndefined();
    expect(plan.workspaces).toEqual([project]);
    expect(plan.startArgs).not.toContain(other);
    return runDaemonRestart(record, plan, {
      run,
      hostedBy: () => false,
      validateWorkspaces: async () => undefined,
      validateManagedDatabase: async () => undefined,
      rejectsToken: async () => false,
      entries: () => [
        { path: join(dir, 'record.json'), record: { ...record, pid: 9999 } },
      ],
    });
  }

  it.each(['existing', 'missing'])(
    'replays a valid %s root without creating it',
    async (kind) => {
      await mkdir(other);
      if (kind === 'existing') await mkdir(root, { mode: 0o700 });
      run.mockImplementation(() => {
        expect(existsSync(root)).toBe(kind === 'existing');
        return { status: 0 };
      });
      await expect(restart()).resolves.toBe(0);
      expect(run.mock.calls.map((call) => call[1][2])).toEqual([
        'stop',
        'start',
      ]);
      const args = run.mock.calls[1][1];
      expect(args[args.indexOf('--scratch-root') + 1]).toBe(root);
      expect(args.filter((arg) => arg === '--workspace')).toHaveLength(1);
    },
  );

  it.each([true, false])(
    'refuses a startup workspace redirected into Conversations before stop (explicit root %s)',
    async (explicit) => {
      const conversations = join(dir, 'conversations');
      const target = join(conversations, 'project');
      await mkdir(conversations);
      await rename(project, target);
      await symlink(target, project, 'junction');
      record.conversationsDir = conversations;
      if (!explicit) delete record.scratchRoot;

      await expect(restart()).resolves.toBe(1);
      expect(run).not.toHaveBeenCalled();
      expect(process.stderr.write).toHaveBeenCalledWith(
        expect.stringMatching(/workspace .*reserved for Conversations/i),
      );
    },
  );

  it('uses the child environment even if the caller reserves the root', async () => {
    vi.stubEnv('QWEN_CONVERSATIONS_DIR', storage);
    const conversations = join(dir, 'child-conversations');
    await expect(
      restart({ QWEN_CONVERSATIONS_DIR: conversations }),
    ).resolves.toBe(0);
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1][2]['QWEN_CONVERSATIONS_DIR']).toBe(conversations);
  });

  it.each(['reserved', 'empty'])(
    'rejects a root with a %s Conversations environment before stop',
    async (kind) => {
      await expect(
        restart({ QWEN_CONVERSATIONS_DIR: kind === 'reserved' ? storage : '' }),
      ).resolves.toBe(1);
      expect(run).not.toHaveBeenCalled();
    },
  );

  async function writeRegistration(
    workspace: string,
    historyBindings?: Record<string, string>,
  ) {
    const store = new WorkspaceRegistrationStore(project, dir);
    await mkdir(dirname(store.filePath), { recursive: true });
    await writeFile(
      store.filePath,
      JSON.stringify({
        schemaVersion: 1,
        primaryWorkspace: project,
        workspaces: [workspace],
        historyBindings,
      }),
    );
  }

  describe.each(['record', 'registration store'])(
    'workspace restored from the %s',
    (source) => {
      async function registerChild(relativePath: string) {
        const child = join(root, relativePath);
        await mkdir(child, { mode: 0o700, recursive: true });
        if (source === 'record') {
          record.workspaces = [project, child];
        } else {
          record.workspaces = [project];
          await writeRegistration(child);
        }
        return child;
      }

      it('accepts a direct scratch child without replaying it as a startup workspace', async () => {
        const child = await registerChild('scratch-Ab3');
        await expect(restart()).resolves.toBe(0);
        expect(run.mock.calls.map((call) => call[1][2])).toEqual([
          'stop',
          'start',
        ]);
        const args = run.mock.calls[1][1];
        expect(args.filter((arg) => arg === '--workspace')).toHaveLength(1);
        expect(args[args.indexOf('--workspace') + 1]).toBe(project);
        expect(args).not.toContain(child);
      });

      it.each(['project', join('nested', 'scratch-Ab3')])(
        'rejects %s inside the scratch root before stop',
        async (relativePath) => {
          await registerChild(relativePath);
          await expect(restart()).resolves.toBe(1);
          expect(run).not.toHaveBeenCalled();
          expect(process.stderr.write).toHaveBeenCalledWith(
            expect.stringMatching(/scratch root.*conflict/i),
          );
        },
      );
    },
  );

  it('refuses before stopping if a restored workspace now contains the root', async () => {
    await symlink(storage, other, 'junction');
    await expect(restart()).resolves.toBe(1);
    expect(run).not.toHaveBeenCalled();
    expect(process.stderr.write).toHaveBeenCalledWith(
      expect.stringMatching(/scratch root.*conflict/i),
    );
  });

  it('skips nested, missing and Conversations-reserved registrations as on startup', async () => {
    const conversations = join(dir, 'conversations');
    await mkdir(conversations);
    const reserved = join(conversations, 'other');
    await symlink(storage, reserved, 'junction');
    record.workspaces = [project, dir, join(root, 'gone'), reserved];
    await expect(
      restart({ QWEN_CONVERSATIONS_DIR: conversations }),
    ).resolves.toBe(0);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('uses the current registrations and skips redirected history bindings', async () => {
    await writeRegistration(other);
    await symlink(storage, other, 'junction');
    record.workspaces = [project];
    await expect(restart()).resolves.toBe(1);
    expect(run).not.toHaveBeenCalled();

    await writeRegistration(other, {
      [workspaceRegistrationId(other)]: 'a'.repeat(64),
    });
    await expect(restart()).resolves.toBe(0);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('does not restore registrations when persistence is disabled', async () => {
    await symlink(storage, other, 'junction');
    await expect(
      restart({ QWEN_SERVE_NO_PERSISTENT_REGISTRATION: '1' }),
    ).resolves.toBe(0);
    expect(run).toHaveBeenCalledTimes(2);
  });
});
