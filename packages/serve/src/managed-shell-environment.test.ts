/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagedShellEnvironment } from '@qwen-code/qwen-code-core/managed-runtime/managed-shell-environment.js';
import {
  ManagedChildRunProcess,
  type ChildRunSpawnSpec,
  type ManagedChildRunSupervisor,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-child-run-supervisor.js';
import { managedToolDigest } from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';
import { MEASURED_WORKSPACE_CAPABILITY_DIGEST } from './managed-workspace-activation.js';
import {
  createManagedToolSet,
  ManagedToolExecutor,
  ManagedToolInvalidError,
  type ManagedShellCapturePublisher,
} from './managed-runtime-tool-executor.js';
import { registerManagedRuntimeToolRoutes } from './managed-runtime-tool-routes.js';
import { registerManagedRuntimeToolV3Routes } from './managed-runtime-tool-v3-routes.js';
import { registerManagedRuntimeToolV4Routes } from './managed-runtime-tool-v4-routes.js';

const PROBE = `printf 'env=%s/%s;' "\${PROJECT_ID-unset}" "\${RESOURCE_GROUP_ID-unset}"`;

// Real shells print what the child process received.
describe.skipIf(process.platform === 'win32')(
  'Managed Shell environment',
  () => {
    let directory: string;
    let calls = 0;

    beforeEach(async () => {
      directory = await mkdtemp(path.join(tmpdir(), 'managed-shell-env-'));
      vi.stubEnv('PROJECT_ID', undefined);
      vi.stubEnv('RESOURCE_GROUP_ID', 'worker-own');
    });

    afterEach(async () => {
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    });

    const input = (
      managedEnvironment?: ManagedShellEnvironment,
      extra: Record<string, unknown> = {},
    ) => ({
      command: PROBE,
      ...extra,
      ...(managedEnvironment ? { managedEnvironment } : {}),
    });
    const reference = (
      value: Record<string, unknown>,
      sessionId = 'session',
    ) => ({
      sessionId,
      promptId: 'prompt',
      callId: `call-${++calls}`,
      argsDigest: managedToolDigest(value),
    });
    const run = async (
      executor: ManagedToolExecutor,
      environment?: ManagedShellEnvironment,
      sessionId?: string,
    ) => {
      const value = input(environment);
      const result = await executor.execute(
        reference(value, sessionId),
        'run_shell_command',
        value,
      );
      // The last match is the output; the result also repeats the command.
      return [
        ...JSON.stringify(result.responseParts).matchAll(/env=([^;]*);/g),
      ].at(-1)?.[1];
    };

    it('gives each foreground call its own values and never the Worker’s for a cleared key', async () => {
      const executor = new ManagedToolExecutor(async ({ sessionId }) =>
        createManagedToolSet(directory, sessionId),
      );
      try {
        expect(await run(executor)).toBe('unset/worker-own');
        expect(
          await run(executor, {
            PROJECT_ID: 'alpha',
            RESOURCE_GROUP_ID: 'rg1',
          }),
        ).toBe('alpha/rg1');
        expect(
          await Promise.all([
            run(executor, { PROJECT_ID: 'beta', RESOURCE_GROUP_ID: null }, 'a'),
            run(
              executor,
              { PROJECT_ID: 'gamma', RESOURCE_GROUP_ID: 'rg3' },
              'b',
            ),
            run(executor, undefined, 'c'),
          ]),
        ).toEqual(['beta/unset', 'gamma/rg3', 'unset/worker-own']);
        expect(
          await run(executor, { PROJECT_ID: null, RESOURCE_GROUP_ID: null }),
        ).toBe('unset/unset');
        expect(process.env['PROJECT_ID']).toBeUndefined();
        expect(process.env['RESOURCE_GROUP_ID']).toBe('worker-own');
      } finally {
        await executor.close();
      }
    });

    it.each([
      ['foreground', 'run_shell_command', {}],
      ['background', 'run_shell_command', { is_background: true }],
      ['monitor', 'run_shell_command', { is_monitor: true }],
      ['native monitor', 'monitor', {}],
    ])('reaches a captured %s child', async (_name, toolName, extra) => {
      const output: string[] = [];
      const sink = {
        identity: {},
        setStarted: () => {},
        setProcessResult: () => {},
        setStopRequested: () => {},
        failCapture: () => {},
        write: async (_stream: string, chunk: Buffer) => {
          output.push(chunk.toString());
        },
        finish: async () => {},
        finalize: async (
          executionStatus: string,
          responseParts: unknown[],
        ) => ({
          executionStatus,
          responseParts,
          capture: null,
        }),
      };
      const start = vi.fn(async (spec: ChildRunSpawnSpec) => {
        const child = spawn(spec.executable, [...spec.args], {
          cwd: spec.cwd,
          env: spec.env,
        });
        child.stdout.on('data', (chunk) => spec.onOutput('stdout', chunk));
        // A real child without the cgroup that this host may not delegate.
        return new ManagedChildRunProcess(
          spec.unitName,
          {
            empty: () => true,
            remove: () => {},
            terminate: async () => {},
            waitForEmpty: async () => {},
          } as unknown as ConstructorParameters<
            typeof ManagedChildRunProcess
          >[1],
          child,
        );
      });
      const executor = new ManagedToolExecutor(
        async ({ sessionId }) => createManagedToolSet(directory, sessionId),
        {
          prepare: async () => ({ identity: {}, sink }),
          discardWorkerRun: () => {},
        } as unknown as ManagedShellCapturePublisher,
        undefined,
        undefined,
        undefined,
        { start } as unknown as ManagedChildRunSupervisor,
      );
      const value = input(
        { PROJECT_ID: 'alpha', RESOURCE_GROUP_ID: null },
        extra,
      );
      try {
        await executor.executeV3({
          reference: reference(value),
          toolName,
          input: value,
          capture: {
            tenantId: 'tenant',
            sessionId: 'session',
            turnId: 'prompt',
            executionCallId: 'execution',
            bindingGeneration: '1',
            capturePolicy: 'complete_required',
          },
        });
        await vi.waitFor(() =>
          expect(output.join('')).toContain('env=alpha/unset;'),
        );
        expect(start).toHaveBeenCalledTimes(
          toolName === 'monitor' || Object.keys(extra).length ? 1 : 0,
        );
      } finally {
        await executor.close();
      }
    });

    it.each([2, 3, 4])(
      'runs a v%i request only when its marker matches its input',
      async (version) => {
        const executor = new ManagedToolExecutor(async ({ sessionId }) =>
          createManagedToolSet(directory, sessionId),
        );
        const identity = {
          token: 'test-token',
          leaseId: 'lease',
          epoch: 1,
          runtimeIncarnation: 'incarnation',
          capabilityDigest: MEASURED_WORKSPACE_CAPABILITY_DIGEST,
        };
        const app = express();
        registerManagedRuntimeToolRoutes(app, identity, executor);
        registerManagedRuntimeToolV3Routes(app, identity, executor);
        registerManagedRuntimeToolV4Routes(app, identity, executor);
        const server = createServer(app);
        await new Promise<void>((resolve) =>
          server.listen(0, '127.0.0.1', resolve),
        );
        const { port } = server.address() as AddressInfo;
        const execute = async (
          value: Record<string, unknown>,
          marker: Record<string, unknown>,
        ) =>
          fetch(
            `http://127.0.0.1:${port}/internal/managed-runtime/v${version}/execute`,
            {
              method: 'POST',
              headers: {
                authorization: 'Bearer test-token',
                'cache-control': 'no-store',
                'content-type': 'application/json',
                'x-qwen-managed-lease-id': 'lease',
                'x-qwen-managed-lease-epoch': '1',
              },
              body: JSON.stringify({
                protocolVersion: version,
                ...(version === 4 ? { executionProtocol: 2 } : {}),
                ...(version === 3
                  ? {
                      toolResult: 'managed-tool-result/1',
                      capture: {
                        tenantId: 'tenant',
                        sessionId: 'session',
                        turnId: 'prompt',
                        executionCallId: 'execution',
                        bindingGeneration: '1',
                        capturePolicy: 'complete_required',
                      },
                    }
                  : {}),
                reference: reference(value),
                toolName: 'run_shell_command',
                input: value,
                ...marker,
              }),
            },
          );
        try {
          const managed = input({ PROJECT_ID: 'alpha' });
          for (const [value, marker] of [
            [managed, {}],
            [managed, { shellEnvironment: false }],
            [input(), { shellEnvironment: true }],
            [input({ PATH: '/tmp' }), { shellEnvironment: true }],
          ] as const) {
            const refused = await execute(value, marker);
            expect(refused.status).toBe(400);
            // Tells the Broker that this Worker knows the marker.
            expect(
              refused.headers.get('x-qwen-managed-shell-environment'),
            ).toBe('1');
          }
          // Without a capture publisher the v3 route refuses only after it has
          // admitted the request.
          const admitted = version === 3 ? 409 : 200;
          expect((await execute(input(), {})).status).toBe(admitted);
          const ran = await execute(managed, { shellEnvironment: true });
          expect(ran.status).toBe(admitted);
          if (version !== 3)
            expect(await ran.text()).toContain('env=alpha/worker-own;');
        } finally {
          await executor.close();
          await new Promise((resolve) => server.close(resolve));
        }
      },
    );

    it('refuses a bad environment before it records the call', async () => {
      const executor = new ManagedToolExecutor(async ({ sessionId }) =>
        createManagedToolSet(directory, sessionId),
      );
      try {
        for (const [toolName, value] of [
          ['run_shell_command', input({ PATH: '/tmp' })],
          ['run_shell_command', input({ PROJECT_ID: 'a\nb' })],
          [
            'read_file',
            { file_path: 'x', managedEnvironment: { PROJECT_ID: 'a' } },
          ],
        ] as const) {
          const ref = reference(value);
          await expect(
            executor.execute(ref, toolName, value),
          ).rejects.toBeInstanceOf(ManagedToolInvalidError);
          expect(executor.status(ref)).toBeNull();
        }
      } finally {
        await executor.close();
      }
    });
  },
);
