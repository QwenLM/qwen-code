/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { Server } from 'node:http';
import { prepareManagedExtensionPackage } from '@qwen-code/qwen-code-core/extension/managed-package.js';
import { connect, createServer, type AddressInfo } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { ManagedCsiMount } from './managed-csi-mount.js';
import { parseManagedCsiFileBoot } from './managed-csi-file-envelope.js';
import type { ManagedSshRuntime } from './managed-runtime-ssh-worker.js';
import * as csiFileWorker from './managed-csi-file-worker.js';
import {
  MANAGED_CSI_ACK_PATH,
  parseManagedCsiBoot,
  type ManagedCsiPodIdentity,
  type ManagedCsiAckRequest,
} from './managed-csi-envelope.js';
import type { ManagedShellCapturePublisher } from './managed-runtime-tool-executor.js';
import {
  isManagedContextReady,
  type ManagedContextBoot,
} from './managed-context-envelope.js';
import {
  readManagedRuntimeWorkerBoot,
  startManagedRuntimeAttestationWorker,
  type ManagedRuntimeAttestationWorkerHandle,
  type ManagedRuntimeWorkerBoot,
  type ManagedRuntimeWorkerReady,
} from './managed-runtime-attestation-worker.js';
import {
  MANAGED_RUNTIME_LEDGER_ENV,
  ManagedRuntimeLedger,
  testInternals,
} from './managed-runtime-ledger.js';
import { ManagedToolExecutor } from './managed-runtime-tool-executor.js';
import {
  MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST,
  MANAGED_EXTENSION_LINUX_CAPABILITY_DIGEST,
} from './managed-extension-profile.js';
import { MANAGED_SHELL_PUBLISHER_ROUTE } from './managed-shell-publisher.js';
import { MANAGED_SHELL_WORKER_ROUTE } from './managed-shell-routes.js';
import { MANAGED_MONITOR_WORKER_ROUTE } from './managed-monitor-routes.js';
import {
  WORKSPACE_CAPABILITY_DIGEST,
  WORKSPACE_CONTEXT_CONFIG_REF,
} from './managed-workspace-activation.js';
import { EXTERNAL_PUBLICATION_ROUTES } from './managed-external-publication.js';
import type { ManagedExternalContextBoot } from './managed-external-storage.js';
import { MANAGED_TOOL_RESULT_PROTOCOL } from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result.js';

const boot = Object.freeze({
  type: 'boot',
  version: 1,
  token: 'worker-secret',
  runtimeInstanceId: 'runtime-instance-1',
  runtimeIncarnation: 'runtime-incarnation-1',
  leaseId: 'lease-1',
  epoch: 7,
  provisionRequestId: 'provision-request-1',
  tenantId: 'tenant-1',
  workspaceId: 'workspace-1',
  workspaceGeneration: 'workspace-generation-1',
  workspaceCwd: '/workspace/project',
  capabilityDigest: `sha256:${'a'.repeat(64)}`,
  isolationClass: 'workspace',
} satisfies ManagedRuntimeWorkerBoot);

const contextFixtures = JSON.parse(
  readFileSync(
    new URL('./contracts/managed-context-v1.fixtures.json', import.meta.url),
    'utf8',
  ),
) as {
  boot: ManagedContextBoot;
  attestationCases: Array<{ id: string; body: unknown }>;
};

const openWorkers = new Set<ManagedRuntimeAttestationWorkerHandle>();

afterEach(async () => {
  await Promise.all([...openWorkers].map((worker) => worker.close()));
  openWorkers.clear();
});

