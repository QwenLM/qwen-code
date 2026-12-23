/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  openManagedSession,
  type ManagedSession,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import type { OperationGrant } from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-record.js';
import { parseMcpConfiguration } from '@qwen-code/qwen-code-core/managed-runtime/managed-mcp-record.js';
import type {
  ManagedMcpCatalog,
  ManagedMcpControl,
  ManagedMcpInvoke,
  ManagedMcpOperationView,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-mcp-protocol.js';
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';
import { HostedMcpSession } from './hosted-mcp-session.js';
import {
  ManagedMcpRuntime,
  type ManagedMcpDefinition,
} from './managed-mcp-runtime.js';

const pin = {
  serverId: 'demo',
  serverRevision: 1,
  definitionDigest: 'a'.repeat(64),
};
const bulkPin = {
  serverId: 'bulk',
  serverRevision: 1,
  definitionDigest: 'b'.repeat(64),
};

const serverCode = String.raw`
import { createInterface } from 'node:readline';
const send = (id, result) => process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,result})+'\n');
createInterface({input:process.stdin}).on('line', line => {
  const req = JSON.parse(line);
  if (req.id === undefined) return;
  if (req.method === 'initialize') send(req.id, {protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'ret',version:'1'}});
  else if (req.method === 'tools/list') send(req.id, {tools:[{name:'ping',inputSchema:{type:'object'}}]});
  else if (req.method === 'resources/list') send(req.id, {resources:[]});
  else if (req.method === 'prompts/list') send(req.id, {prompts:[]});
  else if (req.method === 'tools/call') send(req.id, {content:[{type:'text',text:'pong'}]});
});
`;

let root: string;
let session: ManagedSession;
let runtime: ManagedMcpRuntime;
let runtimeSessionId: string;
let requests: ManagedMcpControl[];
let parkable: boolean;

function definition(
  serverId: string,
  definitionDigest: string,
  serverRevision: number,
): ManagedMcpDefinition {
  return {
    tenantId: session.authority.sessionHeader.sessionKey.tenantId,
    workspaceId: session.authority.sessionHeader.sessionKey.workspaceId,
    serverId,
    serverRevision,
    definitionDigest,
    transport: 'stdio',
    command: process.execPath,
    args: ['--input-type=module', '-e', serverCode],
  };
}

function grant(operationId: string): OperationGrant {
  if (session.authority.extensionRecord('mcp_configuration', operationId)) {
    return session.authority.issueOperationGrant({
      domain: 'mcp_configuration',
      recordId: operationId,
      ownerId: session.authority.currentActivation!.workerId,
      workspaceGeneration: '1',
      phases: ['configure', 'discover', 'invoke', 'release'],
      leaseDurationMs: 300_000,
    });
  }
  return {
    sessionKey: session.authority.sessionHeader.sessionKey,
    operationId,
    domain: 'mcp_configuration',
    operationRevision: 1,
    ownerId: 'test-worker',
    workspaceGeneration: '1',
    resourceScope: {
      recordRef: {
        resourceId: `record:${operationId}`,
        kind: 'managed-mcp_configuration',
        schemaVersion: 1,
        byteLength: 1,
        digest: 'c'.repeat(64),
      },
      phases: ['configure', 'discover', 'invoke', 'release'],
    },
    leaseDurationMs: 300_000,
    expiresAt: Date.now() + 300_000,
  };
}

function invoke(
  catalog: ManagedMcpCatalog,
  operationId: string,
  configurationId: string,
): ManagedMcpInvoke {
  return {
    kind: 'mcp-invoke',
    sessionKey: session.authority.sessionHeader.sessionKey,
    operationId,
    serverId: catalog.serverId,
    serverRevision: catalog.serverRevision,
    configRevision: catalog.configRevision,
    connectionGeneration: catalog.connectionGeneration,
    catalogRevision: catalog.catalogRevision,
    request: { kind: 'tool_call', name: 'ping', arguments: {} },
    grant: grant(configurationId),
  };
}

async function runtimeSettled(
  control: ManagedMcpControl,
): Promise<ManagedMcpOperationView> {
  await runtime.control(runtimeSessionId, control);
  let view: ManagedMcpOperationView | undefined;
  await vi.waitFor(
    async () => {
      view = await runtime.control(runtimeSessionId, {
        kind: 'mcp-status',
        sessionKey: session.authority.sessionHeader.sessionKey,
        operationId: `${control.operationId}-status`,
        targetOperationId: control.operationId,
      });
      expect(view.state).not.toBe('running');
    },
    { timeout: 15_000 },
  );
  return view!;
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'qwen-hosted-mcp-ret-'));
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
  runtime = new ManagedMcpRuntime(
    {
      tenantId: sessionKey.tenantId,
      workspaceId: sessionKey.workspaceId,
      workspaceGeneration: '1',
    },
    async () => root,
    {
      version: 1,
      servers: [
        definition(pin.serverId, pin.definitionDigest, pin.serverRevision),
        definition(
          bulkPin.serverId,
          bulkPin.definitionDigest,
          bulkPin.serverRevision,
        ),
      ],
    },
  );
  runtimeSessionId = 'unset';
  requests = [];
  parkable = false;

  vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockImplementation(
    async function (this: HostedWorkspaceBroker) {
      this.runtime = {
        bindingId: 'binding',
        generation: '1',
        workspaceGeneration: '1',
      };
      this.mcpParkable = parkable;
    },
  );
  vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockResolvedValue();
  vi.spyOn(HostedWorkspaceBroker.prototype, 'mountClaim').mockReturnValue(
    'mcp-claim',
  );
  vi.spyOn(HostedWorkspaceBroker.prototype, 'releaseMount').mockResolvedValue();
  vi.spyOn(HostedWorkspaceBroker.prototype, 'control').mockImplementation(
    async function (
      this: HostedWorkspaceBroker,
      operation: ManagedMcpControl,
    ): Promise<ManagedMcpOperationView> {
      requests.push(operation);
      runtimeSessionId = this.runtimeSessionId;
      return runtime.control(this.runtimeSessionId, operation, true);
    },
  );
});

