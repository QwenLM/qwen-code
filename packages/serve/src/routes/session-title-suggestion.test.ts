/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express, { type RequestHandler } from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BridgeSessionTitleSuggestionResult } from '@qwen-code/acp-bridge/bridgeTypes';
import {
  SessionNotFoundError,
  type AcpSessionBridge,
} from '../acp-session-bridge.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { SessionArchiveCoordinator } from '../server/session-archive.js';
import { sendBridgeError } from '../server/error-response.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceGenerationGuard,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { registerSessionTitleSuggestionRoutes } from './session-title-suggestion.js';

const SESSION_A = '11111111-1111-4111-8111-111111111111';
const SESSION_B = '22222222-2222-4222-8222-222222222222';
const SESSION_MISSING = '33333333-3333-4333-8333-333333333333';

async function writePersistedSession(
  runtimeBaseDir: string,
  workspaceCwd: string,
  sessionId: string,
  archived = false,
): Promise<void> {
  await Storage.runWithResolvedRuntimeBaseDir(runtimeBaseDir, async () => {
    const service = new SessionService(workspaceCwd, { runtimeBaseDir });
    const dir = service.getChatsDirForArchiveState(
      archived ? 'archived' : 'active',
    );
    await fs.mkdir(dir, { recursive: true });
    const lines = [
      JSON.stringify({
        uuid: 'u-1',
        parentUuid: null,
        sessionId,
        timestamp: '2026-12-10T00:00:00.000Z',
        type: 'user',
        cwd: workspaceCwd,
        version: '0.29.8',
        message: { role: 'user', parts: [{ text: 'Hello world' }] },
      }),
      JSON.stringify({
        uuid: 'a-1',
        parentUuid: 'u-1',
        sessionId,
        timestamp: '2026-12-10T00:00:01.000Z',
        type: 'assistant',
        cwd: workspaceCwd,
        version: '0.29.8',
        message: { role: 'model', parts: [{ text: 'Hi there!' }] },
      }),
    ];
    await fs.writeFile(
      path.join(dir, `${sessionId}.jsonl`),
      `${lines.join('\n')}\n`,
      'utf8',
    );
  });
}

function makeRuntime(opts: {
  workspaceId: string;
  workspaceCwd: string;
  runtimeBaseDir: string;
  primary: boolean;
  trusted: boolean;
  liveSessionIds?: string[];
  suggestImpl?: AcpSessionBridge['suggestSessionTitle'];
  omitSuggest?: boolean;
  generationGuard?: WorkspaceGenerationGuard;
}): WorkspaceRuntime {
  const liveSet = new Set(opts.liveSessionIds ?? []);
  const bridge = {
    getSessionSummary: vi.fn((id: string) => {
      if (!liveSet.has(id)) throw new SessionNotFoundError(id);
      return { sessionId: id };
    }),
    listSessions: vi.fn(() => [...liveSet].map((sessionId) => ({ sessionId }))),
    ...(opts.omitSuggest
      ? {}
      : {
          suggestSessionTitle:
            opts.suggestImpl ??
            vi.fn(async (sessionId: string) => ({
              sessionId,
              title: `Suggested for ${opts.workspaceId}`,
            })),
        }),
  } as unknown as AcpSessionBridge;

  return {
    workspaceId: opts.workspaceId,
    workspaceCwd: opts.workspaceCwd,
    sessionRuntimeBaseDir: opts.runtimeBaseDir,
    primary: opts.primary,
    trusted: opts.trusted,
    bridge,
    generationGuard: opts.generationGuard,
    dispose: vi.fn(async () => undefined),
  } as unknown as WorkspaceRuntime;
}

