/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_SNAPSHOT_CONSUMER_DIRECTORIES,
  WorkspaceRegistrationStore,
  WorkspaceRegistrationStoreError,
  WorkspaceRegistrationStoreTooLargeError,
  WorkspaceDisplayNameValidationError,
  getWorkspaceRegistrationStorePath,
  normalizeWorkspaceDisplayName,
  normalizeWorkspaceOrder,
  workspaceRegistrationId,
  workspaceRegistrationScopeHash,
} from './workspace-registration-store.js';

// The ecs-qwen pool runs several jobs at once; under that contention these
// tests pass alone in milliseconds but blow the 15s ceiling without any
// real hang. Give that pool the raised budget its other suites already use.
const timeoutMs = process.env['RUNNER_NAME']?.startsWith('ecs-qwen-')
  ? 60_000
  : 15_000;
vi.setConfig({ testTimeout: timeoutMs, hookTimeout: timeoutMs });

const cleanup: string[] = [];

async function tempHome(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'qwen-workspace-store-'));
  cleanup.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    cleanup
      .splice(0)
      .map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

describe('WorkspaceRegistrationStore', () => {
  it('persists order independently of registration membership and startup order', async () => {
    const home = await tempHome();
    const store = new WorkspaceRegistrationStore('/work/primary', home);
    await store.add('/work/second');
    await store.add('/work/third');
    const order = ['/work/third', '/work/primary', '/work/second'];
    await store.setWorkspaceOrder(order);
    const restored = new WorkspaceRegistrationStore('/work/primary', home);
    expect((await restored.read()).workspaceOrder).toEqual(order);
    expect((await restored.read()).workspaces).toEqual([
      '/work/second',
      '/work/third',
    ]);
    await Promise.all([
      restored.setWorkspaceOrder([...order].reverse()),
      store.setDisplayNameByIds(
        [workspaceRegistrationId('/work/second')],
        'Second',
      ),
      store.add('/work/fourth'),
      store.removeById(workspaceRegistrationId('/work/third')),
    ]);
    const snapshot = await restored.read();
    expect(snapshot.workspaceOrder).toEqual([...order].reverse());
    expect(
      snapshot.displayNames?.[workspaceRegistrationId('/work/second')],
    ).toBe('Second');
    expect(snapshot.workspaces).toEqual(['/work/second', '/work/fourth']);
    expect(
      (await new WorkspaceRegistrationStore('/other/primary', home).read())
        .workspaceOrder,
    ).toBeUndefined();
  });

  it('validates order before writing and rejects invalid stored metadata', async () => {
    const store = new WorkspaceRegistrationStore(
      '/work/primary',
      await tempHome(),
    );
    expect((await store.read()).workspaceOrder).toBeUndefined();
    await store.setWorkspaceOrder(['/work/primary']);
    const before = await fs.readFile(store.filePath, 'utf8');
    for (const value of [
      null,
      {},
      ['relative'],
      ['/a', '/a'],
      [42],
      ['/bad\0path'],
      ['/' + 'x'.repeat(4096)],
      Array(257).fill('/a'),
      new Array<string>(2),
    ]) {
      expect(() => normalizeWorkspaceOrder(value)).toThrow();
    }
    await expect(store.setWorkspaceOrder(['/a', '/a'])).rejects.toThrow();
    expect(await fs.readFile(store.filePath, 'utf8')).toBe(before);
    await fs.writeFile(
      store.filePath,
      JSON.stringify({
        schemaVersion: 1,
        primaryWorkspace: '/work/primary',
        workspaces: [],
        workspaceOrder: ['relative'],
      }),
    );
    await expect(store.read()).rejects.toThrow(/absolute path/);
  });

  it('reads 255 named records independently of admission and preserves them on rejected add', async () => {
    const store = new WorkspaceRegistrationStore(
      '/work/primary',
      await tempHome(),
    );
    const workspaces = Array.from(
      { length: 255 },
      (_, index) => `/work/${index}`,
    );
    const displayNames = Object.fromEntries(
      workspaces.map((cwd, index) => [
        workspaceRegistrationId(cwd),
        `Workspace ${index}`,
      ]),
    );
    await fs.mkdir(path.dirname(store.filePath), { recursive: true });
    const bytes = JSON.stringify({
      schemaVersion: 1,
      primaryWorkspace: '/work/primary',
      workspaces,
      displayNames,
    });
    await fs.writeFile(store.filePath, bytes);
    expect((await store.read()).workspaces).toHaveLength(255);
    await expect(store.add('/work/overflow')).rejects.toThrow(/limit of 255/);
    await expect(store.add('/work/overflow', undefined, 2)).rejects.toThrow(
      /limit of 1/,
    );
    expect(await fs.readFile(store.filePath, 'utf8')).toBe(bytes);
    await store.setDisplayNameByIds(
      [workspaceRegistrationId(workspaces[0]!)],
      'Renamed',
    );
    await store.removeById(workspaceRegistrationId(workspaces[0]!));
    await store.add('/work/replacement', 'Replacement');
    expect((await store.read()).workspaces).toHaveLength(255);
  });

  it('round-trips maximum-length escaped paths and names within the structural byte budget', async () => {
    const prefix = path.parse(path.resolve('/')).root;
    const primary = prefix + '\ud800'.repeat(4096 - prefix.length);
    const store = new WorkspaceRegistrationStore(primary, await tempHome());
    const workspaces = Array.from(
      { length: 255 },
      (_, index) =>
        prefix +
        index.toString().padStart(3, '0') +
        '\ud800'.repeat(4096 - prefix.length - 3),
    );
    const displayNames = Object.fromEntries(
      workspaces.map((cwd) => [
        workspaceRegistrationId(cwd),
        '\ud800'.repeat(256),
      ]),
    );
    await fs.mkdir(path.dirname(store.filePath), { recursive: true });
    const snapshot = {
      schemaVersion: 1 as const,
      primaryWorkspace: primary,
      workspaces,
      displayNames,
    };
    const bytes = JSON.stringify(snapshot, null, 2) + '\n';
    expect(Buffer.byteLength(bytes)).toBeGreaterThan(6 * 1024 * 1024);
    expect(Buffer.byteLength(bytes)).toBeLessThan(8 * 1024 * 1024);
    await fs.writeFile(store.filePath, bytes);
    expect(await store.read()).toEqual(snapshot);
    const id = workspaceRegistrationId(workspaces[0]!);
    await store.setDisplayNameByIds([id], 'Updated');
    expect((await store.read()).displayNames?.[id]).toBe('Updated');
  });

  it('rejects more than 255 structural records without permitting a mutation', async () => {
    const store = new WorkspaceRegistrationStore(
      '/work/primary',
      await tempHome(),
    );
    await fs.mkdir(path.dirname(store.filePath), { recursive: true });
    const bytes = JSON.stringify({
      schemaVersion: 1,
      primaryWorkspace: '/work/primary',
      workspaces: Array.from({ length: 256 }, (_, index) => `/work/${index}`),
    });
    await fs.writeFile(store.filePath, bytes);
    await expect(store.read()).rejects.toThrow(/exceeds 255 entries/);
    await expect(
      store.removeById(workspaceRegistrationId('/work/0')),
    ).rejects.toThrow(/exceeds 255 entries/);
    expect(await fs.readFile(store.filePath, 'utf8')).toBe(bytes);
  });

  it('admits only one concurrent writer into the final configured slot', async () => {
    const store = new WorkspaceRegistrationStore(
      '/work/primary',
      await tempHome(),
    );
    const other = new WorkspaceRegistrationStore(
      '/work/primary',
      path.dirname(path.dirname(path.dirname(store.filePath))),
    );
    const results = await Promise.allSettled([
      store.add('/work/a', undefined, 2),
      other.add('/work/b', undefined, 2),
    ]);
    expect(
      results.filter((result) => result.status === 'fulfilled'),
    ).toHaveLength(1);
    expect((await store.read()).workspaces).toHaveLength(1);
  });

  it('rejects an oversized serialized update before replacing the file', async () => {
    const store = new WorkspaceRegistrationStore(
      '/work/primary',
      await tempHome(),
    );
    await store.add('/work/existing');
    const before = await fs.readFile(store.filePath);
    const original = await store.read();
    vi.spyOn(store, 'read').mockResolvedValue({
      ...original,
      displayNames: { large: 'x'.repeat(8 * 1024 * 1024) },
    });
    await expect(store.add('/work/new')).rejects.toBeInstanceOf(
      WorkspaceRegistrationStoreTooLargeError,
    );
    expect(await fs.readFile(store.filePath)).toEqual(before);
  });

  it('uses a full stable scope hash and returns an empty missing store', async () => {
    const home = await tempHome();
    const hash = workspaceRegistrationScopeHash('/work/primary');
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
    expect(getWorkspaceRegistrationStorePath('/work/primary', home)).toBe(
      path.join(home, 'daemon', 'workspaces', `${hash}.json`),
    );
    await expect(
      new WorkspaceRegistrationStore('/work/primary', home).read(),
    ).resolves.toEqual({
      schemaVersion: 1,
      primaryWorkspace: '/work/primary',
      workspaces: [],
    });
  });

  it('persists, deduplicates, and removes workspace paths', async () => {
    const home = await tempHome();
    const store = new WorkspaceRegistrationStore('/work/primary', home);
    await expect(store.add('/work/secondary')).resolves.toBe(true);
    await expect(store.add('/work/secondary')).resolves.toBe(false);
    await expect(store.read()).resolves.toMatchObject({
      workspaces: ['/work/secondary'],
    });
    if (process.platform !== 'win32') {
      expect((await fs.stat(store.filePath)).mode & 0o777).toBe(0o600);
    }
    const id = workspaceRegistrationId('/work/secondary');
    await expect(store.removeById(id)).resolves.toBe(true);
    await expect(store.read()).resolves.toMatchObject({ workspaces: [] });
  });

  it('reads legacy snapshots without display names', async () => {
    const home = await tempHome();
    const store = new WorkspaceRegistrationStore('/work/primary', home);
    await fs.mkdir(path.dirname(store.filePath), { recursive: true });
    await fs.writeFile(
      store.filePath,
      JSON.stringify({
        schemaVersion: 1,
        primaryWorkspace: '/work/primary',
        workspaces: ['/work/secondary'],
      }),
    );

    await expect(store.read()).resolves.toEqual({
      schemaVersion: 1,
      primaryWorkspace: '/work/primary',
      workspaces: ['/work/secondary'],
    });
  });

  it('stores a display name when adding a registration', async () => {
    const home = await tempHome();
    const store = new WorkspaceRegistrationStore('/work/primary', home);
    const id = workspaceRegistrationId('/work/secondary');

    await expect(store.add('/work/secondary', 'Secondary')).resolves.toBe(true);
    await expect(store.read()).resolves.toMatchObject({
      workspaces: ['/work/secondary'],
      displayNames: { [id]: 'Secondary' },
    });

    await expect(store.add('/work/secondary', 'Renamed')).resolves.toBe(false);
    await expect(store.add('/work/secondary')).resolves.toBe(false);
    await expect(store.add('/work/secondary', '')).resolves.toBe(false);
    await expect(store.read()).resolves.toMatchObject({
      displayNames: { [id]: 'Secondary' },
    });
  });

  it('removes display names with their registrations', async () => {
    const home = await tempHome();
    const store = new WorkspaceRegistrationStore('/work/primary', home);
    const firstId = workspaceRegistrationId('/work/secondary-a');
    const secondId = workspaceRegistrationId('/work/secondary-b');
    await store.add('/work/secondary-a', 'First');
    await store.add('/work/secondary-b', 'Second');

    await expect(store.removeById(firstId)).resolves.toBe(true);
    await expect(store.read()).resolves.toMatchObject({
      workspaces: ['/work/secondary-b'],
      displayNames: { [secondId]: 'Second' },
    });
    await expect(store.removeById(secondId)).resolves.toBe(true);
    await expect(store.read()).resolves.toEqual({
      schemaVersion: 1,
      primaryWorkspace: '/work/primary',
      workspaces: [],
      snapshotConsumerHistory: { complete: false, directories: [] },
    });
  });

  it('sets and clears display names for every matching registration id', async () => {
    const home = await tempHome();
    const store = new WorkspaceRegistrationStore('/work/primary', home);
    const firstId = workspaceRegistrationId('/work/secondary-a');
    const secondId = workspaceRegistrationId('/work/secondary-b');
    const otherId = workspaceRegistrationId('/work/other');
    await store.add('/work/secondary-a', 'First');
    await store.add('/work/secondary-b', 'Second');
    await store.add('/work/other', 'Other');

    await expect(
      store.setDisplayNameByIds([firstId, secondId, 'missing'], 'Shared'),
    ).resolves.toBe(2);
    await expect(store.read()).resolves.toMatchObject({
      displayNames: {
        [firstId]: 'Shared',
        [secondId]: 'Shared',
        [otherId]: 'Other',
      },
    });

    await expect(store.setDisplayNameByIds([firstId, secondId])).resolves.toBe(
      2,
    );
    await expect(store.read()).resolves.toMatchObject({
      displayNames: { [otherId]: 'Other' },
    });
    await expect(store.setDisplayNameByIds([otherId])).resolves.toBe(1);
    await expect(store.read()).resolves.not.toHaveProperty('displayNames');
    await expect(
      store.setDisplayNameByIds(['missing'], 'Ignored'),
    ).resolves.toBe(0);
    await expect(store.read()).resolves.not.toHaveProperty('displayNames');
  });

  it('normalizes empty display names and rejects invalid values', () => {
    expect(normalizeWorkspaceDisplayName('')).toBeUndefined();
    expect(normalizeWorkspaceDisplayName('   ')).toBeUndefined();
    expect(normalizeWorkspaceDisplayName('  Workspace  ')).toBe('Workspace');
    expect(normalizeWorkspaceDisplayName('\tWorkspace\n')).toBe('Workspace');
    expect(normalizeWorkspaceDisplayName('\t\r\n')).toBeUndefined();
    expect(normalizeWorkspaceDisplayName('x'.repeat(256))).toBe(
      'x'.repeat(256),
    );
    expect(normalizeWorkspaceDisplayName(`${'x'.repeat(256)} `)).toBe(
      'x'.repeat(256),
    );
    for (const invalid of [
      'x'.repeat(257),
      'line\nbreak',
      'nul\0byte',
      `delete${String.fromCharCode(0x7f)}`,
      42,
    ]) {
      expect(() => normalizeWorkspaceDisplayName(invalid)).toThrow(
        WorkspaceDisplayNameValidationError,
      );
    }
  });

  it('returns false when removing a missing workspace id', async () => {
    const home = await tempHome();
    const store = new WorkspaceRegistrationStore('/work/primary', home);
    await expect(store.add('/work/secondary')).resolves.toBe(true);
    await expect(store.removeById('missing')).resolves.toBe(false);
    await expect(store.read()).resolves.toMatchObject({
      workspaces: ['/work/secondary'],
    });
  });

  it.skipIf(process.platform !== 'win32')(
    'deduplicates workspace paths case-insensitively on Windows',
    async () => {
      const home = await tempHome();
      const store = new WorkspaceRegistrationStore('C:\\work\\primary', home);
      await expect(store.add('C:\\Work\\Secondary')).resolves.toBe(true);
      await expect(store.add('c:\\work\\secondary')).resolves.toBe(false);
      await expect(store.read()).resolves.toMatchObject({
        workspaces: ['C:\\Work\\Secondary'],
      });
    },
  );

  it('removes multiple raw and canonical registration identities atomically', async () => {
    const home = await tempHome();
    const store = new WorkspaceRegistrationStore('/work/primary', home);
    await store.add('/work/raw-alias-a');
    await store.add('/work/raw-alias-b');
    await store.add('/work/other');

    await expect(
      store.removeByIds([
        workspaceRegistrationId('/work/raw-alias-a'),
        workspaceRegistrationId('/work/raw-alias-b'),
        'missing',
      ]),
    ).resolves.toBe(2);
    await expect(store.read()).resolves.toMatchObject({
      workspaces: ['/work/other'],
    });
    await expect(store.removeByIds([])).resolves.toBe(0);
  });

  it('rejects invalid primary and primary-as-secondary inputs', async () => {
    const home = await tempHome();
    expect(() => new WorkspaceRegistrationStore('relative', home)).toThrow(
      /primaryWorkspace must be an absolute path/,
    );
    const store = new WorkspaceRegistrationStore('/work/primary', home);
    await expect(store.add('/work/primary')).rejects.toThrow(
      /Primary workspace cannot be stored/,
    );
    await expect(fs.stat(store.filePath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('serializes concurrent updates without losing either workspace', async () => {
    const home = await tempHome();
    const first = new WorkspaceRegistrationStore('/work/primary', home);
    const second = new WorkspaceRegistrationStore('/work/primary', home);
    await Promise.all([
      first.add('/work/secondary-a'),
      second.add('/work/secondary-b'),
    ]);
    expect((await first.read()).workspaces.sort()).toEqual([
      '/work/secondary-a',
      '/work/secondary-b',
    ]);
  });

  it('persists snapshot consumer directories without claiming legacy history is complete', async () => {
    const home = await tempHome();
    const store = new WorkspaceRegistrationStore('/work/primary', home);
    const directory = {
      repoCommonDir: '/work/repo/.git',
      activeDir: '/work/runtime/chats',
      archivedDir: '/work/runtime/chats/archive',
    };
    await store.recordSnapshotConsumerDirectories(directory.repoCommonDir, [
      directory.activeDir,
      directory.archivedDir,
    ]);
    await store.recordSnapshotConsumerDirectories(directory.repoCommonDir, [
      directory.activeDir,
      directory.archivedDir,
    ]);
    expect(
      await new WorkspaceRegistrationStore(
        '/work/primary',
        home,
      ).readSnapshotConsumerHistory(),
    ).toEqual({ complete: true, directories: [directory] });

    await fs.writeFile(
      store.filePath,
      JSON.stringify({
        schemaVersion: 1,
        primaryWorkspace: '/work/primary',
        workspaces: [],
      }),
    );
    expect((await store.readSnapshotConsumerHistory()).complete).toBe(false);
    await store.recordSnapshotConsumerDirectories(directory.repoCommonDir, [
      directory.activeDir,
      directory.archivedDir,
    ]);
    expect(await store.readSnapshotConsumerHistory()).toEqual({
      complete: false,
      directories: [directory],
    });
  });

  it('does not treat an absent history store as proof of no consumers', async () => {
    const home = await tempHome();
    const store = new WorkspaceRegistrationStore('/work/primary', home);
    const directory = {
      repoCommonDir: '/work/repo/.git',
      activeDir: '/work/runtime/chats',
      archivedDir: '/work/runtime/chats/archive',
    };
    await expect(store.readSnapshotConsumerHistory()).resolves.toEqual({
      complete: false,
      directories: [],
    });
    await store.recordSnapshotConsumerDirectories(directory.repoCommonDir, [
      directory.activeDir,
      directory.archivedDir,
    ]);
    await expect(
      new WorkspaceRegistrationStore(
        '/work/primary',
        home,
      ).readSnapshotConsumerHistory(),
    ).resolves.toEqual({
      complete: true,
      directories: [directory],
    });
    await fs.rm(store.filePath);
    await expect(
      new WorkspaceRegistrationStore(
        '/work/primary',
        home,
      ).readSnapshotConsumerHistory(),
    ).resolves.toEqual({
      complete: false,
      directories: [],
    });
  });

  it('does not complete lost history through an unrelated update', async () => {
    const home = await tempHome();
    const store = new WorkspaceRegistrationStore('/work/primary', home);
    await store.recordSnapshotConsumerDirectories('/work/repo/.git', [
      '/work/runtime/chats',
      '/work/runtime/chats/archive',
    ]);
    await fs.rm(store.filePath);
    await store.setWorkspaceOrder([]);
    await expect(store.readSnapshotConsumerHistory()).resolves.toEqual({
      complete: false,
      directories: [],
    });
    await store.recordSnapshotConsumerDirectories('/work/unrelated/.git', [
      '/work/new-runtime/chats',
      '/work/new-runtime/chats/archive',
    ]);
    await expect(store.readSnapshotConsumerHistory()).resolves.toEqual({
      complete: false,
      directories: [
        {
          repoCommonDir: '/work/unrelated/.git',
          activeDir: '/work/new-runtime/chats',
          archivedDir: '/work/new-runtime/chats/archive',
        },
      ],
    });
  });

  it('keeps a legacy store incomplete after its later store file is lost', async () => {
    const home = await tempHome();
    const store = new WorkspaceRegistrationStore('/work/primary', home);
    await fs.mkdir(path.dirname(store.filePath), { recursive: true });
    await fs.writeFile(
      store.filePath,
      JSON.stringify({
        schemaVersion: 1,
        primaryWorkspace: '/work/primary',
        workspaces: [],
      }),
    );
    await store.recordSnapshotConsumerDirectories('/work/repo-a/.git', [
      '/work/runtime-a/chats',
      '/work/runtime-a/chats/archive',
    ]);
    await fs.rm(store.filePath);
    await store.recordSnapshotConsumerDirectories('/work/repo-b/.git', [
      '/work/runtime-b/chats',
      '/work/runtime-b/chats/archive',
    ]);
    expect((await store.readSnapshotConsumerHistory()).complete).toBe(false);
    expect((await store.readSnapshotConsumerHistory()).directories).toEqual([
      {
        repoCommonDir: '/work/repo-b/.git',
        activeDir: '/work/runtime-b/chats',
        archivedDir: '/work/runtime-b/chats/archive',
      },
    ]);
  });

  it('can initialize consumer history after an ordinary first registration', async () => {
    const home = await tempHome();
    const store = new WorkspaceRegistrationStore('/work/primary', home);
    await store.add('/work/secondary');
    await store.recordSnapshotConsumerDirectories('/work/repo/.git', [
      '/work/runtime/chats',
      '/work/runtime/chats/archive',
    ]);
    await expect(store.readSnapshotConsumerHistory()).resolves.toEqual({
      complete: true,
      directories: [
        {
          repoCommonDir: '/work/repo/.git',
          activeDir: '/work/runtime/chats',
          archivedDir: '/work/runtime/chats/archive',
        },
      ],
    });
  });

  it('allows a first consumer registration after an unrecorded write failure', async () => {
    const home = await tempHome();
    const store = new WorkspaceRegistrationStore('/work/primary', home);

    await store.recordSnapshotConsumerHistoryUnavailable();
    await store.recordSnapshotConsumerDirectories('/work/repo/.git', [
      '/work/runtime/chats',
      '/work/runtime/chats/archive',
    ]);

    expect(await store.readSnapshotConsumerHistory()).toEqual({
      complete: true,
      directories: [
        {
          repoCommonDir: '/work/repo/.git',
          activeDir: '/work/runtime/chats',
          archivedDir: '/work/runtime/chats/archive',
        },
      ],
    });
  });

  it.each(['after add', 'before add'])(
    'makes an unavailable-history declaration terminal %s',
    async (order) => {
      const home = await tempHome();
      const store = new WorkspaceRegistrationStore('/work/primary', home);
      if (order === 'after add') await store.add('/work/secondary');
      if (order === 'before add') {
        await store.recordSnapshotConsumerHistoryUnavailable();
      }
      await store.add('/work/secondary');
      await store.recordSnapshotConsumerHistoryUnavailable();
      await store.recordSnapshotConsumerDirectories('/work/repo/.git', [
        '/work/runtime/chats',
        '/work/runtime/chats/archive',
      ]);
      expect((await store.readSnapshotConsumerHistory()).complete).toBe(false);
    },
  );

  it('does not replay pending consumer initialization after store loss', async () => {
    const home = await tempHome();
    const store = new WorkspaceRegistrationStore('/work/primary', home);
    await store.add('/work/secondary');
    await fs.rm(store.filePath);
    for (const name of ['a', 'b']) {
      await store.recordSnapshotConsumerDirectories(`/work/repo-${name}/.git`, [
        `/work/runtime-${name}/chats`,
        `/work/runtime-${name}/chats/archive`,
      ]);
    }
    expect((await store.readSnapshotConsumerHistory()).complete).toBe(false);
  });

  it('does not consume a fresh first record in an empty no-op mutation', async () => {
    const home = await tempHome();
    const store = new WorkspaceRegistrationStore('/work/primary', home);
    await store.removeById('missing');
    for (let attempt = 0; attempt < 2; attempt++) {
      await store.recordSnapshotConsumerDirectories('/work/repo/.git', [
        '/work/runtime/chats',
        '/work/runtime/chats/archive',
      ]);
    }
    expect((await store.readSnapshotConsumerHistory()).complete).toBe(true);
    await fs.rm(store.filePath);
    expect((await store.readSnapshotConsumerHistory()).complete).toBe(false);
  });

  it('persists incomplete consumer history across store instances', async () => {
    const home = await tempHome();
    const store = new WorkspaceRegistrationStore('/work/primary', home);
    const directory = {
      repoCommonDir: '/work/repo/.git',
      activeDir: '/work/runtime/chats',
      archivedDir: '/work/runtime/chats/archive',
    };
    await store.recordSnapshotConsumerDirectories(directory.repoCommonDir, [
      directory.activeDir,
      directory.archivedDir,
    ]);

    await store.recordSnapshotConsumerHistoryUnavailable();
    await store.recordSnapshotConsumerHistoryUnavailable();

    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(
        new WorkspaceRegistrationStore(
          '/work/primary',
          home,
        ).readSnapshotConsumerHistory(),
      ).resolves.toEqual({ complete: false, directories: [directory] });
    }
  });

  it('rejects malformed snapshot consumer directories', async () => {
    const home = await tempHome();
    const store = new WorkspaceRegistrationStore('/work/primary', home);
    await fs.mkdir(path.dirname(store.filePath), { recursive: true });
    await fs.writeFile(
      store.filePath,
      JSON.stringify({
        schemaVersion: 1,
        primaryWorkspace: '/work/primary',
        workspaces: [],
        snapshotConsumerHistory: {
          complete: true,
          directories: [
            {
              repoCommonDir: '/work/repo/.git',
              activeDir: 'relative/chats',
              archivedDir: '/work/runtime/chats/archive',
            },
          ],
        },
      }),
    );
    await expect(store.readSnapshotConsumerHistory()).rejects.toBeInstanceOf(
      WorkspaceRegistrationStoreError,
    );
  });

  it('rejects consumer directories the reader would refuse before writing', async () => {
    const home = await tempHome();
    const store = new WorkspaceRegistrationStore('/work/primary', home);
    await store.add('/work/secondary');
    const before = await fs.readFile(store.filePath, 'utf8');
    const tooLong = `/${'x'.repeat(4096)}`;
    await expect(
      store.recordSnapshotConsumerDirectories('/work/repo/.git', [
        tooLong,
        `${tooLong}/archive`,
      ]),
    ).rejects.toBeInstanceOf(WorkspaceRegistrationStoreError);
    await expect(
      store.recordSnapshotConsumerDirectories('/work/repo/.git', [
        '/work/runtime/chats',
        '/work/runtime/not-archive',
      ]),
    ).rejects.toBeInstanceOf(WorkspaceRegistrationStoreError);
    await expect(store.read()).resolves.toMatchObject({
      workspaces: ['/work/secondary'],
    });
    expect(await fs.readFile(store.filePath, 'utf8')).toBe(before);
  });

  it('bounds snapshot consumer history and fails closed when the cap overflows', async () => {
    const home = await tempHome();
    const store = new WorkspaceRegistrationStore('/work/primary', home);
    const registeredActiveDir = path.join(
      '/runtime',
      'projects',
      '-work-registered',
      'chats',
    );
    const directories = [
      {
        repoCommonDir: '/work/registered/.git',
        activeDir: registeredActiveDir,
        archivedDir: path.join(registeredActiveDir, 'archive'),
      },
      ...Array.from(
        { length: MAX_SNAPSHOT_CONSUMER_DIRECTORIES - 1 },
        (_, index) => ({
          repoCommonDir: `/work/repo-${index}/.git`,
          activeDir: `/work/runtime-${index}/chats`,
          archivedDir: `/work/runtime-${index}/chats/archive`,
        }),
      ),
    ];
    await fs.mkdir(path.dirname(store.filePath), { recursive: true });
    await fs.writeFile(
      store.filePath,
      JSON.stringify({
        schemaVersion: 1,
        primaryWorkspace: '/work/primary',
        workspaces: ['/work/registered'],
        snapshotConsumerHistory: { complete: true, directories },
      }),
    );
    await store.recordSnapshotConsumerDirectories('/work/overflow/.git', [
      '/work/overflow-runtime/chats',
      '/work/overflow-runtime/chats/archive',
    ]);
    const history = await new WorkspaceRegistrationStore(
      '/work/primary',
      home,
    ).readSnapshotConsumerHistory();
    expect(history.complete).toBe(false);
    expect(history.directories.length).toBeLessThanOrEqual(
      MAX_SNAPSHOT_CONSUMER_DIRECTORIES,
    );
    expect(history.directories.map((entry) => entry.repoCommonDir)).toEqual([
      '/work/registered/.git',
      '/work/overflow/.git',
    ]);
  });

  it('rejects stored snapshot consumer history above the directory cap', async () => {
    const home = await tempHome();
    const store = new WorkspaceRegistrationStore('/work/primary', home);
    const directories = Array.from(
      { length: MAX_SNAPSHOT_CONSUMER_DIRECTORIES + 1 },
      (_, index) => ({
        repoCommonDir: `/work/repo-${index}/.git`,
        activeDir: `/work/runtime-${index}/chats`,
        archivedDir: `/work/runtime-${index}/chats/archive`,
      }),
    );
    await fs.mkdir(path.dirname(store.filePath), { recursive: true });
    await fs.writeFile(
      store.filePath,
      JSON.stringify({
        schemaVersion: 1,
        primaryWorkspace: '/work/primary',
        workspaces: [],
        snapshotConsumerHistory: { complete: true, directories },
      }),
    );
    await expect(store.readSnapshotConsumerHistory()).rejects.toBeInstanceOf(
      WorkspaceRegistrationStoreError,
    );
  });

  it('refuses a malformed store without overwriting it', async () => {
    const home = await tempHome();
    const store = new WorkspaceRegistrationStore('/work/primary', home);
    await fs.mkdir(path.dirname(store.filePath), { recursive: true });
    await fs.writeFile(store.filePath, '{broken', 'utf8');
    await expect(store.add('/work/secondary')).rejects.toBeInstanceOf(
      WorkspaceRegistrationStoreError,
    );
    expect(await fs.readFile(store.filePath, 'utf8')).toBe('{broken');
  });

  it('refuses a primary-scope mismatch without overwriting it', async () => {
    const home = await tempHome();
    const store = new WorkspaceRegistrationStore('/work/primary', home);
    await fs.mkdir(path.dirname(store.filePath), { recursive: true });
    const mismatched = JSON.stringify({
      schemaVersion: 1,
      primaryWorkspace: '/work/different-primary',
      workspaces: ['/work/secondary'],
    });
    await fs.writeFile(store.filePath, mismatched, 'utf8');

    await expect(store.add('/work/other')).rejects.toThrow(
      /primary does not match/,
    );
    expect(await fs.readFile(store.filePath, 'utf8')).toBe(mismatched);
  });

  it('rejects unknown schema versions and duplicate entries', async () => {
    const home = await tempHome();
    const store = new WorkspaceRegistrationStore('/work/primary', home);
    await fs.mkdir(path.dirname(store.filePath), { recursive: true });
    await fs.writeFile(
      store.filePath,
      JSON.stringify({
        schemaVersion: 2,
        primaryWorkspace: '/work/primary',
        workspaces: [],
      }),
    );
    await expect(store.read()).rejects.toThrow(/Unsupported.*schema 2/);

    await fs.writeFile(
      store.filePath,
      JSON.stringify({
        schemaVersion: 1,
        primaryWorkspace: '/work/primary',
        workspaces: ['/work/secondary', '/work/secondary'],
      }),
    );
    await expect(store.read()).rejects.toThrow(/duplicate paths/);
  });

  it.each([
    ['a non-object map', [], /displayNames must be an object/],
    [
      'an unknown registration id',
      { missing: 'Name' },
      /unknown registration id/,
    ],
    [
      'an empty stored name',
      { [workspaceRegistrationId('/work/secondary')]: '' },
      /must not be empty/,
    ],
    [
      'a non-string stored name',
      { [workspaceRegistrationId('/work/secondary')]: 42 },
      /must be a string/,
    ],
    [
      'an oversized stored name',
      { [workspaceRegistrationId('/work/secondary')]: 'x'.repeat(257) },
      /exceeds 256 characters/,
    ],
    [
      'a stored name with control characters',
      { [workspaceRegistrationId('/work/secondary')]: 'line\nbreak' },
      /control characters/,
    ],
  ])(
    'rejects displayNames with %s',
    async (_description, displayNames, error) => {
      const home = await tempHome();
      const store = new WorkspaceRegistrationStore('/work/primary', home);
      await fs.mkdir(path.dirname(store.filePath), { recursive: true });
      await fs.writeFile(
        store.filePath,
        JSON.stringify({
          schemaVersion: 1,
          primaryWorkspace: '/work/primary',
          workspaces: ['/work/secondary'],
          displayNames,
        }),
      );

      await expect(store.read()).rejects.toThrow(error);
    },
  );

  it('rejects additions after reaching an explicitly lowered secondary workspace limit', async () => {
    const home = await tempHome();
    const store = new WorkspaceRegistrationStore('/work/primary', home);
    await fs.mkdir(path.dirname(store.filePath), { recursive: true });
    const workspaces = Array.from(
      { length: 24 },
      (_, index) => `/work/secondary-${index}`,
    );
    await fs.writeFile(
      store.filePath,
      JSON.stringify({
        schemaVersion: 1,
        primaryWorkspace: '/work/primary',
        workspaces,
      }),
    );

    await expect(store.add('/work/overflow', undefined, 25)).rejects.toThrow(
      /limit of 24 reached/,
    );
    await expect(store.read()).resolves.toMatchObject({ workspaces });
  });

  it('rejects a symlink store', async () => {
    const home = await tempHome();
    const store = new WorkspaceRegistrationStore('/work/primary', home);
    await fs.mkdir(path.dirname(store.filePath), { recursive: true });
    const target = path.join(home, 'target.json');
    await fs.writeFile(target, '{}');
    await fs.symlink(target, store.filePath);
    await expect(store.read()).rejects.toThrow(/regular file/);
  });

  it('reports an unverifiable store identity as a store error', async () => {
    const home = await tempHome();
    vi.resetModules();
    vi.doMock('node:fs', async (importOriginal) => {
      const actual = await importOriginal<typeof import('node:fs')>();
      const modifiedPromises = {
        ...actual.promises,
        lstat: vi.fn(
          async (...args: Parameters<typeof actual.promises.lstat>) => {
            const stats = await actual.promises.lstat(...args);
            return new Proxy(stats, {
              get: (target, property, receiver) =>
                property === 'ino'
                  ? 0
                  : Reflect.get(target, property, receiver),
            });
          },
        ),
      };
      const modified = {
        ...actual,
        constants: { ...actual.constants, O_NOFOLLOW: undefined },
        promises: modifiedPromises,
      };
      return { ...modified, default: modified };
    });
    try {
      const storeModule = await import('./workspace-registration-store.js');
      const store = new storeModule.WorkspaceRegistrationStore(
        '/work/primary',
        home,
      );
      await fs.mkdir(path.dirname(store.filePath), { recursive: true });
      await fs.writeFile(
        store.filePath,
        JSON.stringify({
          schemaVersion: 1,
          primaryWorkspace: '/work/primary',
          workspaces: [],
        }),
      );

      await expect(store.read()).rejects.toThrow(
        /identity could not be verified/,
      );
    } finally {
      vi.doUnmock('node:fs');
      vi.resetModules();
    }
  });

  it('rejects an oversized store', async () => {
    const home = await tempHome();
    const store = new WorkspaceRegistrationStore('/work/primary', home);
    await fs.mkdir(path.dirname(store.filePath), { recursive: true });
    await fs.writeFile(store.filePath, Buffer.alloc(8 * 1024 * 1024 + 1));
    await expect(store.read()).rejects.toThrow(/exceeds 8388608 bytes/);
  });

  it('recovers an orphaned stale lock', async () => {
    const home = await tempHome();
    const store = new WorkspaceRegistrationStore('/work/primary', home);
    const lockPath = `${store.filePath}.lock`;
    await fs.mkdir(lockPath, { recursive: true });
    const staleTime = new Date(Date.now() - 20_000);
    await fs.utimes(lockPath, staleTime, staleTime);

    await expect(store.add('/work/secondary')).resolves.toBe(true);
    await expect(fs.stat(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('reports lock release failure after a committed write', async () => {
    const home = await tempHome();
    vi.resetModules();
    vi.doMock('proper-lockfile', () => ({
      default: {
        lock: vi.fn(async () => async () => {
          throw new Error('release failed');
        }),
      },
    }));
    try {
      const storeModule = await import('./workspace-registration-store.js');
      const store = new storeModule.WorkspaceRegistrationStore(
        '/work/primary',
        home,
      );
      await fs.mkdir(path.dirname(store.filePath), { recursive: true });
      await fs.writeFile(
        store.filePath,
        JSON.stringify({
          schemaVersion: 1,
          primaryWorkspace: '/work/primary',
          workspaces: ['/work/secondary'],
          displayNames: {
            [storeModule.workspaceRegistrationId('/work/secondary')]:
              'Secondary',
          },
        }),
      );

      await expect(
        store.removeByIds([
          storeModule.workspaceRegistrationId('/work/secondary'),
        ]),
      ).rejects.toBeInstanceOf(
        storeModule.WorkspaceRegistrationStoreCommittedError,
      );
      expect(
        JSON.parse(await fs.readFile(store.filePath, 'utf8')),
      ).toMatchObject({ workspaces: [] });
      expect(
        JSON.parse(await fs.readFile(store.filePath, 'utf8')),
      ).not.toHaveProperty('displayNames');
    } finally {
      vi.doUnmock('proper-lockfile');
      vi.resetModules();
    }
  });

  it('preserves the write failure when lock release also fails', async () => {
    const home = await tempHome();
    const writeError = new Error('write failed');
    const releaseError = new Error('release failed');
    vi.resetModules();
    vi.doMock('proper-lockfile', () => ({
      default: {
        lock: vi.fn(async () => async () => {
          throw releaseError;
        }),
      },
    }));
    vi.doMock(
      '@qwen-code/qwen-code-core/atomicFileWrite',
      async (importOriginal) => {
        const actual =
          await importOriginal<
            typeof import('@qwen-code/qwen-code-core/atomicFileWrite')
          >();
        return {
          ...actual,
          atomicWriteFile: vi.fn().mockRejectedValue(writeError),
        };
      },
    );
    try {
      const storeModule = await import('./workspace-registration-store.js');
      const store = new storeModule.WorkspaceRegistrationStore(
        '/work/primary',
        home,
      );
      await fs.mkdir(path.dirname(store.filePath), { recursive: true });
      await fs.writeFile(
        store.filePath,
        JSON.stringify({
          schemaVersion: 1,
          primaryWorkspace: '/work/primary',
          workspaces: ['/work/secondary'],
        }),
      );

      await expect(
        store.removeByIds([
          storeModule.workspaceRegistrationId('/work/secondary'),
        ]),
      ).rejects.toBe(writeError);
      expect(writeError.cause).toBe(releaseError);
    } finally {
      vi.doUnmock('proper-lockfile');
      vi.doUnmock('@qwen-code/qwen-code-core/atomicFileWrite');
      vi.resetModules();
    }
  });

  it('keeps first consumer history initializable when the first store write fails', async () => {
    const home = await tempHome();
    const storePath = getWorkspaceRegistrationStorePath('/work/primary', home);
    let failStoreWrite = true;
    vi.resetModules();
    vi.doMock(
      '@qwen-code/qwen-code-core/atomicFileWrite',
      async (importOriginal) => {
        const actual =
          await importOriginal<
            typeof import('@qwen-code/qwen-code-core/atomicFileWrite')
          >();
        return {
          ...actual,
          atomicWriteFile: vi.fn(async (...args: unknown[]) => {
            if (failStoreWrite && args[0] === storePath) {
              failStoreWrite = false;
              throw new Error('first store write failed');
            }
            return (
              actual.atomicWriteFile as (...input: unknown[]) => Promise<void>
            )(...args);
          }),
        };
      },
    );
    try {
      const storeModule = await import('./workspace-registration-store.js');
      const store = new storeModule.WorkspaceRegistrationStore(
        '/work/primary',
        home,
      );

      await expect(store.add('/work/secondary')).rejects.toThrow(
        'first store write failed',
      );
      await expect(fs.lstat(store.filePath)).rejects.toMatchObject({
        code: 'ENOENT',
      });

      await store.recordSnapshotConsumerDirectories('/work/repo/.git', [
        '/work/runtime/chats',
        '/work/runtime/chats/archive',
      ]);
      expect((await store.readSnapshotConsumerHistory()).complete).toBe(true);
    } finally {
      vi.doUnmock('@qwen-code/qwen-code-core/atomicFileWrite');
      vi.resetModules();
    }
  });
});
