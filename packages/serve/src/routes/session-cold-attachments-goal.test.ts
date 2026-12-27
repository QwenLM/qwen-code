/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { Request } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { makeChannel } from '@qwen-code/acp-bridge/internal/testUtils';
import { SessionAttachmentStore } from '@qwen-code/acp-bridge/sessionAttachments';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-bridge/status';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import type { GoalSnapshotV2 } from '@qwen-code/qwen-code-core';
import { DaemonClient } from '@qwen-code/sdk';
import {
  createAcpSessionBridge,
  SessionNotFoundError,
} from '../acp-session-bridge.js';
import { getServeAppLifecycle } from '../serve-app-lifecycle.js';
import { createServeApp } from '../server.js';
import { sessionAttachmentsRoots } from '../session-attachments-root.js';
import { resolveDaemonTelemetryRoute } from '../server/telemetry.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';

const id = '550e8400-e29b-41d4-a716-446655440000';
const timestamp = '2026-12-20T00:00:00.000Z';
const token = 'workspace-read-goal-attach-token';
const attachmentName = 'diagram.png';
const attachmentBytes = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);
const liveAttachmentName = 'live.txt';
const liveAttachmentBytes = Buffer.from('live attachment bytes', 'utf8');

const persistedGoalSnapshot: GoalSnapshotV2 = {
  v: 2,
  goal: {
    goalId: 'goal-1',
    revision: 2,
    objective: 'Ship cold goal reads',
    status: 'paused',
    evidenceCursor: { recordId: 'user' },
    turnCount: 3,
    activeTimeMs: 12_000,
    tokensUsed: 1_500,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_060_000,
    lastReason: 'Paused with /goal pause.',
  },
  activity: 'idle',
};

const liveGoalSnapshot: GoalSnapshotV2 = {
  v: 2,
  goal: {
    goalId: 'goal-live',
    revision: 5,
    objective: 'Authoritative live goal',
    status: 'active',
    evidenceCursor: { recordId: 'live-turn' },
    turnCount: 7,
    activeTimeMs: 42_000,
    tokensUsed: 9_000,
    createdAt: 1_700_000_100_000,
    updatedAt: 1_700_000_200_000,
  },
  activity: 'running',
};

const clearedGoalSnapshot: GoalSnapshotV2 = {
  v: 2,
  goal: null,
  activity: 'idle',
  clearedGoal: {
    goalId: 'goal-1',
    revision: 3,
    updatedAt: 1_700_000_090_000,
  },
};

type Scenario =
  | 'stopped'
  | 'running'
  | 'failed'
  | 'live'
  | 'legacy'
  | 'uppercase'
  | 'cleared'
  | 'live-conflict';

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
      sys('goal-0', 'user', 'goal_state', {
        v: 2,
        cause: 'create',
        snapshot: {
          ...persistedGoalSnapshot,
          goal: {
            ...persistedGoalSnapshot.goal!,
            revision: 1,
            objective: 'Earlier superseded objective',
            status: 'active',
          },
        },
      }),
      sys('goal-1', 'goal-0', 'goal_state', {
        v: 2,
        cause: 'pause',
        snapshot: persistedGoalSnapshot,
      }),
      sys('goal-malformed', 'goal-1', 'goal_state', {
        v: 2,
        cause: 'pause',
        snapshot: { ...persistedGoalSnapshot, activity: 'running' },
      }),
    );
    if (scenario === 'cleared') {
      records.push(
        sys('goal-cleared', 'goal-malformed', 'goal_state', {
          v: 2,
          cause: 'clear',
          snapshot: clearedGoalSnapshot,
        }),
      );
    }
    const { root } = sessionAttachmentsRoots(cwd, runtimeDir);
    const store = new SessionAttachmentStore(root, storedId);
    await store.putAttachment(attachmentBytes, 'image/png', attachmentName);
  }
  const transcript = path.join(chats, `${storedId}.jsonl`);
  const bytes =
    records.map((record) => JSON.stringify(record)).join('\n') + '\n';
  await fs.writeFile(transcript, bytes);
  return { transcript, bytes };
}

