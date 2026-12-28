/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, promises as fs, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MANAGED_MCP_TOOL,
  type ManagedMcpControl,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-mcp-protocol.js';
import { managedToolDigest } from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';
import type { ManagedContextBoot } from './managed-context-envelope.js';
import { MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST } from './managed-extension-profile.js';
import type { ManagedMcpExecutorHandle } from './managed-mcp-lazy.js';
import {
  startManagedRuntimeAttestationWorker,
  type ManagedRuntimeAttestationWorkerHandle,
} from './managed-runtime-attestation-worker.js';
import {
  ManagedRuntimeLedger,
  processNamespace,
  type ManagedRuntimeLedgerWorkerRecord,
} from './managed-runtime-ledger.js';
import {
  ManagedToolExecutor,
  ManagedToolUnavailableError,
} from './managed-runtime-tool-executor.js';
import {
  WORKSPACE_ACTIVATION_ROUTE,
  WORKSPACE_CONTEXT_CONFIG_REF,
  WORKSPACE_EXECUTION_PROFILE,
} from './managed-workspace-activation.js';
import { computeManagedContextDigest } from './managed-workspace-binding.js';

let root: string;
const children: ChildProcess[] = [];

beforeEach(async () => {
  root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'external-restart-')),
  );
});

afterEach(async () => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
  await fs.rm(root, { recursive: true, force: true });
});

/** A command that leads its own process group, like a Shell of a worker. */
function command(): ChildProcess & { pid: number } {
  const child = spawn('sleep', ['300'], { detached: true, stdio: 'ignore' });
  children.push(child);
  return child as ChildProcess & { pid: number };
}

async function exitedPid(): Promise<number> {
  const child = spawn('true', { stdio: 'ignore' });
  await once(child, 'exit');
  return child.pid!;
}

/** Leaves the ledger that a killed worker leaves. */
async function killedWorker(options: {
  readonly workFile: string;
  readonly worker?: Partial<ManagedRuntimeLedgerWorkerRecord>;
  readonly pgid?: number;
  readonly startingCallId?: string;
  readonly startedMsAgo?: number;
}): Promise<string> {
  const startedMsAgo = options.startedMsAgo ?? 0;
  const startedAt = Date.now() - startedMsAgo;
  const ledger = ManagedRuntimeLedger.create({
    workFile: options.workFile,
    worker: {
      pid: await exitedPid(),
      pgid: process.pid,
      groupOwned: false,
      incarnation: 'incarnation',
      startedAt,
      uptimeMs: Math.max(0, os.uptime() * 1000 - startedMsAgo),
      namespace: processNamespace(),
      ...options.worker,
    },
  });
  if (options.pgid !== undefined)
    ledger.addGroup({ pgid: options.pgid, callId: 'call', startedAt });
  if (options.startingCallId !== undefined)
    ledger.beginStart(options.startingCallId);
  return options.workFile;
}

