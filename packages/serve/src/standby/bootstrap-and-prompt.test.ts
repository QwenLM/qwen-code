/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  RequestedSessionIdRejectedError,
  SessionNotFoundError,
} from '@qwen-code/acp-bridge/bridgeErrors';
import { _setSandboxMountExistsForTest } from '@qwen-code/acp-bridge/workspacePaths';
import express from 'express';
import type { BridgeSpawnRequest } from '../acp-session-bridge.js';
import { bearerAuth } from '../auth.js';
import { tagListener } from '../local-control/listener-identity.js';
import { SessionArchiveCoordinator } from '../server/session-archive.js';
import { createRequestedSessionIdAdmission } from '../session-id-admission.js';
import {
  authed,
  createTempDirTracker,
  deferred,
  makeStandbyRuntime,
  makeStandbyServeApp,
  STANDBY_TEST_TOKEN,
} from '../routes/__tests__/standby-control-fixture.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import { registerBootstrapAndPromptRoutes } from './bootstrap-and-prompt.js';

const SESSION_1 = '11111111-1111-4111-8111-111111111111';
const SESSION_2 = '22222222-2222-4222-8222-222222222222';
const SESSION_3 = '33333333-3333-4333-8333-333333333333';
const ATTEMPT_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ATTEMPT_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ATTEMPT_3 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

const dirs = createTempDirTracker();
const servers: http.Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((srv) => {
      srv.closeAllConnections?.();
      return new Promise<void>((resolve) => srv.close(() => resolve()));
    }),
  );
  dirs.cleanup();
});

interface MockBridgeControls {
  spawnCalls: BridgeSpawnRequest[];
  sendPromptCalls: Array<{
    sessionId: string;
    prompt: unknown[];
    promptId?: string;
    clientId?: string;
  }>;
  killSessionMock: ReturnType<typeof vi.fn>;
  setLastEventId: (n: number) => void;
  setDispatchTimestamp: (ms: number | undefined) => void;
  setSpawnGate: (gate?: Promise<void>, onEnter?: () => void) => void;
  setPromptSettled: (p?: Promise<void>) => void;
  setSpawnError: (err?: Error) => void;
  setSpawnOverrides: (overrides?: Record<string, unknown>) => void;
  sessions: Set<string>;
}

