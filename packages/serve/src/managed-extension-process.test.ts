/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ManagedRuntimeLedger } from './managed-runtime-ledger.js';
import {
  ManagedExtensionProcessOwners,
  admittedManagedExtensionProcessMode,
  waitForManagedExtensionMembership,
} from './managed-extension-process.js';

// The Linux preread regressions below mock only the cgroup unit so a real
// child is spawned through the real start() attach path without a delegated
// cgroup root. Developer-mode tests never touch this module. The launch script
// is hoisted-mutable so the overflow case can write past the capture budget
// before acknowledging membership.
const cgroupMock = vi.hoisted(() => ({
  script:
    "require('fs').writeSync(3,'joined\\n');process.stdout.write('stdout-sentinel');process.stderr.write('stderr-sentinel');setInterval(()=>{},1000)",
}));
vi.mock('@qwen-code/qwen-code-core/hooks/hook-command-cgroup.js', () => {
  const unit = {
    launch: (executable: string, _args: string[], env: NodeJS.ProcessEnv) => ({
      executable,
      args: ['-e', cgroupMock.script],
      env,
    }),
    terminate: async () => {},
    waitForEmpty: async () => true,
    remove: () => {},
  };
  return { HookCommandCgroup: { create: () => unit, attach: () => unit } };
});

const developerProcessGroupsUnsupported =
  process.platform !== 'darwin' && process.platform !== 'linux';
const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

