/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { makeChannel } from '@qwen-code/acp-bridge/internal/testUtils';
import { SERVE_STATUS_EXT_METHODS } from '@qwen-code/acp-bridge/status';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { stableSessionArtifactId } from '@qwen-code/qwen-code-core/services/session-artifact-persistence.js';
import { DaemonClient } from '@qwen-code/sdk';
import {
  createAcpSessionBridge,
  SessionNotFoundError,
} from '../acp-session-bridge.js';
import { getServeAppLifecycle } from '../serve-app-lifecycle.js';
import { createServeApp } from '../server.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';

const id = '550e8400-e29b-41d4-a716-446655440000';
const timestamp = '2026-12-20T00:00:00.000Z';
const artifactUrl = 'https://example.com/note';
const artifactId = stableSessionArtifactId(id, `url:${artifactUrl}`);
const token = 'workspace-read-test-token';

type Scenario =
  | 'stopped'
  | 'running'
  | 'failed'
  | 'live'
  | 'legacy'
  | 'uppercase';

async function seed(cwd: string, runtimeDir: string, scenario: Scenario) {
  const legacy = scenario === 'legacy';
  const storedId = scenario === 'uppercase' ? id.toUpperCase() : id;
  const storage = new Storage(cwd, runtimeDir);
  const chats = path.join(
    storage.getProjectDir(),
    'chats',
    legacy ? 'archive' : '',
  );
  await fs.mkdir(chats, { recursive: true });
  const base = { sessionId: storedId, cwd, timestamp, version: '0.30.9' };
  const sys = (
    uuid: string,
    parentUuid: string,
    subtype: string,
    systemPayload: object,
  ) => ({ ...base, uuid, parentUuid, type: 'system', subtype, systemPayload });
  const records: object[] = [
    {
      ...base,
      uuid: 'user',
      parentUuid: null,
      type: 'user',
      message: { role: 'user', parts: [{ text: 'Previous turn' }] },
    },
  ];
  if (!legacy) {
    records.push(
      sys('old-model', 'user', 'session_model', {
        modelId: 'prior-model',
        authType: 'openai',
      }),
      sys('model', 'old-model', 'session_model', {
        modelId: 'historical-model',
        authType: 'openai',
      }),
      sys('mode', 'model', 'session_approval_mode', { mode: 'yolo' }),
      sys('bad-mode', 'mode', 'session_approval_mode', {
        mode: 'unrecognized',
      }),
      sys('artifact', 'bad-mode', 'session_artifact_snapshot', {
        v: 2,
        sessionId: id,
        sequence: 1,
        recordedAt: timestamp,
        artifacts: [
          {
            id: artifactId,
            title: 'Saved note',
            kind: 'link',
            storage: 'external_url',
            url: artifactUrl,
            source: 'client',
            status: 'available',
            retention: 'restorable',
            clientRetained: false,
            createdAt: timestamp,
            updatedAt: timestamp,
          },
        ],
        tombstonedIds: [],
        stickyEphemeralIds: [],
      }),
    );
  }
  const transcript = path.join(chats, `${storedId}.jsonl`);
  const bytes =
    records.map((record) => JSON.stringify(record)).join('\n') + '\n';
  await fs.writeFile(transcript, bytes);
  return { transcript, bytes };
}

async function fixture(
  scenario: Scenario,
  check: (client: DaemonClient, url: string, cwd: string) => Promise<void>,
) {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-cold-context-')),
  );
  const cwd = path.join(root, 'primary');
  const runtimeDir = path.join(root, 'runtime');
  const peer = makeChannel({
    ...(scenario === 'failed'
      ? { initializeThrows: new Error('test initialize rejection') }
      : {}),
    newSessionImpl: async () => ({ sessionId: id }),
    extMethodImpl: async (method) =>
      method === SERVE_STATUS_EXT_METHODS.sessionContext
        ? {
            v: 1,
            sessionId: id,
            workspaceCwd: cwd,
            state: { models: { currentModelId: 'live-model' } },
          }
        : {},
  });
  const factory = vi.fn(async () => peer.channel);
  const bridge = createAcpSessionBridge({
    boundWorkspace: cwd,
    channelFactory: factory,
  });
  try {
    await fs.mkdir(cwd);
    const { transcript, bytes } = await seed(cwd, runtimeDir, scenario);
    if (scenario === 'running') await bridge.preheat();
    if (scenario === 'failed') await expect(bridge.preheat()).rejects.toThrow();
    if (scenario === 'live') {
      expect(
        (await bridge.spawnOrAttach({ workspaceCwd: cwd })).sessionId,
      ).toBe(id);
    } else {
      expect(() => bridge.getSessionSummary(id)).toThrow(SessionNotFoundError);
    }
    expect(bridge.isChannelLive()).toBe(
      scenario === 'running' || scenario === 'live',
    );
    expect(peer.agent.initializeCalls).toHaveLength(
      scenario === 'running' || scenario === 'failed' || scenario === 'live'
        ? 1
        : 0,
    );
    const observed = () => ({
      spawns: factory.mock.calls.length,
      initialize: peer.agent.initializeCalls.length,
      new: peer.agent.newSessionCalls.length,
      load: peer.agent.loadSessionCalls.length,
      resume: peer.agent.resumeSessionCalls.length,
      extensions: peer.agent.extMethodCalls.length,
    });
    const before = observed();
    let port = 0;
    const app = Storage.runWithResolvedRuntimeBaseDir(runtimeDir, () =>
      createServeApp(
        {
          hostname: '127.0.0.1',
          port: 0,
          mode: 'http-bridge',
          token,
          requireAuth: true,
        },
        () => port,
        { boundWorkspace: cwd, primaryWorkspaceTrusted: true, bridge },
      ),
    );
    const registry = app.locals['workspaceRegistry'] as WorkspaceRegistry;
    if (scenario === 'stopped') {
      for (const trusted of [true, false]) {
        const workspaceId = trusted ? 'other-trusted' : 'other-untrusted';
        const workspaceCwd = path.join(root, workspaceId);
        await fs.mkdir(workspaceCwd);
        registry.add({
          ...registry.primary,
          workspaceId,
          workspaceCwd,
          primary: false,
          trusted,
          bridge: createAcpSessionBridge({
            boundWorkspace: workspaceCwd,
            channelFactory: factory,
          }),
        });
      }
    }
    const server = createServer(app);
    const lifecycle = getServeAppLifecycle(app);
    lifecycle.bindServer(server);
    server.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      port = (server.address() as AddressInfo).port;
      const url = `http://127.0.0.1:${port}`;
      const client = new DaemonClient({ baseUrl: url, token });
      try {
        await check(client, url, cwd);
      } finally {
        client.dispose();
      }
    } finally {
      await lifecycle.close();
    }
    expect(observed()).toEqual({
      ...before,
      extensions: before.extensions + (scenario === 'live' ? 1 : 0),
    });
    expect(await fs.readFile(transcript, 'utf8')).toBe(bytes);
  } finally {
    await bridge.shutdown();
    if (factory.mock.calls.length === 0) peer.channel.kill();
    await fs.rm(root, { recursive: true, force: true });
  }
}

