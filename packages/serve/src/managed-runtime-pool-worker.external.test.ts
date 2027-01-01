/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildManagedExternalPoolSlot } from './managed-external-pool-slot.js';
import type { ManagedExternalContextBoot } from './managed-external-storage.js';
import { resolveManagedExtensionConfigurationDirectory } from './managed-extension-cache.js';
import { MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST } from './managed-extension-profile.js';
import { readManagedRuntimeContainerBoot } from './managed-runtime-attestation-worker.js';
import {
  MANAGED_RUNTIME_POOL_REGISTER_PATH,
  MANAGED_RUNTIME_POOL_UNREGISTER_PATH,
  MAX_MANAGED_RUNTIME_POOL_SLOTS,
  startManagedRuntimePoolWorker,
  type ManagedRuntimePoolBoot,
  type ManagedRuntimePoolWorkerHandle,
} from './managed-runtime-pool-worker.js';

vi.mock('./managed-external-pool-slot.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./managed-external-pool-slot.js')>();
  return {
    ...actual,
    buildManagedExternalPoolSlot: vi.fn(actual.buildManagedExternalPoolSlot),
  };
});

const ATTEST = '/internal/managed-runtime/v3/attest';
const EXECUTE = '/internal/managed-runtime/v3/execute';
const STOP = '/internal/managed-runtime/v2/publication:stop-drained';
const POOL_BOOT: ManagedRuntimePoolBoot = {
  type: 'pool-boot',
  version: 1,
  token: 'pool-control-token',
  physicalWorkerId: 'shared',
  physicalWorkerIncarnation: 'shared-1',
  tenantId: 'tenant',
};

