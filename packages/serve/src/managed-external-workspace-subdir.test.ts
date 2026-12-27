/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as storage } from 'node:fs';
import { ManagedToolExecutor } from './managed-runtime-tool-executor.js';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import { createServer, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { managedToolDigest } from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';
import {
  readManagedExternalBoot,
  type ManagedExternalContextBoot,
} from './managed-external-storage.js';
import { startManagedRuntimeAttestationWorker } from './managed-runtime-attestation-worker.js';
import {
  ManagedContextMount,
  registerManagedContextRoutes,
} from './managed-context-worker.js';
import {
  WORKSPACE_ACTIVATION_ROUTE,
  WORKSPACE_CAPABILITY_DIGEST,
  WORKSPACE_CONTEXT_CONFIG_REF,
  WORKSPACE_EXECUTION_PROFILE,
} from './managed-workspace-activation.js';
import { computeManagedContextDigest } from './managed-workspace-binding.js';

const CONTEXT_ROUTE = '/internal/managed-runtime/v3/context';
const UNAVAILABLE = {
  code: 'managed_context_unavailable',
  error: 'Managed context directory is unavailable.',
};

describe.skipIf(process.platform === 'win32')(
  'external workspace subdirectory initialization',
  () => {
    let root: string;
    let boot: ManagedExternalContextBoot;
    const closers: Array<() => Promise<void>> = [];

    beforeEach(async () => {
      root = await fs.realpath(
        await fs.mkdtemp(path.join(tmpdir(), 'external-subdir-')),
      );
      boot = {
        type: 'boot',
        version: 2,
        managedContext: 'managed-context/1',
        token: 'private-boot-token',
        leaseId: 'lease-a',
        epoch: 1,
        tenantId: 'tenant-a',
        workspaceId: 'workspace-a',
        workspaceGeneration: '1',
        runtimeInstanceId: 'runtime-a',
        runtimeIncarnation: 'incarnation-a',
        provisionRequestId: 'provision-a',
        isolationClass: 'workspace',
        capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
        storageId: 'external-storage-a',
        mountRoot: path.join(root, 'workspace'),
        storage: {
          kind: 'external',
          physicalKey: 'physical-a',
          aliasPath: '/external/workspace-a',
          mountRoot: path.join(root, 'workspace'),
          registrationRevision: 1,
        },
      };
    });

    afterEach(async () => {
      try {
        await Promise.allSettled(closers.splice(0).map((close) => close()));
      } finally {
        vi.restoreAllMocks();
        await fs.rm(root, { recursive: true, force: true });
      }
    });

    async function startExternalWorker(
      overrides: Partial<ManagedExternalContextBoot> = {},
    ) {
      const currentBoot: ManagedExternalContextBoot = {
        ...boot,
        ...overrides,
      };
      const originalListen = Server.prototype.listen;
      vi.spyOn(Server.prototype, 'listen').mockImplementation(function (
        this: Server,
        ...args: unknown[]
      ) {
        const callback = args.find((arg) => typeof arg === 'function') as
          | (() => void)
          | undefined;
        return Reflect.apply(originalListen, this, [0, '127.0.0.1', callback]);
      } as typeof Server.prototype.listen);
      const { kind: _, ...storage } = currentBoot.storage;
      await fs.writeFile(
        path.join(root, 'registration.json'),
        JSON.stringify({ providerId: 'external-a', ...storage }),
        { mode: 0o600 },
      );
      await fs.writeFile(
        path.join(root, 'boot.json'),
        JSON.stringify(currentBoot),
        { mode: 0o600 },
      );
      const admitted = await readManagedExternalBoot(
        currentBoot,
        path.join(root, 'boot.json'),
      );
      const worker = await startManagedRuntimeAttestationWorker(
        admitted,
        undefined,
        undefined,
        4096,
      );
      closers.push(() => worker.close());
      const headers = {
        authorization: `Bearer ${currentBoot.token}`,
        'content-type': 'application/json',
        'cache-control': 'no-store',
        'x-qwen-managed-lease-id': currentBoot.leaseId,
        'x-qwen-managed-lease-epoch': String(currentBoot.epoch),
        'x-qwen-managed-storage-revision': String(
          currentBoot.storage.registrationRevision,
        ),
        'x-qwen-managed-runtime-incarnation': currentBoot.runtimeIncarnation,
      };
      const postRaw = (route: string, body: unknown) =>
        fetch(worker.ready.url + route, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
        });
      const bindingOf = (cwdRelative: string) => ({
        tenantId: currentBoot.tenantId,
        workspaceId: currentBoot.workspaceId,
        workspaceGeneration: currentBoot.workspaceGeneration,
        storageId: currentBoot.storageId,
        cwdRelative,
        contextRevision: '1',
        contextConfigRef: WORKSPACE_CONTEXT_CONFIG_REF,
      });
      const installRequest = (
        sessionId: string,
        cwdRelative: string,
        operationId = `install-${sessionId}`,
      ) => {
        const binding = bindingOf(cwdRelative);
        return {
          protocolVersion: 3,
          managedContext: 'managed-context/1',
          operationId,
          sessionId,
          binding,
          contextDigest: computeManagedContextDigest(binding),
        };
      };
      return { worker, currentBoot, postRaw, installRequest };
    }

    it('creates missing nested subdirectories on installContext and isolates sibling sessions', async ({
      skip,
    }) => {
      if (process.platform !== 'linux') skip();
      const { currentBoot, postRaw, installRequest } =
        await startExternalWorker();

      const installAndActivate = async (
        sessionId: string,
        cwdRelative: string,
      ) => {
        const req = installRequest(sessionId, cwdRelative);
        const installed = await postRaw(CONTEXT_ROUTE, req);
        expect(installed.status).toBe(200);
        const activation = {
          protocolVersion: 1,
          sessionId,
          contextDigest: req.contextDigest,
          contextConfigRef: req.binding.contextConfigRef,
          profile: WORKSPACE_EXECUTION_PROFILE,
        };
        const activated = await postRaw(WORKSPACE_ACTIVATION_ROUTE.path, {
          ...activation,
          operation: 'activate',
        });
        expect(activated.status).toBe(200);
        return activation;
      };

      const alpha = await installAndActivate('alpha', 'projects/alpha/nested');
      const bravo = await installAndActivate('bravo', 'projects/bravo/nested');

      for (const rel of [
        'projects',
        'projects/alpha',
        'projects/alpha/nested',
        'projects/bravo/nested',
      ]) {
        const stat = await fs.stat(path.join(currentBoot.mountRoot, rel));
        expect(stat.isDirectory()).toBe(true);
        expect(stat.mode & 0o777).toBe(0o700);
      }

      const execute = async (
        sessionId: string,
        callId: string,
        toolName: string,
        input: Record<string, string>,
      ) => {
        const response = await postRaw('/internal/managed-runtime/v2/execute', {
          protocolVersion: 2,
          reference: {
            sessionId,
            promptId: 'prompt-1',
            callId,
            argsDigest: managedToolDigest(input),
          },
          toolName,
          input,
        });
        expect(response.status).toBe(200);
        return response.json();
      };

      const writeAlpha = await execute('alpha', 'write-alpha', 'write_file', {
        file_path: 'note.txt',
        content: 'alpha-only',
      });
      expect(writeAlpha.result.executionStatus).toBe('success');
      const writeBravo = await execute('bravo', 'write-bravo', 'write_file', {
        file_path: 'note.txt',
        content: 'bravo-only',
      });
      expect(writeBravo.result.executionStatus).toBe('success');

      expect(
        await fs.readFile(
          path.join(currentBoot.mountRoot, 'projects/alpha/nested/note.txt'),
          'utf8',
        ),
      ).toBe('alpha-only');
      expect(
        await fs.readFile(
          path.join(currentBoot.mountRoot, 'projects/bravo/nested/note.txt'),
          'utf8',
        ),
      ).toBe('bravo-only');

      // Sibling containment remains intact across on-demand subdirectories.
      const crossRead = await execute('alpha', 'cross-read', 'read_file', {
        file_path: '../../bravo/nested/note.txt',
      });
      expect(crossRead.result.executionStatus).toBe('error');

      const released = await postRaw(WORKSPACE_ACTIVATION_ROUTE.path, {
        ...alpha,
        operation: 'release',
      });
      expect(released.status).toBe(200);

      const readBravo = await execute('bravo', 'read-bravo', 'read_file', {
        file_path: 'note.txt',
      });
      expect(readBravo.result.executionStatus).toBe('success');
      expect(JSON.stringify(readBravo.result)).toContain('bravo-only');

      await postRaw(WORKSPACE_ACTIVATION_ROUTE.path, {
        ...bravo,
        operation: 'release',
      });
    });

    it('handles concurrent installContext calls for the same missing nested subdirectory', async ({
      skip,
    }) => {
      if (process.platform !== 'linux') skip();
      const { currentBoot, postRaw, installRequest } =
        await startExternalWorker();

      const [first, second] = await Promise.all([
        postRaw(
          CONTEXT_ROUTE,
          installRequest('session-1', 'shared/team/workspace', 'op-1'),
        ),
        postRaw(
          CONTEXT_ROUTE,
          installRequest('session-2', 'shared/team/workspace', 'op-2'),
        ),
      ]);
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      const stat = await fs.stat(
        path.join(currentBoot.mountRoot, 'shared/team/workspace'),
      );
      expect(stat.isDirectory()).toBe(true);
      expect(stat.mode & 0o777).toBe(0o700);
    });

    it.runIf(process.platform === 'linux')(
      'does not redirect mkdir when the parent is replaced by a link',
      async () => {
        const parent = path.join(root, 'parent');
        const outside = path.join(root, 'outside');
        await fs.mkdir(parent);
        await fs.mkdir(outside);
        const mount = new ManagedContextMount(root);
        vi.spyOn(storage, 'mkdir').mockImplementationOnce(
          async (target, options) => {
            await fs.rename(parent, path.join(root, 'original'));
            await fs.symlink(outside, parent);
            return fs.mkdir(target, options);
          },
        );
        expect(await mount.ensureDirectory('parent/new')).toBeUndefined();
        expect(await fs.readdir(outside)).toEqual([]);
        expect(await fs.readdir(path.join(root, 'original'))).toEqual(['new']);
      },
    );

    it.runIf(process.platform === 'linux').each([
      ['same', 'other-op'],
      ['other', 'same-op'],
    ])(
      'creates only the winning directory for session %s and operation %s',
      async (session, operation) => {
        const { currentBoot, postRaw, installRequest } =
          await startExternalWorker();
        const responses = await Promise.all([
          postRaw(CONTEXT_ROUTE, installRequest('same', 'first', 'same-op')),
          postRaw(CONTEXT_ROUTE, installRequest(session, 'second', operation)),
        ]);
        expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
        const loser = responses.findIndex((r) => r.status === 409);
        expect(await responses[loser].json()).toMatchObject({
          code: 'managed_context_conflict',
        });
        await expect(
          fs.stat(path.join(currentBoot.mountRoot, ['first', 'second'][loser])),
        ).rejects.toMatchObject({ code: 'ENOENT' });
      },
    );

    it
      .runIf(process.platform === 'linux')
      .each(['close', 'retireSsh'] as const)(
      'waits for directory initialization before %s completes',
      async (method) => {
        const { worker, postRaw, installRequest } = await startExternalWorker();
        const shutdown = vi.spyOn(ManagedToolExecutor.prototype, method);
        const ensure = ManagedContextMount.prototype.ensureDirectory;
        let finished = false;
        vi.spyOn(
          ManagedContextMount.prototype,
          'ensureDirectory',
        ).mockImplementationOnce(async function (
          this: ManagedContextMount,
          cwd,
        ) {
          await vi.waitFor(() => expect(shutdown).toHaveBeenCalled());
          const result = await ensure.call(this, cwd);
          finished = result !== undefined;
          return result;
        });
        const installing = postRaw(
          CONTEXT_ROUTE,
          installRequest('pending', 'nested/new'),
        );
        await vi.waitFor(() =>
          expect(
            ManagedContextMount.prototype.ensureDirectory,
          ).toHaveBeenCalled(),
        );
        if (method === 'close') {
          const request = Promise.allSettled([installing]);
          await worker.close();
          expect(finished).toBe(true);
          await request;
          return;
        }
        const stop = await postRaw(
          '/internal/managed-runtime/v2/publication:stop-drained',
          { protocolVersion: 2, channel: 'all' },
        );
        expect(await stop.json()).toMatchObject({ state: 'drained' });
        const finishedAtDrain = finished;
        expect((await installing).status).toBe(409);
        expect(finishedAtDrain).toBe(true);
      },
    );

    it.skipIf(process.platform === 'linux')(
      'refuses creation without descriptor-relative paths',
      async () => {
        expect(
          await new ManagedContextMount(root).ensureDirectory('missing'),
        ).toBeUndefined();
        expect(await fs.readdir(root)).toEqual([]);
      },
    );

    it('refuses symlinks and regular files in the path without creating directories through them', async () => {
      const { currentBoot, postRaw, installRequest } =
        await startExternalWorker();
      const outside = path.join(root, 'outside');
      await fs.mkdir(outside, { mode: 0o700 });
      const realDir = path.join(currentBoot.mountRoot, 'real-dir');
      await fs.mkdir(realDir, { mode: 0o700 });
      await fs.symlink(outside, path.join(currentBoot.mountRoot, 'escape'));
      await fs.symlink(realDir, path.join(currentBoot.mountRoot, 'internal'));
      await fs.symlink(
        path.join(outside, 'dangling-target'),
        path.join(currentBoot.mountRoot, 'dangling'),
      );
      await fs.writeFile(
        path.join(currentBoot.mountRoot, 'regular-file'),
        'data',
      );

      for (const [index, cwdRelative] of [
        'escape',
        'escape/child/deep',
        'internal',
        'internal/child',
        'dangling',
        'dangling/child',
        'regular-file',
        'regular-file/child',
      ].entries()) {
        const res = await postRaw(
          CONTEXT_ROUTE,
          installRequest(`bad-${index}`, cwdRelative, `op-bad-${index}`),
        );
        expect(res.status).toBe(409);
        expect(await res.json()).toStrictEqual(UNAVAILABLE);
      }

      expect(await fs.readdir(outside)).toStrictEqual([]);
      expect(await fs.readdir(realDir)).toStrictEqual([]);
    });

    it('does not recreate a deleted session directory during tool execution', async ({
      skip,
    }) => {
      if (process.platform !== 'linux') skip();
      const { currentBoot, postRaw, installRequest } =
        await startExternalWorker();
      const req = installRequest('ephemeral-session', 'ephemeral/sub');
      expect((await postRaw(CONTEXT_ROUTE, req)).status).toBe(200);
      expect(
        (
          await postRaw(WORKSPACE_ACTIVATION_ROUTE.path, {
            protocolVersion: 1,
            sessionId: 'ephemeral-session',
            contextDigest: req.contextDigest,
            contextConfigRef: req.binding.contextConfigRef,
            profile: WORKSPACE_EXECUTION_PROFILE,
            operation: 'activate',
          })
        ).status,
      ).toBe(200);

      const createdDir = path.join(currentBoot.mountRoot, 'ephemeral/sub');
      await fs.rm(createdDir, { recursive: true, force: true });

      const input = { file_path: 'note.txt', content: 'should-fail' };
      const execute = await postRaw('/internal/managed-runtime/v2/execute', {
        protocolVersion: 2,
        reference: {
          sessionId: 'ephemeral-session',
          promptId: 'prompt-1',
          callId: 'call-after-delete',
          argsDigest: managedToolDigest(input),
        },
        toolName: 'write_file',
        input,
      });
      expect(execute.status).toBe(409);
      await expect(fs.lstat(createdDir)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    });

    it('keeps session-isolated external workers read-only for missing subdirectories', async () => {
      const { currentBoot, postRaw, installRequest } =
        await startExternalWorker({ isolationClass: 'session' });

      const refused = await postRaw(
        CONTEXT_ROUTE,
        installRequest('session-only', 'missing/sub'),
      );
      expect(refused.status).toBe(409);
      expect(await refused.json()).toStrictEqual(UNAVAILABLE);
      await expect(
        fs.lstat(path.join(currentBoot.mountRoot, 'missing')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('keeps non-external workspace-isolated workers read-only for missing subdirectories', async () => {
      const localMountRoot = path.join(root, 'local-workspace');
      await fs.mkdir(localMountRoot, { mode: 0o700 });
      const { storage: _, ...localBoot } = {
        ...boot,
        mountRoot: localMountRoot,
        isolationClass: 'workspace' as const,
      };
      const app = express();
      const executor = registerManagedContextRoutes(app, localBoot);
      const server: Server = createServer(app);
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );
      closers.push(async () => {
        await executor.close();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      });
      const port = (server.address() as AddressInfo).port;
      const binding = {
        tenantId: localBoot.tenantId,
        workspaceId: localBoot.workspaceId,
        workspaceGeneration: localBoot.workspaceGeneration,
        storageId: localBoot.storageId,
        cwdRelative: 'missing/sub',
        contextRevision: '1',
        contextConfigRef: WORKSPACE_CONTEXT_CONFIG_REF,
      };
      const res = await fetch(`http://127.0.0.1:${port}${CONTEXT_ROUTE}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${localBoot.token}`,
          'content-type': 'application/json',
          'cache-control': 'no-store',
          'x-qwen-managed-lease-id': localBoot.leaseId,
          'x-qwen-managed-lease-epoch': String(localBoot.epoch),
        },
        body: JSON.stringify({
          protocolVersion: 3,
          managedContext: 'managed-context/1',
          operationId: 'op-local',
          sessionId: 'local-session',
          binding,
          contextDigest: computeManagedContextDigest(binding),
        }),
      });
      expect(res.status).toBe(409);
      expect(await res.json()).toStrictEqual(UNAVAILABLE);
      await expect(
        fs.lstat(path.join(localMountRoot, 'missing')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('refuses invalid paths and replaced mount roots in ManagedContextMount.ensureDirectory', async () => {
      const mountRoot = path.join(root, 'pinned-root');
      await fs.mkdir(mountRoot, { mode: 0o700 });
      const mount = new ManagedContextMount(mountRoot);

      expect(await mount.ensureDirectory('.')).toBe(mountRoot);
      for (const invalid of [
        '',
        '../escape',
        'a/../b',
        '/absolute',
        'a//b',
        './a',
        'a\\b',
      ]) {
        expect(await mount.ensureDirectory(invalid)).toBeUndefined();
      }

      // Swap mountRoot after pinning its device and inode.
      const moved = path.join(root, 'moved-original');
      await fs.rename(mountRoot, moved);
      await fs.mkdir(mountRoot, { mode: 0o700 });

      expect(
        await mount.ensureDirectory('should-not-create/sub'),
      ).toBeUndefined();
      await expect(
        fs.lstat(path.join(mountRoot, 'should-not-create')),
      ).rejects.toMatchObject({ code: 'ENOENT' });

      // Missing mountRoot with '.' is never created by ensureDirectory.
      const absentRoot = path.join(root, 'absent-root');
      const absentMount = new ManagedContextMount(absentRoot);
      expect(await absentMount.ensureDirectory('.')).toBeUndefined();
      await expect(fs.lstat(absentRoot)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    });
  },
);
