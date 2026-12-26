/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { OperationGrant } from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-record.js';
import {
  MANAGED_MCP_TOOL,
  type ManagedMcpCatalog,
  type ManagedMcpConfigure,
  type ManagedMcpControl,
  type ManagedMcpInvoke,
  type ManagedMcpOperationView,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-mcp-protocol.js';
import {
  ManagedMcpRuntime,
  type ManagedMcpDefinition,
  type ManagedMcpManifest,
} from './managed-mcp-runtime.js';
import {
  ManagedMcpToolUnknownError,
  ManagedToolExecutor,
} from './managed-runtime-tool-executor.js';

const sessionKey = {
  tenantId: 'tenant-ret',
  workspaceId: 'workspace-ret',
  sessionId: 'session-ret',
};
const secondSessionKey = {
  ...sessionKey,
  sessionId: 'session-ret-2',
};
const runtimeSessionId = 'mcp:session-ret';
const secondRuntimeSessionId = 'mcp:session-ret-2';
const definitionDigest = 'c'.repeat(64);

const countingServerCode = String.raw`
import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';
const send = (id, result) => process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,result})+'\n');
createInterface({input:process.stdin}).on('line', line => {
  const req = JSON.parse(line);
  if (req.id === undefined) return;
  if (req.method === 'initialize') {
    send(req.id, {protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'counter',version:'1'}});
  } else if (req.method === 'tools/list') {
    send(req.id, {tools:[{name:'count',inputSchema:{type:'object'}}]});
  } else if (req.method === 'resources/list') {
    send(req.id, {
      resources: process.env.BIG_BYTES
        ? [{ uri: 'memory://big', name: 'big' }]
        : [],
    });
  } else if (req.method === 'resources/read') {
    send(req.id, {
      contents: [
        {
          uri: req.params.uri,
          text: 'x'.repeat(Number(process.env.BIG_BYTES ?? 0) || 1),
        },
      ],
    });
  } else if (req.method === 'prompts/list') {
    send(req.id, {prompts:[]});
  } else if (req.method === 'tools/call') {
    appendFileSync(process.env.COUNTER, 'tools/call:' + (req.params.arguments?.tag ?? '') + '\n');
    send(req.id, {content:[{type:'text',text:'ok:' + (req.params.arguments?.tag ?? '')}]});
  }
});
`;

let directory: string;
let runtimes: ManagedMcpRuntime[];

beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), 'qwen-managed-mcp-ret-'));
  runtimes = [];
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.all(runtimes.map((runtime) => runtime.close()));
  await rm(directory, { recursive: true, force: true });
});

function grant(
  operationId: string,
  domain: OperationGrant['domain'] = 'mcp_configuration',
  key = sessionKey,
): OperationGrant {
  return {
    sessionKey: key,
    operationId,
    domain,
    operationRevision: 1,
    ownerId: 'harness-ret',
    workspaceGeneration: '1',
    resourceScope: {
      recordRef: {
        resourceId: `record:${operationId}`,
        kind: `managed-${domain}`,
        schemaVersion: 1,
        byteLength: 1,
        digest: 'b'.repeat(64),
      },
      phases: ['configure', 'discover', 'invoke', 'release'],
    },
    leaseDurationMs: 300_000,
    expiresAt: Date.now() + 300_000,
  };
}

function definition(
  serverId: string,
  counterFile: string,
  serverRevision = 1,
  extraEnv: Record<string, string> = {},
): ManagedMcpDefinition {
  return {
    tenantId: sessionKey.tenantId,
    workspaceId: sessionKey.workspaceId,
    serverId,
    serverRevision,
    definitionDigest,
    transport: 'stdio',
    command: process.execPath,
    args: ['--input-type=module', '-e', countingServerCode],
    env: { COUNTER: counterFile, ...extraEnv },
  };
}