describe.skipIf(process.platform === 'win32')('external pool worker', () => {
  let root: string;
  let pool: ManagedRuntimePoolWorkerHandle;

  beforeEach(async () => {
    vi.mocked(buildManagedExternalPoolSlot).mockClear();
    root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-external-pool-')),
    );
    await start();
  });

  afterEach(async () => {
    await pool.close();
    await fs.rm(root, { recursive: true, force: true });
  });

  async function start(): Promise<void> {
    pool = await startManagedRuntimePoolWorker(POOL_BOOT, {
      external: {
        port: 0,
        contextsDirectory: path.join(root, 'contexts'),
        readBoot: async (bootPath) =>
          (await readManagedRuntimeContainerBoot(
            bootPath,
          )) as ManagedExternalContextBoot,
      },
    });
  }

  async function restart(): Promise<void> {
    await pool.close();
    await start();
  }

  async function prepare(
    name: string,
    changes: Partial<ManagedExternalContextBoot> = {},
  ): Promise<ManagedExternalContextBoot> {
    const mountRoot = changes.mountRoot ?? path.join(root, 'mounts', name);
    await fs.mkdir(mountRoot, { recursive: true, mode: 0o700 });
    const registration = {
      physicalKey: `key.${name}`,
      aliasPath: mountRoot,
      mountRoot,
      registrationRevision: 1,
    };
    const boot: ManagedExternalContextBoot = {
      type: 'boot',
      version: 2,
      managedContext: 'managed-context/1',
      token: `token-${name}`,
      runtimeInstanceId: `runtime-${name}`,
      runtimeIncarnation: `runtime-${name}:1`,
      leaseId: `lease-${name}`,
      epoch: 1,
      provisionRequestId: `runtime-${name}:1`,
      tenantId: 'tenant',
      workspaceId: `workspace-${name}`,
      workspaceGeneration: '1',
      storageId: `workspace-${name}`,
      mountRoot,
      capabilityDigest: MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST,
      isolationClass: 'workspace',
      managedExtensions: {
        enabled: true,
        mode: 'developer-process-group',
        cacheDirectory: path.join(root, 'cache'),
      },
      storage: { kind: 'external', ...registration },
      ...changes,
    };
    const directory = path.join(root, 'contexts', name);
    await fs.mkdir(directory, { mode: 0o700 });
    const files = {
      'boot.json': boot,
      'registration.json': { providerId: 'external', ...registration },
    };
    for (const [file, content] of Object.entries(files)) {
      await fs.writeFile(path.join(directory, file), JSON.stringify(content), {
        mode: 0o600,
      });
    }
    return boot;
  }

  async function post(
    route: string,
    token: string,
    body: unknown,
    lease?: ManagedExternalContextBoot,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const response = await fetch(`${pool.ready.url}${route}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'cache-control': 'no-store',
        'content-type': 'application/json',
        ...(lease
          ? {
              'x-qwen-managed-lease-id': lease.leaseId,
              'x-qwen-managed-lease-epoch': String(lease.epoch),
              'x-qwen-managed-runtime-incarnation': lease.runtimeIncarnation,
              'x-qwen-managed-storage-revision': '1',
            }
          : {}),
      },
      body: JSON.stringify(body),
    });
    expect(response.headers.get('cache-control')).toBe('no-store');
    return {
      status: response.status,
      body: (await response.json()) as Record<string, unknown>,
    };
  }

  const register = (context: string) =>
    post(MANAGED_RUNTIME_POOL_REGISTER_PATH, POOL_BOOT.token, {
      protocolVersion: 1,
      context,
    });

  const attest = (boot: ManagedExternalContextBoot, token = boot.token) =>
    post(
      ATTEST,
      token,
      {
        protocolVersion: 3,
        managedContext: boot.managedContext,
        provisionRequestId: boot.provisionRequestId,
        tenantId: boot.tenantId,
        workspaceId: boot.workspaceId,
        workspaceGeneration: boot.workspaceGeneration,
        storageId: boot.storageId,
        mountRoot: boot.mountRoot,
        capabilityDigest: boot.capabilityDigest,
        isolationClass: boot.isolationClass,
        managedExtensions: boot.managedExtensions,
      },
      boot,
    );

  const drain = (boot: ManagedExternalContextBoot) =>
    post(STOP, boot.token, { protocolVersion: 2, channel: 'all' }, boot);

  it('serves several bindings, each under its own token and identity', async () => {
    const a = await prepare('a');
    const b = await prepare('b');
    await expect(register('a')).resolves.toMatchObject({
      status: 200,
      body: { workspaceId: 'workspace-a', contextCount: 1 },
    });
    await expect(register('b')).resolves.toMatchObject({
      status: 200,
      body: { workspaceId: 'workspace-b', contextCount: 2 },
    });
    await expect(register('a')).resolves.toMatchObject({
      status: 200,
      body: { contextCount: 2 },
    });

    expect((await attest(a)).status).toBe(200);
    expect((await attest(b)).status).toBe(200);
    expect((await attest(b, a.token)).status).not.toBe(200);
    expect((await attest({ ...a, workspaceId: b.workspaceId })).status).toBe(
      409,
    );
    expect((await attest({ ...a, workspaceGeneration: '2' })).status).toBe(409);
    expect((await attest({ ...a, mountRoot: b.mountRoot })).status).toBe(409);

    const builds = vi.mocked(buildManagedExternalPoolSlot).mock.calls;
    expect(builds).toHaveLength(2);
    expect(builds[0]![1].outboxBudget).toBe(builds[1]![1].outboxBudget);
  });

  it('refuses what it cannot serve and keeps the other slots', async () => {
    const a = await prepare('a');
    await register('a');
    const refused = async (name: string, status: number, code: string) =>
      expect(await register(name)).toMatchObject({ status, body: { code } });

    for (const name of ['absent', '../contexts/a', '.a', '']) {
      await refused(name, 400, 'managed_runtime_attestation_invalid');
    }
    await expect(
      post(MANAGED_RUNTIME_POOL_REGISTER_PATH, POOL_BOOT.token, {
        protocolVersion: 1,
        boot: a,
      }),
    ).resolves.toMatchObject({ status: 400 });

    await prepare('foreign', { tenantId: 'other' });
    await refused('foreign', 409, 'managed_runtime_identity_conflict');
    await prepare('session', { isolationClass: 'session' });
    await refused('session', 400, 'managed_runtime_pool_profile_unsupported');
    await prepare('pool-token', { token: POOL_BOOT.token });
    await refused('pool-token', 409, 'managed_runtime_pool_conflict');
    await prepare('same-token', { token: a.token });
    await refused('same-token', 409, 'managed_runtime_pool_conflict');
    await prepare('open');
    await fs.chmod(path.join(root, 'contexts/open'), 0o755);
    await refused('open', 400, 'managed_runtime_attestation_invalid');

    expect((await attest(a)).status).toBe(200);
  });

  it('serves a directory only once, also for overlapping registrations', async () => {
    const mounts = path.join(root, 'mounts');
    await prepare('a');
    await register('a');
    await prepare('inner', { mountRoot: path.join(mounts, 'a/inner') });
    await prepare('a-sibling', { mountRoot: path.join(mounts, 'a-sibling') });
    await expect(register('inner')).resolves.toMatchObject({
      status: 409,
      body: { code: 'managed_runtime_pool_mount_conflict' },
    });
    expect((await register('a-sibling')).status).toBe(200);

    await prepare('p');
    await prepare('p-inner', { mountRoot: path.join(mounts, 'p/inner') });
    const answers = await Promise.all([register('p'), register('p-inner')]);
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409]);
  });

  it('builds one slot for repeated registrations of one binding', async () => {
    await prepare('a');
    const answers = await Promise.all(['a', 'a', 'a'].map(register));
    expect(answers.map((answer) => answer.status)).toEqual([200, 200, 200]);
    expect(buildManagedExternalPoolSlot).toHaveBeenCalledTimes(1);
  });

  it('remembers a drain, frees its place and keeps the other slots', async () => {
    const a = await prepare('a');
    const b = await prepare('b');
    await register('a');
    await register('b');

    const first = await drain(a);
    expect(first).toMatchObject({ status: 200, body: { state: 'drained' } });
    expect((await attest(a)).status).toBe(401);
    expect(await drain(a)).toEqual(first);
    expect((await attest(b)).status).toBe(200);
    await expect(register('a')).resolves.toMatchObject({
      status: 409,
      body: { code: 'managed_runtime_pool_drained' },
    });
    await vi.waitFor(async () =>
      expect((await fs.readdir(path.join(root, 'contexts/a'))).sort()).toEqual([
        'boot.json',
        'drained.json',
        'registration.json',
      ]),
    );

    const next = await prepare('a-next', { mountRoot: a.mountRoot });
    await expect(register('a-next')).resolves.toMatchObject({
      status: 200,
      body: { contextCount: 2 },
    });

    await restart();
    expect((await attest(a)).status).toBe(401);
    expect(await drain(a)).toEqual(first);
    expect((await drain({ ...a, leaseId: 'other' })).status).not.toBe(200);
    expect((await attest(next)).status).toBe(200);
    expect((await attest(b)).status).toBe(200);

    await expect(
      post(MANAGED_RUNTIME_POOL_UNREGISTER_PATH, POOL_BOOT.token, {
        protocolVersion: 1,
        runtimeInstanceId: a.runtimeInstanceId,
        runtimeIncarnation: a.runtimeIncarnation,
        leaseId: a.leaseId,
        epoch: a.epoch,
      }),
    ).resolves.toMatchObject({
      status: 200,
      body: { stopped: true, remainingContexts: 2 },
    });
    expect((await drain(a)).status).toBe(401);
  });

  it('starts the next generation of a Workspace without what the last one installed', async () => {
    const a = await prepare('a');
    expect((await register('a')).status).toBe(200);
    const directory = resolveManagedExtensionConfigurationDirectory(
      path.join(root, 'cache'),
      a,
    );
    const installed = path.join(directory, 'sessions', 'session.json');
    const archive = path.join(directory, 'packages', 'package.tar.gz');
    for (const file of [installed, archive]) {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, '{}');
    }
    await restart();
    await expect(fs.access(installed)).resolves.toBeUndefined();

    expect((await drain(a)).body).toMatchObject({ state: 'drained' });
    const next = await prepare('a-2', {
      workspaceId: a.workspaceId,
      storageId: a.storageId,
      mountRoot: a.mountRoot,
      epoch: 2,
    });
    expect((await register('a-2')).status).toBe(200);
    await expect(fs.access(installed)).rejects.toThrow('ENOENT');
    await expect(fs.access(archive)).resolves.toBeUndefined();

    await fs.mkdir(path.dirname(installed));
    await fs.writeFile(installed, '{}');
    await restart();
    expect((await attest(next)).status).toBe(200);
    expect((await attest(a)).status).toBe(401);
    await expect(fs.access(installed)).resolves.toBeUndefined();
  });

  it.each(['a', 'z'])(
    'never serves a drained binding from another directory (%s)',
    async (copy) => {
      const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      const boot = await prepare('m');
      await fs.cp(
        path.join(root, 'contexts/m'),
        path.join(root, 'contexts', copy),
        { recursive: true },
      );
      await register('m');
      expect((await register(copy)).status).toBe(200);
      const proof = await drain(boot);
      expect(proof.body['state']).toBe('drained');
      const refused = {
        status: 409,
        body: { code: 'managed_runtime_pool_drained' },
      };
      expect(await register(copy)).toMatchObject(refused);

      vi.mocked(buildManagedExternalPoolSlot).mockClear();
      await restart();
      const messages = stderr.mock.calls.map(([line]) => String(line));
      stderr.mockRestore();
      expect(buildManagedExternalPoolSlot).not.toHaveBeenCalled();
      expect(messages).toEqual([
        expect.stringContaining(
          `binding ${copy} was not restored: managed_runtime_pool_drained`,
        ),
      ]);
      expect((await attest(boot)).status).toBe(401);
      expect(await drain(boot)).toEqual(proof);
      expect(await register(copy)).toMatchObject(refused);
    },
  );

  it('does not serve a binding whose saved drain it cannot read', async () => {
    const a = await prepare('a');
    await register('a');
    await drain(a);
    const marker = path.join(root, 'contexts/a/drained.json');
    const saved = JSON.parse(await fs.readFile(marker, 'utf8'));
    for (const broken of [
      null,
      false,
      {},
      { ...saved, state: 'undrained' },
      { ...saved, proof: {} },
      { ...saved, receipts: undefined },
    ]) {
      await fs.writeFile(marker, JSON.stringify(broken));
      await restart();
      expect((await attest(a)).status).toBe(503);
      expect((await drain(a)).status).toBe(409);
      expect((await register('a')).status).toBe(400);
    }
    await fs.writeFile(marker, JSON.stringify(saved));
    await restart();
    expect((await drain(a)).body).toMatchObject(saved);
  });

  it('does not report a drain that it could not save', async () => {
    const a = await prepare('a');
    await register('a');
    const marker = path.join(root, 'contexts/a/drained.json');
    await fs.mkdir(path.join(marker, 'occupied'), { recursive: true });
    await expect(drain(a)).resolves.toMatchObject({
      status: 200,
      body: { state: 'unknown' },
    });
    await fs.rm(marker, { recursive: true });
    await expect(drain(a)).resolves.toMatchObject({
      body: { state: 'drained' },
    });
  });

  it('limits the live slots, not the drained ones', async () => {
    const boots = await Promise.all(
      Array.from({ length: MAX_MANAGED_RUNTIME_POOL_SLOTS }, (_, index) =>
        prepare(`s${index}`),
      ),
    );
    const answers = await Promise.all(
      boots.map((_, index) => register(`s${index}`)),
    );
    expect(new Set(answers.map((answer) => answer.status))).toEqual(
      new Set([200]),
    );
    await prepare('late');
    await expect(register('late')).resolves.toMatchObject({
      status: 503,
      body: { code: 'managed_runtime_pool_full' },
    });
    await drain(boots[0]!);
    expect((await register('late')).status).toBe(200);
  });

  it('answers for a slot that it could not bring back after a restart', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const a = await prepare('a');
    const b = await prepare('b');
    await prepare('broken');
    await register('a');
    await register('b');
    await pool.close();
    await fs.rename(a.mountRoot, `${a.mountRoot}-moved`);
    await fs.symlink(`${a.mountRoot}-moved`, a.mountRoot);
    await fs.writeFile(path.join(root, 'contexts/broken/boot.json'), '{');
    await fs.mkdir(path.join(root, 'contexts/.unfinished'));
    await start();

    const messages = stderr.mock.calls.map(([line]) => String(line));
    stderr.mockRestore();
    expect(messages.filter((line) => line.includes('not restored'))).toEqual([
      expect.stringContaining('binding broken was'),
      expect.stringContaining('binding a was'),
    ]);
    expect((await attest(b)).status).toBe(200);
    // A 401 or 409 here would count as another identity and block the binding.
    expect((await attest(a)).status).toBe(503);
    await expect(post(EXECUTE, a.token, {}, a)).resolves.toEqual({
      status: 409,
      body: {
        code: 'managed_context_unavailable',
        error: expect.any(String),
      },
    });

    await fs.rm(a.mountRoot);
    await fs.rename(`${a.mountRoot}-moved`, a.mountRoot);
    await expect(register('a')).resolves.toMatchObject({
      status: 200,
      body: { contextCount: 2 },
    });
    expect((await attest(a)).status).toBe(200);
  });

  it('takes a tenant exactly when it hosts external bindings', async () => {
    const { tenantId: _tenantId, ...local } = POOL_BOOT;
    await expect(startManagedRuntimePoolWorker(POOL_BOOT)).rejects.toThrow();
    await expect(
      startManagedRuntimePoolWorker(local, {
        external: {
          port: 0,
          contextsDirectory: path.join(root, 'contexts'),
          readBoot: () => Promise.reject(new Error('unused')),
        },
      }),
    ).rejects.toThrow();
  });

  it('reads the pool boot file only from a private directory', async () => {
    const file = path.join(root, 'boot.json');
    await fs.writeFile(file, JSON.stringify(POOL_BOOT), { mode: 0o600 });
    await expect(readManagedRuntimeContainerBoot(file)).resolves.toEqual(
      POOL_BOOT,
    );
    await fs.chmod(root, 0o755);
    await expect(readManagedRuntimeContainerBoot(file)).rejects.toThrow();
  });
});
