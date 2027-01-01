/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import type { ManagedChildRunSupervisor } from '@qwen-code/qwen-code-core/managed-runtime/managed-child-run-supervisor.js';
import type { OperationGrant } from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-record.js';
import {
  MANAGED_MCP_ROUTE,
  MANAGED_MCP_TOOL,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-mcp-protocol.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { managedToolDigest } from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';
import { bindGhPrCreateOutcomes } from '@qwen-code/qwen-code-core/tools/shell-pr-binding.js';
import { WorkspaceContext } from '@qwen-code/qwen-code-core/utils/workspaceContext.js';
import { ManagedBackgroundShellRegistry } from './managed-background-shell-registry.js';
import { ManagedMonitorRegistry } from './managed-monitor-registry.js';
import {
  ManagedWorkerToolConfig,
  createManagedToolSet,
} from './managed-runtime-toolset.js';
import {
  ManagedToolExecutor,
  type ManagedShellCapturePublisher,
} from './managed-runtime-tool-executor.js';
import {
  createLazyManagedMcpRuntime,
  registerLazyManagedMcpRoutes,
} from './managed-mcp-lazy.js';
import { createLazyManagedHookRuntime } from './managed-hook-lazy.js';
import type { ManagedContextBoot } from './managed-context-envelope.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('ManagedWorkerToolConfig and createManagedToolSet', () => {
  it('provides the expected worker defaults without importing full Config', () => {
    const dir = makeTempDir('managed-worker-config-');
    const config = new ManagedWorkerToolConfig(dir, 'session-1', dir);

    expect(config.getTargetDir()).toBe(dir);
    expect(config.getProjectRoot()).toBe(dir);
    expect(config.getSessionId()).toBe('session-1');
    expect(config.getModel()).toBe('managed-runtime-worker');
    expect(config.getApprovalMode()).toBe(ApprovalMode.YOLO);
    expect(config.getUsageStatisticsEnabled()).toBe(false);
    expect(config.getFileReadCacheDisabled()).toBe(true);
    expect(config.isRecordArtifactEnabled()).toBe(false);
    expect(config.getChatCompression()).toBeUndefined();
    expect(config.getDisabledTools().size).toBe(0);
    expect(config.getWorkspaceContext().isPathWithinWorkspace(dir)).toBe(true);
    expect(config.getFileService()).toBe(config.getFileService());
    expect(config.getFileReadCache()).toBe(config.getFileReadCache());
    expect(config.getBackgroundShellRegistry()).toBe(
      config.getBackgroundShellRegistry(),
    );
    expect(config.getCommitAttributionService()).toBe(
      config.getCommitAttributionService(),
    );
  });

  it('constructs all 10 admitted tools and executes write/read/edit/glob/grep/shell cleanly', async () => {
    const dir = makeTempDir('managed-worker-tools-');
    const toolSet = createManagedToolSet(dir, 'session-tools', dir);

    expect([...toolSet.tools.keys()].sort()).toEqual([
      'edit',
      'glob',
      'grep_search',
      'managed_automation_gate',
      'read_file',
      'record_artifact',
      'run_shell_command',
      'todo_write',
      'web_fetch',
      'write_file',
    ]);

    const signal = new AbortController().signal;
    const targetFile = path.join(dir, 'hello.txt');

    const writeRes = await toolSet.tools
      .get('write_file')!
      .build({ file_path: targetFile, content: 'hello world\n' })
      .execute(signal);
    expect(writeRes.error).toBeUndefined();

    const readRes = await toolSet.tools
      .get('read_file')!
      .build({ file_path: targetFile })
      .execute(signal);
    expect(readRes.error).toBeUndefined();
    expect(JSON.stringify(readRes.llmContent)).toContain('hello world');

    const editRes = await toolSet.tools
      .get('edit')!
      .build({
        file_path: targetFile,
        old_string: 'world',
        new_string: 'worker',
      })
      .execute(signal);
    expect(editRes.error).toBeUndefined();
    expect(fs.readFileSync(targetFile, 'utf8')).toBe('hello worker\n');

    const globRes = await toolSet.tools
      .get('glob')!
      .build({ pattern: '*.txt' })
      .execute(signal);
    expect(globRes.error).toBeUndefined();
    expect(JSON.stringify(globRes.llmContent)).toContain('hello.txt');

    const shellRes = await toolSet.tools
      .get('run_shell_command')!
      .build({ command: 'echo ok' })
      .execute(signal);
    expect(shellRes.error).toBeUndefined();
    expect(JSON.stringify(shellRes.llmContent)).toContain('ok');
  });

  it('preserves a startup-snapshotted WorkspaceContext when a missing directory is created later', () => {
    const parent = makeTempDir('managed-worker-snapshot-');
    const missing = path.join(parent, 'created-later');
    const snapshot = new WorkspaceContext(missing, [missing]);
    fs.mkdirSync(missing, { recursive: true });

    const toolSet = createManagedToolSet(
      missing,
      'session-snap',
      missing,
      snapshot,
    );
    expect(toolSet.admitsDirectory(missing)).toBe(false);
  });
});