function attestationRequest(origin: string): Promise<Response> {
  return fetch(`${origin}/internal/managed-runtime/v2/attest`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${boot.token}`,
      'cache-control': 'no-store',
      'content-type': 'application/json',
      'x-qwen-managed-lease-id': boot.leaseId,
      'x-qwen-managed-lease-epoch': String(boot.epoch),
    },
    body: JSON.stringify({
      protocolVersion: 2,
      provisionRequestId: boot.provisionRequestId,
      tenantId: boot.tenantId,
      workspaceId: boot.workspaceId,
      workspaceGeneration: boot.workspaceGeneration,
      workspaceCwd: boot.workspaceCwd,
      capabilityDigest: boot.capabilityDigest,
      isolationClass: boot.isolationClass,
    }),
  });
}

function connects(host: string, port: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = connect({ host, port, timeout: 1_000 });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('timeout', () => {
      socket.destroy();
      resolve(false);
    });
    socket.once('error', () => resolve(false));
  });
}

async function waitForReady(
  child: ReturnType<typeof spawn>,
): Promise<ManagedRuntimeWorkerReady> {
  return await new Promise<ManagedRuntimeWorkerReady>((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error('Managed Runtime worker did not become ready.')),
      15_000,
    );
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      const newline = stdout.indexOf('\n');
      if (newline === -1) return;
      clearTimeout(timeout);
      try {
        resolve(
          JSON.parse(stdout.slice(0, newline)) as ManagedRuntimeWorkerReady,
        );
      } catch (error) {
        reject(error);
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.once('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once('exit', (code) => {
      if (code !== null && code !== 0) {
        clearTimeout(timeout);
        reject(
          new Error(`Managed Runtime worker exited ${code}: ${stderr.trim()}`),
        );
      }
    });
  });
}

describe('Managed Runtime attestation worker', () => {
  it('refuses an SSH runtime for every CSI boot before worker delegation', async () => {
    const fixtures = JSON.parse(
      readFileSync(
        new URL(
          './contracts/managed-csi-files-v2.fixtures.json',
          import.meta.url,
        ),
        'utf8',
      ),
    ) as { boot: unknown; executionBoot5: unknown; finalizationBoot6: unknown };
    const start = vi
      .spyOn(csiFileWorker, 'startManagedCsiFileWorker')
      .mockRejectedValue(new Error('private worker delegation must not run'));
    onTestFinished(() => start.mockRestore());
    const sshRuntime = {} as ManagedSshRuntime;
    for (const document of [
      fixtures.boot,
      fixtures.executionBoot5,
      fixtures.finalizationBoot6,
    ]) {
      const csi = parseManagedCsiFileBoot(document);
      await expect(
        startManagedRuntimeAttestationWorker(
          csi,
          undefined,
          undefined,
          43190,
          sshRuntime,
        ),
      ).rejects.toThrow('Managed Runtime worker boot payload is invalid.');
    }
    expect(start).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === 'win32')(
    'keeps background Shell and monitor disabled for SSH extension workers',
    async () => {
      const directory = await mkdtemp(
        path.join(tmpdir(), 'qwen-ssh-extensions-'),
      );
      onTestFinished(() => rm(directory, { recursive: true, force: true }));
      const workspace = path.join(directory, 'workspace');
      await mkdir(workspace);
      const contextBoot: ManagedContextBoot = {
        ...contextFixtures.boot,
        mountRoot: workspace,
        capabilityDigest: MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST,
        managedExtensions: {
          enabled: true,
          mode: 'developer-process-group',
          cacheDirectory: path.join(directory, 'cache'),
        },
      };
      const sshRuntime = {
        verifyStorage: vi.fn().mockResolvedValue(undefined),
        register: vi.fn(),
      } as unknown as ManagedSshRuntime;
      const worker = await startManagedRuntimeAttestationWorker(
        contextBoot,
        undefined,
        undefined,
        undefined,
        sshRuntime,
      );
      try {
        for (const route of [
          MANAGED_SHELL_WORKER_ROUTE,
          MANAGED_MONITOR_WORKER_ROUTE,
        ]) {
          const response = await fetch(worker.ready.url + route.path, {
            method: 'POST',
            headers: {
              authorization: `Bearer ${contextBoot.token}`,
              'cache-control': 'no-store',
              'x-qwen-managed-lease-id': contextBoot.leaseId,
              'x-qwen-managed-lease-epoch': String(contextBoot.epoch),
            },
          });
          expect(response.status).toBe(501);
          expect(await response.json()).toEqual({
            code: 'managed_runtime_profile_unsupported',
          });
        }
      } finally {
        await worker.close();
      }
    },
  );

  it('reads one bounded closed boot payload from stdin', async () => {
    const serialized = JSON.stringify(boot);
    const parsed = await readManagedRuntimeWorkerBoot(
      Readable.from([serialized.slice(0, 17), serialized.slice(17)]),
    );

    expect(parsed).toEqual(boot);
  });

  it.each([
    ['malformed JSON', '{'],
    ['unknown field', JSON.stringify({ ...boot, unexpected: true })],
    ['oversized payload', `${JSON.stringify(boot)}${' '.repeat(32 * 1024)}`],
    ['wrong version', JSON.stringify({ ...boot, version: 2 })],
    ['string version', JSON.stringify({ ...boot, version: '1' })],
    ['wrong type', JSON.stringify({ ...boot, type: 'ready' })],
    [
      'missing key',
      JSON.stringify(
        Object.fromEntries(
          Object.entries(boot).filter(([key]) => key !== 'workspaceId'),
        ),
      ),
    ],
    [
      'renamed key',
      JSON.stringify(
        Object.fromEntries(
          Object.entries(boot).map(([key, value]) => [
            key === 'tenantId' ? 'tenant' : key,
            value,
          ]),
        ),
      ),
    ],
    ['null payload', 'null'],
  ])('rejects an invalid boot payload: %s', async (_label, payload) => {
    await expect(
      readManagedRuntimeWorkerBoot(Readable.from([payload])),
    ).rejects.toThrow('Managed Runtime worker boot payload is invalid.');
  });

  it('still reads a boot v1 document whose bytes are not all UTF-8', async () => {
    const [before, after] = JSON.stringify({
      ...boot,
      workspaceCwd: '/workspace/X',
    }).split('X');
    const document = Buffer.concat([
      Buffer.from(before!),
      Buffer.from([0xff]),
      Buffer.from(after!),
    ]);

    await expect(
      readManagedRuntimeWorkerBoot(Readable.from([document])),
    ).resolves.toMatchObject({ workspaceCwd: '/workspace/\ufffd' });
  });

  it('rejects boot input that is not closed within the startup deadline', async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    // A plain Readable never ends on its own; the deadline has to destroy it
    // rather than end it.
    const input = new Readable({ read() {} });
    const result = readManagedRuntimeWorkerBoot(input).catch(
      (error: unknown) => error,
    );

    await vi.advanceTimersByTimeAsync(29_999);
    expect(input.destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toEqual(
      new Error('Managed Runtime worker boot payload is invalid.'),
    );
    expect(input.destroyed).toBe(true);
    expect(input.readableEnded).toBe(false);
  }, 5_000);

  it('accepts a boot payload of exactly 32 KiB', async () => {
    const serialized = JSON.stringify(boot);
    const payload = serialized.padEnd(32 * 1024, ' ');
    expect(Buffer.byteLength(payload)).toBe(32 * 1024);

    await expect(
      readManagedRuntimeWorkerBoot(Readable.from([payload])),
    ).resolves.toEqual(boot);
  });

  it('rejects a boot payload one byte over 32 KiB split across chunks', async () => {
    // Fake timers keep the startup deadline from firing, and the input never
    // ends, so only the running size count can reject it.
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const serialized = JSON.stringify(boot);
    const input = new Readable({ read() {} });
    input.push(serialized);
    const result = readManagedRuntimeWorkerBoot(input);
    // The reader has already taken the first chunk, so the second arrives as
    // a separate byte chunk, as stdin delivers them.
    expect(
      input.readableLength,
      'precondition: the reader took the first chunk, so the second arrives on its own',
    ).toBe(0);
    input.push(' '.repeat(32 * 1024 + 1 - Buffer.byteLength(serialized)));

    await expect(result).rejects.toThrow(
      'Managed Runtime worker boot payload is invalid.',
    );
    expect(input.destroyed).toBe(true);
  }, 5_000);

  it('does not accept connections on other local addresses', async () => {
    const worker = await startManagedRuntimeAttestationWorker(boot);
    openWorkers.add(worker);
    const port = Number(new URL(worker.ready.url).port);
    expect(await connects('127.0.0.1', port)).toBe(true);

    // Which extra loopback and interface addresses reach a wildcard
    // listener differs by platform, so probe only those that do here.
    const wildcard = createServer((socket) => socket.destroy());
    await new Promise<void>((resolve, reject) => {
      wildcard.once('error', reject);
      wildcard.listen(0, '0.0.0.0', resolve);
    });
    onTestFinished(
      () => new Promise<void>((resolve) => wildcard.close(() => resolve())),
    );
    const wildcardPort = (wildcard.address() as AddressInfo).port;
    const candidates = [
      '127.0.0.2',
      ...Object.values(networkInterfaces())
        .flatMap((entries) => entries ?? [])
        .filter((entry) => entry.family === 'IPv4' && !entry.internal)
        .map((entry) => entry.address),
    ];
    const answering = async (hosts: string[], target: number) => {
      const answers = await Promise.all(
        hosts.map((host) => connects(host, target)),
      );
      return hosts.filter((_, index) => answers[index]);
    };
    const probes = await answering(candidates, wildcardPort);
    expect(probes).not.toHaveLength(0);

    expect(await answering(probes, port)).toEqual([]);
  });

  it('serves attestation on a loopback listener and rejects unknown routes', async () => {
    const worker = await startManagedRuntimeAttestationWorker(boot);
    openWorkers.add(worker);

    expect(worker.ready).toEqual({
      type: 'ready',
      version: 1,
      runtimeInstanceId: boot.runtimeInstanceId,
      runtimeIncarnation: boot.runtimeIncarnation,
      leaseId: boot.leaseId,
      epoch: boot.epoch,
      url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/u),
    });
    expect(worker.ready).not.toHaveProperty('token');

    const response = await attestationRequest(worker.ready.url);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-powered-by')).toBeNull();
    expect(await response.json()).toMatchObject({
      runtimeInstanceId: boot.runtimeInstanceId,
      runtimeIncarnation: boot.runtimeIncarnation,
      leaseId: boot.leaseId,
      epoch: boot.epoch,
    });

    const unknown = await fetch(`${worker.ready.url}/health`);
    expect(unknown.status).toBe(404);
    expect(unknown.headers.get('cache-control')).toBe('no-store');
  });

  it('keeps publication routes unowned without an external publication', async () => {
    const worker = await startManagedRuntimeAttestationWorker({
      ...contextFixtures.boot,
      capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
    });
    openWorkers.add(worker);
    expect(worker.ready.publication).toBeUndefined();
    for (const route of EXTERNAL_PUBLICATION_ROUTES) {
      const response = await fetch(worker.ready.url + route.path, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${contextFixtures.boot.token}`,
          'content-type': 'application/json',
          'x-qwen-managed-lease-id': contextFixtures.boot.leaseId,
          'x-qwen-managed-lease-epoch': String(contextFixtures.boot.epoch),
        },
        body: JSON.stringify({ protocolVersion: 2, channel: 'all' }),
      });
      expect(response.status).toBe(404);
    }
  });

  it.each([boot, contextFixtures.boot])(
    'creates a boot v$version ledger from the launch environment and never leaks its path',
    async (document) => {
      const sandbox = await mkdtemp(path.join(tmpdir(), 'qwen-worker-ledger-'));
      const ledgerFile = path.join(sandbox, 'worker.json');
      const previous = process.env[MANAGED_RUNTIME_LEDGER_ENV];
      const forWorkspace = vi.spyOn(ManagedToolExecutor, 'forWorkspace');
      const watch = vi.spyOn(ManagedRuntimeLedger.prototype, 'watch');
      onTestFinished(async () => {
        forWorkspace.mockRestore();
        watch.mockRestore();
        await worker.close().catch(() => undefined);
        if (previous === undefined) {
          delete process.env[MANAGED_RUNTIME_LEDGER_ENV];
        } else {
          process.env[MANAGED_RUNTIME_LEDGER_ENV] = previous;
        }
        await rm(sandbox, { recursive: true, force: true });
      });
      process.env[MANAGED_RUNTIME_LEDGER_ENV] = ledgerFile;

      const worker = await startManagedRuntimeAttestationWorker(document);

      if (document.version === 1) {
        expect(forWorkspace).toHaveBeenCalledWith(
          document.workspaceCwd,
          document.runtimeInstanceId,
          expect.objectContaining({ ledger: expect.any(ManagedRuntimeLedger) }),
        );
      } else expect(forWorkspace).not.toHaveBeenCalled();
      expect(watch).toHaveBeenCalledTimes(1);
      // The path is for the worker alone: no Shell command inherits the name
      // of the file that accounts for it.
      expect(process.env[MANAGED_RUNTIME_LEDGER_ENV]).toBeUndefined();
      expect(
        testInternals.readLedgerDocument(ledgerFile)?.worker.incarnation,
      ).toBe(document.runtimeIncarnation);
      await worker.close();
      expect(testInternals.readLedgerDocument(ledgerFile)).toBeUndefined();
    },
  );

  it('rejects an invalid identity before opening a listener', async () => {
    const listeners = () =>
      process
        .getActiveResourcesInfo()
        .filter((resource) => resource === 'TCPServerWrap').length;
    const before = listeners();

    await expect(
      startManagedRuntimeAttestationWorker({ ...boot, token: '' }),
    ).rejects.toThrow('Managed Runtime attestation identity is invalid.');
    expect(listeners()).toBe(before);
  });

  function spawnWorker(containerBootPath?: string): ReturnType<typeof spawn> {
    const cliEntry = fileURLToPath(
      new URL('../../cli/src/cli.ts', import.meta.url),
    );
    const packageRoot = fileURLToPath(new URL('../../cli', import.meta.url));
    const args = ['--import', 'tsx/esm'];
    if (containerBootPath !== undefined) {
      // The container ports are fixed in production. Give the child two
      // loopback ports of its own so other workers on the CI host can coexist.
      const loopback = `
        import { Server } from 'node:http';
        const listen = Server.prototype.listen;
        Server.prototype.listen = function (port, host, ...rest) {
          return (port === 43190 || port === 43191) && host === '0.0.0.0'
            ? listen.call(this, 0, '127.0.0.1', ...rest)
            : listen.call(this, ...arguments);
        };
      `;
      args.push(
        '--import',
        `data:text/javascript,${encodeURIComponent(loopback)}`,
      );
    }
    args.push(cliEntry, 'managed-runtime-worker');
    if (containerBootPath !== undefined) {
      args.push('--container-boot', containerBootPath);
    }
    const child = spawn(process.execPath, args, {
      cwd: packageRoot,
      env: { ...process.env, NO_COLOR: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    onTestFinished(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    });
    return child;
  }

  it('starts with boot v2 through the hidden CLI command', async () => {
    const contextBoot = contextFixtures.boot;
    const child = spawnWorker();
    child.stdin?.end(JSON.stringify(contextBoot));
    const ready = await waitForReady(child);

    expect(isManagedContextReady(ready, contextBoot)).toBe(true);
    const attestation = await fetch(
      `${ready.url}/internal/managed-runtime/v3/attest`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${contextBoot.token}`,
          'cache-control': 'no-store',
          'content-type': 'application/json',
          'x-qwen-managed-lease-id': contextBoot.leaseId,
          'x-qwen-managed-lease-epoch': String(contextBoot.epoch),
        },
        body: JSON.stringify(
          contextFixtures.attestationCases.find(
            (fixture) => fixture.id === 'canonical',
          )!.body,
        ),
      },
    );
    expect(attestation.status).toBe(200);

    const exited = new Promise<number | null>((resolve) =>
      child.once('exit', resolve),
    );
    child.kill('SIGTERM');
    expect(await exited).toBe(process.platform === 'win32' ? null : 0);
  }, 30_000);

  it.each([
    'workspace',
    ...(process.platform === 'darwin' || process.platform === 'linux'
      ? ['extensions', 'external extensions']
      : []),
  ])(
    'registers the Shell publisher in the native %s worker and requires an active Session',
    async (profile) => {
      const directory = await realpath(
        await mkdtemp(path.join(tmpdir(), 'qwen-publisher-')),
      );
      onTestFinished(() => rm(directory, { recursive: true, force: true }));
      const workspace = path.join(directory, 'workspace');
      await mkdir(workspace, { mode: 0o700 });
      const external = profile === 'external extensions';
      const linuxCgroup =
        profile === 'extensions' && process.platform === 'linux';
      const contextBoot: ManagedContextBoot = {
        ...contextFixtures.boot,
        mountRoot: workspace,
        capabilityDigest:
          profile !== 'workspace'
            ? linuxCgroup
              ? MANAGED_EXTENSION_LINUX_CAPABILITY_DIGEST
              : MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST
            : WORKSPACE_CAPABILITY_DIGEST,
        ...(profile !== 'workspace'
          ? {
              managedExtensions: {
                enabled: true,
                mode: linuxCgroup ? 'linux-cgroup' : 'developer-process-group',
                cacheDirectory: path.join(directory, 'private-cache'),
                ...(linuxCgroup ? { cgroupRoot: directory } : {}),
              },
            }
          : {}),
      };
      let containerBootPath: string | undefined;
      if (external) {
        const externalBoot: ManagedExternalContextBoot = {
          ...contextBoot,
          storageId: contextBoot.workspaceId,
          storage: {
            kind: 'ephemeral',
            mountRoot: workspace,
            workspaceId: contextBoot.workspaceId,
            registrationRevision: 1,
            provisionRequestId: contextBoot.provisionRequestId,
            runtimeIncarnation: contextBoot.runtimeIncarnation,
          },
        };
        containerBootPath = path.join(directory, 'boot.json');
        await writeFile(containerBootPath, JSON.stringify(externalBoot), {
          mode: 0o600,
        });
      }
      const child = spawnWorker(containerBootPath);
      child.stdin?.end(
        containerBootPath ? undefined : JSON.stringify(contextBoot),
      );
      const ready = await waitForReady(child);
      const response = await fetch(
        ready.url + MANAGED_SHELL_PUBLISHER_ROUTE.path,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${contextBoot.token}`,
            'cache-control': 'no-store',
            'content-type': 'application/json',
            'x-qwen-managed-lease-id': contextBoot.leaseId,
            'x-qwen-managed-lease-epoch': String(contextBoot.epoch),
          },
          body: JSON.stringify({
            protocolVersion: 3,
            toolResult: MANAGED_TOOL_RESULT_PROTOCOL,
            sessionId: 'uninstalled-session',
            publisher: {
              url: 'http://127.0.0.1:43123/internal/hosted-shell-publisher/v1',
              token: 'a'.repeat(43),
            },
          }),
        },
      );
      expect(response.status).toBe(409);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({
        code: 'managed_runtime_identity_conflict',
      });
      const exited = new Promise<number | null>((resolve) =>
        child.once('exit', resolve),
      );
      child.kill('SIGTERM');
      expect(await exited).toBe(process.platform === 'win32' ? null : 0);
    },
    30_000,
  );

  it.skipIf(process.platform === 'win32')(
    'serves Shell and Monitor and projects external package agents per Session',
    async () => {
      const directory = await realpath(
        await mkdtemp(path.join(tmpdir(), 'qwen-external-routes-')),
      );
      onTestFinished(() => rm(directory, { recursive: true, force: true }));
      const workspace = path.join(directory, 'workspace');
      await mkdir(path.join(workspace, 'services', 'api'), {
        recursive: true,
        mode: 0o700,
      });
      const source = path.join(directory, 'source');
      await mkdir(path.join(source, 'agents'), { recursive: true });
      await mkdir(path.join(source, 'skills', 'guide'), { recursive: true });
      await mkdir(path.join(source, 'commands'), { recursive: true });
      await writeFile(
        path.join(source, 'qwen-extension.json'),
        JSON.stringify({
          name: 'agents-fixture',
          version: '1.0.0',
          contextFileName: 'QWEN.md',
          workflows: 'workflows',
          mcpServers: {
            selected: { httpUrl: 'https://selected.example.test/mcp' },
            unselected: { httpUrl: 'https://unselected.example.test/mcp' },
          },
        }),
      );
      await writeFile(
        path.join(source, 'agents', 'reviewer.md'),
        '---\nname: reviewer\ndescription: Reviews changes.\n---\nReview the change.\n',
      );
      await writeFile(
        path.join(source, 'skills', 'guide', 'SKILL.md'),
        '---\nname: guide\ndescription: Explains package conventions.\n---\nFollow the package conventions.\n',
      );
      await writeFile(
        path.join(source, 'commands', 'check.md'),
        '---\ndescription: Runs a check.\n---\nCheck everything.\n',
      );
      await writeFile(
        path.join(source, 'QWEN.md'),
        'Package-level parent context.\n',
      );
      const target =
        process.platform === 'darwin'
          ? {
              platform: 'darwin' as const,
              arch: process.arch as 'arm64' | 'x64',
            }
          : {
              platform: 'linux' as const,
              arch: process.arch as 'arm64' | 'x64',
            };
      // The artifact is the producer's, not a hand-rolled tarball: the real
      // prepare route rewrites `qwen-extension.json` with `managedTarget` /
      // `managedSource` and packs its own file list, so a test that tars two
      // hardcoded entries pins a shape no client uploads.
      const artifact = await prepareManagedExtensionPackage(
        { type: 'local', source },
        { target, destination: path.join(directory, 'prepared') },
      );
      const bytes = readFileSync(artifact.archivePath);
      const pin = {
        extensionId: 'one',
        packageRevision: 1,
        packageDigest: artifact.packageDigest,
      };
      const contextBoot: ManagedContextBoot = {
        ...contextFixtures.boot,
        isolationClass: 'workspace',
        mountRoot: workspace,
        capabilityDigest: MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST,
        managedExtensions: {
          enabled: true,
          mode: 'developer-process-group',
          cacheDirectory: path.join(directory, 'private-cache'),
        },
      };
      const externalBoot: ManagedExternalContextBoot = {
        ...contextBoot,
        storageId: contextBoot.workspaceId,
        storage: {
          kind: 'ephemeral',
          mountRoot: workspace,
          workspaceId: contextBoot.workspaceId,
          registrationRevision: 1,
          provisionRequestId: contextBoot.provisionRequestId,
          runtimeIncarnation: contextBoot.runtimeIncarnation,
        },
      };
      const containerBootPath = path.join(directory, 'boot.json');
      await writeFile(containerBootPath, JSON.stringify(externalBoot), {
        mode: 0o600,
      });
      const child = spawnWorker(containerBootPath);
      const ready = await waitForReady(child);
      const headers = {
        authorization: `Bearer ${contextBoot.token}`,
        'cache-control': 'no-store',
        'content-type': 'application/json',
        'x-qwen-managed-lease-id': contextBoot.leaseId,
        'x-qwen-managed-lease-epoch': String(contextBoot.epoch),
      };
      const post = (route: string, body: unknown) =>
        fetch(ready.url + route, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
        });

      // The full-execution lane keeps the background Shell and Monitor routes:
      // a foreground-only regression would answer 501 here instead.
      const shell = await post(MANAGED_SHELL_WORKER_ROUTE.path, {});
      expect(shell.status).toBe(400);
      expect(await shell.json()).toEqual({ code: 'managed_shell_invalid' });
      const monitor = await post(MANAGED_MONITOR_WORKER_ROUTE.path, {});
      expect(monitor.status).toBe(400);
      expect(await monitor.json()).toEqual({ code: 'managed_monitor_invalid' });

      const uploaded = await fetch(
        `${ready.url}/internal/managed-runtime/v3/extensions/packages/${pin.packageDigest}`,
        {
          method: 'PUT',
          headers: { ...headers, 'content-type': 'application/gzip' },
          body: bytes,
        },
      );
      expect(uploaded.status).toBe(200);
      const prepareRequest = (operationId: string, storageId: string) => ({
        protocolVersion: 1,
        sessionKey: {
          tenantId: contextBoot.tenantId,
          workspaceId: contextBoot.workspaceId,
          sessionId: '550e8400-e29b-41d4-a716-446655440201',
        },
        contextBinding: {
          tenantId: contextBoot.tenantId,
          workspaceId: contextBoot.workspaceId,
          workspaceGeneration: contextBoot.workspaceGeneration,
          storageId,
          cwdRelative: 'services/api',
          contextConfigRef: WORKSPACE_CONTEXT_CONFIG_REF,
          contextRevision: '1',
        },
        operation: {
          kind: 'extension-prepare',
          operationId,
          command: {
            operationId,
            actorKey: 'a'.repeat(64),
            expectedRevision: 0,
            extensions: [pin],
          },
          expectedRevision: 0,
          extensions: [pin],
          baseMcpServers: [],
          baseHookCatalog: null,
          toolProfile: 'hosted-workspace-shell/1',
          packageManifests: { one: artifact.manifest },
        },
      });
      const prepared = await post(
        '/internal/managed-runtime/v3/extensions',
        prepareRequest(randomUUID(), contextBoot.workspaceId),
      );
      expect(prepared.status).toBe(200);
      const body = (await prepared.json()) as {
        result: {
          packages: Array<{
            degradedComponents?: string[];
            contributions: { agents: unknown[] };
          }>;
        };
      };
      // A legacy prepare from the same deployment still gets Skills only.
      expect(body.result.packages[0]!.degradedComponents).toEqual([
        'agents',
        'workflows',
      ]);
      expect(body.result.packages[0]!.contributions.agents).toEqual([]);
      const authorized = prepareRequest(randomUUID(), contextBoot.workspaceId);
      authorized.sessionKey.sessionId = randomUUID();
      const prepareAuthorized = (toolProfile: string) =>
        post('/internal/managed-runtime/v3/extensions', {
          ...authorized,
          operation: {
            ...authorized.operation,
            toolProfile,
            externalPackageChildren: true,
          },
        });
      expect(
        (await prepareAuthorized('hosted-workspace-external-files/1')).status,
      ).toBe(409);
      const admitted = await prepareAuthorized('hosted-workspace-shell/1');
      expect(admitted.status).toBe(200);
      const active = (await admitted.json()).result;
      expect(active.externalPackageChildren).toBe(true);
      expect(active.packages[0].contributions.agents).toHaveLength(1);
      expect(active.packages[0].contributions.skills).toHaveLength(1);
      expect(active.packages[0].contributions.commands).toHaveLength(1);
      expect(active.packages[0].contributions.context).toHaveLength(1);
      expect(active.packages[0].degradedComponents).toEqual(['workflows']);
      const downgraded = await post(
        '/internal/managed-runtime/v3/extensions',
        authorized,
      );
      expect(downgraded.status).toBe(409);
      const childPrepare = prepareRequest(
        randomUUID(),
        contextBoot.workspaceId,
      );
      childPrepare.sessionKey.sessionId = randomUUID();
      const prepareDirectChild = (servers: string[]) =>
        post('/internal/managed-runtime/v3/extensions', {
          ...childPrepare,
          operation: {
            ...childPrepare.operation,
            externalPackageChildren: true,
            externalPackageChildMcpServers: servers,
          },
        });
      const childResponse = await prepareDirectChild(['selected']);
      expect(childResponse.status).toBe(200);
      const childResult = (await childResponse.json()).result;
      expect(childResult.externalPackageChildMcpServers).toEqual(['selected']);
      expect(childResult.packages[0].contributions.agents).toEqual([]);
      expect(childResult.packages[0].contributions.commands).toEqual([]);
      expect(childResult.packages[0].contributions.context).toEqual([]);
      expect(childResult.packages[0].contributions.hooks).toEqual({});
      expect(childResult.packages[0].contributions.skills).toEqual([
        expect.objectContaining({
          name: 'agents-fixture:guide',
          description: 'Explains package conventions.',
          assetDirectory: 'skills/guide',
        }),
      ]);
      expect(childResult.packages[0].degradedComponents).toBeUndefined();
      expect(
        Object.keys(childResult.packages[0].contributions.mcpServers),
      ).toEqual(['selected']);
      expect(
        childResult.mcpServers.map(
          (server: { serverId: string }) => server.serverId,
        ),
      ).toEqual(['one:selected']);
      expect((await prepareDirectChild(['unselected'])).status).toBe(409);

      const contentOnlyChildPrepare = prepareRequest(
        randomUUID(),
        contextBoot.workspaceId,
      );
      contentOnlyChildPrepare.sessionKey.sessionId = randomUUID();
      const contentOnlyChildResponse = await post(
        '/internal/managed-runtime/v3/extensions',
        {
          ...contentOnlyChildPrepare,
          operation: {
            ...contentOnlyChildPrepare.operation,
            externalPackageChildren: true,
            externalPackageChildMcpServers: [],
          },
        },
      );
      expect(contentOnlyChildResponse.status).toBe(200);
      const contentOnlyChildResult = (await contentOnlyChildResponse.json())
        .result;
      expect(contentOnlyChildResult.externalPackageChildMcpServers).toEqual([]);
      expect(contentOnlyChildResult.packages[0].contributions.skills).toEqual([
        expect.objectContaining({
          name: 'agents-fixture:guide',
          description: 'Explains package conventions.',
          assetDirectory: 'skills/guide',
        }),
      ]);
      expect(contentOnlyChildResult.packages[0].contributions.agents).toEqual(
        [],
      );
      expect(contentOnlyChildResult.packages[0].contributions.commands).toEqual(
        [],
      );
      expect(contentOnlyChildResult.packages[0].contributions.context).toEqual(
        [],
      );
      expect(contentOnlyChildResult.packages[0].contributions.hooks).toEqual(
        {},
      );
      expect(
        contentOnlyChildResult.packages[0].contributions.mcpServers,
      ).toEqual({});
      expect(contentOnlyChildResult.mcpServers).toEqual([]);

      const exited = new Promise<number | null>((resolve) =>
        child.once('exit', resolve),
      );
      child.kill('SIGTERM');
      expect(await exited).toBe(0);

      // Control for the other disjunct of `agentsEnabled`: the same package on
      // a local worker keeps its agents, so dropping `transport !== 'external'`
      // — or narrowing the expression to the mode test — goes red here. The
      // mode is forced on every platform: the existing local worker test picks
      // it by platform, which on Linux satisfies the second disjunct instead.
      const local = spawnWorker();
      local.stdin?.end(JSON.stringify(contextBoot));
      const localReady = await waitForReady(local);
      const localUpload = await fetch(
        `${localReady.url}/internal/managed-runtime/v3/extensions/packages/${pin.packageDigest}`,
        {
          method: 'PUT',
          headers: { ...headers, 'content-type': 'application/gzip' },
          body: bytes,
        },
      );
      expect(localUpload.status).toBe(200);
      const localPrepared = await fetch(
        `${localReady.url}/internal/managed-runtime/v3/extensions`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify(
            prepareRequest(randomUUID(), contextBoot.storageId),
          ),
        },
      );
      expect(localPrepared.status).toBe(200);
      const localBody = (await localPrepared.json()) as {
        result: {
          packages: Array<{
            degradedComponents?: string[];
            contributions: { agents: unknown[] };
          }>;
        };
      };
      expect(localBody.result.packages[0]!.degradedComponents).toEqual([
        'workflows',
      ]);
      expect(localBody.result.packages[0]!.contributions.agents).toHaveLength(
        1,
      );
      const localExited = new Promise<number | null>((resolve) =>
        local.once('exit', resolve),
      );
      local.kill('SIGTERM');
      expect(await localExited).toBe(0);
    },
    30_000,
  );

  it.each([
    ['boot v2 with an extra key', { ...contextFixtures.boot, extra: true }],
    [
      'boot v2 with a relative mount root',
      { ...contextFixtures.boot, mountRoot: 'mnt' },
    ],
    ['boot v1 marked as version 2', { ...boot, version: 2 }],
  ])(
    'exits before the ready line when it refuses %s',
    async (_label, document) => {
      const child = spawnWorker();
      let stdout = '';
      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });
      const exited = new Promise<number | null>((resolve) =>
        child.once('exit', resolve),
      );
      child.stdin?.end(JSON.stringify(document));

      expect(await exited).not.toBe(0);
      expect(stdout).toBe('');
    },
    30_000,
  );

  // ChildProcess.kill() on Windows terminates the process outright: the
  // worker never sees the signal, and Node reports it as killed by that
  // signal with a null exit code.
  it.each(['SIGTERM', 'SIGINT'] as const)(
    'starts through the hidden CLI command and stops on %s',
    async (signal) => {
      const cliEntry = fileURLToPath(
        new URL('../../cli/src/cli.ts', import.meta.url),
      );
      const packageRoot = fileURLToPath(new URL('../../cli', import.meta.url));
      const child = spawn(
        process.execPath,
        ['--import', 'tsx/esm', cliEntry, 'managed-runtime-worker'],
        {
          cwd: packageRoot,
          env: { ...process.env, NO_COLOR: '1' },
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      );
      // Runs even when the test times out, so a worker that ignores the
      // signal is not left behind.
      onTestFinished(() => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
        }
      });
      child.stdin?.end(JSON.stringify(boot));
      const ready = await waitForReady(child);

      expect(ready).toMatchObject({
        type: 'ready',
        version: 1,
        runtimeInstanceId: boot.runtimeInstanceId,
        leaseId: boot.leaseId,
        epoch: boot.epoch,
      });
      expect(await attestationRequest(ready.url)).toHaveProperty('status', 200);

      const exited = new Promise<number | null>((resolve) =>
        child.once('exit', resolve),
      );
      child.kill(signal);
      expect(await exited).toBe(process.platform === 'win32' ? null : 0);
    },
    30_000,
  );

  it('leaves the environment of a worker started without a channel to its launcher', async () => {
    const cliEntry = fileURLToPath(
      new URL('../../cli/src/cli.ts', import.meta.url),
    );
    const packageRoot = fileURLToPath(new URL('../../cli', import.meta.url));
    const child = spawn(
      process.execPath,
      ['--import', 'tsx/esm', cliEntry, 'managed-runtime-worker'],
      {
        cwd: packageRoot,
        env: {
          ...process.env,
          NO_COLOR: '1',
          NODE_OPTIONS: '--max-old-space-size=2048',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    onTestFinished(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    });
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.stdin?.end(JSON.stringify(boot));
    await waitForReady(child);
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    await exited;
    expect(stderr).not.toContain('scrubbed inherited loader env vars');
  }, 30_000);

  it('stops when the parent that started it with a channel goes away', async () => {
    const cliEntry = fileURLToPath(
      new URL('../../cli/src/cli.ts', import.meta.url),
    );
    const packageRoot = fileURLToPath(new URL('../../cli', import.meta.url));
    const child = spawn(
      process.execPath,
      ['--import', 'tsx/esm', cliEntry, 'managed-runtime-worker'],
      {
        cwd: packageRoot,
        env: {
          ...process.env,
          NO_COLOR: '1',
          NODE_OPTIONS: '--max-old-space-size=2048',
        },
        stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
      },
    );
    onTestFinished(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    });
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.stdin?.end(JSON.stringify(boot));
    const ready = await waitForReady(child);
    expect(await attestationRequest(ready.url)).toHaveProperty('status', 200);

    const exited = new Promise<[number | null, string | null]>((resolve) =>
      child.once('exit', (code, signal) => resolve([code, signal])),
    );
    // What the channel's peer sees when the parent ends, however it ends.
    child.disconnect();
    expect(await exited).toEqual([0, null]);
    // The loader vars only booted it; the commands it runs do not see them.
    expect(stderr).toMatch(
      /scrubbed inherited loader env vars from the Managed Runtime worker process;.*NODE_OPTIONS/u,
    );
  }, 30_000);
});