describe.skipIf(process.platform === 'win32')(
  'what an earlier worker left running',
  () => {
    const workFile = () => path.join(root, 'ledger.json');

    it('stops the running command and deletes the ledger', async () => {
      const child = command();
      const exited = once(child, 'exit');
      const ledger = await killedWorker({
        workFile: workFile(),
        pgid: child.pid,
      });

      expect(await ManagedRuntimeLedger.settlePredecessor(ledger)).toBe(true);

      expect((await exited)[1]).toBe('SIGTERM');
      expect(existsSync(ledger)).toBe(false);
    });

    it('never signals a younger group that reused the recorded id', async () => {
      const child = command();
      const ledger = await killedWorker({
        workFile: workFile(),
        pgid: child.pid,
        startedMsAgo: 60 * 60 * 1000,
      });

      expect(await ManagedRuntimeLedger.settlePredecessor(ledger)).toBe(true);

      expect(child.exitCode ?? child.signalCode).toBeNull();
      expect(() => process.kill(child.pid, 0)).not.toThrow();
    });

    it.each([
      ['another container', { namespace: 'another namespace' }],
      ['an older version', { namespace: undefined }],
    ])(
      'proves nothing about the ledger of %s and keeps it',
      async (_, worker) => {
        const child = command();
        const ledger = await killedWorker({
          workFile: workFile(),
          worker,
          pgid: child.pid,
        });

        expect(await ManagedRuntimeLedger.settlePredecessor(ledger)).toBe(
          false,
        );

        expect(() => process.kill(child.pid, 0)).not.toThrow();
        expect(existsSync(ledger)).toBe(true);
      },
    );

    it('proves nothing after a kill between the start of a command and its record', async () => {
      const child = command();
      const exited = once(child, 'exit');
      const ledger = await killedWorker({
        workFile: workFile(),
        pgid: child.pid,
        startingCallId: 'unrecorded',
      });

      expect(await ManagedRuntimeLedger.settlePredecessor(ledger)).toBe(false);

      // The recorded command is stopped, and the next start knows no more.
      expect((await exited)[1]).toBe('SIGTERM');
      expect(await ManagedRuntimeLedger.settlePredecessor(ledger)).toBe(false);
    });

    it('proves nothing while a recorded command may still run', async () => {
      const ledger = await killedWorker({
        workFile: workFile(),
        pgid: command().pid,
      });
      const stop = vi
        .spyOn(ManagedRuntimeLedger.prototype, 'stopWitnessedGroup')
        .mockResolvedValue('denied');

      expect(await ManagedRuntimeLedger.settlePredecessor(ledger)).toBe(false);

      expect(stop).toHaveBeenCalledOnce();
      stop.mockRestore();
      expect(existsSync(ledger)).toBe(true);
    });

    it('names a call from before its start until its group is recorded', async () => {
      const read = async () =>
        JSON.parse(await fs.readFile(workFile(), 'utf8'));
      const child = command();
      const ledger = ManagedRuntimeLedger.create({
        workFile: workFile(),
        worker: {
          pid: process.pid,
          pgid: process.pid,
          incarnation: 'incarnation',
          startedAt: Date.now(),
          namespace: processNamespace(),
        },
      });

      ledger.beginStart('call');
      expect(await read()).toMatchObject({ groups: [], starting: ['call'] });
      expect(ledger.complete()).toBe(false);

      ledger.addGroup({
        pgid: child.pid,
        callId: 'call',
        startedAt: Date.now(),
      });
      const recorded = await read();
      expect(recorded.groups).toMatchObject([{ pgid: child.pid }]);
      expect(recorded).not.toHaveProperty('starting');

      ledger.beginStart('never started');
      ledger.endStart('never started');
      expect(await read()).not.toHaveProperty('starting');
    });

    it('leaves a worker that still runs and its command alone', async () => {
      const worker = command();
      const child = command();
      const ledger = await killedWorker({
        workFile: workFile(),
        worker: { pid: worker.pid },
        pgid: child.pid,
      });

      expect(await ManagedRuntimeLedger.settlePredecessor(ledger)).toBe(false);

      expect(() => process.kill(child.pid, 0)).not.toThrow();
      expect(existsSync(ledger)).toBe(true);
    });

    it('proves nothing from an unreadable ledger', async () => {
      await fs.writeFile(workFile(), '{"version":1');

      expect(await ManagedRuntimeLedger.settlePredecessor(workFile())).toBe(
        false,
      );

      expect(existsSync(workFile())).toBe(true);
    });

    it('accepts a worker that closed cleanly, wherever it ran', async () => {
      const ledger = ManagedRuntimeLedger.create({
        workFile: workFile(),
        worker: {
          pid: process.pid,
          pgid: process.pid,
          incarnation: 'incarnation',
          startedAt: Date.now(),
          namespace: 'another namespace',
        },
      });
      expect(ledger.complete()).toBe(true);
      expect(existsSync(workFile())).toBe(true);

      expect(await ManagedRuntimeLedger.settlePredecessor(workFile())).toBe(
        true,
      );

      expect(existsSync(workFile())).toBe(false);
    });
  },
);

