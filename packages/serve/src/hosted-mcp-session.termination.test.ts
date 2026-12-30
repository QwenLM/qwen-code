/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  openManagedSession,
  type ManagedSession,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { parseMcpConfiguration } from '@qwen-code/qwen-code-core/managed-runtime/managed-mcp-record.js';
import type { ManagedMcpCatalog } from '@qwen-code/qwen-code-core/managed-runtime/managed-mcp-protocol.js';
import { HostedMcpSession } from './hosted-mcp-session.js';
import {
  HostedWorkspaceBroker,
  HostedWorkspaceBrokerRejection,
} from './hosted-workspace-broker.js';

const pin = {
  serverId: 'demo',
  serverRevision: 1,
  definitionDigest: 'a'.repeat(64),
};
const lost = () =>
  Promise.reject(
    new HostedWorkspaceBrokerRejection(503, 'runtime_broker_runtime_lost', {
      ...(terminated ? { terminated } : {}),
    }),
  );

let root: string;
let session: ManagedSession;
let mcp: HostedMcpSession;
let controls: string[];
/** The control that takes the Worker down. */
let last: string | undefined;
/** Whether the Worker still answers. */
let alive: boolean;
/** Whether the provider confirmed that a lost Worker is gone for good. */
let terminated: boolean;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'qwen-hosted-mcp-gone-'));
  const sessionKey = {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    sessionId: randomUUID(),
  };
  const resources = LocalManagedSessionResourceStore.create({
    runtimeBaseDir: root,
    sessionKey,
  });
  session = await openManagedSession({
    runtimeBaseDir: root,
    cwd: root,
    transcriptPath: path.join(root, 'session.jsonl'),
    sessionId: sessionKey.sessionId,
    sessionKey,
    version: 'test',
    workerId: 'worker',
    activationLeaseDurationMs: 60_000,
    create: {
      definitionRef: await resources.publish(
        'managed-definition',
        Buffer.from('{}'),
      ),
      rootSnapshotRef: await resources.publish(
        'managed-root',
        Buffer.from('{}'),
      ),
      createdBy: 'test',
    },
  });
  controls = [];
  last = undefined;
  alive = true;
  terminated = true;
  const broker = HostedWorkspaceBroker.prototype;
  vi.spyOn(broker, 'acquire').mockImplementation(async function (
    this: HostedWorkspaceBroker,
  ) {
    if (!alive) return lost();
    this.runtime = {
      bindingId: 'binding',
      generation: '1',
      workspaceGeneration: '1',
    };
  });
  vi.spyOn(broker, 'mountClaim').mockReturnValue('claim');
  vi.spyOn(broker, 'releaseMount').mockResolvedValue();
  vi.spyOn(broker, 'release').mockResolvedValue();
  let catalog: ManagedMcpCatalog | undefined;
  vi.spyOn(broker, 'control').mockImplementation(async (operation) => {
    controls.push(operation.kind);
    if (operation.kind === last) alive = false;
    if (!alive) return lost();
    if (operation.kind === 'mcp-configure')
      catalog = {
        serverId: operation.serverId,
        serverRevision: operation.serverRevision,
        definitionDigest: operation.definitionDigest,
        configRevision: operation.configRevision,
        connectionGeneration: 1,
        catalogRevision: 1,
        tools: [],
        resources: [{ name: 'blob', uri: 'memory://blob' }],
        prompts: [],
        discovery: {
          tools: 'complete',
          resources: 'complete',
          prompts: 'complete',
        },
      };
    return { operationId: operation.operationId, state: 'settled', catalog };
  });
  mcp = new HostedMcpSession(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    [pin],
    undefined,
    undefined,
    true,
  );
  await mcp.ensureReady();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await session.close();
  await rm(root, { recursive: true, force: true });
});

const releaseStates = () =>
  session.authority
    .extensionRecordsInDomain('mcp_configuration')
    .map((entry) => parseMcpConfiguration(entry.record).releaseState);

it.each([
  ['a close', () => mcp.closeResources({ terminal: true })],
  ['a detach', () => mcp.closeResources()],
  ['a suspension', () => mcp.suspend()],
  ['a move', () => mcp.forgetRuntime()],
])('%s releases the connections of a deleted Worker', async (_, end) => {
  alive = false;
  controls = [];
  await end();
  expect(releaseStates()).toEqual(['released']);
  expect(controls).toEqual([]);
  expect(mcp.mountHeld).toBe(false);
  expect(mcp.recoveryBlocked).toBe(false);
});

it('releases the connections of a Worker that is deleted during the close', async () => {
  last = 'mcp-release';
  await mcp.closeResources({ terminal: true });
  expect(releaseStates()).toEqual(['released']);
});

it('keeps the connections of a lost Worker that may still run', async () => {
  alive = false;
  terminated = false;
  await expect(mcp.closeResources({ terminal: true })).rejects.toMatchObject({
    code: 'runtime_broker_runtime_lost',
  });
  await expect(mcp.suspend()).rejects.toThrow();
  expect(releaseStates()).toEqual(['active']);
});

it.each([true, false])(
  'settles a request that a deleted Worker cannot answer: %s',
  async (confirmed) => {
    last = 'mcp-invoke';
    terminated = confirmed;
    const answer = await mcp.invoke(randomUUID(), pin.serverId, {
      kind: 'resource_read',
      uri: 'memory://blob',
    });
    expect(answer).toMatchObject(
      confirmed
        ? {
            state: 'settled',
            error: { code: 'managed_mcp_runtime_terminated' },
          }
        : { state: 'outcome_unknown' },
    );
    expect(mcp.hasPendingOperations()).toBe(!confirmed);
  },
);

it.each([
  [
    'a close',
    (target: HostedMcpSession) => target.closeResources({ terminal: true }),
  ],
  ['a detach', (target: HostedMcpSession) => target.closeResources()],
  ['a suspension', (target: HostedMcpSession) => target.suspend()],
])(
  '%s releases legacy (no-package) MCP connections on a deleted Worker',
  async (_, end) => {
    await mcp.closeResources({ terminal: true });
    const legacy = new HostedMcpSession(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      [pin],
      undefined,
      undefined,
      false,
    );
    await legacy.ensureReady();
    alive = false;
    controls = [];
    await end(legacy);
    expect(releaseStates().every((state) => state === 'released')).toBe(true);
    expect(controls).toEqual([]);
    expect(legacy.mountHeld).toBe(false);
    expect(legacy.recoveryBlocked).toBe(false);
  },
);

it('settles a cut-off request for a legacy (no-package) MCP Session on a deleted Worker', async () => {
  await mcp.closeResources({ terminal: true });
  const legacy = new HostedMcpSession(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    [pin],
    undefined,
    undefined,
    false,
  );
  await legacy.ensureReady();
  last = 'mcp-invoke';
  terminated = true;
  const answer = await legacy.invoke(randomUUID(), pin.serverId, {
    kind: 'resource_read',
    uri: 'memory://blob',
  });
  expect(answer).toMatchObject({
    state: 'settled',
    error: { code: 'managed_mcp_runtime_terminated' },
  });
  expect(legacy.hasPendingOperations()).toBe(false);
});