function attachMockBridge(runtime: WorkspaceRuntime): MockBridgeControls {
  const sessions = new Set<string>();
  const spawnCalls: BridgeSpawnRequest[] = [];
  const sendPromptCalls: MockBridgeControls['sendPromptCalls'] = [];
  let lastEventId = 0;
  let dispatchMs: number | undefined = Date.now() + 5;
  let spawnGate: Promise<void> | undefined;
  let onSpawnEnter: (() => void) | undefined;
  let promptSettled: Promise<void> | undefined;
  let spawnError: Error | undefined;
  let spawnOverrides: Record<string, unknown> | undefined;
  const eventEpoch = 'epoch-test-1';

  const bridge = runtime.bridge as unknown as Record<string, unknown>;
  bridge['spawnOrAttach'] = vi.fn(async (req: BridgeSpawnRequest) => {
    spawnCalls.push(req);
    onSpawnEnter?.();
    if (spawnGate) await spawnGate;
    if (spawnError) throw spawnError;
    const id = req.sessionId ?? SESSION_1;
    sessions.add(id);
    return {
      sessionId: id,
      workspaceCwd: req.workspaceCwd,
      ...(req.initialCwd ? { currentCwd: req.initialCwd.path } : {}),
      attached: false,
      clientId: req.clientId ?? 'client-daemon-1',
      createdAt: new Date().toISOString(),
      sourceType: req.sourceType ?? 'default',
      sourcePersisted: true,
      modelApplied: true,
      ...spawnOverrides,
    };
  });
  bridge['getSessionSummary'] = vi.fn((sessionId: string) => {
    if (!sessions.has(sessionId)) throw new SessionNotFoundError(sessionId);
    return { sessionId, workspaceCwd: runtime.workspaceCwd, clientCount: 1 };
  });
  bridge['getSessionLastEventId'] = vi.fn((sessionId: string) => {
    if (!sessions.has(sessionId)) throw new SessionNotFoundError(sessionId);
    return lastEventId;
  });
  bridge['getSessionEventEpoch'] = vi.fn((sessionId: string) => {
    if (!sessions.has(sessionId)) throw new SessionNotFoundError(sessionId);
    return eventEpoch;
  });
  bridge['isFreshZeroTurnSession'] = vi.fn(() => true);
  bridge['sendPrompt'] = vi.fn(
    (
      sessionId: string,
      req: { prompt: unknown[] },
      _signal?: AbortSignal,
      context?: {
        promptId?: string;
        clientId?: string;
        onPromptAdmitted?: () => void;
      },
    ) => {
      sendPromptCalls.push({
        sessionId,
        prompt: req.prompt,
        promptId: context?.promptId,
        clientId: context?.clientId,
      });
      context?.onPromptAdmitted?.();
      // Never resolves unless test triggers promptSettled (proves 202 never waits for first token).
      return promptSettled ?? new Promise(() => {});
    },
  );
  bridge['waitForPromptLlmDispatch'] = vi.fn(
    async (
      _sessionId: string,
      _promptId: string,
      _timeoutMs: number,
      signal?: AbortSignal,
    ) => {
      if (dispatchMs !== undefined) return dispatchMs;
      if (signal?.aborted) return undefined;
      return undefined;
    },
  );
  const killSessionMock = vi.fn(async (sessionId: string) => {
    const had = sessions.delete(sessionId);
    return had;
  });
  bridge['killSession'] = killSessionMock;
  bridge['deleteSessionAttachments'] = vi.fn(async () => {});
  bridge['markSessionCatalogChanged'] = vi.fn();
  bridge['getSessionTurnStatus'] = vi.fn(async () => undefined);
  bridge['listSessions'] = vi.fn(() => []);
  bridge['changeSessionCwd'] = vi.fn(
    async (_id: string, req: { path: string }) => ({
      newCwd: req.path,
    }),
  );

  return {
    spawnCalls,
    sendPromptCalls,
    killSessionMock,
    setLastEventId: (n) => (lastEventId = n),
    setDispatchTimestamp: (ms) => (dispatchMs = ms),
    setSpawnGate: (g, onEnter) => {
      spawnGate = g;
      onSpawnEnter = onEnter;
    },
    setPromptSettled: (p) => (promptSettled = p),
    setSpawnError: (e) => (spawnError = e),
    setSpawnOverrides: (o) => (spawnOverrides = o),
    sessions,
  };
}

function makeBody(workingDir: string, overrides: Record<string, unknown> = {}) {
  return {
    sessionId: SESSION_1,
    promptAttemptId: ATTEMPT_1,
    workingDir,
    model: 'qwen3-coder-plus',
    mode: 'yolo',
    deferMcpDiscovery: true,
    prompt: { text: 'hello world', attachments: [] },
    ...overrides,
  };
}

function postBootstrap(
  app: Parameters<typeof authed>[0],
  workspaceCwd: string,
  body: Record<string, unknown>,
) {
  return authed(
    app,
    'post',
    `/workspaces/${encodeURIComponent(workspaceCwd)}/bootstrap-and-prompt`,
  ).send(body);
}