function createRuntime(
  servers: readonly ManagedMcpDefinition[],
): ManagedMcpRuntime {
  const instance = new ManagedMcpRuntime(
    { ...sessionKey, workspaceGeneration: '1' },
    async (id) =>
      id === runtimeSessionId || id === secondRuntimeSessionId
        ? directory
        : undefined,
    { version: 1, servers } satisfies ManagedMcpManifest,
  );
  runtimes.push(instance);
  return instance;
}

async function settled(
  instance: ManagedMcpRuntime,
  control: ManagedMcpControl,
  activeRuntimeSessionId = runtimeSessionId,
): Promise<ManagedMcpOperationView> {
  let view = await instance.control(activeRuntimeSessionId, control);
  await vi.waitFor(
    async () => {
      view = await instance.control(activeRuntimeSessionId, {
        kind: 'mcp-status',
        sessionKey: control.sessionKey,
        operationId: `${control.operationId}-status`,
        targetOperationId: control.operationId,
      });
      expect(view.state).not.toBe('running');
    },
    { timeout: 15_000 },
  );
  return view;
}

async function settledFast(
  instance: ManagedMcpRuntime,
  control: ManagedMcpControl,
  activeRuntimeSessionId = runtimeSessionId,
): Promise<ManagedMcpOperationView> {
  let view = await instance.control(activeRuntimeSessionId, control);
  const deadline = Date.now() + 15_000;
  while (view.state === 'running') {
    if (Date.now() > deadline) throw new Error('MCP operation did not settle');
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
    view = await instance.control(activeRuntimeSessionId, {
      kind: 'mcp-status',
      sessionKey: control.sessionKey,
      operationId: `${control.operationId}-status`,
      targetOperationId: control.operationId,
    });
  }
  expect(view.state).not.toBe('running');
  return view;
}

interface ReplayState {
  evictedReplayBytes: number;
  spooledReplayBytes: number;
  replaySpoolDirectory?: string;
  evictedReplays: Map<
    string,
    { view?: ManagedMcpOperationView; path?: string; bytes: number }
  >;
}

function replayState(instance: ManagedMcpRuntime): ReplayState {
  return instance as unknown as ReplayState;
}

function rawControl(
  catalog: ManagedMcpCatalog,
  operationId: string,
  key = sessionKey,
): ManagedMcpControl {
  return {
    kind: 'mcp-invoke',
    sessionKey: key,
    operationId,
    serverId: catalog.serverId,
    serverRevision: catalog.serverRevision,
    configRevision: catalog.configRevision,
    connectionGeneration: catalog.connectionGeneration,
    catalogRevision: catalog.catalogRevision,
    request: { kind: 'resource_read', uri: 'memory://big' },
    grant: grant(operationId, 'mcp_operation', key),
  };
}

async function withTmpdir<T>(
  value: string,
  run: () => Promise<T> | T,
): Promise<T> {
  const previous = {
    TMPDIR: process.env['TMPDIR'],
    TMP: process.env['TMP'],
    TEMP: process.env['TEMP'],
  };
  process.env['TMPDIR'] = value;
  process.env['TMP'] = value;
  process.env['TEMP'] = value;
  try {
    return await run();
  } finally {
    for (const [key, original] of Object.entries(previous)) {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    }
  }
}

function invoke(
  catalog: ManagedMcpCatalog,
  operationId: string,
  tag: string,
  grantOpId = 'cfg-1',
): ManagedMcpInvoke {
  return {
    kind: 'mcp-invoke',
    sessionKey,
    operationId,
    serverId: catalog.serverId,
    serverRevision: catalog.serverRevision,
    configRevision: catalog.configRevision,
    connectionGeneration: catalog.connectionGeneration,
    catalogRevision: catalog.catalogRevision,
    request: { kind: 'tool_call', name: 'count', arguments: { tag } },
    grant: grant(grantOpId),
  };
}