describe('ManagedExtensionProcessOwners', () => {
  it('admits the mode each platform runs, without substitution', () => {
    expect(
      admittedManagedExtensionProcessMode(
        'linux',
        'developer-process-group',
        true,
      ),
    ).toBe('developer-process-group');
    expect(
      admittedManagedExtensionProcessMode('darwin', 'linux-cgroup', true),
    ).toBeUndefined();
    expect(
      admittedManagedExtensionProcessMode(
        'developer-process-group',
        'developer-process-group',
        true,
      ),
    ).toBeUndefined();
  });

  it('does not silently substitute developer mode on unsupported hosts', () => {
    if (process.platform !== 'linux')
      expect(
        () => new ManagedExtensionProcessOwners('linux-cgroup', {}),
      ).toThrow('unavailable');
    expect(
      () => new ManagedExtensionProcessOwners('developer-process-group', {}),
    ).toThrow('unavailable');
  });

  it.skipIf(developerProcessGroupsUnsupported)(
    'stops changed Session owners while preserving retained MCP owners and sibling Sessions',
    async () => {
      const directory = await fs.mkdtemp(
        path.join(os.tmpdir(), 'extension-retained-'),
      );
      directories.push(directory);
      const ledger = ManagedRuntimeLedger.create({
        workFile: path.join(directory, 'ledger.json'),
        worker: {
          pid: process.pid,
          pgid: process.pid,
          incarnation: 'test',
          startedAt: Date.now(),
          groupOwned: false,
        },
      });
      const owners = new ManagedExtensionProcessOwners(
        'developer-process-group',
        { ledger, directory: path.join(directory, 'owners') },
      );
      const start = (sessionId: string) =>
        owners.start({
          sessionId,
          configRevision: 1,
          executable: process.execPath,
          args: ['-e', 'setInterval(()=>{},1000)'],
          env: {},
          cwd: directory,
        });
      try {
        const retained = await start('a');
        const changed = await start('a');
        const sibling = await start('b');
        const receipts = await owners.stopSession(
          'a',
          new Set([retained.ownerId]),
        );
        expect(receipts).toEqual([
          expect.objectContaining({
            ownerId: changed.ownerId,
            state: 'stopped',
          }),
        ]);
        expect(receipts.some((receipt) => receipt.coverage !== undefined)).toBe(
          false,
        );
        expect(await owners.hasLiveSessionOwners('a')).toBe(true);
        expect(
          await owners.hasLiveSessionOwners('a', new Set([retained.ownerId])),
        ).toBe(false);
        expect(await owners.hasLiveSessionOwners('b')).toBe(true);
        expect(retained.child.exitCode).toBeNull();
        expect(sibling.child.exitCode).toBeNull();
      } finally {
        await owners.stopAll();
      }
    },
  );

  it.skipIf(developerProcessGroupsUnsupported)(
    'persists zero-owner coverage and rejects a missing indexed owner after restart',
    async () => {
      const directory = await fs.mkdtemp(
        path.join(os.tmpdir(), 'extension-journal-'),
      );
      directories.push(directory);
      const ledger = ManagedRuntimeLedger.create({
        workFile: path.join(directory, 'ledger.json'),
        worker: {
          pid: process.pid,
          pgid: process.pid,
          incarnation: 'test',
          startedAt: Date.now(),
          groupOwned: false,
        },
      });
      const options = { ledger, directory: path.join(directory, 'owners') };
      const original = new ManagedExtensionProcessOwners(
        'developer-process-group',
        options,
      );
      await original.coverSession('root', 1);
      const resumed = new ManagedExtensionProcessOwners(
        'developer-process-group',
        options,
      );
      expect(await resumed.stopSession('root')).toEqual([
        expect.objectContaining({
          state: 'stopped',
          coverage: 'registered-owners',
          configRevision: 1,
          journalId: original.journalId,
        }),
      ]);
      await fs.writeFile(
        path.join(options.directory, '.owners.json'),
        JSON.stringify(['extension-aaaa']),
      );
      const damaged = new ManagedExtensionProcessOwners(
        'developer-process-group',
        options,
      );
      await expect(damaged.stopSession('root')).rejects.toThrow('missing');
    },
  );

  it.skipIf(developerProcessGroupsUnsupported)(
    'keeps working on another host once every original owner is stopped',
    async () => {
      const directory = await fs.mkdtemp(
        path.join(os.tmpdir(), 'extension-host-move-'),
      );
      directories.push(directory);
      const owners = path.join(directory, 'owners');
      const open = () =>
        new ManagedExtensionProcessOwners('developer-process-group', {
          directory: owners,
          ledger: ManagedRuntimeLedger.create({
            workFile: path.join(directory, 'ledger.json'),
            worker: {
              pid: process.pid,
              pgid: process.pid,
              incarnation: 'test',
              startedAt: Date.now(),
              groupOwned: false,
            },
          }),
        });
      const start = (processes: ManagedExtensionProcessOwners) =>
        processes.start({
          sessionId: 'root',
          configRevision: 1,
          executable: process.execPath,
          args: ['-e', 'setInterval(()=>{},1000)'],
          env: {},
          cwd: directory,
        });
      const original = open();
      const { ownerId } = await start(original);
      const record = path.join(owners, `${ownerId}.json`);
      const moved = {
        ...JSON.parse(await fs.readFile(record, 'utf8')),
        bootIdentity: 'another-host',
        uptimeMs: os.uptime() * 1000 + 60_000,
      };
      await fs.writeFile(record, JSON.stringify(moved));
      await expect(open().stopAll()).rejects.toThrow('journal is invalid');

      const receipt = await original.stop(ownerId);
      expect(receipt.state).toBe('stopped');
      const replacement = open();
      const next = await start(replacement);
      expect(await replacement.stopAll()).toEqual([
        receipt,
        expect.objectContaining({ ownerId: next.ownerId, state: 'stopped' }),
      ]);

      await fs.writeFile(
        path.join(owners, `${ownerId}.receipt.json`),
        JSON.stringify({ ...receipt, state: 'outcome_unknown' }),
      );
      await expect(open().stopAll()).rejects.toThrow('receipt conflicts');
    },
  );

  it.skipIf(developerProcessGroupsUnsupported)(
    'records the process group before target code and reports only group scope',
    async () => {
      const directory = await fs.mkdtemp(
        path.join(os.tmpdir(), 'extension-process-'),
      );
      directories.push(directory);
      const ledger = ManagedRuntimeLedger.create({
        workFile: path.join(directory, 'ledger.json'),
        worker: {
          pid: process.pid,
          pgid: process.pid,
          incarnation: 'test',
          startedAt: Date.now(),
        },
      });
      const owners = new ManagedExtensionProcessOwners(
        'developer-process-group',
        { ledger },
      );
      const onSpawned = vi.fn();
      const owner = await owners.start({
        sessionId: 'session-a',
        configRevision: 1,
        executable: process.execPath,
        args: [
          '-e',
          'process.stdout.write("ready\\n");setInterval(()=>{},1000)',
        ],
        env: {},
        cwd: directory,
        onSpawned,
      });
      try {
        expect(onSpawned).toHaveBeenCalledOnce();
        expect(ledger.outstandingGroups()).toEqual([
          expect.objectContaining({
            callId: owner.ownerId,
            pgid: owner.child.pid,
          }),
        ]);
        const receipt = await owners.stop(owner.ownerId);
        expect(receipt).toMatchObject({
          state: 'stopped',
          scope: 'process_group',
          mode: 'developer-process-group',
          sessionId: 'session-a',
        });
        expect(await owners.stopSession('session-b')).toEqual([]);
        expect(await owners.stop(owner.ownerId)).toEqual(receipt);
      } finally {
        owner.child.kill('SIGKILL');
        await owners.stop(owner.ownerId);
      }
    },
  );

  it.skipIf(developerProcessGroupsUnsupported)(
    'leaves nothing unproven when the spawn itself fails',
    async () => {
      const directory = await fs.mkdtemp(
        path.join(os.tmpdir(), 'extension-spawn-fail-'),
      );
      directories.push(directory);
      const open = () =>
        new ManagedExtensionProcessOwners('developer-process-group', {
          directory: path.join(directory, 'owners'),
          ledger: ManagedRuntimeLedger.create({
            workFile: path.join(directory, 'ledger.json'),
            worker: {
              pid: process.pid,
              pgid: process.pid,
              incarnation: 'test',
              startedAt: Date.now(),
              groupOwned: false,
            },
          }),
        });

      await expect(
        open().start({
          sessionId: 'root',
          configRevision: 1,
          executable: process.execPath,
          args: [],
          env: {},
          cwd: path.join(directory, 'missing'),
        }),
      ).rejects.toThrow('Extension process failed to start.');

      expect(await open().stopRecovered()).toBe(true);
    },
  );

  it.skipIf(developerProcessGroupsUnsupported)(
    'releases preread listeners and buffers when startup fails after spawn',
    async () => {
      const directory = await fs.mkdtemp(
        path.join(os.tmpdir(), 'extension-preread-fail-'),
      );
      directories.push(directory);
      const ledger = ManagedRuntimeLedger.create({
        workFile: path.join(directory, 'ledger.json'),
        worker: {
          pid: process.pid,
          pgid: process.pid,
          incarnation: 'test',
          startedAt: Date.now(),
          groupOwned: false,
        },
      });
      const owners = new ManagedExtensionProcessOwners(
        'developer-process-group',
        { ledger, directory: path.join(directory, 'owners') },
      );
      // Fail the post-spawn durable save: that owner record carries pgid, the
      // pre-spawn save does not. start() then rejects after the child exists
      // and the preread listeners are attached.
      const proto = ManagedExtensionProcessOwners.prototype as unknown as {
        saveOwner: (owner: Record<string, unknown>) => Promise<void>;
      };
      const originalSave = proto.saveOwner;
      const save = vi
        .spyOn(proto, 'saveOwner')
        .mockImplementation(async function (
          this: ManagedExtensionProcessOwners,
          owner: Record<string, unknown>,
        ) {
          if ('pgid' in owner)
            throw new Error('injected post-spawn journal failure');
          return originalSave.call(this, owner);
        });
      try {
        await expect(
          owners.start({
            sessionId: 'root',
            configRevision: 1,
            executable: process.execPath,
            args: [
              '-e',
              'process.stdout.write("stdout-sentinel");setInterval(()=>{},1000)',
            ],
            env: {},
            cwd: directory,
            prereadOutput: true,
          }),
        ).rejects.toThrow('injected post-spawn journal failure');
        // The stopped child is retained in the owner map; its preread
        // listeners must be detached so they cannot keep output buffers alive
        // for the lifetime of this instance.
        const retained = [
          ...(
            owners as unknown as {
              owners: Map<
                string,
                {
                  child?: {
                    stdout?: { listenerCount: (event: string) => number };
                    stderr?: { listenerCount: (event: string) => number };
                  };
                }
              >;
            }
          ).owners.values(),
        ];
        expect(retained).toHaveLength(1);
        expect(retained[0].child?.stdout?.listenerCount('data')).toBe(0);
        expect(retained[0].child?.stderr?.listenerCount('data')).toBe(0);
      } finally {
        save.mockRestore();
        await owners.stopAll();
      }
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'buffers stdout/stderr from spawn through real cgroup-mode start on Linux',
    async () => {
      const directory = await fs.mkdtemp(
        path.join(os.tmpdir(), 'extension-preread-linux-'),
      );
      directories.push(directory);
      const owners = new ManagedExtensionProcessOwners('linux-cgroup', {
        cgroupRoot: directory,
        directory: path.join(directory, 'owners'),
      });
      // The mocked cgroup unit does not actually kill the child, so track it
      // for explicit cleanup.
      let spawned: ChildProcess | undefined;
      try {
        const onSpawned = vi.fn();
        const started = await owners.start({
          sessionId: 'root',
          configRevision: 1,
          executable: process.execPath,
          args: ['-e', 'ignored-by-mock-launch'],
          env: { PATH: '/usr/bin:/bin' },
          cwd: directory,
          prereadOutput: true,
          onSpawned,
        });
        expect(onSpawned).toHaveBeenCalledOnce();
        spawned = started.child;
        // The spawn-time listeners (not a caller stub) must capture the real
        // child's output; disabling the preread attach leaves these empty.
        await vi.waitFor(() => {
          expect(Buffer.concat(started.preread!.stdout).toString()).toBe(
            'stdout-sentinel',
          );
          expect(Buffer.concat(started.preread!.stderr).toString()).toBe(
            'stderr-sentinel',
          );
        });
        started.detachPreread!();
      } finally {
        spawned?.kill('SIGKILL');
        await owners.stopAll();
      }
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'detaches preread listeners when startup fails after spawn on Linux',
    async () => {
      const directory = await fs.mkdtemp(
        path.join(os.tmpdir(), 'extension-preread-fail-linux-'),
      );
      directories.push(directory);
      const owners = new ManagedExtensionProcessOwners('linux-cgroup', {
        cgroupRoot: directory,
        directory: path.join(directory, 'owners'),
      });
      // Reject the post-spawn durable save (its record carries pgid) after a
      // short delay so the real child's sentinels reach the preread buffers
      // before the failure. This pins the failed-start cleanup on the platform
      // CI actually runs; the darwin-only regression never executes there.
      const proto = ManagedExtensionProcessOwners.prototype as unknown as {
        saveOwner: (owner: Record<string, unknown>) => Promise<void>;
      };
      const originalSave = proto.saveOwner;
      const save = vi
        .spyOn(proto, 'saveOwner')
        .mockImplementation(async function (
          this: ManagedExtensionProcessOwners,
          owner: Record<string, unknown>,
        ) {
          if ('pgid' in owner) {
            await new Promise((resolve) => setTimeout(resolve, 200));
            throw new Error('injected post-spawn journal failure');
          }
          return originalSave.call(this, owner);
        });
      try {
        await expect(
          owners.start({
            sessionId: 'root',
            configRevision: 1,
            executable: process.execPath,
            args: ['-e', 'ignored-by-mock-launch'],
            env: { PATH: '/usr/bin:/bin' },
            cwd: directory,
            prereadOutput: true,
          }),
        ).rejects.toThrow('injected post-spawn journal failure');
        // The stopped child stays in the owner map; removing the failed-start
        // detach leaves its data listeners attached (listenerCount 1).
        const retained = [
          ...(
            owners as unknown as {
              owners: Map<
                string,
                {
                  child?: {
                    stdout?: { listenerCount: (event: string) => number };
                    stderr?: { listenerCount: (event: string) => number };
                  };
                }
              >;
            }
          ).owners.values(),
        ];
        expect(retained).toHaveLength(1);
        expect(retained[0].child?.stdout?.listenerCount('data')).toBe(0);
        expect(retained[0].child?.stderr?.listenerCount('data')).toBe(0);
      } finally {
        save.mockRestore();
        await owners.stopAll();
      }
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'caps the spawn-time preread at the shell budget and reports overflow',
    async () => {
      const directory = await fs.mkdtemp(
        path.join(os.tmpdir(), 'extension-preread-cap-'),
      );
      directories.push(directory);
      const owners = new ManagedExtensionProcessOwners('linux-cgroup', {
        cgroupRoot: directory,
        directory: path.join(directory, 'owners'),
      });
      // Write past the 1 MiB budget BEFORE acknowledging membership, so the
      // overflow happens inside the pre-handoff preread window. Acknowledge in
      // the write callback so the burst has crossed the pipe before `joined`
      // lets start() return. An unbounded preread would retain all 2 MiB and
      // never flag overflow.
      const defaultScript = cgroupMock.script;
      cgroupMock.script =
        'process.stdout.write("x".repeat(2 * 1024 * 1024),()=>require(\'fs\').writeSync(3,"joined\\n"));setInterval(()=>{},1000)';
      let spawned: ChildProcess | undefined;
      try {
        const started = await owners.start({
          sessionId: 'root',
          configRevision: 1,
          executable: process.execPath,
          args: ['-e', 'ignored-by-mock-launch'],
          env: { PATH: '/usr/bin:/bin' },
          cwd: directory,
          prereadOutput: true,
        });
        spawned = started.child;
        started.detachPreread!();
        const retainedBytes =
          started.preread!.stdout.reduce((n, b) => n + b.length, 0) +
          started.preread!.stderr.reduce((n, b) => n + b.length, 0);
        expect(retainedBytes).toBeLessThanOrEqual(1024 * 1024);
        expect(started.preread!.overflow).toBe(true);
      } finally {
        cgroupMock.script = defaultScript;
        spawned?.kill('SIGKILL');
        await owners.stopAll();
      }
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'accepts a launcher that joins and exits while the owner record is being saved',
    async () => {
      const directory = await fs.mkdtemp(
        path.join(os.tmpdir(), 'extension-fast-exit-linux-'),
      );
      directories.push(directory);
      const owners = new ManagedExtensionProcessOwners('linux-cgroup', {
        cgroupRoot: directory,
        directory: path.join(directory, 'owners'),
      });
      const defaultScript = cgroupMock.script;
      cgroupMock.script = "require('fs').writeSync(3,'joined\\n')";
      const proto = ManagedExtensionProcessOwners.prototype as unknown as {
        saveOwner: (owner: Record<string, unknown>) => Promise<void>;
      };
      const originalSave = proto.saveOwner;
      const save = vi
        .spyOn(proto, 'saveOwner')
        .mockImplementation(async function (
          this: ManagedExtensionProcessOwners,
          owner: Record<string, unknown>,
        ) {
          if ('pgid' in owner) {
            const child = owner['child'] as ChildProcess | undefined;
            if (child && child.exitCode === null && child.signalCode === null) {
              await new Promise<void>((resolve) =>
                child.once('close', () => resolve()),
              );
            }
          }
          return originalSave.call(this, owner);
        });
      try {
        const started = await owners.start({
          sessionId: 'root',
          configRevision: 1,
          executable: process.execPath,
          args: ['-e', 'ignored-by-mock-launch'],
          env: { PATH: '/usr/bin:/bin' },
          cwd: directory,
        });
        expect(started.ownerId).toMatch(/^extension-/);
      } finally {
        cgroupMock.script = defaultScript;
        save.mockRestore();
        await owners.stopAll();
      }
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'refuses startup and cleans up when the cgroup launcher reports unavailable',
    async () => {
      const directory = await fs.mkdtemp(
        path.join(os.tmpdir(), 'extension-unavailable-linux-'),
      );
      directories.push(directory);
      const owners = new ManagedExtensionProcessOwners('linux-cgroup', {
        cgroupRoot: directory,
        directory: path.join(directory, 'owners'),
      });
      const defaultScript = cgroupMock.script;
      cgroupMock.script =
        "require('fs').writeSync(3,'unavailable\\n');setTimeout(()=>{},5000)";
      try {
        await expect(
          owners.start({
            sessionId: 'root',
            configRevision: 1,
            executable: process.execPath,
            args: ['-e', 'ignored-by-mock-launch'],
            env: { PATH: '/usr/bin:/bin' },
            cwd: directory,
            prereadOutput: true,
          }),
        ).rejects.toThrow('Extension process membership is unproven.');
        expect(await owners.hasLiveSessionOwners('root')).toBe(false);
        const retained = [
          ...(
            owners as unknown as {
              owners: Map<string, { child?: ChildProcess }>;
            }
          ).owners.values(),
        ];
        expect(retained).toHaveLength(1);
        expect(retained[0].child?.killed).toBe(true);
        expect(retained[0].child?.stdout?.listenerCount('data')).toBe(0);
        expect(retained[0].child?.stderr?.listenerCount('data')).toBe(0);
        expect(retained[0].child?.stdio[3]?.listenerCount('data')).toBe(0);
      } finally {
        cgroupMock.script = defaultScript;
        await owners.stopAll();
      }
    },
  );
});

describe('waitForManagedExtensionMembership', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function launcher() {
    const fd3 = new PassThrough();
    const child = Object.assign(new EventEmitter(), {
      stdio: [null, null, null, fd3],
      exitCode: null as number | null,
      signalCode: null,
    });
    return { child, fd3, process: child as unknown as ChildProcess };
  }

  it('resolves on the joined proof without waiting for a timer', async () => {
    // Only the overall bound is a timer, and it never advances here: a
    // polling wait would never see the proof.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { fd3, process } = launcher();
    const joined = waitForManagedExtensionMembership(process);
    fd3.write('joined\n');
    await expect(joined).resolves.toBeUndefined();
  });

  it('refuses a launcher that reports the cgroup unavailable', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { fd3, process } = launcher();
    const joined = waitForManagedExtensionMembership(process);
    fd3.write('unavailable\n');
    await expect(joined).rejects.toThrow(
      'Extension process membership is unproven.',
    );
  });

  it('refuses a launcher that exits without joining', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { child, process } = launcher();
    const joined = waitForManagedExtensionMembership(process);
    child.exitCode = 1;
    child.emit('exit', 1, null);
    await expect(joined).rejects.toThrow(
      'Extension process membership is unproven.',
    );
  });

  it('refuses a launcher that already exited before the wait began', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { child, process } = launcher();
    child.exitCode = 1;
    await expect(waitForManagedExtensionMembership(process)).rejects.toThrow(
      'Extension process membership is unproven.',
    );
  });

  it('accepts a proof read in the same turn as the exit', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { child, fd3, process } = launcher();
    const joined = waitForManagedExtensionMembership(process);
    child.exitCode = 0;
    child.emit('exit', 0, null);
    fd3.write('joined\n');
    await expect(joined).resolves.toBeUndefined();
  });

  it.skipIf(developerProcessGroupsUnsupported)(
    'accepts a real child that writes joined and exits immediately',
    async () => {
      const child = spawn(
        process.execPath,
        ['-e', "require('node:fs').writeSync(3,'joined\\n')"],
        { stdio: ['pipe', 'pipe', 'pipe', 'pipe'] },
      );
      try {
        await expect(
          waitForManagedExtensionMembership(child),
        ).resolves.toBeUndefined();
      } finally {
        child.kill('SIGKILL');
      }
    },
  );

  it('refuses a launcher that stays silent past the bound', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { process } = launcher();
    const joined = waitForManagedExtensionMembership(process);
    let refused = false;
    joined.catch(() => (refused = true));
    vi.advanceTimersByTime(1_999);
    await new Promise((resolve) => setImmediate(resolve));
    expect(refused).toBe(false);
    vi.advanceTimersByTime(1);
    await expect(joined).rejects.toThrow(
      'Extension process membership is unproven.',
    );
  });
});
