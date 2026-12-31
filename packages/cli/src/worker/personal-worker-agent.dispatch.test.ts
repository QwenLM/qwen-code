/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { PersonalWorkerAgent } from './personal-worker-agent.js';

let root: string;
let agent: PersonalWorkerAgent;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'agent-dispatch-')));
  agent = new PersonalWorkerAgent({
    config: {
      version: 1,
      serverUrl: 'http://127.0.0.1:1',
      nodeId: 'node',
      deviceToken: 'test',
      displayName: 'worker',
      allowedRoots: [root],
      allowShell: false,
    },
    clientVersion: '0.35.0',
  });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it('routes numeric protocolVersion requests to the v1 handler', async () => {
  const reply = await agent.handleRequest({
    requestId: 'v1',
    kind: 'WORKSPACE_GIT',
    method: 'POST',
    path: '/workspace-git',
    headers: {},
    body: JSON.stringify({ protocolVersion: 1 }),
  });
  expect(reply.status).toBe(400);
  expect(JSON.parse(reply.body!)).toMatchObject({
    error: 'Workspace Git request is invalid.',
  });
});

it.each([{}, { protocolVersion: '1' }])(
  'routes requests without a numeric version to the legacy handler (%j)',
  async (version) => {
    const reply = await agent.handleRequest({
      requestId: 'legacy',
      kind: 'WORKSPACE_GIT',
      method: 'POST',
      path: '/workspace-git',
      headers: {},
      body: JSON.stringify({
        ...version,
        path: root,
        markerId: 'marker',
        operation: 'rename',
      }),
    });
    expect(reply.status).toBe(400);
    expect(JSON.parse(reply.body!)).toEqual({
      error: 'Workspace Git unavailable.',
    });
  },
);