describe.skipIf(process.platform === 'win32')(
  'fencing a call of an earlier worker process',
  () => {
    const sessionId = 'session';
    const workers: ManagedRuntimeAttestationWorkerHandle[] = [];
    let boot: ManagedContextBoot;

    beforeEach(async () => {
      const mountRoot = path.join(root, 'workspace');
      await fs.mkdir(mountRoot);
      boot = {
        type: 'boot',
        version: 2,
        managedContext: 'managed-context/1',
        runtimeInstanceId: 'runtime',
        runtimeIncarnation: 'incarnation',
        leaseId: 'lease',
        provisionRequestId: 'provision',
        epoch: 1,
        token: 't'.repeat(43),
        tenantId: 'tenant',
        workspaceId: 'workspace',
        workspaceGeneration: '1',
        storageId: 'workspace',
        mountRoot,
        capabilityDigest: MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST,
        isolationClass: 'session',
        managedExtensions: {
          enabled: true,
          mode: 'developer-process-group',
          cacheDirectory: path.join(root, 'cache'),
        },
      };
    });

    afterEach(async () => {
      for (const worker of workers.splice(0)) await worker.close();
    });

    async function start(): Promise<ManagedRuntimeAttestationWorkerHandle> {
      const worker = await startManagedRuntimeAttestationWorker(
        boot,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          externalStorage: {
            kind: 'external',
            physicalKey: 'physical',
            aliasPath: '/personal/workspace',
            mountRoot: '/personal/workspace',
            registrationRevision: 1,
          },
        },
      );
      workers.push(worker);
      return worker;
    }

    const post = (
      worker: ManagedRuntimeAttestationWorkerHandle,
      route: string,
      body: unknown,
    ) =>
      fetch(worker.ready.url + route, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${boot.token}`,
          'cache-control': 'no-store',
          'content-type': 'application/json',
          'x-qwen-managed-lease-id': boot.leaseId,
          'x-qwen-managed-lease-epoch': String(boot.epoch),
        },
        body: JSON.stringify(body),
      });

    async function activate(worker: ManagedRuntimeAttestationWorkerHandle) {
      const binding = {
        tenantId: boot.tenantId,
        workspaceId: boot.workspaceId,
        workspaceGeneration: boot.workspaceGeneration,
        storageId: boot.storageId,
        cwdRelative: '.',
        contextRevision: '1',
        contextConfigRef: WORKSPACE_CONTEXT_CONFIG_REF,
      };
      const contextDigest = computeManagedContextDigest(binding);
      const installed = await post(
        worker,
        '/internal/managed-runtime/v3/context',
        {
          protocolVersion: 3,
          managedContext: 'managed-context/1',
          operationId: 'operation',
          sessionId,
          binding,
          contextDigest,
        },
      );
      expect(installed.status).toBe(200);
      const activated = await post(worker, WORKSPACE_ACTIVATION_ROUTE.path, {
        protocolVersion: 1,
        sessionId,
        contextDigest,
        contextConfigRef: WORKSPACE_CONTEXT_CONFIG_REF,
        profile: WORKSPACE_EXECUTION_PROFILE,
        operation: 'activate',
      });
      expect(activated.status).toBe(200);
    }

    const input = { file_path: 'note.txt', content: 'written' };
    const reference = (callId: string) => ({
      sessionId,
      promptId: 'prompt',
      callId,
      argsDigest: managedToolDigest(input),
    });
    const write = (
      worker: ManagedRuntimeAttestationWorkerHandle,
      callId: string,
    ) =>
      post(worker, '/internal/managed-runtime/v2/execute', {
        protocolVersion: 2,
        reference: reference(callId),
        toolName: 'write_file',
        input,
      });
    const fence = async (
      worker: ManagedRuntimeAttestationWorkerHandle,
      callId: string,
    ) => {
      const response = await post(
        worker,
        '/internal/managed-runtime/v2/fence',
        { protocolVersion: 2, reference: reference(callId) },
      );
      expect(response.status).toBe(200);
      return response.json();
    };

    async function ownersDirectory(): Promise<string> {
      const owners = path.join(root, 'cache', 'owners');
      const [directory, ...others] = await fs.readdir(owners);
      expect(others).toEqual([]);
      return path.join(owners, directory!);
    }

    const LOST = {
      protocolVersion: 2,
      state: 'lost',
      evidenceId: expect.stringMatching(/^external-worker-restart:/),
    };
    const UNKNOWN = { protocolVersion: 2, state: 'unknown' };

    it('gives up no call before the first restart', async () => {
      const worker = await start();
      expect(await fence(worker, 'call')).toEqual(UNKNOWN);
    });

    it('gives a call up after a clean restart and refuses it from then on', async () => {
      await (await start()).close();
      const worker = await start();
      await activate(worker);

      expect((await write(worker, 'known')).status).toBe(200);
      expect(await fence(worker, 'known')).toEqual(UNKNOWN);

      expect(await fence(worker, 'lost')).toEqual(LOST);
      await fs.rm(path.join(boot.mountRoot, input.file_path));
      const late = await write(worker, 'lost');
      expect(late.status).toBe(409);
      expect(await late.json()).toMatchObject({
        code: 'managed_context_unavailable',
      });
      expect(existsSync(path.join(boot.mountRoot, input.file_path))).toBe(
        false,
      );
    });

    it('stops the command of a killed worker before it gives the call up', async () => {
      await (await start()).close();
      const child = command();
      const exited = once(child, 'exit');
      await killedWorker({
        workFile: path.join(await ownersDirectory(), 'ledger-0a.json'),
        pgid: child.pid,
      });

      const worker = await start();

      expect(await fence(worker, 'lost')).toEqual(LOST);
      expect((await exited)[1]).toBe('SIGTERM');
      // Only the running worker's own ledger is left.
      const ledgers = (await fs.readdir(await ownersDirectory())).filter(
        (file) => file.startsWith('ledger'),
      );
      expect(ledgers).toHaveLength(1);
    });

    it('keeps answering unknown while one earlier worker is unproven', async () => {
      await (await start()).close();
      await killedWorker({
        workFile: path.join(await ownersDirectory(), 'ledger.json'),
        worker: { namespace: undefined },
      });

      expect(await fence(await start(), 'call')).toEqual(UNKNOWN);
      // A later restart does not forget it.
      await workers.pop()!.close();
      expect(await fence(await start(), 'call')).toEqual(UNKNOWN);
    });

    it('names a command before it starts and until its process is recorded', async () => {
      const worker = await start();
      await activate(worker);
      const directory = await ownersDirectory();
      const [file] = (await fs.readdir(directory)).filter((name) =>
        name.startsWith('ledger-'),
      );
      const marker = path.join(boot.mountRoot, 'started');
      const { beginStart } = ManagedRuntimeLedger.prototype;
      const startedBefore: boolean[] = [];
      const named = vi
        .spyOn(ManagedRuntimeLedger.prototype, 'beginStart')
        .mockImplementationOnce(function (this: ManagedRuntimeLedger, callId) {
          // Time for a command that already runs to leave its mark.
          spawnSync('sleep', ['1']);
          startedBefore.push(existsSync(marker));
          beginStart.call(this, callId);
        });
      const addGroup = vi.spyOn(ManagedRuntimeLedger.prototype, 'addGroup');
      const atRecord: unknown[] = [];
      addGroup.mockImplementationOnce(() => {
        atRecord.push(
          JSON.parse(readFileSync(path.join(directory, file!), 'utf8'))
            .starting,
        );
      });
      const shell = { command: 'touch started', is_background: false };

      const response = await post(
        worker,
        '/internal/managed-runtime/v2/execute',
        {
          protocolVersion: 2,
          reference: {
            ...reference('shell'),
            argsDigest: managedToolDigest(shell),
          },
          toolName: 'run_shell_command',
          input: shell,
        },
      );

      expect(response.status).toBe(200);
      expect(startedBefore).toEqual([false]);
      expect(atRecord).toEqual([['shell']]);
      expect(existsSync(marker)).toBe(true);
      named.mockRestore();
      addGroup.mockRestore();
    });

    it('offers no proof when an earlier worker could run background commands', async () => {
      vi.stubEnv('QWEN_MANAGED_HOOK_CGROUP_ROOT', path.join(root, 'cgroup'));
      await start();
      const directory = await ownersDirectory();
      const [file] = (await fs.readdir(directory)).filter((name) =>
        name.startsWith('ledger-'),
      );
      const left = await fs.readFile(path.join(directory, file!), 'utf8');
      await workers.pop()!.close();
      vi.unstubAllEnvs();
      // As a kill would leave it.
      await fs.writeFile(path.join(directory, file!), left);

      expect(await fence(await start(), 'call')).toEqual(UNKNOWN);
    });

    it.each([
      ['stops', 'is gone', false],
      ['leaves alone', 'may still run', true],
    ])(
      '%s the extension process of an unproven worker that %s',
      async (_, __, running) => {
        // No worker of this process may load the record before the restart.
        const directory = path.join(
          root,
          'cache',
          'owners',
          createHash('sha256')
            .update('tenant\0workspace\0runtime\x001')
            .digest('hex'),
        );
        await fs.mkdir(directory, { recursive: true, mode: 0o700 });
        await fs.writeFile(path.join(directory, '.journal-id'), 'journal');
        const child = command();
        const exited = once(child, 'exit');
        const ownerId = 'extension-0a';
        await fs.writeFile(
          path.join(directory, `${ownerId}.json`),
          JSON.stringify({
            version: 1,
            bootIdentity: processNamespace()!.split(' ')[0],
            mode: 'developer-process-group',
            ownerId,
            sessionId,
            configRevision: 1,
            startedAt: Date.now(),
            uptimeMs: os.uptime() * 1000,
            pgid: child.pid,
          }),
        );
        await fs.writeFile(
          path.join(directory, '.owners.json'),
          JSON.stringify([ownerId]),
        );
        await killedWorker({
          workFile: path.join(directory, 'ledger-0a.json'),
          startingCallId: 'call',
          ...(running ? { worker: { pid: command().pid } } : {}),
        });

        expect(await fence(await start(), 'call')).toEqual(UNKNOWN);
        expect(await ownersDirectory()).toBe(directory);

        if (running) expect(child.exitCode ?? child.signalCode).toBeNull();
        else expect((await exited)[1]).toBe('SIGTERM');
      },
    );

    it('keeps answering unknown while an extension process is unproven', async () => {
      await (await start()).close();
      const directory = await ownersDirectory();
      await fs.writeFile(
        path.join(directory, '.owners.json'),
        '["extension-0a"]',
      );

      expect(await fence(await start(), 'call')).toEqual(UNKNOWN);
    });
  },
);

describe('fencing an MCP call', () => {
  const sessionKey = {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    sessionId: 'session',
  };
  const input = (callId: string): ManagedMcpControl => ({
    kind: 'mcp-invoke',
    sessionKey,
    operationId: callId,
    serverId: 'server',
    serverRevision: 1,
    configRevision: 1,
    connectionGeneration: 1,
    catalogRevision: 1,
    request: { kind: 'tool_call', name: 'count', arguments: {} },
    grant: {
      sessionKey,
      operationId: callId,
      domain: 'mcp_configuration',
      operationRevision: 1,
      ownerId: 'harness',
      workspaceGeneration: '1',
      leaseDurationMs: 300_000,
      expiresAt: Date.now() + 300_000,
      resourceScope: {
        recordRef: {
          resourceId: 'record',
          kind: 'managed-mcp_configuration',
          schemaVersion: 1,
          byteLength: 1,
          digest: 'b'.repeat(64),
        },
        phases: ['invoke'],
      },
    },
  });

  it('refuses a call that was given up and gives up none that it knows', async () => {
    const invokeTool = vi.fn(async (_: string, control: unknown) => ({
      operationId: (control as ManagedMcpControl).operationId,
      state: 'settled' as const,
      response: {},
    }));
    const executor = new ManagedToolExecutor(
      async (reference) => ({
        sessionId: reference.sessionId,
        admitsDirectory: () => true,
        tools: new Map(),
      }),
      undefined,
      { invokeTool } as unknown as ManagedMcpExecutorHandle,
    );
    const execute = (callId: string) =>
      executor.execute(
        {
          sessionId: 'session',
          promptId: 'prompt',
          callId,
          argsDigest: managedToolDigest(input(callId)),
        },
        MANAGED_MCP_TOOL,
        input(callId) as unknown as Record<string, unknown>,
      );

    expect(await execute('known')).toMatchObject({
      executionStatus: 'success',
    });
    expect(executor.fence('known')).toBe(false);

    expect(executor.fence('lost')).toBe(true);
    await expect(execute('lost')).rejects.toBeInstanceOf(
      ManagedToolUnavailableError,
    );
    expect(invokeTool).toHaveBeenCalledTimes(1);
  });
});