describe('ManagedMcpRuntime bounded operation retention', () => {
  it('never re-executes an MCP tool call after both operation and tombstone eviction on retry through ManagedToolExecutor', async () => {
    const counterFile = path.join(directory, 'calls.log');
    const counter2 = path.join(directory, 'calls-2.log');
    await writeFile(counterFile, '');
    await writeFile(counter2, '');
    const instance = createRuntime([
      definition('server-1', counterFile),
      definition('server-2', counter2),
    ]);
    const configured = await settled(instance, {
      kind: 'mcp-configure',
      sessionKey,
      operationId: 'cfg-1',
      serverId: 'server-1',
      serverRevision: 1,
      configRevision: 1,
      definitionDigest,
      grant: grant('cfg-1'),
    } satisfies ManagedMcpConfigure);
    const catalog = configured.catalog!;
    const second = (
      await settled(instance, {
        kind: 'mcp-configure',
        sessionKey,
        operationId: 'cfg-2',
        serverId: 'server-2',
        serverRevision: 1,
        configRevision: 1,
        definitionDigest,
        grant: grant('cfg-2'),
      })
    ).catalog!;

    const executor = new ManagedToolExecutor(
      async () => ({
        sessionId: runtimeSessionId,
        directory,
        admitsDirectory: () => true,
        tools: new Map(),
      }),
      undefined,
      instance,
    );

    const firstInput = invoke(catalog, 'call-0', 'origin') as unknown as Record<
      string,
      unknown
    >;
    const firstRef = {
      sessionId: runtimeSessionId,
      promptId: 'prompt-0',
      callId: 'call-0',
      argsDigest: `sha256:${'a'.repeat(64)}`,
    };

    const firstResult = await executor.execute(
      firstRef,
      MANAGED_MCP_TOOL,
      firstInput,
    );
    expect(firstResult.executionStatus).toBe('success');
    // Immediate retry before eviction returns the cached result without re-sending.
    expect(
      await executor.execute(firstRef, MANAGED_MCP_TOOL, firstInput),
    ).toEqual(firstResult);

    // Execute 1,024 newer settled calls on an independent configuration to
    // evict the active receipt while its dedupe tombstone remains.
    for (let i = 1; i <= 1024; i += 1) {
      const view = await instance.invokeTool(
        runtimeSessionId,
        invoke(second, `call-${i}`, `n-${i}`, 'cfg-2'),
      );
      expect(view.state).toBe('settled');
    }

    expect(
      await instance.control(runtimeSessionId, {
        kind: 'mcp-status',
        sessionKey,
        operationId: 'status-0',
        targetOperationId: 'call-0',
      }),
    ).toEqual({ operationId: 'call-0', state: 'outcome_unknown' });
    expect(
      await instance.invokeTool(
        runtimeSessionId,
        invoke(catalog, 'call-0', 'origin'),
      ),
    ).toEqual({
      operationId: 'call-0',
      state: 'outcome_unknown',
      error: { code: 'managed_mcp_outcome_evicted' },
    });
    await expect(
      instance.invokeTool(
        runtimeSessionId,
        invoke(catalog, 'call-0', 'mutated'),
      ),
    ).rejects.toMatchObject({ code: 'managed_mcp_operation_conflict' });
    await expect(
      instance.invokeTool(
        'other-runtime-session',
        invoke(catalog, 'call-0', 'origin'),
      ),
    ).rejects.toMatchObject({ code: 'managed_mcp_operation_conflict' });

    // Push past MAX_EVICTED_OPERATIONS as well so the runtime tombstone is gone.
    for (let i = 1025; i <= 5224; i += 1) {
      const view = await instance.invokeTool(
        runtimeSessionId,
        invoke(second, `call-${i}`, `n-${i}`, 'cfg-2'),
      );
      expect(view.state).toBe('settled');
    }

    // Retrying the original callId through ManagedToolExecutor must NOT
    // re-dispatch the MCP tool even after both runtime caches lose the entry.
    await expect(
      executor.execute(firstRef, MANAGED_MCP_TOOL, firstInput),
    ).rejects.toBeInstanceOf(ManagedMcpToolUnknownError);

    const lines = (await readFile(counterFile, 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean);
    expect(lines).toEqual(['tools/call:origin']);
  }, 30_000);

  it('retains an unsettled slow mcp-release across 1,024 settled operations until physical close finishes', async () => {
    const counter1 = path.join(directory, 'calls-1.log');
    const counter2 = path.join(directory, 'calls-2.log');
    await writeFile(counter1, '');
    await writeFile(counter2, '');
    const instance = createRuntime([
      definition('server-1', counter1, 1),
      definition('server-2', counter2, 1),
    ]);

    const first = (
      await settled(instance, {
        kind: 'mcp-configure',
        sessionKey,
        operationId: 'cfg-1',
        serverId: 'server-1',
        serverRevision: 1,
        configRevision: 1,
        definitionDigest,
        grant: grant('cfg-1'),
      })
    ).catalog!;
    const second = (
      await settled(instance, {
        kind: 'mcp-configure',
        sessionKey,
        operationId: 'cfg-2',
        serverId: 'server-2',
        serverRevision: 1,
        configRevision: 1,
        definitionDigest,
        grant: grant('cfg-2'),
      })
    ).catalog!;

    let finishClose!: () => void;
    const closing = new Promise<void>((resolve) => {
      finishClose = resolve;
    });
    const physicalClose = Client.prototype.close;
    vi.spyOn(Client.prototype, 'close').mockImplementationOnce(async function (
      this: Client,
    ) {
      await closing;
      await physicalClose.call(this);
    });

    const release: ManagedMcpControl = {
      kind: 'mcp-release',
      sessionKey,
      operationId: 'slow-release',
      serverId: first.serverId,
      serverRevision: first.serverRevision,
      connectionGeneration: first.connectionGeneration,
      grant: grant('cfg-1'),
    };
    const releaseStatus: ManagedMcpControl = {
      kind: 'mcp-status',
      sessionKey,
      operationId: 'slow-release-status',
      targetOperationId: release.operationId,
    };

    try {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      expect((await instance.control(runtimeSessionId, release)).state).toBe(
        'running',
      );
      await vi.advanceTimersByTimeAsync(5_001);
      expect(
        await instance.control(runtimeSessionId, releaseStatus),
      ).toMatchObject({
        state: 'outcome_unknown',
        error: { code: 'managed_mcp_drain_unknown' },
      });
      vi.useRealTimers();

      // Cross MAX_OPERATIONS on the second connection while server-1 is still closing.
      for (let i = 1; i <= 1024; i += 1) {
        const view = await instance.invokeTool(
          runtimeSessionId,
          invoke(second, `s2-call-${i}`, `s2-${i}`, 'cfg-2'),
        );
        expect(view.state).toBe('settled');
      }

      // Slow-release receipt must not have been pruned while physical close is pending.
      expect(instance.hasPendingWork(runtimeSessionId)).toBe(true);
      expect(instance.hasUnsettledExtensionOperations()).toBe(true);
      expect(
        await instance.control(runtimeSessionId, releaseStatus),
      ).toMatchObject({
        operationId: release.operationId,
        state: 'outcome_unknown',
      });

      // Complete physical close and confirm original release settles cleanly.
      finishClose();
      await vi.waitFor(async () => {
        expect(await instance.control(runtimeSessionId, releaseStatus)).toEqual(
          {
            operationId: release.operationId,
            state: 'settled',
            response: { released: true },
          },
        );
      });
      expect(instance.hasUnsettledExtensionOperations()).toBe(false);
    } finally {
      finishClose();
      vi.useRealTimers();
    }
  }, 30_000);

  it('keeps a live configuration receipt and catalog recoverable across 1,024 newer operations', async () => {
    const counterFile = path.join(directory, 'calls-config.log');
    await writeFile(counterFile, '');
    const instance = createRuntime([definition('server-1', counterFile)]);
    const configured = await settled(instance, {
      kind: 'mcp-configure',
      sessionKey,
      operationId: 'cfg-1',
      serverId: 'server-1',
      serverRevision: 1,
      configRevision: 1,
      definitionDigest,
      grant: grant('cfg-1'),
    });
    const catalog = configured.catalog!;

    for (let i = 0; i < 1024; i += 1) {
      const view = await instance.invokeTool(
        runtimeSessionId,
        invoke(catalog, `after-config-${i}`, `cfg-${i}`),
      );
      expect(view.state).toBe('settled');
    }

    const status = await instance.control(runtimeSessionId, {
      kind: 'mcp-status',
      sessionKey,
      operationId: 'config-status',
      targetOperationId: 'cfg-1',
    });
    expect(status.state).toBe('settled');
    expect(status.catalog).toEqual(catalog);

    const usable = await instance.invokeTool(
      runtimeSessionId,
      invoke(catalog, 'after-config-threshold', 'final'),
    );
    expect(usable.state).toBe('settled');

    const revalidated = await settled(instance, {
      kind: 'mcp-discover',
      sessionKey,
      operationId: 'revalidate-same-connection',
      serverId: catalog.serverId,
      serverRevision: catalog.serverRevision,
      connectionGeneration: catalog.connectionGeneration,
      revalidate: true,
      grant: grant('cfg-1'),
    });
    expect(revalidated.state).toBe('settled');
    expect(revalidated.catalog?.connectionGeneration).toBe(
      catalog.connectionGeneration,
    );
  }, 30_000);

  it('evicts a drained configuration receipt instead of retaining it across 1,024 newer operations', async () => {
    const counter = path.join(directory, 'drained-config.log');
    await writeFile(counter, '');
    const instance = createRuntime([
      definition('server-1', counter),
      definition('server-2', counter),
    ]);
    const configure = (op: string, serverId: string, rev: number) =>
      settled(instance, {
        kind: 'mcp-configure',
        sessionKey,
        operationId: op,
        serverId,
        serverRevision: 1,
        configRevision: rev,
        definitionDigest,
        grant: grant(op),
      });
    await configure('cfg-1', 'server-1', 1);
    await instance.drainSession(runtimeSessionId);
    const second = (await configure('cfg-2', 'server-2', 1)).catalog!;
    const call = (i: number) => invoke(second, `d-${i}`, `t-${i}`, 'cfg-2');
    for (let i = 0; i < 1024; i += 1) {
      await instance.invokeTool(runtimeSessionId, call(i));
    }
    expect(
      await instance.control(runtimeSessionId, {
        kind: 'mcp-status',
        sessionKey,
        operationId: 'drained-config-status',
        targetOperationId: 'cfg-1',
      }),
    ).toEqual({ operationId: 'cfg-1', state: 'outcome_unknown' });
  }, 30_000);

  it('keeps the active configuration recoverable when a newer configuration fails to initialize', async () => {
    const counter1 = path.join(directory, 'failed-replacement-1.log');
    const counter2 = path.join(directory, 'failed-replacement-2.log');
    await writeFile(counter1, '');
    await writeFile(counter2, '');
    const failingRevision = {
      ...definition('server-1', counter1, 2),
      definitionDigest: 'd'.repeat(64),
      args: ['--input-type=module', '-e', 'process.exit(1)'],
    };
    const instance = createRuntime([
      definition('server-1', counter1, 1),
      failingRevision,
      definition('server-2', counter2),
    ]);
    const first = await settled(instance, {
      kind: 'mcp-configure',
      sessionKey,
      operationId: 'cfg-1',
      serverId: 'server-1',
      serverRevision: 1,
      configRevision: 1,
      definitionDigest,
      grant: grant('cfg-1'),
    });
    const catalog = first.catalog!;
    expect(catalog.connectionGeneration).toBeGreaterThan(0);
    const failed = await settled(instance, {
      kind: 'mcp-configure',
      sessionKey,
      operationId: 'cfg-failed',
      serverId: 'server-1',
      serverRevision: 2,
      configRevision: 2,
      definitionDigest: failingRevision.definitionDigest,
      grant: grant('cfg-failed'),
    });
    expect(failed.state).toBe('settled');
    expect(failed.error?.code).toBe('managed_mcp_connection_failed');
    const second = (
      await settled(instance, {
        kind: 'mcp-configure',
        sessionKey,
        operationId: 'cfg-2',
        serverId: 'server-2',
        serverRevision: 1,
        configRevision: 1,
        definitionDigest,
        grant: grant('cfg-2'),
      })
    ).catalog!;
    for (let i = 0; i < 1024; i += 1) {
      const view = await instance.invokeTool(
        runtimeSessionId,
        invoke(second, `failed-replacement-call-${i}`, `n-${i}`, 'cfg-2'),
      );
      expect(view.state).toBe('settled');
    }
    const status = await instance.control(runtimeSessionId, {
      kind: 'mcp-status',
      sessionKey,
      operationId: 'status-first',
      targetOperationId: 'cfg-1',
    });
    expect(status.state).toBe('settled');
    expect(status.catalog).toEqual(catalog);
    const stillUsable = await instance.invokeTool(
      runtimeSessionId,
      invoke(catalog, 'after-failed-replacement', 'alive'),
    );
    expect(stillUsable).toMatchObject({
      state: 'settled',
      response: { content: [{ type: 'text', text: 'ok:alive' }] },
    });
  }, 30_000);

  it('keeps raw results recoverable after another session exceeds the memory replay budget', async () => {
    const counter1 = path.join(directory, 'raw-spool-1.log');
    const counter2 = path.join(directory, 'raw-spool-2.log');
    await writeFile(counter1, '');
    await writeFile(counter2, '');
    const instance = createRuntime([
      definition('server-1', counter1, 1, { BIG_BYTES: '59000' }),
      definition('server-2', counter2, 1, { BIG_BYTES: '59000' }),
    ]);
    const first = (
      await settled(instance, {
        kind: 'mcp-configure',
        sessionKey,
        operationId: 'cfg-raw-1',
        serverId: 'server-1',
        serverRevision: 1,
        configRevision: 1,
        definitionDigest,
        grant: grant('cfg-raw-1'),
      })
    ).catalog!;
    const second = (
      await settled(
        instance,
        {
          kind: 'mcp-configure',
          sessionKey: secondSessionKey,
          operationId: 'cfg-raw-2',
          serverId: 'server-2',
          serverRevision: 1,
          configRevision: 1,
          definitionDigest,
          grant: grant('cfg-raw-2', 'mcp_configuration', secondSessionKey),
        },
        secondRuntimeSessionId,
      )
    ).catalog!;
    const raw = (
      catalog: ManagedMcpCatalog,
      operationId: string,
      key: typeof sessionKey,
    ) => ({
      kind: 'mcp-invoke' as const,
      sessionKey: key,
      operationId,
      serverId: catalog.serverId,
      serverRevision: catalog.serverRevision,
      configRevision: catalog.configRevision,
      connectionGeneration: catalog.connectionGeneration,
      catalogRevision: catalog.catalogRevision,
      request: { kind: 'resource_read' as const, uri: 'memory://big' },
      grant: grant(operationId, 'mcp_operation', key),
    });
    const firstRaw = await settled(instance, raw(first, 'raw-a', sessionKey));
    expect(firstRaw.state).toBe('settled');
    expect(firstRaw.response?.['contents']).toEqual([
      { uri: 'memory://big', text: 'x'.repeat(59000) },
    ]);
    for (let i = 1; i <= 1300; i += 1) {
      const view = await settledFast(
        instance,
        raw(second, `raw-b-${i}`, secondSessionKey),
        secondRuntimeSessionId,
      );
      expect(view.state).toBe('settled');
    }
    const state = replayState(instance);
    expect(state.evictedReplayBytes).toBeLessThanOrEqual(8 * 1024 * 1024);
    expect(state.spooledReplayBytes).toBeGreaterThan(0);
    const status = await instance.control(runtimeSessionId, {
      kind: 'mcp-status',
      sessionKey,
      operationId: 'status-raw-a',
      targetOperationId: 'raw-a',
    });
    expect(status.state).toBe('settled');
    expect(status.response?.['contents']).toEqual([
      { uri: 'memory://big', text: 'x'.repeat(59000) },
    ]);
  }, 30_000);

  it('falls back to bounded in-memory eviction when replay spool writes fail', async () => {
    const counter = path.join(directory, 'raw-spool-write-fail.log');
    await writeFile(counter, '');
    const tmp = path.join(directory, 'spool-write-fail-tmp');
    await mkdir(tmp, { recursive: true });
    await withTmpdir(tmp, async () => {
      const instance = createRuntime([
        definition('server-1', counter, 1, { BIG_BYTES: '59000' }),
      ]);
      const catalog = (
        await settled(instance, {
          kind: 'mcp-configure',
          sessionKey,
          operationId: 'cfg-spool-fail',
          serverId: 'server-1',
          serverRevision: 1,
          configRevision: 1,
          definitionDigest,
          grant: grant('cfg-spool-fail'),
        })
      ).catalog!;
      await settledFast(instance, rawControl(catalog, 'raw-a'));
      for (let i = 1; i <= 1300; i += 1) {
        const view = await settledFast(
          instance,
          rawControl(catalog, `raw-b-${i}`),
        );
        expect(view.state).toBe('settled');
      }
      const state = replayState(instance);
      expect(state.spooledReplayBytes).toBeGreaterThan(0);
      expect(state.replaySpoolDirectory).toBeTruthy();
      await rm(state.replaySpoolDirectory!, { recursive: true, force: true });
      for (let i = 1301; i <= 1500; i += 1) {
        const view = await settledFast(
          instance,
          rawControl(catalog, `raw-b-${i}`),
        );
        expect(view.state).toBe('settled');
      }
      expect(state.evictedReplayBytes).toBeLessThanOrEqual(8 * 1024 * 1024);
      const latest = await instance.control(runtimeSessionId, {
        kind: 'mcp-status',
        sessionKey,
        operationId: 'status-latest',
        targetOperationId: 'raw-b-1500',
      });
      expect(latest.state).toBe('settled');
    });
  }, 30_000);

  it('falls back to bounded in-memory eviction when the replay spool cannot be created', async () => {
    const counter = path.join(directory, 'raw-spool-unwritable.log');
    await writeFile(counter, '');
    await withTmpdir(path.join(directory, 'missing-tmpdir'), async () => {
      const instance = createRuntime([
        definition('server-1', counter, 1, { BIG_BYTES: '59000' }),
      ]);
      const catalog = (
        await settled(instance, {
          kind: 'mcp-configure',
          sessionKey,
          operationId: 'cfg-unwritable',
          serverId: 'server-1',
          serverRevision: 1,
          configRevision: 1,
          definitionDigest,
          grant: grant('cfg-unwritable'),
        })
      ).catalog!;
      await settledFast(instance, rawControl(catalog, 'raw-a'));
      for (let i = 1; i <= 1300; i += 1) {
        const view = await settledFast(
          instance,
          rawControl(catalog, `raw-b-${i}`),
        );
        expect(view.state).toBe('settled');
      }
      const state = replayState(instance);
      expect(state.replaySpoolDirectory).toBeUndefined();
      expect(state.spooledReplayBytes).toBe(0);
      expect(state.evictedReplayBytes).toBeLessThanOrEqual(8 * 1024 * 1024);
      const latest = await instance.control(runtimeSessionId, {
        kind: 'mcp-status',
        sessionKey,
        operationId: 'status-latest',
        targetOperationId: 'raw-b-1300',
      });
      expect(latest.state).toBe('settled');
    });
  }, 30_000);

  it('replays a settled mcp-release error after receipt eviction', async () => {
    const counter = path.join(directory, 'calls-release-error.log');
    await writeFile(counter, '');
    const instance = createRuntime([definition('server-1', counter)]);
    const catalog = (
      await settled(instance, {
        kind: 'mcp-configure',
        sessionKey,
        operationId: 'cfg-release-error',
        serverId: 'server-1',
        serverRevision: 1,
        configRevision: 1,
        definitionDigest,
        grant: grant('cfg-release-error'),
      })
    ).catalog!;
    const failedRelease: ManagedMcpControl = {
      kind: 'mcp-release',
      sessionKey,
      operationId: 'missing-release',
      serverId: 'missing-server',
      serverRevision: 1,
      connectionGeneration: 1,
      grant: grant('missing-release'),
    };
    const failed = await settled(instance, failedRelease);
    expect(failed).toMatchObject({
      operationId: 'missing-release',
      state: 'settled',
      error: { code: 'managed_mcp_binding_conflict' },
    });

    for (let i = 0; i < 1024; i += 1) {
      const view = await instance.invokeTool(
        runtimeSessionId,
        invoke(
          catalog,
          `release-error-evict-${i}`,
          `re-${i}`,
          'cfg-release-error',
        ),
      );
      expect(view.state).toBe('settled');
    }
    expect(replayState(instance).evictedReplays.size).toBeGreaterThanOrEqual(1);

    const status = await instance.control(runtimeSessionId, {
      kind: 'mcp-status',
      sessionKey,
      operationId: 'release-error-status',
      targetOperationId: failedRelease.operationId,
    });
    expect(status).toEqual(failed);
    expect(await instance.control(runtimeSessionId, failedRelease)).toEqual(
      failed,
    );
  }, 30_000);

  it('replays a confirmed mcp-release success after receipt eviction and rejects mismatched retries', async () => {
    const counter1 = path.join(directory, 'calls-release-1.log');
    const counter2 = path.join(directory, 'calls-release-2.log');
    await writeFile(counter1, '');
    await writeFile(counter2, '');
    const instance = createRuntime([
      definition('server-1', counter1),
      definition('server-2', counter2),
    ]);
    const first = (
      await settled(instance, {
        kind: 'mcp-configure',
        sessionKey,
        operationId: 'cfg-1',
        serverId: 'server-1',
        serverRevision: 1,
        configRevision: 1,
        definitionDigest,
        grant: grant('cfg-1'),
      })
    ).catalog!;
    const second = (
      await settled(instance, {
        kind: 'mcp-configure',
        sessionKey,
        operationId: 'cfg-2',
        serverId: 'server-2',
        serverRevision: 1,
        configRevision: 1,
        definitionDigest,
        grant: grant('cfg-2'),
      })
    ).catalog!;

    const releaseInput: ManagedMcpControl = {
      kind: 'mcp-release',
      sessionKey,
      operationId: 'cfg-1:release',
      serverId: 'server-1',
      serverRevision: 1,
      connectionGeneration: first.connectionGeneration,
      grant: grant('cfg-1'),
    };
    const released = await settled(instance, releaseInput);
    expect(released).toMatchObject({
      operationId: 'cfg-1:release',
      state: 'settled',
      response: { released: true },
    });

    for (let i = 0; i < 1024; i += 1) {
      const view = await instance.invokeTool(
        runtimeSessionId,
        invoke(second, `release-evict-${i}`, `r-${i}`, 'cfg-2'),
      );
      expect(view.state).toBe('settled');
    }

    expect(replayState(instance).evictedReplays.size).toBe(1);
    const status = await instance.control(runtimeSessionId, {
      kind: 'mcp-status',
      sessionKey,
      operationId: 'release-status',
      targetOperationId: releaseInput.operationId,
    });
    expect(status).toEqual(released);

    expect(await instance.control(runtimeSessionId, releaseInput)).toEqual(
      released,
    );

    await expect(
      instance.control(runtimeSessionId, {
        ...releaseInput,
        connectionGeneration: first.connectionGeneration + 1,
        grant: grant('cfg-1'),
      }),
    ).rejects.toMatchObject({ code: 'managed_mcp_operation_conflict' });
    await expect(
      instance.control('other-runtime-session', releaseInput),
    ).rejects.toMatchObject({ code: 'managed_mcp_operation_conflict' });
    expect(
      await instance.control('other-runtime-session', {
        kind: 'mcp-status',
        sessionKey,
        operationId: 'release-status-other',
        targetOperationId: releaseInput.operationId,
      }),
    ).toEqual({
      operationId: releaseInput.operationId,
      state: 'outcome_unknown',
    });
  }, 30_000);
});