afterEach(async () => {
  vi.restoreAllMocks();
  await runtime?.close();
  await session?.close();
  if (root) await rm(root, { recursive: true, force: true });
});

describe('HostedMcpSession MCP operation retention', () => {
  it('recovers the same parked connection after 1,024 operations on the runtime', async () => {
    parkable = true;
    const mcp = new HostedMcpSession(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      [pin],
    );
    await mcp.refresh();
    expect(
      requests.filter((entry) => entry.kind === 'mcp-configure'),
    ).toHaveLength(1);
    await mcp.suspend();
    const owner = mcp.broker.runtimeSessionId;
    runtimeSessionId = owner;
    const row = parseMcpConfiguration(
      session.authority.extensionRecordsInDomain('mcp_configuration')[0]!
        .record,
    );
    expect(row.releaseState).toBe('active');
    const catalog = mcp.getCatalogs()[0]!;

    for (let i = 0; i < 1024; i += 1) {
      const view = await runtime.invokeTool(
        owner,
        invoke(catalog, `hosted-call-${i}`, row.configurationId),
      );
      expect(view.state).toBe('settled');
    }

    const status = await runtime.control(owner, {
      kind: 'mcp-status',
      sessionKey: session.authority.sessionHeader.sessionKey,
      operationId: 'configuration-status',
      targetOperationId: row.configurationId,
    });
    expect(status.state).toBe('settled');
    expect(status.catalog).toEqual(catalog);

    requests = [];
    const reopened = new HostedMcpSession(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      [pin],
    );
    await reopened.refresh();
    expect(reopened.broker.runtimeSessionId).toBe(owner);
    expect(
      requests.filter((entry) => entry.kind === 'mcp-configure'),
    ).toHaveLength(0);
    const discover = requests.find((entry) => entry.kind === 'mcp-discover');
    expect(discover).toMatchObject({ revalidate: true });
    expect(reopened.getCatalogs()[0]?.connectionGeneration).toBe(
      catalog.connectionGeneration,
    );
  }, 30_000);

  it('recovers a release drain after a drained-commit failure even after 1,024 newer operations evict the receipt', async () => {
    const mcp = new HostedMcpSession(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      [pin],
    );
    await mcp.refresh();
    const owner = mcp.broker.runtimeSessionId;
    runtimeSessionId = owner;
    const row = parseMcpConfiguration(
      session.authority.extensionRecordsInDomain('mcp_configuration')[0]!
        .record,
    );
    const commit = session.authority.commitExtensionRecord.bind(
      session.authority,
    );
    const save = vi
      .spyOn(session.authority, 'commitExtensionRecord')
      .mockImplementation(async (...args) => {
        if (
          args[1].domain === 'mcp_configuration' &&
          parseMcpConfiguration(args[1].record).releaseState === 'drained'
        )
          throw new Error('drain receipt commit failed');
        return commit(...args);
      });

    await expect(mcp.close({ terminal: true })).rejects.toThrow(
      'drain receipt commit failed',
    );
    save.mockRestore();
    expect(
      parseMcpConfiguration(
        session.authority.extensionRecordsInDomain('mcp_configuration')[0]!
          .record,
      ).releaseState,
    ).toBe('releasing');
    expect(
      requests.filter((entry) => entry.kind === 'mcp-release'),
    ).toHaveLength(1);

    const bulkConfigured = await runtimeSettled({
      kind: 'mcp-configure',
      sessionKey: session.authority.sessionHeader.sessionKey,
      operationId: 'bulk-config',
      serverId: bulkPin.serverId,
      serverRevision: bulkPin.serverRevision,
      configRevision: 1,
      definitionDigest: bulkPin.definitionDigest,
      grant: grant('bulk-config'),
    });
    const bulkCatalog = bulkConfigured.catalog!;
    for (let i = 0; i < 1024; i += 1) {
      const view = await runtime.invokeTool(
        owner,
        invoke(bulkCatalog, `bulk-call-${i}`, 'bulk-config'),
      );
      expect(view.state).toBe('settled');
    }

    const releaseStatus = await runtime.control(owner, {
      kind: 'mcp-status',
      sessionKey: session.authority.sessionHeader.sessionKey,
      operationId: 'release-status',
      targetOperationId: `${row.configurationId}:release`,
    });
    expect(releaseStatus).toMatchObject({
      state: 'settled',
      response: { released: true },
    });

    const reopened = new HostedMcpSession(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      [pin],
    );
    await reopened.close({ terminal: true });
    expect(reopened.broker.runtimeSessionId).toBe(owner);
    expect(
      parseMcpConfiguration(
        session.authority.extensionRecordsInDomain('mcp_configuration')[0]!
          .record,
      ).releaseState,
    ).toBe('released');
    expect(
      requests.filter((entry) => entry.kind === 'mcp-release'),
    ).toHaveLength(1);
    expect(HostedWorkspaceBroker.prototype.release).toHaveBeenCalledTimes(1);
  }, 30_000);
});