const csiAckFixture = JSON.parse(
  readFileSync(
    new URL(
      './contracts/managed-csi-worker-ack-v1.fixtures.json',
      import.meta.url,
    ),
    'utf8',
  ),
) as {
  boot: unknown;
  expectedPod: ManagedCsiPodIdentity;
  request: ManagedCsiAckRequest;
};

describe('CSI root descriptor ownership in worker startup', () => {
  function setup() {
    const boot = parseManagedCsiBoot(csiAckFixture.boot);
    vi.stubEnv('QWEN_POD_UID', csiAckFixture.expectedPod.uid);
    vi.stubEnv('QWEN_POD_NAMESPACE', csiAckFixture.expectedPod.namespace);
    vi.stubEnv('QWEN_NODE_NAME', csiAckFixture.expectedPod.nodeName);
    const observe = vi
      .spyOn(ManagedCsiMount.prototype, 'observe')
      .mockResolvedValue({
        mountId: '1',
        device: '259:8',
        source: '/dev/nvme0n1',
        diskSerial: boot.storage.diskSerial,
        rootDevice: '66312',
        rootInode: '2',
      });
    const close = vi.spyOn(ManagedCsiMount.prototype, 'close');
    onTestFinished(() => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    });
    return { boot, observe, close };
  }

  it('closes the mount owner when Pod route registration refuses startup', async () => {
    const { boot, observe, close } = setup();
    vi.stubEnv('QWEN_NODE_NAME', 'not/a/node');
    const listen = vi.spyOn(Server.prototype, 'listen');
    await expect(
      startManagedRuntimeAttestationWorker(boot, undefined, undefined, 43190),
    ).rejects.toThrow();
    expect(observe).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(listen).not.toHaveBeenCalled();
  });

  it('closes the mount owner on listener failure', async () => {
    const { boot, close } = setup();
    vi.spyOn(Server.prototype, 'listen').mockImplementation(function (
      this: Server,
    ) {
      queueMicrotask(() => this.emit('error', new Error('listener failed')));
      return this;
    });
    await expect(
      startManagedRuntimeAttestationWorker(boot, undefined, undefined, 43190),
    ).rejects.toThrow('listener failed');
    expect(close).toHaveBeenCalledTimes(1);
  });

  it.each(['registration', 'listen', 'address'])(
    'retains the %s error and a simultaneous mount cleanup failure',
    async (stage) => {
      const { boot, close } = setup();
      const cleanup = new Error('mount cleanup failed');
      close.mockRejectedValue(cleanup);
      let primary: string;
      if (stage === 'registration') {
        primary = 'Managed CSI Pod identity is unavailable.';
        vi.stubEnv('QWEN_NODE_NAME', 'not/a/node');
      } else if (stage === 'listen') {
        primary = 'listener failed';
        vi.spyOn(Server.prototype, 'listen').mockImplementation(function (
          this: Server,
        ) {
          queueMicrotask(() => this.emit('error', new Error(primary)));
          return this;
        });
      } else {
        primary = 'Managed Runtime worker listener is unavailable.';
        vi.spyOn(Server.prototype, 'listen').mockImplementation(function (
          this: Server,
        ) {
          queueMicrotask(() => this.emit('listening'));
          return this;
        });
      }
      await expect(
        startManagedRuntimeAttestationWorker(boot, undefined, undefined, 43190),
      ).rejects.toMatchObject({
        message: primary,
        cause: expect.objectContaining({ message: primary }),
        errors: [expect.objectContaining({ message: primary }), cleanup],
      });
      expect(close).toHaveBeenCalledTimes(1);
    },
  );

  it('closes the listener and mount even when executor shutdown fails', async () => {
    const { boot, close } = setup();
    const nativeListen = Server.prototype.listen;
    vi.spyOn(Server.prototype, 'listen').mockImplementation(function (
      this: Server,
    ) {
      return Reflect.apply(nativeListen, this, [0, '127.0.0.1']);
    });
    const worker = await startManagedRuntimeAttestationWorker(
      boot,
      undefined,
      undefined,
      43190,
    );
    vi.spyOn(ManagedToolExecutor.prototype, 'close').mockRejectedValue(
      new Error('executor close failed'),
    );
    await expect(worker.close()).rejects.toThrow('executor close failed');
    expect(close).toHaveBeenCalledTimes(1);
    const url = new URL(worker.ready.url);
    expect(await connects(url.hostname, Number(url.port))).toBe(false);
  });

  it('retains executor, listener and mount failures after attempting every shutdown', async () => {
    const { boot, close } = setup();
    const nativeListen = Server.prototype.listen;
    vi.spyOn(Server.prototype, 'listen').mockImplementation(function (
      this: Server,
    ) {
      return Reflect.apply(nativeListen, this, [0, '127.0.0.1']);
    });
    const worker = await startManagedRuntimeAttestationWorker(
      boot,
      undefined,
      undefined,
      43190,
    );
    const executorFailure = new Error('executor close failed');
    const listenerFailure = new Error('listener close failed');
    const mountFailure = new Error('mount close failed');
    vi.spyOn(ManagedToolExecutor.prototype, 'close').mockRejectedValue(
      executorFailure,
    );
    const nativeClose = Server.prototype.close;
    vi.spyOn(Server.prototype, 'close').mockImplementation(function (
      this: Server,
      callback?: (error?: Error) => void,
    ) {
      return nativeClose.call(this, () => callback?.(listenerFailure));
    });
    close.mockRejectedValue(mountFailure);
    const closing = worker.close();
    expect(worker.close()).toBe(closing);
    await expect(closing).rejects.toMatchObject({
      message: executorFailure.message,
      cause: executorFailure,
      errors: [executorFailure, listenerFailure, mountFailure],
    });
    expect(close).toHaveBeenCalledTimes(1);
    const url = new URL(worker.ready.url);
    expect(await connects(url.hostname, Number(url.port))).toBe(false);
  });
});