describe('POST /workspaces/:workspace/bootstrap-and-prompt & GET /session/:id/turns/:promptAttemptId', () => {
  it('returns 202 Accepted JSON on a registered workspace with distinct promptId, lastEventId "0", and real t3/t4 without waiting for first token', async () => {
    const primaryDir = dirs.makeDir('bp-primary-');
    const wsDir = dirs.makeDir('bp-ws-');
    const subDir = path.join(wsDir, 'sub');
    fs.mkdirSync(subDir);

    const { app, registry, primary } = makeStandbyServeApp(primaryDir);
    attachMockBridge(primary);
    const wsRuntime = makeStandbyRuntime(wsDir, {
      primary: false,
      trusted: true,
    });
    const mock = attachMockBridge(wsRuntime);
    const fakeT4 = Date.now() + 25;
    mock.setDispatchTimestamp(fakeT4);
    registry.add(wsRuntime);

    const res = await postBootstrap(app, wsDir, makeBody(subDir));

    expect(res.status).toBe(202);
    expect(res.headers['content-type']).toContain('application/json');
    expect(res.body).toMatchObject({
      sessionId: SESSION_1,
      promptAttemptId: ATTEMPT_1,
      clientId: 'client-daemon-1',
      lastEventId: '0',
      eventEpoch: 'epoch-test-1',
      observedModel: 'qwen3-coder-plus',
      observedMode: 'yolo',
      sourceType: 'default',
      sourcePersisted: true,
      t4_llm_request_sent_ms: fakeT4,
    });
    expect('bootstrapHit' in res.body).toBe(false);
    expect(typeof res.body.promptId).toBe('string');
    expect(res.body.promptId).not.toBe(ATTEMPT_1);
    expect(Number.isInteger(res.body.t3_container_in_ms)).toBe(true);
    expect(mock.spawnCalls[0]).toMatchObject({
      workspaceCwd: wsDir,
      sessionId: SESSION_1,
      sessionScope: 'thread',
      suppressStartupEvents: true,
      modelServiceId: 'qwen3-coder-plus',
      approvalMode: 'yolo',
      initialCwd: { path: subDir, allowedRoots: [wsDir] },
    });
    expect(mock.sendPromptCalls[0]?.promptId).toBe(res.body.promptId);

    // Recovery via GET /session/:id/turns/:promptAttemptId returns exact 202-isomorphic receipt.
    const rec = await authed(
      app,
      'get',
      `/session/${SESSION_1}/turns/${ATTEMPT_1}`,
    );
    expect(rec.status).toBe(200);
    expect(rec.body).toEqual(res.body);
  });

  it('enforces ATTEMPT_IN_FLIGHT, SESSION_ALREADY_EXISTS, in-flight GET await (never 404), rollback to 404, and trust/draining fail-closed', async () => {
    const primaryDir = dirs.makeDir('bp-conc-primary-');
    const wsDir = dirs.makeDir('bp-conc-ws-');
    const { app, registry, primary } = makeStandbyServeApp(primaryDir, {
      fusedAttemptTurnLookupWaitMs: 60,
    });
    attachMockBridge(primary);
    const wsRuntime = makeStandbyRuntime(wsDir, {
      primary: false,
      trusted: true,
    });
    const mock = attachMockBridge(wsRuntime);
    registry.add(wsRuntime);

    const gate = deferred();
    const entered = deferred();
    mock.setSpawnGate(gate.promise, entered.resolve);

    // Start first POST (blocked in spawn). Calling `.then` triggers supertest immediately.
    const firstPost = postBootstrap(app, wsDir, makeBody(wsDir)).then((r) => r);
    await entered.promise;

    // Same (sessionId, promptAttemptId) -> 409 ATTEMPT_IN_FLIGHT.
    const dupSame = await postBootstrap(app, wsDir, makeBody(wsDir));
    expect(dupSame.status).toBe(409);
    expect(dupSame.body.code).toBe('ATTEMPT_IN_FLIGHT');

    // Same sessionId, different promptAttemptId -> 409 SESSION_ALREADY_EXISTS.
    const dupDiff = await postBootstrap(
      app,
      wsDir,
      makeBody(wsDir, { promptAttemptId: ATTEMPT_2 }),
    );
    expect(dupDiff.status).toBe(409);
    expect(dupDiff.body.code).toBe('SESSION_ALREADY_EXISTS');

    // GET while in-flight past short wait window -> 409 ATTEMPT_IN_FLIGHT (NEVER 404!).
    const inFlightTimeout = await authed(
      app,
      'get',
      `/session/${SESSION_1}/turns/${ATTEMPT_1}`,
    );
    expect(inFlightTimeout.status).toBe(409);
    expect(inFlightTimeout.body.code).toBe('ATTEMPT_IN_FLIGHT');

    // Start another GET and release gate while GET is waiting -> GET returns 200 receipt!
    const waitingGet = authed(
      app,
      'get',
      `/session/${SESSION_1}/turns/${ATTEMPT_1}`,
    ).then((r) => r);
    await new Promise((r) => setTimeout(r, 10));
    gate.resolve();
    const [postRes, getRes] = await Promise.all([firstPost, waitingGet]);
    expect(postRes.status).toBe(202);
    expect(getRes.status).toBe(200);
    expect(getRes.body).toEqual(postRes.body);

    // Repeating POST after finalization -> 409 SESSION_ALREADY_EXISTS.
    const afterDone = await postBootstrap(app, wsDir, makeBody(wsDir));
    expect(afterDone.status).toBe(409);
    expect(afterDone.body.code).toBe('SESSION_ALREADY_EXISTS');

    // Unknown attempt falls through to standard turn lookup -> 404.
    const unknownAttempt = await authed(
      app,
      'get',
      `/session/${SESSION_1}/turns/99999999-9999-4999-8999-999999999999`,
    );
    expect(unknownAttempt.status).toBe(404);

    // Pre-admission spawn failure rolls back attempt so GET returns 404 and retry succeeds.
    mock.setSpawnGate(undefined);
    mock.setSpawnError(new Error('spawn failed'));
    const failedPost = await postBootstrap(
      app,
      wsDir,
      makeBody(wsDir, { sessionId: SESSION_2, promptAttemptId: ATTEMPT_2 }),
    );
    expect(failedPost.status).toBeGreaterThanOrEqual(500);
    const rolledBackGet = await authed(
      app,
      'get',
      `/session/${SESSION_2}/turns/${ATTEMPT_2}`,
    );
    expect(rolledBackGet.status).toBe(404);

    mock.setSpawnError(undefined);
    const retryAfterFail = await postBootstrap(
      app,
      wsDir,
      makeBody(wsDir, { sessionId: SESSION_2, promptAttemptId: ATTEMPT_2 }),
    );
    expect(retryAfterFail.status).toBe(202);
    expect(retryAfterFail.body.sessionId).toBe(SESSION_2);
    expect(retryAfterFail.body.promptAttemptId).toBe(ATTEMPT_2);

    // Fail-closed when target workspace becomes untrusted (403) or draining (503).
    (wsRuntime as { trusted: boolean }).trusted = false;
    const untrustedGet = await authed(
      app,
      'get',
      `/session/${SESSION_1}/turns/${ATTEMPT_1}`,
    );
    expect(untrustedGet.status).toBe(403);

    (wsRuntime as { trusted: boolean }).trusted = true;
    const entry = registry.getEntryByWorkspaceCwd(wsDir)!;
    entry.state = 'draining';
    const drainingGet = await authed(
      app,
      'get',
      `/session/${SESSION_1}/turns/${ATTEMPT_1}`,
    );
    expect(drainingGet.status).toBe(503);
  });

  it('rejects validation errors (400), unregistered workspaces (400), containment escapes & untrusted workspaces (403), and unmounted standard mode (404)', async () => {
    const primaryDir = dirs.makeDir('bp-val-primary-');
    const wsDir = dirs.makeDir('bp-val-ws-');
    const outsideDir = dirs.makeDir('bp-val-outside-');
    const unregisteredDir = dirs.makeDir('bp-val-unreg-');

    // Standard non-standby mode must NOT mount the route (404).
    const std = makeStandbyServeApp(primaryDir, {}, { standbyOnly: false });
    const notMounted = await postBootstrap(
      std.app,
      primaryDir,
      makeBody(primaryDir),
    );
    expect(notMounted.status).toBe(404);

    const { app, registry } = makeStandbyServeApp(primaryDir);
    const untrustedRuntime = makeStandbyRuntime(wsDir, {
      primary: false,
      trusted: false,
    });
    attachMockBridge(untrustedRuntime);
    registry.add(untrustedRuntime);

    // Unregistered workspace -> 400 workspace_mismatch (never falls back to primary).
    const unregistered = await postBootstrap(
      app,
      unregisteredDir,
      makeBody(unregisteredDir),
    );
    expect(unregistered.status).toBe(400);
    expect(unregistered.body.code).toBe('workspace_mismatch');

    // Untrusted workspace -> 403 untrusted_workspace (never falls back to primary).
    const untrusted = await postBootstrap(app, wsDir, makeBody(wsDir));
    expect(untrusted.status).toBe(403);
    expect(untrusted.body.code).toBe('untrusted_workspace');

    // Containment escape -> 403 containment_violation.
    const escape = await postBootstrap(app, wsDir, makeBody(outsideDir));
    expect(escape.status).toBe(403);
    expect(escape.body.code).toBe('containment_violation');

    // Bad inputs -> 400.
    for (const bad of [
      makeBody(wsDir, { sessionId: 'not-a-uuid' }),
      makeBody(wsDir, { promptAttemptId: 'bad' }),
      makeBody(wsDir, { workingDir: `${wsDir}/../escape` }),
      makeBody(wsDir, { workingDir: 'relative/path' }),
      makeBody(wsDir, { model: '   ' }),
      makeBody(wsDir, { mode: 'unknown-mode' }),
      makeBody(wsDir, { deferMcpDiscovery: 'yes' }),
      makeBody(wsDir, { prompt: { text: 'ok', attachments: 'bad' } }),
    ]) {
      const r = await postBootstrap(app, wsDir, bad);
      expect(r.status).toBe(400);
    }

    // Missing Bearer auth -> 401.
    const unauth = await request(app)
      .post(`/workspaces/${encodeURIComponent(wsDir)}/bootstrap-and-prompt`)
      .set('Host', '127.0.0.1:0')
      .send(makeBody(wsDir));
    expect(unauth.status).toBe(401);
    expect(STANDBY_TEST_TOKEN.length).toBeGreaterThan(0);
  });

  it('enforces pre-enqueue cursor 0, sourcePersisted, post-spawn orphan cleanup, and primary-listener auth on GET recovery', async () => {
    const primaryDir = dirs.makeDir('bp-hard-primary-');
    const wsDir = dirs.makeDir('bp-hard-ws-');

    const { app, registry, primary } = makeStandbyServeApp(primaryDir);
    attachMockBridge(primary);
    const wsRuntime = makeStandbyRuntime(wsDir, {
      primary: false,
      trusted: true,
    });
    const mock = attachMockBridge(wsRuntime);
    registry.add(wsRuntime);

    // Non-zero pre-enqueue cursor fails closed (503), cleans orphan, never enqueues.
    mock.setLastEventId(1);
    const nonZero = await postBootstrap(app, wsDir, makeBody(wsDir));
    expect(nonZero.status).toBe(503);
    expect(nonZero.body.code).toBe('PRE_ENQUEUE_CURSOR_NONZERO');
    expect(mock.sendPromptCalls).toHaveLength(0);
    expect(mock.killSessionMock).toHaveBeenCalledWith(SESSION_1, {
      requireZeroAttaches: true,
    });
    expect(
      (await authed(app, 'get', `/session/${SESSION_1}/turns/${ATTEMPT_1}`))
        .status,
    ).toBe(404);

    // modelApplied: false fails closed (422), cleans orphan, and rolls back claim.
    mock.setLastEventId(0);
    mock.killSessionMock.mockClear();
    mock.setSpawnOverrides({ modelApplied: false });
    const badModel = await postBootstrap(app, wsDir, makeBody(wsDir));
    expect(badModel.status).toBe(422);
    expect(badModel.body.code).toBe('MODEL_APPLY_FAILED');
    expect(mock.sendPromptCalls).toHaveLength(0);
    expect(mock.killSessionMock).toHaveBeenCalledWith(SESSION_1, {
      requireZeroAttaches: true,
    });
    expect(
      (await authed(app, 'get', `/session/${SESSION_1}/turns/${ATTEMPT_1}`))
        .status,
    ).toBe(404);

    // sourcePersisted: false or non-default sourceType fails closed (503) and cleans orphan.
    mock.killSessionMock.mockClear();
    mock.setSpawnOverrides({ sourcePersisted: false });
    const badPersist = await postBootstrap(app, wsDir, makeBody(wsDir));
    expect(badPersist.status).toBe(503);
    expect(badPersist.body.code).toBe('SOURCE_PERSISTENCE_FAILED');
    expect(mock.sendPromptCalls).toHaveLength(0);
    expect(mock.killSessionMock).toHaveBeenCalledTimes(1);

    mock.killSessionMock.mockClear();
    mock.setSpawnOverrides({ sourcePersisted: true, sourceType: 'channel' });
    const badSource = await postBootstrap(app, wsDir, makeBody(wsDir));
    expect(badSource.status).toBe(503);
    expect(badSource.body.code).toBe('SOURCE_PERSISTENCE_FAILED');
    expect(mock.killSessionMock).toHaveBeenCalledTimes(1);
    mock.setSpawnOverrides(undefined);

    // Spawn throw cleans orphan unless pre-spawn conflict (RequestedSessionIdRejectedError).
    mock.killSessionMock.mockClear();
    mock.setSpawnError(new Error('approval_mode_failed_after_source_persist'));
    const postSpawnThrow = await postBootstrap(app, wsDir, makeBody(wsDir));
    expect(postSpawnThrow.status).toBeGreaterThanOrEqual(500);
    expect(mock.killSessionMock).toHaveBeenCalledWith(SESSION_1, {
      requireZeroAttaches: true,
    });

    mock.killSessionMock.mockClear();
    mock.setSpawnError(
      new RequestedSessionIdRejectedError('session_id_conflict', SESSION_2),
    );
    const preSpawnConflict = await postBootstrap(
      app,
      wsDir,
      makeBody(wsDir, { sessionId: SESSION_2, promptAttemptId: ATTEMPT_2 }),
    );
    expect(preSpawnConflict.status).toBe(409);
    expect(mock.killSessionMock).not.toHaveBeenCalled();
    mock.setSpawnError(undefined);

    // GET recovery enforces primary-listener Bearer auth (401 unauth, 403 non-primary).
    const okPost = await postBootstrap(app, wsDir, makeBody(wsDir));
    expect(okPost.status).toBe(202);
    const unauthGet = await request(app)
      .get(`/session/${SESSION_1}/turns/${ATTEMPT_1}`)
      .set('Host', '127.0.0.1:0');
    expect(unauthGet.status).toBe(401);

    const directApp = express();
    directApp.use(express.json());
    const archiveCoordinator = new SessionArchiveCoordinator();
    const admission = createRequestedSessionIdAdmission({
      archiveCoordinator,
      getBridges: () => [primary.bridge, wsRuntime.bridge],
      getPersistenceTargets: () => [],
    });
    let enforceAuth = true;
    directApp.use(
      bearerAuth({
        isOpen: () => !enforceAuth,
        verify: (token) => token === STANDBY_TEST_TOKEN,
      }),
    );
    const handle = registerBootstrapAndPromptRoutes(directApp, {
      workspaceRegistry: registry,
      archiveCoordinator,
      requestedSessionIdAdmission: admission,
      sendBridgeError: (res, err) => {
        res.status(500).json({ error: String(err) });
      },
    });
    directApp.get(
      '/session/:id/turns/:promptId',
      handle.handleFusedAttemptTurnLookup,
      (_req, res) => {
        res.status(404).json({ code: 'fallthrough' });
      },
    );
    const primarySrv = http.createServer(directApp);
    await new Promise<void>((r) => primarySrv.listen(0, '127.0.0.1', r));
    servers.push(primarySrv);
    const seeded = await request(primarySrv)
      .post(`/workspaces/${encodeURIComponent(wsDir)}/bootstrap-and-prompt`)
      .set('Authorization', `Bearer ${STANDBY_TEST_TOKEN}`)
      .send(
        makeBody(wsDir, { sessionId: SESSION_2, promptAttemptId: ATTEMPT_2 }),
      );
    expect(seeded.status).toBe(202);

    // Non-primary listener -> 403 FORBIDDEN on fused recovery GET even when authenticated.
    const lanSrv = http.createServer(directApp);
    tagListener(lanSrv, { kind: 'local-control', authority: '127.0.0.1:0' });
    await new Promise<void>((r) => lanSrv.listen(0, '127.0.0.1', r));
    servers.push(lanSrv);
    const lanGet = await request(lanSrv)
      .get(`/session/${SESSION_2}/turns/${ATTEMPT_2}`)
      .set('Authorization', `Bearer ${STANDBY_TEST_TOKEN}`);
    expect(lanGet.status).toBe(403);
    expect(lanGet.body.code).toBe('FORBIDDEN');

    // Open-loopback unauthenticated primary listener -> 401 UNAUTHORIZED on fused recovery GET,
    // while unknown attempt still falls through untouched!
    enforceAuth = false;
    const unauthDirect = await request(primarySrv).get(
      `/session/${SESSION_2}/turns/${ATTEMPT_2}`,
    );
    expect(unauthDirect.status).toBe(401);
    expect(unauthDirect.body.code).toBe('UNAUTHORIZED');
    const fallthrough = await request(primarySrv).get(
      `/session/${SESSION_2}/turns/99999999-9999-4999-8999-999999999999`,
    );
    expect(fallthrough.status).toBe(404);
    expect(fallthrough.body.code).toBe('fallthrough');
  });

  it('aborts before prompt admission, deletes orphan session, and releases claim when client disconnects during spawnOrAttach', async () => {
    const primaryDir = dirs.makeDir('bp-disc-primary-');
    const wsDir = dirs.makeDir('bp-disc-ws-');
    const wsRuntime = makeStandbyRuntime(wsDir, {
      primary: false,
      trusted: true,
    });
    const mock = attachMockBridge(wsRuntime);

    const spawnEntered = deferred();
    const spawnGate = deferred();
    mock.setSpawnGate(spawnGate.promise, spawnEntered.resolve);

    const { app, registry, primary } = makeStandbyServeApp(primaryDir);
    attachMockBridge(primary);
    registry.add(wsRuntime);

    const server = http.createServer(app);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    servers.push(server);
    const port = (server.address() as { port: number }).port;

    const payload = JSON.stringify(makeBody(wsDir));
    const clientClosed = deferred();
    const clientReq = http.request({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path: `/workspaces/${encodeURIComponent(wsDir)}/bootstrap-and-prompt`,
      headers: {
        Host: '127.0.0.1:0',
        Authorization: `Bearer ${STANDBY_TEST_TOKEN}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
    });
    clientReq.on('error', () => clientClosed.resolve());
    clientReq.on('close', () => clientClosed.resolve());
    clientReq.end(payload);

    await spawnEntered.promise;
    // Disconnect HTTP client while spawnOrAttach is still blocked.
    clientReq.destroy();
    await clientClosed.promise;
    await new Promise((r) => setTimeout(r, 25));

    // Unblock spawnOrAttach and wait for orphan cleanup + claim rollback.
    mock.setSpawnGate(undefined);
    spawnGate.resolve();
    await vi.waitFor(() => {
      expect(mock.killSessionMock).toHaveBeenCalledWith(SESSION_1, {
        requireZeroAttaches: true,
      });
    });
    expect(mock.sendPromptCalls).toHaveLength(0);

    // Re-submitting the same promptAttemptId succeeds cleanly (no stuck claim).
    const retryRes = await postBootstrap(app, wsDir, makeBody(wsDir));
    expect(retryRes.status).toBe(202);
    expect(retryRes.body.sessionId).toBe(SESSION_1);
    expect(retryRes.body.promptAttemptId).toBe(ATTEMPT_1);
    expect(mock.sendPromptCalls).toHaveLength(1);
  });

  it('canonicalizes symlink aliases and trailing slashes while rejecting unregistered directories', async () => {
    const primaryDir = dirs.makeDir('bp-canon-primary-');
    const wsDir = dirs.makeDir('bp-canon-ws-');
    const aliasDir = path.join(dirs.makeDir('bp-canon-alias-'), 'ws-link');
    fs.symlinkSync(wsDir, aliasDir, 'dir');
    const unregisteredDir = dirs.makeDir('bp-canon-unreg-');

    const { app, registry, primary } = makeStandbyServeApp(primaryDir);
    attachMockBridge(primary);
    const wsRuntime = makeStandbyRuntime(wsDir, {
      primary: false,
      trusted: true,
    });
    attachMockBridge(wsRuntime);
    registry.add(wsRuntime);

    const aliasRes = await postBootstrap(
      app,
      aliasDir,
      makeBody(aliasDir, { sessionId: SESSION_1, promptAttemptId: ATTEMPT_1 }),
    );
    expect(aliasRes.status).toBe(202);

    const slashRes = await postBootstrap(
      app,
      `${wsDir}/`,
      makeBody(`${wsDir}/`, {
        sessionId: SESSION_2,
        promptAttemptId: ATTEMPT_2,
      }),
    );
    expect(slashRes.status).toBe(202);

    const unregRes = await postBootstrap(
      app,
      unregisteredDir,
      makeBody(unregisteredDir, {
        sessionId: SESSION_3,
        promptAttemptId: ATTEMPT_3,
      }),
    );
    expect([unregRes.status, unregRes.body.code]).toEqual([
      400,
      'workspace_mismatch',
    ]);
  });

  it.skipIf(process.platform === 'win32')(
    'translates Windows-shaped sandbox paths before normalization and preserves traversal/containment guards',
    async () => {
      const { app, registry, primary } = makeStandbyServeApp(
        dirs.makeDir('bp-win-primary-'),
      );
      attachMockBridge(primary);

      vi.stubEnv('SANDBOX', 'qwen-code-sandbox-0');
      _setSandboxMountExistsForTest(
        (p) => p === '/c/work/ws' || p === '/c/work/other',
      );
      try {
        const res = await postBootstrap(
          app,
          'C:\\work\\ws',
          makeBody('C:\\work\\ws'),
        );
        expect([res.status, res.body.code]).toEqual([
          400,
          'workspace_mismatch',
        ]);

        const winRuntime = makeStandbyRuntime('/c/work/ws', {
          primary: false,
          trusted: false,
        });
        attachMockBridge(winRuntime);
        registry.add(winRuntime);
        const matched = await postBootstrap(
          app,
          'C:\\work\\ws',
          makeBody('C:\\work\\ws', {
            sessionId: SESSION_2,
            promptAttemptId: ATTEMPT_2,
          }),
        );
        expect([matched.status, matched.body.code]).toEqual([
          403,
          'untrusted_workspace',
        ]);

        const trav = await postBootstrap(
          app,
          'C:\\work\\ws',
          makeBody('C:\\work\\ws\\..\\other'),
        );
        expect([trav.status, trav.body.code]).toEqual([
          400,
          'invalid_working_dir',
        ]);

        const outside = await postBootstrap(
          app,
          'C:\\work\\ws',
          makeBody('C:\\work\\other'),
        );
        expect([outside.status, outside.body.code]).toEqual([
          403,
          'containment_violation',
        ]);
      } finally {
        vi.unstubAllEnvs();
        _setSandboxMountExistsForTest(undefined);
      }
    },
  );
});