describe('lazy MCP and Hook runtime proxies', () => {
  const boot: ManagedContextBoot = {
    type: 'boot',
    version: 2,
    managedContext: 'managed-context/1',
    token: 'secret',
    runtimeInstanceId: 'rt-1',
    runtimeIncarnation: 'inc-1',
    leaseId: 'lease-1',
    epoch: 1,
    provisionRequestId: 'prov-1',
    tenantId: 'tenant-1',
    workspaceId: 'ws-1',
    workspaceGeneration: 'gen-1',
    storageId: 'storage-1',
    mountRoot: '/tmp',
    capabilityDigest: `sha256:${'a'.repeat(64)}`,
    isolationClass: 'workspace',
  };

  it('report idle state and close cleanly without loading underlying runtimes', async () => {
    const mcp = createLazyManagedMcpRuntime(boot, async () => undefined, {});
    const hooks = createLazyManagedHookRuntime(boot, async () => undefined, {});

    expect(mcp.getDrainInspection()).toEqual({
      pendingStarts: 0,
      pendingInvocations: 0,
      hasActivity: false,
    });
    expect(mcp.hasPendingWork('s1')).toBe(false);
    expect(mcp.hasHolds('s1')).toBe(false);
    expect(mcp.hasUnsettledExtensionOperations()).toBe(false);

    expect(hooks.getDrainInspection()).toEqual({
      hasActivity: false,
      pendingStarts: 0,
      pendingInvocations: 0,
    });
    expect(hooks.hasHolds('s1')).toBe(false);
    expect(hooks.hasUnsettledExtensionOperations()).toBe(false);

    mcp.setFileHistoryActive('s1', true);
    mcp.setFileHistoryActive('s1', false);
    mcp.sealAdmission();
    hooks.sealAdmission();
    await mcp.close();
    await hooks.close();
  });

  it('replays admission seal when lazily instantiated on first use', async () => {
    const mcp = createLazyManagedMcpRuntime(boot, async () => undefined, {});
    mcp.sealAdmission();
    const real = await mcp.ensureLoaded();
    await expect(real.control('s1', { kind: 'mcp-status' })).rejects.toThrow();
    await mcp.close();
  });

  it('answers outcome_unknown for toolStatus while unloaded instead of throwing', async () => {
    const mcp = createLazyManagedMcpRuntime(boot, async () => undefined, {});
    const statusInput = {
      kind: 'mcp-status',
      sessionKey: {
        tenantId: boot.tenantId,
        workspaceId: boot.workspaceId,
        sessionId: 's1',
      },
      operationId: 'op-1',
      targetOperationId: 'op-1',
    };
    expect(mcp.toolStatus('s1', statusInput)).toEqual({
      operationId: 'op-1',
      state: 'outcome_unknown',
    });
    mcp.cancelTool('s1', statusInput);
    await mcp.close();
  });

  it('recovers lazy loading after a transient manifest failure instead of caching the rejection', async () => {
    const dir = makeTempDir('managed-lazy-retry-');
    const mcpPath = path.join(dir, 'mcp.json');
    const hookPath = path.join(dir, 'hook.json');

    const mcp = createLazyManagedMcpRuntime(boot, async () => undefined, {
      manifestPath: mcpPath,
    });
    const hooks = createLazyManagedHookRuntime(boot, async () => undefined, {
      manifestPath: hookPath,
    });

    await expect(mcp.ensureLoaded('s1')).rejects.toThrow();
    await expect(hooks.ensureLoaded('s1')).rejects.toThrow();
    expect(mcp.hasHolds('s1')).toBe(false);
    expect(hooks.hasHolds('s1')).toBe(false);
    expect(mcp.getDrainInspection().hasActivity).toBe(false);
    expect(hooks.getDrainInspection().hasActivity).toBe(false);

    fs.writeFileSync(mcpPath, JSON.stringify({ version: 1, servers: [] }));
    fs.writeFileSync(hookPath, JSON.stringify({ version: 1, catalogs: [] }));

    const loadedMcp = await mcp.ensureLoaded('s1');
    const loadedHooks = await hooks.ensureLoaded('s1');
    expect(
      loadedMcp.publishedDefinitions(boot.tenantId, boot.workspaceId),
    ).toEqual([]);
    expect(loadedHooks.getDrainInspection().hasActivity).toBe(false);

    await mcp.close();
    await hooks.close();
  });

  it('tracks pending session holds and drain activity during concurrent lazy load and close', async () => {
    const mcp = createLazyManagedMcpRuntime(boot, async () => undefined, {});
    const hooks = createLazyManagedHookRuntime(boot, async () => undefined, {});

    const mcpLoad = mcp.ensureLoaded('s-in-flight');
    const hookLoad = hooks.ensureLoaded('s-in-flight');

    expect(mcp.hasHolds('s-in-flight')).toBe(true);
    expect(mcp.hasPendingWork('s-in-flight')).toBe(true);
    expect(mcp.getDrainInspection().hasActivity).toBe(true);
    expect(hooks.hasHolds('s-in-flight')).toBe(true);
    expect(hooks.getDrainInspection().hasActivity).toBe(true);

    const closeMcp = mcp.close();
    const closeHooks = hooks.close();
    await Promise.all([mcpLoad, hookLoad, closeMcp, closeHooks]);

    expect(mcp.hasHolds('s-in-flight')).toBe(false);
    expect(hooks.hasHolds('s-in-flight')).toBe(false);
    expect(mcp.getDrainInspection().hasActivity).toBe(false);
    expect(hooks.getDrainInspection().hasActivity).toBe(false);
  });

  it('reports BLOCKED (never QUIESCENT) when sealed during the first lazy MCP mcp-release control request', async () => {
    const mcpBoot: ManagedContextBoot = {
      ...boot,
      workspaceGeneration: '1',
    };
    const mcp = createLazyManagedMcpRuntime(mcpBoot, async () => undefined, {});
    const executor = new ManagedToolExecutor(
      async () => {
        throw new Error('unused');
      },
      undefined,
      mcp,
    );
    const app = express();
    registerLazyManagedMcpRoutes(app, mcpBoot, mcp);

    const server = await new Promise<import('node:http').Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const { port } = server.address() as { port: number };
      const retirementId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
      const grant: OperationGrant = {
        sessionKey: {
          tenantId: mcpBoot.tenantId,
          workspaceId: mcpBoot.workspaceId,
          sessionId: 'logical-s1',
        },
        operationId: 'release-first',
        domain: 'mcp_configuration',
        operationRevision: 1,
        ownerId: 'harness-a',
        workspaceGeneration: mcpBoot.workspaceGeneration,
        leaseDurationMs: 300_000,
        expiresAt: Date.now() + 300_000,
        resourceScope: {
          recordRef: {
            resourceId: 'record-a',
            kind: 'managed-mcp_configuration',
            schemaVersion: 1,
            byteLength: 1,
            digest: 'b'.repeat(64),
          },
          phases: ['configure', 'invoke', 'release'],
        },
      };
      const operation = {
        kind: 'mcp-release',
        sessionKey: grant.sessionKey,
        operationId: 'release-first',
        serverId: 'srv-1',
        serverRevision: 1,
        connectionGeneration: 1,
        grant,
      };

      // Direct controller check: during the initial control() call (before the
      // dynamic import settles), sealing admission and observing drain must
      // report BLOCKED rather than QUIESCENT.
      const controlPromise = mcp.control('runtime-s1', operation);
      executor.sealAdmission(retirementId);
      const duringLoad = executor.getDrainObservation(retirementId);
      expect(duringLoad.workState).toBe('BLOCKED');
      expect(duringLoad.pendingInvocations).toBe(1);
      expect(duringLoad.blockers).toContain('mcp_lifecycle_unqualified');
      expect(mcp.getDrainInspection().hasActivity).toBe(true);
      expect(mcp.getDrainInspection().pendingInvocations).toBe(1);
      const view = await controlPromise;
      expect(view.operationId).toBe('release-first');

      // HTTP route check: ensures the route delegates through mcp.control()
      // with identical protocol semantics.
      const res = await fetch(`http://127.0.0.1:${port}${MANAGED_MCP_ROUTE}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${mcpBoot.token}`,
          'cache-control': 'no-store',
          'x-qwen-managed-lease-id': mcpBoot.leaseId,
          'x-qwen-managed-lease-epoch': String(mcpBoot.epoch),
        },
        body: JSON.stringify({
          protocolVersion: 1,
          runtimeSessionId: 'runtime-s1',
          operation,
        }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        operation: { operationId: string };
      };
      expect(body.operation.operationId).toBe('release-first');
    } finally {
      await executor.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('counts each first-load MCP invokeTool, MCP control, and Hook control call exactly once (1 and 2 concurrent)', async () => {
    const mcpBoot: ManagedContextBoot = {
      ...boot,
      workspaceGeneration: '1',
    };
    const makeInvokeInput = (index: number) => {
      const grant: OperationGrant = {
        sessionKey: {
          tenantId: mcpBoot.tenantId,
          workspaceId: mcpBoot.workspaceId,
          sessionId: 'logical-s1',
        },
        operationId: `inv-${index}`,
        domain: 'mcp_configuration',
        operationRevision: 1,
        ownerId: 'harness-a',
        workspaceGeneration: '1',
        leaseDurationMs: 300_000,
        expiresAt: Date.now() + 300_000,
        resourceScope: {
          recordRef: {
            resourceId: 'record-a',
            kind: 'managed-mcp_configuration',
            schemaVersion: 1,
            byteLength: 1,
            digest: 'b'.repeat(64),
          },
          phases: ['invoke'],
        },
      };
      return {
        kind: 'mcp-invoke',
        sessionKey: grant.sessionKey,
        operationId: `inv-${index}`,
        serverId: 'srv-1',
        serverRevision: 1,
        configRevision: 1,
        connectionGeneration: 1,
        catalogRevision: 1,
        request: { kind: 'tool_call', name: 'ping', arguments: {} },
        grant,
      };
    };

    for (const preloaded of [false, true]) {
      for (const count of [1, 2]) {
        const mcp = createLazyManagedMcpRuntime(
          mcpBoot,
          async () => undefined,
          {},
        );
        if (preloaded) {
          await mcp.ensureLoaded('s1');
        }
        const executor = new ManagedToolExecutor(
          async () => {
            throw new Error('unused');
          },
          undefined,
          mcp,
        );
        const invokePromises = Array.from({ length: count }, (_, idx) =>
          mcp.invokeTool('s1', makeInvokeInput(idx + 1)).catch(() => undefined),
        );
        const rid = '11111111-2222-3333-4444-555555555555';
        executor.sealAdmission(rid);
        expect(mcp.getDrainInspection().pendingInvocations).toBe(count);
        expect(executor.getDrainObservation(rid).pendingInvocations).toBe(
          count,
        );
        await Promise.allSettled(invokePromises);
        expect(mcp.getDrainInspection().pendingInvocations).toBe(0);
        await executor.close();
      }
    }

    // Verify through ManagedToolExecutor.execute(MANAGED_MCP_TOOL) with exact
    // counts (1 and 2, never 2 and 4).
    for (const count of [1, 2]) {
      const mcp = createLazyManagedMcpRuntime(
        mcpBoot,
        async () => undefined,
        {},
      );
      const workspace = makeTempDir(`mcp-exec-count-${count}-`);
      let entered = 0;
      let notifyEntered!: () => void;
      const allEntered = new Promise<void>((r) => (notifyEntered = r));
      const origInvoke = mcp.invokeTool.bind(mcp);
      const executor = new ManagedToolExecutor(
        async () => ({
          sessionId: 's1',
          directory: workspace,
          workspaceRoot: workspace,
          admitsDirectory: () => true,
          tools: new Map(),
        }),
        undefined,
        {
          ...mcp,
          invokeTool: (sid: string, inp: unknown) => {
            const p = origInvoke(sid, inp);
            if (++entered === count) notifyEntered();
            return p;
          },
        },
      );
      const execPromises = Array.from({ length: count }, (_, idx) => {
        const input = makeInvokeInput(idx + 1);
        const ref = {
          sessionId: 's1',
          promptId: 'p1',
          callId: input.operationId,
          argsDigest: `exec-digest-${idx + 1}`,
        };
        return executor
          .execute(ref, MANAGED_MCP_TOOL, input)
          .catch(() => undefined);
      });
      await allEntered;
      const rid = '22222222-3333-4444-5555-666666666666';
      executor.sealAdmission(rid);
      const obs = executor.getDrainObservation(rid);
      expect(mcp.getDrainInspection().pendingInvocations).toBe(count);
      expect(obs.pendingInvocations).toBe(count);
      await Promise.allSettled(execPromises);
      expect(mcp.getDrainInspection().pendingInvocations).toBe(0);
      await executor.close();
    }

    // Verify concurrent mcp.control() and hooks.control() also count 1 and 2.
    for (const count of [1, 2]) {
      const mcp = createLazyManagedMcpRuntime(
        mcpBoot,
        async () => undefined,
        {},
      );
      const hooks = createLazyManagedHookRuntime(
        mcpBoot,
        async () => undefined,
        {},
      );
      const mcpOps = Array.from({ length: count }, (_, idx) =>
        mcp.control('s1', makeInvokeInput(idx + 1)).catch(() => undefined),
      );
      const hookOps = Array.from({ length: count }, () =>
        hooks.control('s1', { kind: 'bad' }).catch(() => undefined),
      );
      expect(mcp.getDrainInspection().pendingInvocations).toBe(count);
      expect(hooks.getDrainInspection().pendingInvocations).toBe(count);
      await Promise.allSettled([...mcpOps, ...hookOps]);
      expect(mcp.getDrainInspection().pendingInvocations).toBe(0);
      expect(hooks.getDrainInspection().pendingInvocations).toBe(0);
      await mcp.close();
      await hooks.close();
    }
  });
});

describe('ManagedToolExecutor close race during lazy background/monitor imports', () => {
  function createStubSupervisor(pid: number) {
    let starts = 0;
    let terminates = 0;
    const supervisor = {
      start: async (opts: { readonly unitName: string }) => {
        starts++;
        const child = new EventEmitter() as EventEmitter & {
          pid: number;
          stdout: PassThrough;
          stderr: PassThrough;
        };
        child.pid = pid;
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        const exitEvidence = {
          exitCode: null,
          signal: 'SIGKILL',
          cgroupEmpty: true,
          terminatedBySignal: true,
        };
        const proc = {
          unitName: opts.unitName,
          child: child as unknown as import('node:child_process').ChildProcess,
          exited: false,
          evidence: null as unknown,
          settleOnEmpty: async () => exitEvidence,
          terminate: async () => {
            terminates++;
            proc.exited = true;
            proc.evidence = exitEvidence;
            child.stdout.resume();
            child.stderr.resume();
            child.stdout.end();
            child.stderr.end();
            child.emit('exit', null, 'SIGKILL');
            return exitEvidence as never;
          },
        };
        return proc as never;
      },
    } as unknown as ManagedChildRunSupervisor;
    return {
      supervisor,
      get starts() {
        return starts;
      },
      get terminates() {
        return terminates;
      },
    };
  }

  it.each(['shell', 'monitor'] as const)(
    'does not spawn or leak a %s unit when close() runs during post-prepare dynamic import',
    async (kind) => {
      const workspace = makeTempDir(`managed-close-race-${kind}-`);
      const bgRegistry = new ManagedBackgroundShellRegistry();
      const monitorRegistry = new ManagedMonitorRegistry();
      let discardCalls = 0;
      const raceSup = createStubSupervisor(42424);

      let closePromise: Promise<void> | undefined;
      let preparedDone = false;
      const capturePublisher: ManagedShellCapturePublisher = {
        prepare: async () => {
          preparedDone = true;
          return {
            identity: { executionCallId: `exec-${kind}` } as never,
            sink: {
              setStarted: () => {},
              write: () => Promise.resolve(),
              finish: () => Promise.resolve(),
            } as never,
            publisher: {
              discardWorkerRun: () => {
                discardCalls++;
              },
            } as never,
          };
        },
      };

      const executor = new ManagedToolExecutor(
        async () => ({
          sessionId: 's1',
          directory: workspace,
          workspaceRoot: workspace,
          admitsDirectory: () => true,
          isActive: () => {
            if (preparedDone && !closePromise) {
              queueMicrotask(() => {
                closePromise = executor.close();
              });
            }
            return true;
          },
          tools: new Map(),
        }),
        capturePublisher,
        undefined,
        undefined,
        undefined,
        raceSup.supervisor,
        bgRegistry,
        monitorRegistry,
      );

      const input =
        kind === 'shell'
          ? { command: 'sleep 10', is_background: true }
          : { command: 'sleep 10' };
      const view = await executor.executeV3({
        reference: {
          sessionId: 's1',
          promptId: 'p1',
          callId: `call-race-${kind}`,
          argsDigest: managedToolDigest(input),
        },
        toolName: kind === 'shell' ? 'run_shell_command' : 'monitor',
        input,
        capture: {
          executionCallId: `exec-${kind}`,
          protocolVersion: 3,
        } as never,
      });
      await closePromise;

      expect(view.result?.executionStatus).toBe('not_started');
      expect(raceSup.starts).toBe(0);
      expect(discardCalls).toBe(1);
      expect(bgRegistry.countBySession('s1')).toBe(0);
      expect(monitorRegistry.countBySession('s1')).toBe(0);
      expect(raceSup.terminates).toBe(0);

      // Control arm (no close during import): same fixture starts and later
      // drains cleanly via close().
      const controlBg = new ManagedBackgroundShellRegistry();
      const controlMon = new ManagedMonitorRegistry();
      const ctrlSup = createStubSupervisor(42425);
      const controlExecutor = new ManagedToolExecutor(
        async () => ({
          sessionId: 's1',
          directory: workspace,
          workspaceRoot: workspace,
          admitsDirectory: () => true,
          tools: new Map(),
        }),
        {
          prepare: async () => ({
            identity: { executionCallId: `exec-ctrl-${kind}` } as never,
            sink: {
              setStarted: () => {},
              write: () => Promise.resolve(),
              finish: () => Promise.resolve(),
            } as never,
          }),
        },
        undefined,
        undefined,
        undefined,
        ctrlSup.supervisor,
        controlBg,
        controlMon,
      );
      const ctrlView = await controlExecutor.executeV3({
        reference: {
          sessionId: 's1',
          promptId: 'p1',
          callId: `call-ctrl-${kind}`,
          argsDigest: managedToolDigest(input),
        },
        toolName: kind === 'shell' ? 'run_shell_command' : 'monitor',
        input,
        capture: {
          executionCallId: `exec-ctrl-${kind}`,
          protocolVersion: 3,
        } as never,
      });
      expect(ctrlView.result?.executionStatus).toBe('success');
      expect(ctrlSup.starts).toBe(1);
      await controlExecutor.close();
      expect(ctrlSup.terminates).toBe(1);
      expect(controlBg.countBySession('s1')).toBe(0);
      expect(controlMon.countBySession('s1')).toBe(0);
    },
  );
});

describe('ManagedWorkerToolConfig PR session binding and isolated shell model env', () => {
  const buildPrLocationCases = (workspace: string, otherWorkspace: string) => {
    const makeHead = (sid: string, cwdPath: string) =>
      JSON.stringify({
        uuid: 'head-1',
        sessionId: sid,
        cwd: cwdPath,
        type: 'user',
        timestamp: '2026-12-21T00:00:00Z',
      }) + '\n';
    return [
      {
        name: 'active-only',
        sid: '11111111-1111-1111-1111-111111111111',
        expectedLocation: undefined as
          | 'active'
          | 'archived'
          | 'conflict'
          | undefined,
        expectedTarget: 'active' as 'active' | 'archived',
        setup: (_chatsDir: string, _archiveDir: string, _sid: string) => {},
      },
      {
        name: 'valid-archived',
        sid: '22222222-2222-2222-2222-222222222222',
        expectedLocation: 'archived' as const,
        expectedTarget: 'archived' as const,
        setup: (_chatsDir: string, archiveDir: string, sid: string) => {
          fs.writeFileSync(
            path.join(archiveDir, `${sid}.jsonl`),
            makeHead(sid, workspace),
          );
        },
      },
      {
        name: 'valid-archived-with-empty-active-sibling',
        sid: '33333333-3333-3333-3333-333333333333',
        expectedLocation: 'archived' as const,
        expectedTarget: 'archived' as const,
        setup: (chatsDir: string, archiveDir: string, sid: string) => {
          fs.writeFileSync(
            path.join(archiveDir, `${sid}.jsonl`),
            makeHead(sid, workspace),
          );
          fs.writeFileSync(path.join(chatsDir, `${sid}.jsonl`), '');
        },
      },
      {
        name: 'archived-mismatched-cwd',
        sid: '44444444-4444-4444-4444-444444444444',
        expectedLocation: undefined,
        expectedTarget: 'active' as const,
        setup: (_chatsDir: string, archiveDir: string, sid: string) => {
          fs.writeFileSync(
            path.join(archiveDir, `${sid}.jsonl`),
            makeHead(sid, otherWorkspace),
          );
        },
      },
      {
        name: 'archived-mismatched-sessionId',
        sid: '55555555-5555-5555-5555-555555555555',
        expectedLocation: undefined,
        expectedTarget: 'active' as const,
        setup: (_chatsDir: string, archiveDir: string, sid: string) => {
          fs.writeFileSync(
            path.join(archiveDir, `${sid}.jsonl`),
            makeHead('ffffffff-ffff-ffff-ffff-ffffffffffff', workspace),
          );
        },
      },
    ];
  };

  it('matches core SessionService getSessionLocation and PR path formulas for active, archived, empty active sibling, and mismatched heads', async () => {
    const root = makeTempDir('managed-pr-loc-');
    const workspace = path.join(root, 'ws');
    const otherWorkspace = path.join(root, 'other-ws');
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(otherWorkspace, { recursive: true });

    for (const c of buildPrLocationCases(workspace, otherWorkspace)) {
      const runtimeDir = path.join(root, `rt-loc-${c.name}`);
      fs.mkdirSync(runtimeDir, { recursive: true });
      vi.stubEnv('QWEN_RUNTIME_DIR', runtimeDir);
      try {
        const config = new ManagedWorkerToolConfig(workspace, c.sid, workspace);
        const chatsDir = path.join(config.storage.getProjectDir(), 'chats');
        const archiveDir = path.join(chatsDir, 'archive');
        fs.mkdirSync(archiveDir, { recursive: true });
        c.setup(chatsDir, archiveDir, c.sid);

        const coreService = new SessionService(
          config.storage.getProjectRoot(),
          {
            runtimeBaseDir: runtimeDir,
            worktreeRoot: undefined,
          },
        );
        const workerService = config.getSessionService();

        expect(await coreService.getSessionLocation(c.sid)).toBe(
          c.expectedLocation,
        );
        expect(await workerService.getSessionLocation(c.sid)).toBe(
          c.expectedLocation,
        );
        expect(
          workerService.getPrSessionPathForArchiveState(c.sid, 'active'),
        ).toBe(coreService.getPrSessionPathForArchiveState(c.sid, 'active'));
        expect(
          workerService.getPrSessionPathForArchiveState(c.sid, 'archived'),
        ).toBe(coreService.getPrSessionPathForArchiveState(c.sid, 'archived'));
      } finally {
        vi.unstubAllEnvs();
      }
    }
  });

  // The gh stand-in is a POSIX #!/bin/sh script executed directly via execFile,
  // matching the Windows skip guard in shell.pr-binding-directory.test.ts.
  it.skipIf(process.platform === 'win32')(
    'persists gh pr create session binding to the same PR sidecar path as core SessionService across all archive cases',
    async () => {
      const root = makeTempDir('managed-pr-bind-');
      const workspace = path.join(root, 'ws');
      const otherWorkspace = path.join(root, 'other-ws');
      const fakeBin = path.join(root, 'bin');
      fs.mkdirSync(path.join(workspace, '.git'), { recursive: true });
      fs.mkdirSync(otherWorkspace, { recursive: true });
      fs.mkdirSync(fakeBin, { recursive: true });

      const fakeGh = path.join(fakeBin, 'gh');
      fs.writeFileSync(
        fakeGh,
        '#!/bin/sh\nprintf \'{"number":4242,"url":"https://github.com/acme/demo/pull/4242","state":"OPEN","headRefName":"feat/worker-pr"}\'\n',
        { mode: 0o755 },
      );
      const ghEnv = {
        ...process.env,
        PATH: `${fakeBin}${path.delimiter}${process.env['PATH'] ?? ''}`,
      };

      for (const c of buildPrLocationCases(workspace, otherWorkspace)) {
        for (const arm of ['core', 'worker'] as const) {
          const runtimeDir = path.join(root, `rt-${c.name}-${arm}`);
          fs.mkdirSync(runtimeDir, { recursive: true });
          vi.stubEnv('QWEN_RUNTIME_DIR', runtimeDir);
          try {
            const config = new ManagedWorkerToolConfig(
              workspace,
              c.sid,
              workspace,
            );
            const chatsDir = path.join(config.storage.getProjectDir(), 'chats');
            const archiveDir = path.join(chatsDir, 'archive');
            fs.mkdirSync(archiveDir, { recursive: true });
            c.setup(chatsDir, archiveDir, c.sid);

            const sessionService =
              arm === 'core'
                ? new SessionService(config.storage.getProjectRoot(), {
                    runtimeBaseDir: runtimeDir,
                    worktreeRoot: undefined,
                  })
                : (config.getSessionService() as unknown as SessionService);

            expect(await sessionService.getSessionLocation(c.sid)).toBe(
              c.expectedLocation,
            );
            await bindGhPrCreateOutcomes({
              output: 'https://github.com/acme/demo/pull/4242\n',
              cwd: workspace,
              sessionId: c.sid,
              sessionService,
              preRunPrSnapshot: { status: 'none' },
              preRunBranch: 'feat/worker-pr',
              preRunRepoKeys: { resolved: 'github.com/acme/demo' },
              ghCreateEnv: ghEnv,
              invocations: [{}],
              preRunHeadSnapshots: new Map(),
            });

            const activePrPath = path.join(chatsDir, `${c.sid}.pr.json`);
            const archivedPrPath = path.join(archiveDir, `${c.sid}.pr.json`);
            expect(fs.existsSync(activePrPath)).toBe(
              c.expectedTarget === 'active',
            );
            expect(fs.existsSync(archivedPrPath)).toBe(
              c.expectedTarget === 'archived',
            );
            const writtenPath =
              c.expectedTarget === 'archived' ? archivedPrPath : activePrPath;
            const saved = JSON.parse(fs.readFileSync(writtenPath, 'utf8'));
            expect(saved.prs).toEqual([
              expect.objectContaining({
                number: 4242,
                url: 'https://github.com/acme/demo/pull/4242',
                state: 'open',
                source: 'create',
              }),
            ]);
          } finally {
            vi.unstubAllEnvs();
          }
        }
      }
    },
  );

  it('exposes both QWEN_CODE_MODEL and QWEN_CODE_MODEL_IDENTITY to foreground Shell in an isolated subprocess', () => {
    const workspace = makeTempDir('managed-iso-model-env-');
    const cleanEnv = { ...process.env };
    delete cleanEnv['QWEN_CODE_MODEL'];
    delete cleanEnv['QWEN_CODE_MODEL_IDENTITY'];
    delete cleanEnv['QWEN_CODE_SESSION_ID'];
    delete cleanEnv['QWEN_CODE_PROJECT_DIR'];

    const toolsetUrl = pathToFileURL(
      path.resolve(
        import.meta.dirname,
        '../../serve/dist/managed-runtime-toolset.js',
      ),
    ).href;
    const ctxUrl = pathToFileURL(
      path.resolve(
        import.meta.dirname,
        '../../core/dist/src/utils/sessionIdContext.js',
      ),
    ).href;

    const child = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
        const { createManagedToolSet } = await import(${JSON.stringify(toolsetUrl)});
        const { sessionIdContext } = await import(${JSON.stringify(ctxUrl)});
        const ts = createManagedToolSet(${JSON.stringify(workspace)}, 'isolated-model-sess', ${JSON.stringify(workspace)});
        const shell = ts.tools.get('run_shell_command');
        const res = await sessionIdContext.run('isolated-model-sess', () =>
          shell.build({
            command: 'node -e "console.log(JSON.stringify({model: process.env.QWEN_CODE_MODEL, identity: process.env.QWEN_CODE_MODEL_IDENTITY}))"',
          }).execute(new AbortController().signal),
        );
        console.log(typeof res.llmContent === 'string' ? res.llmContent : JSON.stringify(res.llmContent));
        `,
      ],
      { env: cleanEnv, encoding: 'utf8' },
    );

    expect(child.stderr).toBe('');
    expect(child.status).toBe(0);
    const match = /\{"model":"[^"]*","identity":"[^"]*"\}/.exec(child.stdout);
    expect(match).not.toBeNull();
    expect(JSON.parse(match![0])).toEqual({
      model: 'managed-runtime-worker',
      identity: 'managed-runtime-worker',
    });
  });
});
