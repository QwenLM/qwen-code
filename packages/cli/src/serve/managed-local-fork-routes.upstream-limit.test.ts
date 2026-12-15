/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import { expect, it } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/storage';
import { mountManagedLocalForkRoutes } from './managed-local-fork.js';
import type { WorkspaceRegistry } from './workspace-registry.js';

const SIGNING_KEY = '0123456789abcdef0123456789abcdef';

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve()),
  );
  return (server.address() as AddressInfo).port;
}

async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

it('rejects oversized Managed responses with 502 when they exceed the 2 MiB cap', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'qwen-fork-cap-'));
  const runtimeBaseDir = path.join(root, 'runtime-home');
  const workspaceDir = path.join(root, 'project');
  const chatsDir = path.join(
    new Storage(workspaceDir, runtimeBaseDir).getProjectDir(),
    'chats',
  );
  await mkdir(chatsDir, { recursive: true });
  const sessionId = 'session-oversized-upstream';
  await writeFile(
    path.join(chatsDir, `${sessionId}.jsonl`),
    `${JSON.stringify({ type: 'user', message: { parts: [{ text: 'large upstream' }] } })}\n`,
    'utf8',
  );

  const javaServer = createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.on('error', () => {});
    res.end(
      JSON.stringify({
        data: [
          {
            workspaceId: 'ws-huge',
            displayName: 'huge',
            state: 'active',
            canCreateSession: true,
            defaultCwdRelative: '.',
            canSelectDirectory: true,
            localPath: 'x'.repeat(2 * 1024 * 1024 + 1024),
          },
        ],
        hasMore: false,
      }),
    );
  });

  const runtime = {
    workspaceId: 'ws-local',
    workspaceCwd: workspaceDir,
    sessionRuntimeBaseDir: runtimeBaseDir,
    primary: true,
    trusted: true,
  };
  const entry = {
    workspaceId: 'ws-local',
    workspaceCwd: workspaceDir,
    primary: true,
    removable: true,
    internal: false,
    registrationIds: [],
    lastGenerationId: 1,
    state: 'active',
    current: {
      generationId: 1,
      policyRevision: '1',
      runtime,
      guard: { closed: false },
    },
    configuredRevision: '1',
    appliedRevision: '1',
  };
  const workspaceRegistry = {
    getEntryByWorkspaceId: (id: string) =>
      id === entry.workspaceId ? entry : undefined,
    getEntryByWorkspaceCwd: (cwd: string) =>
      cwd === entry.workspaceCwd ? entry : undefined,
    listEntries: () => [entry],
  } as unknown as WorkspaceRegistry;

  const app = express();
  app.use(express.json());
  let httpServer: Server | undefined;
  try {
    const javaPort = await listen(javaServer);
    mountManagedLocalForkRoutes(app, {
      managedLocalWeb: {
        javaUrl: `http://127.0.0.1:${javaPort}`,
        signingKey: SIGNING_KEY,
        tenantId: 'local-tenant',
        actorId: 'local-actor',
        productScope: 'local:test',
        agentId: 'qwen-code',
      },
      workspaceRegistry,
    });
    httpServer = createServer(app);
    const httpPort = await listen(httpServer);
    const res = await fetch(
      `http://127.0.0.1:${httpPort}/managed/local/fork-preview`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sourceSessionId: sessionId,
          sourceWorkspace: workspaceDir,
        }),
      },
    );
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({
      error: 'managed_service_invalid_response',
    });
  } finally {
    if (httpServer) await closeServer(httpServer);
    await closeServer(javaServer);
    await rm(root, { recursive: true, force: true });
  }
});
