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
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';
import { HostedMcpSession } from './hosted-mcp-session.js';

const pin = {
  serverId: 'demo',
  serverRevision: 1,
  definitionDigest: 'a'.repeat(64),
};
const options = { baseUrl: 'http://127.0.0.1:1', token: 'test' };

let root: string;
let session: ManagedSession;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'qwen-hosted-mcp-batch-'));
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
  vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockImplementation(
    async function (this: HostedWorkspaceBroker) {
      this.runtime = {
        bindingId: 'binding',
        generation: '1',
        workspaceGeneration: '1',
      };
    },
  );
  vi.spyOn(HostedWorkspaceBroker.prototype, 'control').mockImplementation(
    async (operation) => {
      if (operation.kind !== 'mcp-configure')
        throw new Error(`Unexpected ${operation.kind}`);
      const { serverId, serverRevision, definitionDigest, configRevision } =
        operation;
      return {
        operationId: operation.operationId,
        state: 'settled',
        catalog: {
          serverId,
          serverRevision,
          definitionDigest,
          configRevision,
          connectionGeneration: configRevision,
          catalogRevision: configRevision,
          tools: [],
          resources: [],
          prompts: [],
          discovery: {
            tools: 'complete',
            resources: 'complete',
            prompts: 'complete',
          },
        },
      };
    },
  );
});

afterEach(async () => {
  vi.restoreAllMocks();
  await session.close();
  await rm(root, { recursive: true, force: true });
});

/** Runs `configure` and returns what its new configuration row committed. */
async function commitsOf(configure: () => Promise<void>) {
  const commits = vi.spyOn(session.authority, 'commitExtensionRecord');
  await configure();
  const written = commits.mock.calls.map(([, request, , held]) => ({
    configuration: parseMcpConfiguration(request.record),
    held: held?.batchWithNext ?? false,
  }));
  commits.mockRestore();
  const { configurationId } = written.at(-1)!.configuration;
  return written
    .filter((entry) => entry.configuration.configurationId === configurationId)
    .map((entry) => [entry.configuration.run.execution, entry.held]);
}

it('holds the configuration intent and flushes before Broker requests', async () => {
  const mcp = new HostedMcpSession(options, session, [pin]);

  expect(await commitsOf(() => mcp.ensureReady())).toEqual([
    ['intent', true],
    ['dispatch_started', false],
    ['settled', false],
  ]);

  const flush = vi.spyOn(session.authority, 'sendHeldCommits');
  await mcp.broker.beforeRequest?.();
  expect(flush).toHaveBeenCalledTimes(1);
});

it('holds no configuration commit under a lifecycle authority', async () => {
  // A lifecycle owner only reacquires a Runtime an earlier commit names.
  await new HostedMcpSession(options, session, [pin]).ensureReady();
  const mcp = new HostedMcpSession(
    {
      ...options,
      lifecycleAuthority: () => ({ operationId: 'op-1', claimGeneration: 1 }),
    },
    session,
    [pin],
  );

  expect(await commitsOf(() => mcp.configure(randomUUID(), pin, 1))).toEqual([
    ['intent', false],
    ['dispatch_started', false],
    ['settled', false],
  ]);
});