async function fixture(
  scenario: Scenario,
  check: (
    client: DaemonClient,
    url: string,
    cwd: string,
    runtimeDir: string,
  ) => Promise<void>,
) {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-cold-goal-attach-')),
  );
  const cwd = path.join(root, 'primary');
  const runtimeDir = path.join(root, 'runtime');
  const peer = makeChannel({
    ...(scenario === 'failed'
      ? { initializeThrows: new Error('test initialize rejection') }
      : {}),
    newSessionImpl: async () => ({ sessionId: id }),
    extMethodImpl: async (method) =>
      method === SERVE_CONTROL_EXT_METHODS.sessionGoalGet
        ? { snapshot: liveGoalSnapshot }
        : {},
  });
  const factory = vi.fn(async () => peer.channel);
  const bridge = createAcpSessionBridge({
    boundWorkspace: cwd,
    channelFactory: factory,
  });
  let conflictBridge: ReturnType<typeof createAcpSessionBridge> | undefined;
  try {
    await fs.mkdir(cwd);
    const { transcript, bytes } = await seed(cwd, runtimeDir, scenario);
    if (scenario === 'running') await bridge.preheat();
    if (scenario === 'failed') await expect(bridge.preheat()).rejects.toThrow();
    if (scenario === 'live') {
      expect(
        (await bridge.spawnOrAttach({ workspaceCwd: cwd })).sessionId,
      ).toBe(id);
      await bridge.storeSessionAttachment(
        id,
        liveAttachmentBytes,
        'text/plain',
        undefined,
        liveAttachmentName,
      );
    } else {
      expect(() => bridge.getSessionSummary(id)).toThrow(SessionNotFoundError);
    }
    expect(bridge.isChannelLive()).toBe(
      scenario === 'running' || scenario === 'live',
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
        if (trusted) {
          // Even if an orphaned attachment dir exists under the other workspace,
          // ownership validation against the transcript must still return 404.
          const otherRoots = sessionAttachmentsRoots(workspaceCwd, runtimeDir);
          const otherStore = new SessionAttachmentStore(otherRoots.root, id);
          await otherStore.putAttachment(
            Buffer.from('foreign', 'utf8'),
            'text/plain',
            'orphan.txt',
          );
        }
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
    if (scenario === 'live-conflict') {
      const otherCwd = path.join(root, 'other-live');
      await fs.mkdir(otherCwd);
      const otherPeer = makeChannel({
        newSessionImpl: async () => ({ sessionId: id }),
      });
      conflictBridge = createAcpSessionBridge({
        boundWorkspace: otherCwd,
        channelFactory: async () => otherPeer.channel,
      });
      expect(
        (await conflictBridge.spawnOrAttach({ workspaceCwd: otherCwd }))
          .sessionId,
      ).toBe(id);
      registry.add({
        ...registry.primary,
        workspaceId: 'other-live',
        workspaceCwd: otherCwd,
        primary: false,
        trusted: true,
        bridge: conflictBridge,
      });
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
        await check(client, url, cwd, runtimeDir);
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
    await conflictBridge?.shutdown();
    await bridge.shutdown();
    if (factory.mock.calls.length === 0) peer.channel.kill();
    await fs.rm(root, { recursive: true, force: true });
  }
}

const qualified = (cwd: string) =>
  `/workspaces/${encodeURIComponent(cwd)}/session/${id}`;

describe('workspace-scoped historical session goal and attachment reads', () => {
  it.each(['stopped', 'running', 'failed'] as const)(
    'reads persisted goal and attachments over HTTP and SDK without touching ACP when it is %s',
    async (scenario) => {
      await fixture(scenario, async (client, url, cwd) => {
        const headers = { Authorization: `Bearer ${token}` };
        const workspace = client.workspaceByCwd(cwd);

        const goalRes = await fetch(`${url}${qualified(cwd)}/goal`, {
          headers,
        });
        expect(goalRes.status).toBe(200);
        expect(goalRes.headers.get('cache-control')).toBe('no-store');
        expect(await goalRes.json()).toEqual({
          source: 'persisted',
          snapshot: persistedGoalSnapshot,
        });
        expect(await workspace.sessionGoal(id)).toEqual({
          source: 'persisted',
          snapshot: persistedGoalSnapshot,
        });

        const listRes = await fetch(`${url}${qualified(cwd)}/attachments`, {
          headers,
        });
        expect(listRes.status).toBe(200);
        expect(listRes.headers.get('cache-control')).toBe('no-store');
        expect(await listRes.json()).toEqual({
          source: 'persisted',
          attachments: [
            {
              type: 'image',
              attachmentId: attachmentName,
              mimeType: 'image/png',
              size: attachmentBytes.byteLength,
            },
          ],
        });
        expect(await workspace.listSessionAttachments(id)).toEqual([
          {
            type: 'image',
            attachmentId: attachmentName,
            mimeType: 'image/png',
            size: attachmentBytes.byteLength,
          },
        ]);

        const readRes = await fetch(
          `${url}${qualified(cwd)}/attachments/${encodeURIComponent(attachmentName)}`,
          { headers },
        );
        expect(readRes.status).toBe(200);
        expect(readRes.headers.get('content-type')).toBe('image/png');
        expect(readRes.headers.get('content-length')).toBe(
          String(attachmentBytes.byteLength),
        );
        expect(readRes.headers.get('cache-control')).toBe('no-store');
        expect(readRes.headers.get('content-disposition')).toBe('attachment');
        expect(readRes.headers.get('x-content-type-options')).toBe('nosniff');
        expect(Buffer.from(await readRes.arrayBuffer())).toEqual(
          attachmentBytes,
        );

        expect(
          await workspace.readSessionAttachment(id, attachmentName),
        ).toEqual({
          data: attachmentBytes.toString('base64'),
          mimeType: 'image/png',
        });
      });
    },
  );

  it('enforces auth, workspace trust, ownership, missing attachment 404, and leaves legacy routes unchanged', async () => {
    await fixture('stopped', async (client, url, cwd) => {
      const headers = { Authorization: `Bearer ${token}` };
      for (const suffix of [
        '/goal',
        '/attachments',
        `/attachments/${encodeURIComponent(attachmentName)}`,
      ]) {
        expect((await fetch(`${url}${qualified(cwd)}${suffix}`)).status).toBe(
          401,
        );
      }
      for (const [workspaceId, status] of [
        ['other-trusted', 404],
        ['other-untrusted', 403],
        ['not-registered', 400],
      ] as const) {
        const workspace = client.workspaceById(workspaceId);
        await expect(workspace.sessionGoal(id)).rejects.toMatchObject({
          status,
        });
        await expect(
          workspace.listSessionAttachments(id),
        ).rejects.toMatchObject({ status });
        await expect(
          workspace.readSessionAttachment(id, attachmentName),
        ).rejects.toMatchObject({ status });
      }
      const workspace = client.workspaceByCwd(cwd);
      await expect(
        workspace.readSessionAttachment(id, 'missing.png'),
      ).rejects.toMatchObject({ status: 404 });
      await expect(
        workspace.readSessionAttachment(id, '../secret.txt'),
      ).rejects.toMatchObject({ status: 404 });

      for (const legacyPath of [
        `/session/${id}/goal`,
        `/session/${id}/attachments`,
        `/session/${id}/attachments/${encodeURIComponent(attachmentName)}`,
      ]) {
        expect((await fetch(`${url}${legacyPath}`, { headers })).status).toBe(
          404,
        );
      }
    });
  });

  it('rejects requests when another workspace owns the live session', async () => {
    await fixture('live-conflict', async (client, _url, cwd) => {
      const workspace = client.workspaceByCwd(cwd);
      await expect(workspace.sessionGoal(id)).rejects.toMatchObject({
        status: 409,
      });
      await expect(workspace.listSessionAttachments(id)).rejects.toMatchObject({
        status: 409,
      });
      await expect(
        workspace.readSessionAttachment(id, attachmentName),
      ).rejects.toMatchObject({ status: 409 });
    });
  });

  it('keeps live goal and attachments authoritative over persisted files', async () => {
    await fixture('live', async (client, _url, cwd) => {
      const workspace = client.workspaceByCwd(cwd);
      expect(await workspace.sessionGoal(id)).toEqual({
        source: 'live',
        snapshot: liveGoalSnapshot,
      });
      expect(await workspace.listSessionAttachments(id)).toEqual([
        {
          type: 'resource',
          attachmentId: liveAttachmentName,
          mimeType: 'text/plain',
          size: liveAttachmentBytes.byteLength,
        },
      ]);
      expect(
        await workspace.readSessionAttachment(id, liveAttachmentName),
      ).toEqual({
        data: liveAttachmentBytes.toString('base64'),
        mimeType: 'text/plain',
      });
      await expect(
        workspace.readSessionAttachment(id, attachmentName),
      ).rejects.toMatchObject({ status: 404 });
    });
  });

  it('reads persisted goal and attachments for a legacy uppercase session id', async () => {
    await fixture('uppercase', async (client, _url, cwd) => {
      const workspace = client.workspaceByCwd(cwd);
      expect(await workspace.sessionGoal(id)).toEqual({
        source: 'persisted',
        snapshot: persistedGoalSnapshot,
      });
      expect(await workspace.listSessionAttachments(id)).toEqual([
        {
          type: 'image',
          attachmentId: attachmentName,
          mimeType: 'image/png',
          size: attachmentBytes.byteLength,
        },
      ]);
      expect(await workspace.readSessionAttachment(id, attachmentName)).toEqual(
        {
          data: attachmentBytes.toString('base64'),
          mimeType: 'image/png',
        },
      );
    });
  });

  it('returns clean empty state for an archived legacy session without creating attachment dirs', async () => {
    await fixture('legacy', async (client, _url, cwd, runtimeDir) => {
      const workspace = client.workspaceByCwd(cwd);
      expect(await workspace.sessionGoal(id)).toEqual({
        source: 'persisted',
        snapshot: { v: 2, goal: null, activity: 'idle' },
      });
      expect(await workspace.listSessionAttachments(id)).toEqual([]);
      await expect(
        workspace.readSessionAttachment(id, attachmentName),
      ).rejects.toMatchObject({ status: 404 });

      const { root } = sessionAttachmentsRoots(cwd, runtimeDir);
      expect(existsSync(path.join(root, `session-${id}`))).toBe(false);
    });
  });

  it('preserves cleared goal snapshots from the transcript', async () => {
    await fixture('cleared', async (client, _url, cwd) => {
      expect(await client.workspaceByCwd(cwd).sessionGoal(id)).toEqual({
        source: 'persisted',
        snapshot: clearedGoalSnapshot,
      });
    });
  });

  it('classifies the new workspace read routes in serve telemetry', () => {
    expect(
      resolveDaemonTelemetryRoute({
        method: 'GET',
        path: `/workspaces/ws-1/session/${id}/goal`,
      } as Request),
    ).toEqual({
      route: 'GET /workspaces/:workspace/session/:id/goal',
      sessionId: id,
    });
    expect(
      resolveDaemonTelemetryRoute({
        method: 'GET',
        path: `/workspaces/ws-1/session/${id}/attachments`,
      } as Request),
    ).toEqual({
      route: 'GET /workspaces/:workspace/session/:id/attachments',
      sessionId: id,
    });
    expect(
      resolveDaemonTelemetryRoute({
        method: 'GET',
        path: `/workspaces/ws-1/session/${id}/attachments/diagram.png`,
      } as Request),
    ).toEqual({
      route: 'GET /workspaces/:workspace/session/:id/attachments/:attachmentId',
      sessionId: id,
    });
  });
});