const qualified = (cwd: string) =>
  `/workspaces/${encodeURIComponent(cwd)}/session/${id}`;

describe('workspace-scoped historical session reads', () => {
  it.each(['stopped', 'running', 'failed'] as const)(
    'uses HTTP and the SDK without touching ACP when it is %s',
    async (scenario) => {
      await fixture(scenario, async (client, url, cwd) => {
        const workspace = client.workspaceByCwd(cwd);
        const expected = {
          v: 1,
          source: 'persisted',
          sessionId: id,
          workspaceCwd: cwd,
          persisted: { modelId: 'historical-model', approvalMode: 'yolo' },
        };
        const context = await fetch(`${url}${qualified(cwd)}/context`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        expect(context.status).toBe(200);
        expect(context.headers.get('cache-control')).toBe('no-store');
        expect(await context.json()).toEqual(expected);
        expect(await workspace.sessionContext(id)).toEqual(expected);
        expect(
          (await workspace.sessionArtifactLibrary(id)).artifacts.map(
            ({ id }) => id,
          ),
        ).toEqual([artifactId]);
      });
    },
  );

  it('requires access to the selected workspace and does not change the direct route', async () => {
    await fixture('stopped', async (client, url, cwd) => {
      const headers = { Authorization: `Bearer ${token}` };
      expect((await fetch(`${url}${qualified(cwd)}/context`)).status).toBe(401);
      expect(
        (await fetch(`${url}${qualified(cwd)}/artifact-library`)).status,
      ).toBe(401);
      for (const [workspaceId, status] of [
        ['other-trusted', 404],
        ['other-untrusted', 403],
        ['not-registered', 400],
      ] as const) {
        const workspace = client.workspaceById(workspaceId);
        await expect(workspace.sessionContext(id)).rejects.toMatchObject({
          status,
        });
        await expect(
          workspace.sessionArtifactLibrary(id),
        ).rejects.toMatchObject({
          status,
        });
      }
      expect(
        (await fetch(`${url}/session/${id}/context`, { headers })).status,
      ).toBe(404);
    });
  });

  it('keeps live context and artifacts authoritative over contradictory history', async () => {
    await fixture('live', async (client, _url, cwd) => {
      const workspace = client.workspaceByCwd(cwd);
      const context = await workspace.sessionContext(id);
      expect(context).toMatchObject({
        source: 'live',
        state: { models: { currentModelId: 'live-model' } },
      });
      expect(context).not.toHaveProperty('persisted');
      expect((await workspace.sessionArtifactLibrary(id)).artifacts).toEqual(
        [],
      );
    });
  });

  it('reads context from a legacy uppercase transcript by canonical id', async () => {
    await fixture('uppercase', async (client, _url, cwd) => {
      expect(await client.workspaceByCwd(cwd).sessionContext(id)).toEqual({
        v: 1,
        source: 'persisted',
        sessionId: id,
        workspaceCwd: cwd,
        persisted: { modelId: 'historical-model', approvalMode: 'yolo' },
      });
    });
  });

  it('does not invent model or mode for an archived legacy session', async () => {
    await fixture('legacy', async (client, _url, cwd) => {
      expect(await client.workspaceByCwd(cwd).sessionContext(id)).toEqual({
        v: 1,
        source: 'persisted',
        sessionId: id,
        workspaceCwd: cwd,
        persisted: {},
      });
    });
  });
});
