/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  openManagedSession,
  type ManagedSession,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { HostedHookSession } from './hosted-hook-session.js';
import { WORKSPACE_CAPABILITY_DIGEST } from './managed-workspace-activation.js';

const pin = {
  catalogId: 'deployment',
  catalogRevision: 1,
  definitionDigest: 'a'.repeat(64),
};
const warmPath = '/internal/runtime-broker/v1/runtimes:warm';
const acquirePath = '/internal/runtime-broker/v1/tool-sessions:acquire';

let root: string;
let session: ManagedSession;
let server: Server | undefined;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'qwen-hosted-hooks-warm-'));
  const key = {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    sessionId: randomUUID(),
  };
  const resources = LocalManagedSessionResourceStore.create({
    runtimeBaseDir: root,
    sessionKey: key,
  });
  session = await openManagedSession({
    runtimeBaseDir: root,
    cwd: root,
    transcriptPath: path.join(root, 'session.jsonl'),
    sessionId: key.sessionId,
    sessionKey: key,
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
});

afterEach(async () => {
  if (server) {
    const closing = server;
    server = undefined;
    await new Promise<void>((resolve) => {
      closing.close(() => resolve());
      closing.closeAllConnections();
    });
  }
  await session.close();
  await rm(root, { recursive: true, force: true });
});

async function hooksBehind(acquireStatus: number) {
  const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    requests.push({ path: req.url!, body });
    const envelope = {
      protocolVersion: 1,
      requestId: body.requestId,
      harnessSessionId: body.harnessSessionId,
      runtimeSessionId: body.runtimeSessionId,
      scope: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        workspaceGeneration: '1',
        capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
      },
      runtime: { bindingId: 'binding', generation: '3' },
    };
    res.setHeader('Content-Type', 'application/json');
    if (req.url === acquirePath && acquireStatus !== 200) {
      res.statusCode = acquireStatus;
      res.end(JSON.stringify({ code: 'runtime_binding_changed' }));
    } else {
      res.end(
        JSON.stringify(
          req.url === acquirePath ? { ...envelope, acquired: true } : envelope,
        ),
      );
    }
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const hooks = new HostedHookSession(
    { baseUrl: `http://127.0.0.1:${port}`, token: 'test' },
    session,
    pin,
  );
  return { hooks, requests };
}

it('pins its first acquisition to the binding its warm just selected', async () => {
  const { hooks, requests } = await hooksBehind(200);

  await hooks.acquire();

  expect(requests.map((request) => request.path)).toEqual([
    warmPath,
    acquirePath,
  ]);
  expect(requests[1].body).toMatchObject({
    expectedBindingId: 'binding',
    expectedGeneration: '3',
  });
  expect(requests[1].body).not.toHaveProperty('recoveryBindingId');
  expect(hooks.mountHeld).toBe(true);
});

it('surfaces a binding that changed after the warm instead of acquiring a replacement', async () => {
  const { hooks, requests } = await hooksBehind(409);

  await expect(hooks.acquire()).rejects.toMatchObject({
    status: 409,
    code: 'runtime_binding_changed',
  });

  expect(requests.map((request) => request.path)).toEqual([
    warmPath,
    acquirePath,
  ]);
  expect(hooks.mountHeld).toBe(false);
});

it('acquires again only after its worker restarted', async () => {
  const { hooks, requests } = await hooksBehind(200);
  await hooks.acquire();
  await hooks.acquire();
  expect(requests).toHaveLength(2);

  hooks.workerRestarted();
  await hooks.acquire();

  expect(requests.slice(2).map((request) => request.path)).toEqual([
    warmPath,
    acquirePath,
  ]);
});
