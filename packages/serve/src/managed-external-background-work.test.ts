/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetManagedRuntimeDispatchGatesForTest } from '@qwen-code/qwen-code-core/managed-runtime/managed-runtime-dispatch-gate.js';
import { MANAGED_SHELL_ROUTE } from '@qwen-code/qwen-code-core/managed-runtime/managed-shell-protocol.js';
import { managedToolDigest } from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';
import type { ManagedContextBoot } from './managed-context-envelope.js';
import { MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST } from './managed-extension-profile.js';
import {
  runManagedRuntimeAttestationWorker,
  startManagedRuntimeAttestationWorker,
  type ManagedRuntimeAttestationWorkerHandle,
} from './managed-runtime-attestation-worker.js';
import { MANAGED_BACKGROUND_WORK_HEADER } from './managed-runtime-attestation-contract.js';
import { ManagedShellPublisherRegistry } from './managed-shell-publisher.js';
import {
  WORKSPACE_ACTIVATION_ROUTE,
  WORKSPACE_CONTEXT_CONFIG_REF,
  WORKSPACE_EXECUTION_PROFILE,
} from './managed-workspace-activation.js';
import { computeManagedContextDigest } from './managed-workspace-binding.js';

const SESSION = 'runtime-session';
const BASE = '/internal/managed-runtime';

