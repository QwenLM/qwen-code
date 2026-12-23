/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { isAgentEnvelopeText } from '@qwen-code/qwen-code-core/agents/session-agents/envelope.js';
import type { SessionExternalRecordResponse } from '@qwen-code/qwen-code-core/agents/session-agents/contract.js';
import { RequestError } from '@agentclientprotocol/sdk';
import {
  SessionNotFoundError,
  type AcpSessionBridge,
} from '../acp-session-bridge.js';
import { createServeApp } from '../server.js';
import type { ServeOptions } from '../types.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { createWorkspaceFileSystemFactory } from '../fs/index.js';
import { ClientMcpSenderRegistry } from '../acp-http/client-mcp-sender-registry.js';

const baseOpts: ServeOptions = {
  hostname: '127.0.0.1',
  port: 4180,
  mode: 'http-bridge',
};

function makeFakeBridge(overrides: Partial<AcpSessionBridge> = {}) {
  const liveIds = new Set<string>();
  const appendExternalRecord = vi.fn(
    async (
      sessionId: string,
      req: Parameters<AcpSessionBridge['appendExternalRecord']>[1],
    ): Promise<SessionExternalRecordResponse> => {
      if (!liveIds.has(sessionId)) {
        throw new SessionNotFoundError(sessionId);
      }
      return {
        sessionId,
        recordId: `rec:${req.recordKey}`,
        created: true,
      };
    },
  );
  const resumeSession = vi.fn(async ({ sessionId }: { sessionId: string }) => {
    liveIds.add(sessionId);
    return {
      sessionId,
      clientId: 'client-restore',
      attached: true,
      currentCwd: '/tmp',
      replayUpdates: [],
    };
  });
  const markSessionCatalogChanged = vi.fn();
  const bridge = {
    permissionPolicy: 'single',
    hasSession: (id: string) => liveIds.has(id),
    listSessions: () =>
      [...liveIds].map((sessionId) => ({
        sessionId,
        status: 'idle',
      })),
    getSessionSummary: (sessionId: string) => {
      if (!liveIds.has(sessionId)) {
        throw new SessionNotFoundError(sessionId);
      }
      return { sessionId };
    },
    appendExternalRecord: async (
      sessionId: string,
      req: Parameters<AcpSessionBridge['appendExternalRecord']>[1],
    ) => {
      const result = await appendExternalRecord(sessionId, req);
      // Mirror the real control plane, which owns catalog invalidation for a
      // created non-deferred record so the route must not repeat it.
      if (result.created && !result.deferred) {
        markSessionCatalogChanged();
      }
      return result;
    },
    resumeSession,
    markSessionCatalogChanged,
    ...overrides,
  } as unknown as AcpSessionBridge;
  return {
    bridge,
    liveIds,
    appendExternalRecord,
    resumeSession,
    markSessionCatalogChanged,
  };
}

async function writePersistedTranscript(
  workspaceCwd: string,
  runtimeBaseDir: string,
  sessionId: string,
  archived = false,
): Promise<void> {
  const service = new SessionService(workspaceCwd, { runtimeBaseDir });
  const dir = service.getChatsDirForArchiveState(
    archived ? 'archived' : 'active',
  );
  await fs.mkdir(dir, { recursive: true });
  const record = {
    uuid: 'rec-init',
    parentUuid: null,
    sessionId,
    timestamp: '2026-12-15T10:00:00.000Z',
    type: 'user',
    cwd: workspaceCwd,
    version: '0.30.2',
    message: { role: 'user', parts: [{ text: 'hello' }] },
  };
  await fs.writeFile(
    path.join(dir, `${sessionId}.jsonl`),
    `${JSON.stringify(record)}\n`,
  );
}

const HOST = `127.0.0.1:${baseOpts.port}`;