describe('boot-v3 original-worker ACK ownership', () => {
  it.each([false, true])(
    'registers the owned ACK route in the actual boot-v3 startup (capture profile: %s)',
    async (captureProfile) => {
      const boot = parseManagedCsiBoot(csiAckFixture.boot);
      vi.stubEnv('QWEN_POD_UID', csiAckFixture.expectedPod.uid);
      vi.stubEnv('QWEN_POD_NAMESPACE', csiAckFixture.expectedPod.namespace);
      vi.stubEnv('QWEN_NODE_NAME', csiAckFixture.expectedPod.nodeName);
      const observation = vi
        .spyOn(ManagedCsiMount.prototype, 'observe')
        .mockResolvedValue({
          mountId: '1',
          device: '259:8',
          source: '/dev/nvme0n1',
          diskSerial: boot.storage.diskSerial,
          rootDevice: '66312',
          rootInode: '2',
        });
      const prepare = vi.fn(async () => {
        throw new Error('must never prepare');
      });
      const publisher: ManagedShellCapturePublisher | undefined = captureProfile
        ? { prepare }
        : undefined;
      const nativeListen = Server.prototype.listen;
      const listen = vi
        .spyOn(Server.prototype, 'listen')
        .mockImplementation(function (this: Server, ...args: unknown[]) {
          return Reflect.apply(nativeListen, this, [0, ...args.slice(1)]);
        });
      try {
        const worker = await startManagedRuntimeAttestationWorker(
          boot,
          publisher,
          undefined,
          43190,
        );
        openWorkers.add(worker);
        expect(listen).toHaveBeenCalledWith(43190, '0.0.0.0');
        const response = await fetch(worker.ready.url + MANAGED_CSI_ACK_PATH, {
          method: 'POST',
          headers: {
            Authorization: 'Bearer ' + boot.context.token,
            'Cache-Control': 'no-store',
            'Content-Type': 'application/json',
            'X-Qwen-Managed-Lease-Id': boot.context.leaseId,
            'X-Qwen-Managed-Lease-Epoch': String(boot.context.epoch),
          },
          body: JSON.stringify(csiAckFixture.request),
        });
        expect(response.status).toBe(409);
        expect(response.headers.get('cache-control')).toBe('no-store');
        expect(await response.json()).toEqual({
          code: 'managed_csi_ack_conflict',
          error: 'Managed CSI acknowledgement conflicts.',
        });
        expect(prepare).not.toHaveBeenCalled();
        expect(observation).toHaveBeenCalledTimes(1);
      } finally {
        listen.mockRestore();
        observation.mockRestore();
        vi.unstubAllEnvs();
      }
    },
  );
  it('keeps the ACK path unowned for unchanged boot-v2 workers', async () => {
    const worker = await startManagedRuntimeAttestationWorker(
      contextFixtures.boot,
    );
    openWorkers.add(worker);
    const response = await fetch(worker.ready.url + MANAGED_CSI_ACK_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(csiAckFixture.request),
    });
    expect(response.status).toBe(404);
  });
});