describe.skipIf(process.platform === 'win32')(
  'background work on an external worker without a cgroup',
  () => {
    let root: string;
    let boot: ManagedContextBoot;
    let worker: ManagedRuntimeAttestationWorkerHandle | undefined;

    beforeEach(async () => {
      resetManagedRuntimeDispatchGatesForTest();
      root = await fs.realpath(
        await fs.mkdtemp(path.join(os.tmpdir(), 'external-background-')),
      );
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
      vi.unstubAllEnvs();
      await worker?.close();
      worker = undefined;
      vi.restoreAllMocks();
      await fs.rm(root, { recursive: true, force: true });
    });

    async function start(options: { observation?: boolean } = {}) {
      worker = await startManagedRuntimeAttestationWorker(
        boot,
        undefined,
        new ManagedShellPublisherRegistry({
          enabled: options.observation ?? true,
          workspaceId: boot.workspaceId,
        }),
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
    }

    /** Starts it the way a container does, from its boot file alone. */
    async function startContainer() {
      await fs.chmod(boot.mountRoot, 0o700);
      const registration = {
        physicalKey: 'physical',
        aliasPath: '/personal/workspace',
        mountRoot: boot.mountRoot,
        registrationRevision: 1,
      };
      const bootFile = path.join(root, 'boot.json');
      for (const [file, content] of [
        [
          path.join(root, 'registration.json'),
          { providerId: 'external', ...registration },
        ],
        [bootFile, { ...boot, storage: { kind: 'external', ...registration } }],
      ] as const)
        await fs.writeFile(file, JSON.stringify(content), { mode: 0o600 });
      // It closes and unrefs the channel to its parent, which is the test
      // runner here; releasing the runner's IPC handle lets the worker exit
      // before vitest reads its results (EPIPE).
      if (process.connected) {
        vi.spyOn(process, 'disconnect').mockImplementation(() => {});
        if (process.channel) {
          vi.spyOn(process.channel, 'unref').mockImplementation(() => {});
        }
      }
      const before = process.listeners('SIGTERM');
      const line = new Promise<string>((resolve) => {
        vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
          resolve(String(chunk));
          return true;
        });
      });
      const running = runManagedRuntimeAttestationWorker(bootFile, 0);
      const ready = JSON.parse(
        await Promise.race([line, running.then(() => 'null')]),
      );
      const stop = process
        .listeners('SIGTERM')
        .find((listener) => !before.includes(listener))!;
      worker = {
        ready,
        close: async () => {
          stop('SIGTERM');
          await running;
        },
      };
    }

    async function post(route: string, body: unknown) {
      const response = await fetch(worker!.ready.url + route, {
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
      expect(response.status).toBe(200);
      return response;
    }

    /** Installs and activates the context; answers what the worker declared. */
    async function activate(): Promise<string | null> {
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
      const installed = await post(`${BASE}/v3/context`, {
        protocolVersion: 3,
        managedContext: 'managed-context/1',
        operationId: 'operation',
        sessionId: SESSION,
        binding,
        contextDigest,
      });
      await post(WORKSPACE_ACTIVATION_ROUTE.path, {
        protocolVersion: 1,
        sessionId: SESSION,
        contextDigest,
        contextConfigRef: WORKSPACE_CONTEXT_CONFIG_REF,
        profile: WORKSPACE_EXECUTION_PROFILE,
        operation: 'activate',
      });
      return installed.headers.get(MANAGED_BACKGROUND_WORK_HEADER);
    }

    async function execute(
      toolName: 'run_shell_command' | 'monitor',
      input: Record<string, unknown>,
    ) {
      const response = await post(`${BASE}/v3/execute`, {
        protocolVersion: 3,
        toolResult: 'managed-tool-result/1',
        reference: {
          sessionId: SESSION,
          promptId: 'turn',
          callId: 'call',
          argsDigest: managedToolDigest(input),
        },
        toolName,
        input,
        capture: {
          tenantId: boot.tenantId,
          sessionId: 'session',
          turnId: 'turn',
          executionCallId: 'execution',
          bindingGeneration: '1',
          capturePolicy: 'complete_required',
        },
      });
      return response.json();
    }

    const pull = async (afterSeq = 0, executionCallId = 'execution') =>
      (
        await post(`${BASE}/v3/observations/pull`, {
          protocolVersion: 3,
          toolResult: 'managed-tool-result/1',
          executionCallId,
          afterSeq,
        })
      ).json();

    /** Pulls to the end and answers every entry. */
    async function pullAll() {
      let entries: Array<Record<string, unknown>> = [];
      await vi.waitFor(
        async () => {
          const pulled = await pull();
          expect(pulled.status).toBe('held');
          entries = pulled.entries;
          expect(entries.at(-1)?.['kind']).toBe('terminal');
        },
        { timeout: 20_000, interval: 100 },
      );
      return entries;
    }

    const outputOf = (entries: Array<Record<string, unknown>>) =>
      entries
        .flatMap(
          (entry) =>
            entry['resources'] as Array<{
              ref: { kind: string };
              bytesBase64: string;
            }>,
        )
        .filter((resource) => resource.ref.kind.endsWith('content'))
        .map((resource) =>
          Buffer.from(resource.bytesBase64, 'base64').toString(),
        )
        .join('');

    const control = async (kind: string) =>
      (
        await post(MANAGED_SHELL_ROUTE, {
          protocolVersion: 1,
          runtimeSessionId: SESSION,
          operation: {
            kind,
            sessionKey: { tenantId: boot.tenantId, sessionId: 'session' },
            operationId: 'call',
            targetOperationId: 'call',
          },
        })
      ).json();

    it('keeps the output of a command that ends by itself for the Broker', async () => {
      await start();
      expect(await activate()).toBe('1');

      const started = await execute('run_shell_command', {
        command: 'echo first; echo "sees $QWEN_CODE"; exit 3',
        is_background: true,
      });

      expect(started).toMatchObject({
        state: 'settled',
        result: {
          executionStatus: 'success',
          capture: { captureStatus: 'detached', manifest: null },
        },
      });
      const entries = await pullAll();
      expect(outputOf(entries)).toContain('first\n');
      expect(entries.at(-1)).toMatchObject({
        executionStatus: 'error',
        evidence: { exitCode: 3 },
      });
      // The Broker reads the same entries again until it acknowledges them.
      expect((await pull()).entries).toHaveLength(entries.length);
      expect(await pull(0, 'unknown')).toMatchObject({ status: 'missing' });
    });

    it('stops a command with everything in its group', async () => {
      await start();
      await activate();
      await execute('run_shell_command', {
        command: 'echo ready; (sleep 1; touch late) & sleep 60',
        is_background: true,
      });
      await vi.waitFor(async () =>
        expect(outputOf((await pull()).entries)).toContain('ready'),
      );

      expect(await control('shell-status')).toMatchObject({
        operation: { state: 'running' },
      });
      expect(await control('shell-terminate')).toMatchObject({
        operation: { state: 'exited' },
      });

      expect((await pullAll()).at(-1)).toMatchObject({
        evidence: { exitSignal: 'SIGTERM' },
      });
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(existsSync(path.join(boot.mountRoot, 'late'))).toBe(false);
    });

    it('runs a Monitor whose lines the Broker pulls', async () => {
      await start();
      await activate();
      expect(
        await execute('monitor', {
          command: 'echo seen; sleep 0.2',
          description: 'watch',
        }),
      ).toMatchObject({
        state: 'settled',
        result: { capture: { captureStatus: 'detached' } },
      });
      const entries = await pullAll();
      expect(entries.at(-1)).toMatchObject({ evidence: { exitCode: 0 } });
      expect(outputOf(entries)).toContain('seen');
    });

    it('stops its commands when it closes', async () => {
      await start();
      await activate();
      await execute('run_shell_command', {
        command: 'trap "" HUP; (sleep 2; touch late) & sleep 60',
        is_background: true,
      });
      await worker!.close();
      worker = undefined;
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      expect(existsSync(path.join(boot.mountRoot, 'late'))).toBe(false);
    });

    it.each([
      ['declares it without any setting', undefined, '1'],
      ['declares it with the opt-in of other workers', '1', '1'],
      ['does not declare it once it is set to 0', '0', null],
      ['does not declare it once it is set to false', 'false', null],
      ['does not declare it once it is set to nothing', '', null],
    ])('%s', async (_, setting, declared) => {
      vi.stubEnv('QWEN_MANAGED_RUNTIME_OBSERVATION', setting);
      await startContainer();
      expect(await activate()).toBe(declared);
    });

    it.each([
      ['the Broker does not pull', { observation: false }, {}],
      ['a cgroup is configured', {}, { QWEN_MANAGED_HOOK_CGROUP_ROOT: '/x' }],
    ])(
      'does not declare it while %s',
      async (_, options, environment: Record<string, string>) => {
        for (const [name, value] of Object.entries(environment))
          vi.stubEnv(name, value);
        await start(options);
        expect(await activate()).toBeNull();
      },
    );
  },
);