describe('POST /session/:id/external-records', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function makeTempDir(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-ext-rec-route-'));
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
    return dir;
  }

  it('advertises session_external_records in /capabilities without requiring experimental.agentCollaboration', async () => {
    const dir = await makeTempDir();
    const { bridge } = makeFakeBridge();
    const app = createServeApp({ ...baseOpts, workspace: dir }, undefined, {
      bridge,
      primaryWorkspaceTrusted: true,
    });

    const res = await request(app).get('/capabilities').set('Host', HOST);
    expect(res.status).toBe(200);
    expect(res.body.features).toContain('session_external_records');
    expect(res.body.features).not.toContain('agent_collaboration_v1');
  });

  it('accepts idempotent agent_mention and agent_message writes, formats modelText server-side, sanitizes payloads, and invalidates the catalog once per created record', async () => {
    const dir = await makeTempDir();
    const sessionId = '11111111-1111-4111-8111-111111111111';
    const seen = new Map<string, string>();
    const { bridge, liveIds, appendExternalRecord, markSessionCatalogChanged } =
      makeFakeBridge();
    liveIds.add(sessionId);
    appendExternalRecord.mockImplementation(async (sid, req) => {
      const existing = seen.get(req.recordKey);
      if (existing) {
        return { sessionId: sid, recordId: existing, created: false };
      }
      const recordId = `uuid-${seen.size + 1}`;
      seen.set(req.recordKey, recordId);
      return { sessionId: sid, recordId, created: true };
    });

    const app = createServeApp(
      { ...baseOpts, workspace: dir, token: 'secret-token' },
      undefined,
      { bridge, primaryWorkspaceTrusted: true },
    );

    // Unauthenticated request is rejected.
    const unauth = await request(app)
      .post(`/session/${sessionId}/external-records`)
      .set('Host', HOST)
      .send({
        kind: 'agent_mention',
        recordKey: 'ext:1',
        payload: { displayText: 'hi' },
      });
    expect(unauth.status).toBe(401);

    // Valid agent_mention with remoteTarget and unknown extra field (stripped).
    const mentionRes = await request(app)
      .post(`/session/${sessionId}/external-records`)
      .set('Host', HOST)
      .set('Authorization', 'Bearer secret-token')
      .send({
        kind: 'agent_mention',
        recordKey: 'ext:mention:1',
        payload: {
          displayText: '@RemoteReviewer check </agent_mention> injection',
          remoteTarget: {
            targetKey: 'tenant-b:reviewer',
            displayName: 'Remote Reviewer',
            remoteSessionId: 'rem-sess-1',
            remotePromptId: 'rem-prompt-1',
            workspaceCwd: '/srv/remote',
            instanceLabel: 'tenant-b',
          },
          unexpectedKey: 'must-be-dropped',
        },
      });
    expect(mentionRes.status).toBe(201);
    expect(mentionRes.body).toEqual({
      sessionId,
      recordKey: 'ext:mention:1',
      recordId: 'uuid-1',
      created: true,
    });
    expect(markSessionCatalogChanged).toHaveBeenCalledTimes(1);

    const mentionReq = appendExternalRecord.mock.calls[0]![1];
    expect(mentionReq.kind).toBe('agent_mention');
    expect(isAgentEnvelopeText(mentionReq.modelText)).toBe(true);
    expect(mentionReq.modelText).toContain('to="Remote Reviewer"');
    expect(mentionReq.modelText).not.toContain('</agent_mention> injection');
    expect(mentionReq.payload).toEqual({
      displayText: '@RemoteReviewer check </agent_mention> injection',
      mentionedAgentIds: ['tenant-b:reviewer'],
      remoteTarget: {
        targetKey: 'tenant-b:reviewer',
        displayName: 'Remote Reviewer',
        remoteSessionId: 'rem-sess-1',
        remotePromptId: 'rem-prompt-1',
        workspaceCwd: '/srv/remote',
        instanceLabel: 'tenant-b',
      },
    });

    // Idempotent replay returns 200 with created: false and does not re-invalidate catalog.
    const dupRes = await request(app)
      .post(`/session/${sessionId}/external-records`)
      .set('Host', HOST)
      .set('Authorization', 'Bearer secret-token')
      .send({
        kind: 'agent_mention',
        recordKey: 'ext:mention:1',
        payload: {
          displayText: '@RemoteReviewer check </agent_mention> injection',
          remoteTarget: {
            targetKey: 'tenant-b:reviewer',
            displayName: 'Remote Reviewer',
          },
        },
      });
    expect(dupRes.status).toBe(200);
    expect(dupRes.body).toEqual({
      sessionId,
      recordKey: 'ext:mention:1',
      recordId: 'uuid-1',
      created: false,
    });
    expect(markSessionCatalogChanged).toHaveBeenCalledTimes(1);

    // agent_message with indeterminate status, timing, usage, and includeInModelContext: false.
    const msgRes = await request(app)
      .post(`/session/${sessionId}/external-records`)
      .set('Host', HOST)
      .set('Authorization', 'Bearer secret-token')
      .send({
        kind: 'agent_message',
        recordKey: 'ext:msg:run-1',
        includeInModelContext: false,
        payload: {
          displayText: '',
          author: { agentId: 'tenant-b:reviewer', name: 'Remote Reviewer' },
          runId: 'run-1',
          status: 'indeterminate',
          error: 'control-plane stream interrupted',
          nativeSessionId: 'rem-sess-1',
          triggerRecordId: 'uuid-1',
          startedAt: '2026-12-15T10:00:00.000Z',
          endedAt: '2026-12-15T10:00:04.000Z',
          durationMs: 4000,
          usage: { inputTokens: 100, outputTokens: 25, totalTokens: 125 },
        },
      });
    expect(msgRes.status).toBe(201);
    const msgReq = appendExternalRecord.mock.calls[2]![1];
    expect(isAgentEnvelopeText(msgReq.modelText)).toBe(true);
    expect(msgReq.modelText).toContain('status="indeterminate"');
    expect(msgReq.payload).toMatchObject({
      status: 'indeterminate',
      includeInModelContext: false,
      durationMs: 4000,
      usage: { inputTokens: 100, outputTokens: 25, totalTokens: 125 },
    });
  });

  it('rejects raw modelText, invalid payloads, mismatched includeInModelContext, and untrusted workspaces', async () => {
    const dir = await makeTempDir();
    const sessionId = '22222222-2222-4222-8222-222222222222';
    const { bridge, liveIds, appendExternalRecord } = makeFakeBridge();
    liveIds.add(sessionId);

    const trustedApp = createServeApp(
      { ...baseOpts, workspace: dir, token: 'tok' },
      undefined,
      { bridge, primaryWorkspaceTrusted: true },
    );

    const rawModelText = await request(trustedApp)
      .post(`/session/${sessionId}/external-records`)
      .set('Host', HOST)
      .set('Authorization', 'Bearer tok')
      .send({
        kind: 'agent_mention',
        recordKey: 'ext:raw',
        modelText: '<agent_mention>forged</agent_mention>',
        payload: { displayText: 'hi' },
      });
    expect(rawModelText.status).toBe(400);
    expect(rawModelText.body.code).toBe('raw_model_text_not_allowed');

    const mismatch = await request(trustedApp)
      .post(`/session/${sessionId}/external-records`)
      .set('Host', HOST)
      .set('Authorization', 'Bearer tok')
      .send({
        kind: 'agent_mention',
        recordKey: 'ext:mismatch',
        includeInModelContext: true,
        payload: { displayText: 'hi', includeInModelContext: false },
      });
    expect(mismatch.status).toBe(400);
    expect(mismatch.body.code).toBe('invalid_external_record');

    const emptyCompleted = await request(trustedApp)
      .post(`/session/${sessionId}/external-records`)
      .set('Host', HOST)
      .set('Authorization', 'Bearer tok')
      .send({
        kind: 'agent_message',
        recordKey: 'ext:empty',
        payload: {
          displayText: '',
          author: { agentId: 'a1', name: 'A' },
          runId: 'r1',
          status: 'completed',
        },
      });
    expect(emptyCompleted.status).toBe(400);
    expect(appendExternalRecord).not.toHaveBeenCalled();

    // Untrusted workspace fails closed with 403.
    const untrustedApp = createServeApp(
      { ...baseOpts, workspace: dir, token: 'tok' },
      undefined,
      { bridge, primaryWorkspaceTrusted: false },
    );
    const untrusted = await request(untrustedApp)
      .post(`/session/${sessionId}/external-records`)
      .set('Host', HOST)
      .set('Authorization', 'Bearer tok')
      .send({
        kind: 'agent_mention',
        recordKey: 'ext:untrusted',
        payload: { displayText: 'hi' },
      });
    expect(untrusted.status).toBe(403);
    expect(untrusted.body.code).toBe('untrusted_workspace');
  });

  it('returns 202 with deferred: true during an active turn and 400 managed_session_unsupported for Managed sessions', async () => {
    const dir = await makeTempDir();
    const sessionId = '33333333-3333-4333-8333-333333333333';
    const { bridge, liveIds, appendExternalRecord, markSessionCatalogChanged } =
      makeFakeBridge();
    liveIds.add(sessionId);

    appendExternalRecord.mockResolvedValueOnce({
      sessionId,
      recordId: '',
      created: true,
      deferred: true,
    });

    const app = createServeApp(
      { ...baseOpts, workspace: dir, token: 'tok' },
      undefined,
      { bridge, primaryWorkspaceTrusted: true },
    );

    const deferredRes = await request(app)
      .post(`/session/${sessionId}/external-records`)
      .set('Host', HOST)
      .set('Authorization', 'Bearer tok')
      .send({
        kind: 'agent_mention',
        recordKey: 'ext:deferred:1',
        payload: { displayText: '@Remote while busy' },
      });
    expect(deferredRes.status).toBe(202);
    expect(deferredRes.body).toEqual({
      sessionId,
      recordKey: 'ext:deferred:1',
      recordId: '',
      created: true,
      deferred: true,
    });
    expect(markSessionCatalogChanged).not.toHaveBeenCalled();

    appendExternalRecord.mockRejectedValueOnce(
      RequestError.invalidParams(
        { errorKind: 'managed_session_unsupported' },
        'Session agents are not supported in managed sessions.',
      ),
    );
    const managedRes = await request(app)
      .post(`/session/${sessionId}/external-records`)
      .set('Host', HOST)
      .set('Authorization', 'Bearer tok')
      .send({
        kind: 'agent_mention',
        recordKey: 'ext:managed:1',
        payload: { displayText: '@Remote on managed' },
      });
    expect(managedRes.status).toBe(400);
    expect(managedRes.body.code).toBe('managed_session_unsupported');
  });

  it('restores cold sessions on disk cleanly, rejects archived/unknown/ambiguous sessions without primary fallback', async () => {
    const root = await makeTempDir();
    const ws1 = path.join(root, 'ws1');
    const ws2 = path.join(root, 'ws2');
    const runtimeBase1 = path.join(root, 'rt1');
    const runtimeBase2 = path.join(root, 'rt2');
    await fs.mkdir(ws1, { recursive: true });
    await fs.mkdir(ws2, { recursive: true });

    const coldId = '44444444-4444-4444-8444-444444444444';
    const archivedId = '55555555-5555-4555-8555-555555555555';
    const ambiguousId = '66666666-6666-4666-8666-666666666666';
    const missingId = '77777777-7777-4777-8777-777777777777';

    await writePersistedTranscript(ws2, runtimeBase2, coldId);
    await writePersistedTranscript(ws1, runtimeBase1, archivedId, true);
    await writePersistedTranscript(ws1, runtimeBase1, ambiguousId);
    await writePersistedTranscript(ws2, runtimeBase2, ambiguousId);

    const b1 = makeFakeBridge();
    const b2 = makeFakeBridge();
    const makeRuntime = (
      workspaceId: string,
      workspaceCwd: string,
      sessionRuntimeBaseDir: string,
      primary: boolean,
      bridge: AcpSessionBridge,
    ): WorkspaceRuntime => ({
      workspaceId,
      workspaceCwd,
      sessionRuntimeBaseDir,
      primary,
      trusted: true,
      env: { mode: 'parent-process', overlayKeys: [] },
      bridge,
      workspaceService: {} as WorkspaceRuntime['workspaceService'],
      routeFileSystemFactory: createWorkspaceFileSystemFactory({
        boundWorkspaces: [workspaceCwd],
        trusted: true,
        emit: () => {},
      }),
      clientMcpSenderRegistry: new ClientMcpSenderRegistry(),
    });

    const registry = createWorkspaceRegistry([
      makeRuntime('ws-1', ws1, runtimeBase1, true, b1.bridge),
      makeRuntime('ws-2', ws2, runtimeBase2, false, b2.bridge),
    ]);

    const app = createServeApp(
      { ...baseOpts, workspace: ws1, token: 'tok' },
      undefined,
      {
        bridge: b1.bridge,
        workspaceRegistry: registry,
        primaryWorkspaceTrusted: true,
      },
    );

    // Cold session in secondary workspace restores ws2 only (never falls back to primary ws1).
    const coldRes = await request(app)
      .post(`/session/${coldId}/external-records`)
      .set('Host', HOST)
      .set('Authorization', 'Bearer tok')
      .send({
        kind: 'agent_mention',
        recordKey: 'ext:cold:1',
        payload: { displayText: '@Remote on cold session' },
      });
    expect(coldRes.status).toBe(201);
    expect(b2.resumeSession).toHaveBeenCalledWith({
      backgroundClient: true,
      sessionId: coldId,
      workspaceCwd: ws2,
    });
    expect(b2.appendExternalRecord).toHaveBeenCalledTimes(1);
    expect(b1.resumeSession).not.toHaveBeenCalled();
    expect(b1.appendExternalRecord).not.toHaveBeenCalled();

    // Archived session returns 409 session_archived.
    const archivedRes = await request(app)
      .post(`/session/${archivedId}/external-records`)
      .set('Host', HOST)
      .set('Authorization', 'Bearer tok')
      .send({
        kind: 'agent_mention',
        recordKey: 'ext:arch:1',
        payload: { displayText: '@Remote on archived' },
      });
    expect(archivedRes.status).toBe(409);

    // Ambiguous session across ws1 & ws2 returns 500 ambiguous_session_owner.
    const ambigRes = await request(app)
      .post(`/session/${ambiguousId}/external-records`)
      .set('Host', HOST)
      .set('Authorization', 'Bearer tok')
      .send({
        kind: 'agent_mention',
        recordKey: 'ext:ambig:1',
        payload: { displayText: '@Remote on ambiguous' },
      });
    expect(ambigRes.status).toBe(500);
    expect(ambigRes.body.code).toBe('ambiguous_session_owner');

    // Unknown session returns 404 session_not_found without touching primary.
    const missingRes = await request(app)
      .post(`/session/${missingId}/external-records`)
      .set('Host', HOST)
      .set('Authorization', 'Bearer tok')
      .send({
        kind: 'agent_mention',
        recordKey: 'ext:missing:1',
        payload: { displayText: '@Remote missing' },
      });
    expect(missingRes.status).toBe(404);
    expect(missingRes.body.code).toBe('session_not_found');
    expect(b1.resumeSession).not.toHaveBeenCalled();

    // Idle-reaper race: live session disappears before appendExternalRecord;
    // route restores once inside the same runtime and succeeds cleanly.
    const raceId = '88888888-8888-4888-8888-888888888888';
    await writePersistedTranscript(ws2, runtimeBase2, raceId);
    b2.liveIds.add(raceId);
    b2.appendExternalRecord.mockRejectedValueOnce(
      new SessionNotFoundError(raceId),
    );
    const raceRes = await request(app)
      .post(`/session/${raceId}/external-records`)
      .set('Host', HOST)
      .set('Authorization', 'Bearer tok')
      .send({
        kind: 'agent_mention',
        recordKey: 'ext:race:1',
        payload: { displayText: '@Remote during idle reap' },
      });
    expect(raceRes.status).toBe(201);
    expect(b2.resumeSession).toHaveBeenCalledWith({
      backgroundClient: true,
      sessionId: raceId,
      workspaceCwd: ws2,
    });
  });
});