describe('session-title-suggestion routes', () => {
  let tmpRoot: string;
  let wsA: string;
  let wsB: string;
  let runtimeBaseDir: string;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-title-suggest-'));
    wsA = path.join(tmpRoot, 'ws-a');
    wsB = path.join(tmpRoot, 'ws-b');
    runtimeBaseDir = path.join(tmpRoot, 'qwen-home');
    await fs.mkdir(wsA, { recursive: true });
    await fs.mkdir(wsB, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  function buildApp(
    runtimes: WorkspaceRuntime[],
    daemonLog?: {
      warn: ReturnType<typeof vi.fn>;
      info: ReturnType<typeof vi.fn>;
    },
  ) {
    const registry = createWorkspaceRegistry(runtimes);
    const app = express();
    app.use(express.json());
    const pass: RequestHandler = (_req, _res, next) => next();
    const mutate = vi.fn(() => pass);
    const archiveCoordinator = new SessionArchiveCoordinator();
    const runSharedManySpy = vi.spyOn(archiveCoordinator, 'runSharedMany');
    registerSessionTitleSuggestionRoutes(app, {
      workspaceRegistry: registry,
      archiveCoordinator,
      mutate,
      sendBridgeError,
      ...(daemonLog ? { daemonLog: daemonLog as never } : {}),
    });
    return { app, registry, mutate, runSharedManySpy };
  }

  it('rejects invalid traversal session ids with 400 invalid_session_id before runtime lookup', async () => {
    const rtA = makeRuntime({
      workspaceId: 'ws-a',
      workspaceCwd: wsA,
      runtimeBaseDir,
      primary: true,
      trusted: true,
    });
    const { app } = buildApp([rtA]);

    const legacyRes = await request(app)
      .post('/session/..%2Fescape/title/suggest')
      .send({});
    expect(legacyRes.status).toBe(400);
    expect(legacyRes.body.code).toBe('invalid_session_id');

    const wsRes = await request(app)
      .post(
        `/workspaces/${encodeURIComponent(wsA)}/session/..%2Fescape/title/suggest`,
      )
      .send({});
    expect(wsRes.status).toBe(400);
    expect(wsRes.body.code).toBe('invalid_session_id');
  });

  it('suggests a title for a cold archived session in a secondary workspace without falling back to primary', async () => {
    await writePersistedSession(runtimeBaseDir, wsB, SESSION_B, true);
    const suggestPrimary = vi.fn();
    const suggestSecondary = vi.fn(async (sessionId: string) => ({
      sessionId,
      title: 'Archived secondary session title',
    }));
    const rtA = makeRuntime({
      workspaceId: 'ws-a',
      workspaceCwd: wsA,
      runtimeBaseDir,
      primary: true,
      trusted: true,
      suggestImpl: suggestPrimary,
    });
    const rtB = makeRuntime({
      workspaceId: 'ws-b',
      workspaceCwd: wsB,
      runtimeBaseDir,
      primary: false,
      trusted: true,
      suggestImpl: suggestSecondary,
    });
    const { app, mutate, runSharedManySpy } = buildApp([rtA, rtB]);

    expect(mutate).toHaveBeenCalledTimes(2);
    expect(mutate).toHaveBeenNthCalledWith(1, { strict: true });
    expect(mutate).toHaveBeenNthCalledWith(2, { strict: true });

    const res = await request(app)
      .post(
        `/workspaces/${encodeURIComponent(wsB)}/session/${SESSION_B}/title/suggest`,
      )
      .set('X-Qwen-Client-Id', 'client-1')
      .send({});

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      sessionId: SESSION_B,
      title: 'Archived secondary session title',
    });
    expect(runSharedManySpy).toHaveBeenCalledWith(
      [SESSION_B],
      expect.any(Function),
    );
    expect(suggestPrimary).not.toHaveBeenCalled();
    expect(suggestSecondary).toHaveBeenCalledWith(
      SESSION_B,
      expect.objectContaining({ archiveState: 'archived' }),
      { clientId: 'client-1' },
    );
  });

  it('rejects untrusted workspaces with 403 and never falls back to primary', async () => {
    const suggestPrimary = vi.fn();
    const suggestUntrusted = vi.fn();
    const rtA = makeRuntime({
      workspaceId: 'ws-a',
      workspaceCwd: wsA,
      runtimeBaseDir,
      primary: true,
      trusted: true,
      liveSessionIds: [SESSION_B],
      suggestImpl: suggestPrimary,
    });
    const rtB = makeRuntime({
      workspaceId: 'ws-b',
      workspaceCwd: wsB,
      runtimeBaseDir,
      primary: false,
      trusted: false,
      suggestImpl: suggestUntrusted,
    });
    const { app } = buildApp([rtA, rtB]);

    const res = await request(app)
      .post(
        `/workspaces/${encodeURIComponent(wsB)}/session/${SESSION_B}/title/suggest`,
      )
      .send({});

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('untrusted_workspace');
    expect(suggestPrimary).not.toHaveBeenCalled();
    expect(suggestUntrusted).not.toHaveBeenCalled();
  });

  it('rejects workspace-qualified request with 409 session_workspace_conflict when live in another workspace', async () => {
    const rtA = makeRuntime({
      workspaceId: 'ws-a',
      workspaceCwd: wsA,
      runtimeBaseDir,
      primary: true,
      trusted: true,
      liveSessionIds: [SESSION_A],
    });
    const rtB = makeRuntime({
      workspaceId: 'ws-b',
      workspaceCwd: wsB,
      runtimeBaseDir,
      primary: false,
      trusted: true,
    });
    const { app } = buildApp([rtA, rtB]);

    const res = await request(app)
      .post(
        `/workspaces/${encodeURIComponent(wsB)}/session/${SESSION_A}/title/suggest`,
      )
      .send({});

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('session_workspace_conflict');
  });

  it('returns 503 for an unavailable live owner without calling either bridge', async () => {
    const suggestA = vi.fn();
    const suggestB = vi.fn();
    const rtA = makeRuntime({
      workspaceId: 'ws-a',
      workspaceCwd: wsA,
      runtimeBaseDir,
      primary: true,
      trusted: true,
      suggestImpl: suggestA,
    });
    const rtB = makeRuntime({
      workspaceId: 'ws-b',
      workspaceCwd: wsB,
      runtimeBaseDir,
      primary: false,
      trusted: true,
      suggestImpl: suggestB,
    });
    const { app, registry } = buildApp([rtA, rtB]);
    vi.spyOn(registry, 'resolveLiveSessionOwner').mockReturnValue({
      kind: 'unavailable',
    });

    const res = await request(app)
      .post(
        `/workspaces/${encodeURIComponent(wsB)}/session/${SESSION_A}/title/suggest`,
      )
      .send({});

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('workspace_runtime_unavailable');
    expect(suggestA).not.toHaveBeenCalled();
    expect(suggestB).not.toHaveBeenCalled();
  });

  it('fails closed with 500 ambiguous_session_owner when the session is live in two workspaces', async () => {
    const suggestA = vi.fn();
    const suggestB = vi.fn();
    const rtA = makeRuntime({
      workspaceId: 'ws-a',
      workspaceCwd: wsA,
      runtimeBaseDir,
      primary: true,
      trusted: true,
      liveSessionIds: [SESSION_A],
      suggestImpl: suggestA,
    });
    const rtB = makeRuntime({
      workspaceId: 'ws-b',
      workspaceCwd: wsB,
      runtimeBaseDir,
      primary: false,
      trusted: true,
      liveSessionIds: [SESSION_A],
      suggestImpl: suggestB,
    });
    const { app } = buildApp([rtA, rtB]);

    const res = await request(app)
      .post(
        `/workspaces/${encodeURIComponent(wsA)}/session/${SESSION_A}/title/suggest`,
      )
      .send({});

    expect(res.status).toBe(500);
    expect(res.body.code).toBe('ambiguous_session_owner');
    expect(suggestA).not.toHaveBeenCalled();
    expect(suggestB).not.toHaveBeenCalled();
  });

  it('returns 501 not_implemented when the runtime bridge lacks title suggestion', async () => {
    const rtA = makeRuntime({
      workspaceId: 'ws-a',
      workspaceCwd: wsA,
      runtimeBaseDir,
      primary: true,
      trusted: true,
      liveSessionIds: [SESSION_A],
      omitSuggest: true,
    });
    const { app } = buildApp([rtA]);

    const res = await request(app)
      .post(`/session/${SESSION_A}/title/suggest`)
      .send({});

    expect(res.status).toBe(501);
    expect(res.body.code).toBe('not_implemented');
  });

  it('returns 404 without calling bridge when cold session is absent on disk', async () => {
    const suggestPrimary = vi.fn();
    const rtA = makeRuntime({
      workspaceId: 'ws-a',
      workspaceCwd: wsA,
      runtimeBaseDir,
      primary: true,
      trusted: true,
      suggestImpl: suggestPrimary,
    });
    const { app } = buildApp([rtA]);

    const res = await request(app)
      .post(`/session/${SESSION_MISSING}/title/suggest`)
      .send({});

    expect(res.status).toBe(404);
    expect(suggestPrimary).not.toHaveBeenCalled();
  });

  it('routes legacy POST /session/:id/title/suggest to the live owner in a multi-workspace registry', async () => {
    const suggestPrimary = vi.fn();
    const suggestSecondary = vi.fn(async (sessionId: string) => ({
      sessionId,
      title: 'Live secondary title',
    }));
    const rtA = makeRuntime({
      workspaceId: 'ws-a',
      workspaceCwd: wsA,
      runtimeBaseDir,
      primary: true,
      trusted: true,
      suggestImpl: suggestPrimary,
    });
    const rtB = makeRuntime({
      workspaceId: 'ws-b',
      workspaceCwd: wsB,
      runtimeBaseDir,
      primary: false,
      trusted: true,
      liveSessionIds: [SESSION_B],
      suggestImpl: suggestSecondary,
    });
    const { app } = buildApp([rtA, rtB]);

    const res = await request(app)
      .post(`/session/${SESSION_B}/title/suggest`)
      .send({});

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      sessionId: SESSION_B,
      title: 'Live secondary title',
    });
    expect(suggestPrimary).not.toHaveBeenCalled();
    expect(suggestSecondary).toHaveBeenCalledOnce();
  });

  it('returns 409 conflict without waking the bridge when a cold session exists in both active and archived storage', async () => {
    await writePersistedSession(runtimeBaseDir, wsA, SESSION_A, false);
    await writePersistedSession(runtimeBaseDir, wsA, SESSION_A, true);
    const suggestPrimary = vi.fn();
    const rtA = makeRuntime({
      workspaceId: 'ws-a',
      workspaceCwd: wsA,
      runtimeBaseDir,
      primary: true,
      trusted: true,
      suggestImpl: suggestPrimary,
    });
    const { app } = buildApp([rtA]);

    const res = await request(app)
      .post(`/session/${SESSION_A}/title/suggest`)
      .send({});

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('session_conflict');
    expect(suggestPrimary).not.toHaveBeenCalled();
  });

  it('suggests a title for a cold active primary session via legacy route in a multi-workspace registry', async () => {
    await writePersistedSession(runtimeBaseDir, wsA, SESSION_A, false);
    const suggestPrimary = vi.fn(async (sessionId: string) => ({
      sessionId,
      title: 'Cold primary active title',
    }));
    const suggestSecondary = vi.fn();
    const rtA = makeRuntime({
      workspaceId: 'ws-a',
      workspaceCwd: wsA,
      runtimeBaseDir,
      primary: true,
      trusted: true,
      suggestImpl: suggestPrimary,
    });
    const rtB = makeRuntime({
      workspaceId: 'ws-b',
      workspaceCwd: wsB,
      runtimeBaseDir,
      primary: false,
      trusted: true,
      suggestImpl: suggestSecondary,
    });
    const { app } = buildApp([rtA, rtB]);

    const res = await request(app)
      .post(`/session/${SESSION_A}/title/suggest`)
      .send({});

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      sessionId: SESSION_A,
      title: 'Cold primary active title',
    });
    expect(suggestSecondary).not.toHaveBeenCalled();
    expect(suggestPrimary).toHaveBeenCalledWith(
      SESSION_A,
      expect.objectContaining({ archiveState: 'active' }),
      undefined,
    );
  });

  it('logs a warning for a title model failure and info for an expected no-history result', async () => {
    await writePersistedSession(runtimeBaseDir, wsA, SESSION_A, false);
    const warn = vi.fn();
    const info = vi.fn();
    const suggestPrimary = vi
      .fn()
      .mockResolvedValueOnce({
        sessionId: SESSION_A,
        title: null,
        reason: 'rate_limited',
      })
      .mockResolvedValueOnce({
        sessionId: SESSION_A,
        title: null,
        reason: 'timeout',
      })
      .mockResolvedValueOnce({
        sessionId: SESSION_A,
        title: null,
        reason: 'empty_history',
      });
    const rtA = makeRuntime({
      workspaceId: 'ws-a',
      workspaceCwd: wsA,
      runtimeBaseDir,
      primary: true,
      trusted: true,
      suggestImpl: suggestPrimary,
    });
    const { app } = buildApp([rtA], { warn, info });

    const failed = await request(app)
      .post(`/session/${SESSION_A}/title/suggest`)
      .send({});
    expect(failed.status).toBe(200);
    expect(failed.body).toMatchObject({ title: null, reason: 'rate_limited' });
    expect(warn).toHaveBeenCalledWith(
      'session title suggestion unavailable',
      expect.objectContaining({ sessionId: SESSION_A, reason: 'rate_limited' }),
    );
    expect(info).not.toHaveBeenCalled();

    const timedOut = await request(app)
      .post(`/session/${SESSION_A}/title/suggest`)
      .send({});
    expect(timedOut.status).toBe(200);
    expect(timedOut.body).toMatchObject({ title: null, reason: 'timeout' });
    expect(warn).toHaveBeenCalledWith(
      'session title suggestion unavailable',
      expect.objectContaining({ sessionId: SESSION_A, reason: 'timeout' }),
    );
    expect(info).not.toHaveBeenCalled();

    const empty = await request(app)
      .post(`/session/${SESSION_A}/title/suggest`)
      .send({});
    expect(empty.status).toBe(200);
    expect(empty.body).toMatchObject({ title: null, reason: 'empty_history' });
    expect(warn).toHaveBeenCalledTimes(2);
    expect(info).toHaveBeenCalledWith(
      'session title suggestion returned no title',
      expect.objectContaining({
        sessionId: SESSION_A,
        reason: 'empty_history',
      }),
    );
  });

  it('fails closed with 503 when the runtime generation guard is closed', async () => {
    const guard = createWorkspaceGenerationGuard();
    guard.close();
    const suggest = vi.fn();
    const rtA = makeRuntime({
      workspaceId: 'ws-a',
      workspaceCwd: wsA,
      runtimeBaseDir,
      primary: true,
      trusted: true,
      liveSessionIds: [SESSION_A],
      suggestImpl: suggest,
      generationGuard: guard,
    });
    const { app } = buildApp([rtA]);

    const res = await request(app)
      .post(`/session/${SESSION_A}/title/suggest`)
      .send({});

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('workspace_runtime_unavailable');
    expect(suggest).not.toHaveBeenCalled();
  });

  it('rejects a malformed X-Qwen-Client-Id with 400 and never invokes the bridge', async () => {
    const suggest = vi.fn();
    const rtA = makeRuntime({
      workspaceId: 'ws-a',
      workspaceCwd: wsA,
      runtimeBaseDir,
      primary: true,
      trusted: true,
      liveSessionIds: [SESSION_A],
      suggestImpl: suggest,
    });
    const { app } = buildApp([rtA]);

    const legacyRes = await request(app)
      .post(`/session/${SESSION_A}/title/suggest`)
      .set('X-Qwen-Client-Id', 'bad client id')
      .send({});
    expect(legacyRes.status).toBe(400);
    expect(legacyRes.body.code).toBe('invalid_client_id');

    const wsRes = await request(app)
      .post(
        `/workspaces/${encodeURIComponent(wsA)}/session/${SESSION_A}/title/suggest`,
      )
      .set('X-Qwen-Client-Id', 'bad client id')
      .send({});
    expect(wsRes.status).toBe(400);
    expect(wsRes.body.code).toBe('invalid_client_id');
    expect(suggest).not.toHaveBeenCalled();
  });

  it('returns 404 for a workspace-qualified cold session absent in that workspace, never falling back to primary', async () => {
    // The transcript exists only in the primary workspace's storage.
    await writePersistedSession(runtimeBaseDir, wsA, SESSION_A, false);
    const suggestPrimary = vi.fn();
    const suggestSecondary = vi.fn();
    const rtA = makeRuntime({
      workspaceId: 'ws-a',
      workspaceCwd: wsA,
      runtimeBaseDir,
      primary: true,
      trusted: true,
      suggestImpl: suggestPrimary,
    });
    const rtB = makeRuntime({
      workspaceId: 'ws-b',
      workspaceCwd: wsB,
      runtimeBaseDir,
      primary: false,
      trusted: true,
      suggestImpl: suggestSecondary,
    });
    const { app } = buildApp([rtA, rtB]);

    const res = await request(app)
      .post(
        `/workspaces/${encodeURIComponent(wsB)}/session/${SESSION_A}/title/suggest`,
      )
      .send({});

    expect(res.status).toBe(404);
    expect(suggestPrimary).not.toHaveBeenCalled();
    expect(suggestSecondary).not.toHaveBeenCalled();
  });

  it('aborts the bridge signal when the HTTP client disconnects mid-flight', async () => {
    let observedSignal: AbortSignal | undefined;
    let notifyEntered: (() => void) | undefined;
    const entered = new Promise<void>((resolve) => {
      notifyEntered = resolve;
    });
    const rtA = makeRuntime({
      workspaceId: 'ws-a',
      workspaceCwd: wsA,
      runtimeBaseDir,
      primary: true,
      trusted: true,
      liveSessionIds: [SESSION_A],
      suggestImpl: vi.fn(
        async (
          sessionId: string,
          options?: { signal?: AbortSignal },
        ): Promise<BridgeSessionTitleSuggestionResult> => {
          observedSignal = options?.signal;
          notifyEntered?.();
          return await new Promise<BridgeSessionTitleSuggestionResult>(
            (resolve) => {
              options?.signal?.addEventListener(
                'abort',
                () => resolve({ sessionId, title: null, reason: 'aborted' }),
                { once: true },
              );
            },
          );
        },
      ),
    });
    const { app } = buildApp([rtA]);
    const server = http.createServer(app);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const clientReq = http.request({
        hostname: '127.0.0.1',
        port,
        path: `/session/${SESSION_A}/title/suggest`,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      clientReq.on('error', () => undefined);
      clientReq.end('{}');

      await entered;
      expect(observedSignal?.aborted).toBe(false);
      clientReq.destroy();

      await vi.waitFor(() => {
        expect(observedSignal?.aborted).toBe(true);
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
