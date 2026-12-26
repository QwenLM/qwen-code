/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  RequestedSessionIdRejectedError,
  SessionNotFoundError,
} from '@qwen-code/acp-bridge/bridgeErrors';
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
import {
  awaitBootstrapCoordinator,
  ZERO_CONFIG_DIGEST,
} from './bootstrap-coordinator-client.js';

const DIGEST_A = 'a'.repeat(64);
const DIGEST_B = 'b'.repeat(64);
const SESSION_1 = '11111111-1111-4111-8111-111111111111';
const SESSION_2 = '22222222-2222-4222-8222-222222222222';
const ATTEMPT_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ATTEMPT_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const dirs = createTempDirTracker();
const servers: http.Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers
      .splice(0)
      .map((srv) => new Promise<void>((resolve) => srv.close(() => resolve()))),
  );
  dirs.cleanup();
});

async function startLoopbackServer(
  handler: http.RequestListener,
): Promise<{ server: http.Server; port: number }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  return { server, port: (server.address() as AddressInfo).port };
}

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
    expectedConfigDigest: DIGEST_A,
    bootstrapWaitMs: 100,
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
  it('returns 202 Accepted JSON with READY coordinator, distinct promptId, lastEventId "0", and real t3/t4 without waiting for first token', async () => {
    const primaryDir = dirs.makeDir('bp-primary-');
    const wsDir = dirs.makeDir('bp-ws-');
    const subDir = path.join(wsDir, 'sub');
    fs.mkdirSync(subDir);

    let capturedUrl: string | undefined;
    let capturedAuth: string | undefined;
    const { port } = await startLoopbackServer((req, res) => {
      capturedUrl = req.url;
      capturedAuth = req.headers.authorization;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ state: 'READY' }));
    });

    const { app, registry, primary } = makeStandbyServeApp(primaryDir, {
      daemonEnv: {
        ...process.env,
        QWEN_BOOTSTRAP_COORDINATOR_PORT: String(port),
        QWEN_BOOTSTRAP_COORDINATOR_TOKEN: 'coord-secret',
      },
    });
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
    expect(capturedAuth).toBe('Bearer coord-secret');
    // Must pass :workspace (wsDir), NEVER workingDir (subDir)!
    const parsedUrl = new URL(capturedUrl!, `http://127.0.0.1:${port}`);
    expect(parsedUrl.pathname).toBe('/internal/bootstrap/await');
    expect(parsedUrl.searchParams.get('workspaceCwd')).toBe(wsDir);
    expect(parsedUrl.searchParams.get('expectedConfigDigest')).toBe(DIGEST_A);
    expect(parsedUrl.searchParams.get('timeoutMs')).toBe('100');

    expect(res.body).toMatchObject({
      sessionId: SESSION_1,
      promptAttemptId: ATTEMPT_1,
      clientId: 'client-daemon-1',
      lastEventId: '0',
      eventEpoch: 'epoch-test-1',
      bootstrapHit: true,
      observedModel: 'qwen3-coder-plus',
      observedMode: 'yolo',
      sourceType: 'default',
      sourcePersisted: true,
      t4_llm_request_sent_ms: fakeT4,
    });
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

  it('falls back to O_NOFOLLOW disk receipt on SKIPPED/TIMEOUT/redirect, supports custom receipt path, rejects symlinks, and returns 409 on mismatch', async () => {
    const primaryDir = dirs.makeDir('bp-fb-primary-');
    const wsDir = dirs.makeDir('bp-fb-ws-');
    const outsideDir = dirs.makeDir('bp-fb-out-');
    const customRel = 'meta/receipt.json';
    fs.mkdirSync(path.join(wsDir, 'meta'));
    fs.writeFileSync(
      path.join(wsDir, customRel),
      JSON.stringify({ configurationDigest: DIGEST_A }),
    );

    // Redirect must be rejected (redirect: 'error') and fall through to disk receipt!
    const { port } = await startLoopbackServer((_req, res) => {
      res.writeHead(302, { Location: 'http://127.0.0.1:9999/evil' });
      res.end();
    });

    const { app, registry, primary } = makeStandbyServeApp(primaryDir, {
      daemonEnv: {
        ...process.env,
        QWEN_BOOTSTRAP_COORDINATOR_PORT: String(port),
        QWEN_BOOTSTRAP_RECEIPT_REL_PATH: customRel,
      },
    });
    attachMockBridge(primary);
    const wsRuntime = makeStandbyRuntime(wsDir, {
      primary: false,
      trusted: true,
    });
    attachMockBridge(wsRuntime);
    registry.add(wsRuntime);

    const okRes = await postBootstrap(app, wsDir, makeBody(wsDir));
    expect(okRes.status).toBe(202);
    expect(okRes.body.bootstrapHit).toBe(false);

    // Mismatch against receipt returns 409 BOOTSTRAP_DIGEST_MISMATCH with actualConfigDigest.
    const mismatchRes = await postBootstrap(
      app,
      wsDir,
      makeBody(wsDir, {
        sessionId: SESSION_2,
        promptAttemptId: ATTEMPT_2,
        expectedConfigDigest: DIGEST_B,
      }),
    );
    expect(mismatchRes.status).toBe(409);
    expect(mismatchRes.body).toMatchObject({
      code: 'BOOTSTRAP_DIGEST_MISMATCH',
      actualConfigDigest: DIGEST_A,
    });

    // Replace receipt with a symlink outside workspace -> O_NOFOLLOW must reject with zero digest!
    const outsideReceipt = path.join(outsideDir, 'receipt.json');
    fs.writeFileSync(
      outsideReceipt,
      JSON.stringify({ configurationDigest: DIGEST_B }),
    );
    fs.unlinkSync(path.join(wsDir, customRel));
    fs.symlinkSync(outsideReceipt, path.join(wsDir, customRel));

    const symlinkRes = await postBootstrap(
      app,
      wsDir,
      makeBody(wsDir, {
        sessionId: SESSION_2,
        promptAttemptId: ATTEMPT_2,
        expectedConfigDigest: DIGEST_B,
      }),
    );
    expect(symlinkRes.status).toBe(409);
    expect(symlinkRes.body).toMatchObject({
      code: 'BOOTSTRAP_DIGEST_MISMATCH',
      actualConfigDigest: ZERO_CONFIG_DIGEST,
    });

    // Coordinator explicit MISMATCH returns coordinator's actualConfigDigest directly.
    const { port: mismatchPort } = await startLoopbackServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ state: 'MISMATCH', actualConfigDigest: DIGEST_A }),
      );
    });
    const app2 = makeStandbyServeApp(primaryDir, {
      daemonEnv: {
        ...process.env,
        QWEN_BOOTSTRAP_COORDINATOR_PORT: String(mismatchPort),
      },
    });
    const m2 = await postBootstrap(
      app2.app,
      wsDir,
      makeBody(wsDir, { expectedConfigDigest: DIGEST_B }),
    );
    expect(m2.status).toBe(409);
    expect(m2.body).toMatchObject({
      code: 'BOOTSTRAP_DIGEST_MISMATCH',
      actualConfigDigest: DIGEST_A,
    });
  });

  it('enforces ATTEMPT_IN_FLIGHT, SESSION_ALREADY_EXISTS, in-flight GET await (never 404), rollback to 404, and trust/draining fail-closed', async () => {
    const primaryDir = dirs.makeDir('bp-conc-primary-');
    const wsDir = dirs.makeDir('bp-conc-ws-');
    const { app, registry, primary } = makeStandbyServeApp(primaryDir, {
      awaitBootstrap: async () => ({ ok: true, bootstrapHit: true }),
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

    // Pre-admission spawn failure rolls back attempt so GET returns 404 (not 409!).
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

  it('rejects validation errors (400), containment escapes & untrusted workspaces (403), and unmounted standard mode (404)', async () => {
    const primaryDir = dirs.makeDir('bp-val-primary-');
    const wsDir = dirs.makeDir('bp-val-ws-');
    const outsideDir = dirs.makeDir('bp-val-outside-');

    // Standard non-standby mode must NOT mount the route (404).
    const std = makeStandbyServeApp(primaryDir, {}, { standbyOnly: false });
    const notMounted = await postBootstrap(
      std.app,
      primaryDir,
      makeBody(primaryDir),
    );
    expect(notMounted.status).toBe(404);

    const { app, registry } = makeStandbyServeApp(primaryDir, {
      awaitBootstrap: async () => ({ ok: true, bootstrapHit: true }),
    });
    const untrustedRuntime = makeStandbyRuntime(wsDir, {
      primary: false,
      trusted: false,
    });
    attachMockBridge(untrustedRuntime);
    registry.add(untrustedRuntime);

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
      makeBody(wsDir, { expectedConfigDigest: 'ABCD'.repeat(16) }),
      makeBody(wsDir, { bootstrapWaitMs: 301 }),
      makeBody(wsDir, { bootstrapWaitMs: -1 }),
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

  it('enforces pre-enqueue cursor 0, sourcePersisted, post-spawn orphan cleanup, trust-gated disk fallback, and primary-listener auth on GET recovery', async () => {
    const primaryDir = dirs.makeDir('bp-hard-primary-');
    const wsDir = dirs.makeDir('bp-hard-ws-');
    const unregisteredDir = dirs.makeDir('bp-hard-unreg-');
    fs.mkdirSync(path.join(unregisteredDir, '.qwen'));
    fs.writeFileSync(
      path.join(unregisteredDir, '.qwen/configuration-receipt.json'),
      JSON.stringify({ configurationDigest: DIGEST_A }),
    );

    const { app, registry, primary } = makeStandbyServeApp(primaryDir, {
      awaitBootstrap: async () => ({ ok: true, bootstrapHit: true }),
    });
    attachMockBridge(primary);
    const wsRuntime = makeStandbyRuntime(wsDir, {
      primary: false,
      trusted: true,
    });
    const mock = attachMockBridge(wsRuntime);
    registry.add(wsRuntime);

    // Fix 1: non-zero pre-enqueue cursor fails closed (503), cleans orphan, never enqueues.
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

    // Fix 4: sourcePersisted: false or non-default sourceType fails closed (503) and cleans orphan.
    mock.setLastEventId(0);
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

    // Fix 5: spawn throw cleans orphan unless pre-spawn conflict (RequestedSessionIdRejectedError).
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

    // Fix 3: disk receipt fallback fails closed with ZERO_CONFIG_DIGEST (never leaking disk
    // digest DIGEST_A) for unregistered or untrusted workspaces on both MISMATCH and SKIPPED.
    const { port: badCoordPort } = await startLoopbackServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const state = req.url?.includes(DIGEST_A) ? 'SKIPPED' : 'MISMATCH';
      res.end(JSON.stringify({ state }));
    });
    const appNoDisk = makeStandbyServeApp(primaryDir, {
      daemonEnv: { QWEN_BOOTSTRAP_COORDINATOR_PORT: String(badCoordPort) },
    });
    const unregRes = await postBootstrap(
      appNoDisk.app,
      unregisteredDir,
      makeBody(unregisteredDir, { expectedConfigDigest: DIGEST_B }),
    );
    expect(unregRes.status).toBe(409);
    expect(unregRes.body).toMatchObject({
      code: 'BOOTSTRAP_DIGEST_MISMATCH',
      actualConfigDigest: ZERO_CONFIG_DIGEST,
    });
    const unregSkipped = await postBootstrap(
      appNoDisk.app,
      unregisteredDir,
      makeBody(unregisteredDir, { expectedConfigDigest: DIGEST_A }),
    );
    expect(unregSkipped.status).toBe(409);
    expect(unregSkipped.body).toMatchObject({
      code: 'BOOTSTRAP_DIGEST_MISMATCH',
      actualConfigDigest: ZERO_CONFIG_DIGEST,
    });

    // Fix 2: GET recovery enforces primary-listener Bearer auth (401 unauth, 403 non-primary).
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
      awaitBootstrap: async () => ({ ok: true, bootstrapHit: true }),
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

  it('forwards deferMcpDiscovery to spawnOrAttach and rejects non-boolean values', async () => {
    const primaryDir = dirs.makeDir('bp-defer-p-');
    const wsDir = dirs.makeDir('bp-defer-w-');
    const { port } = await startLoopbackServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ state: 'READY' }));
    });
    const { app, registry, primary } = makeStandbyServeApp(primaryDir, {
      daemonEnv: {
        ...process.env,
        QWEN_BOOTSTRAP_COORDINATOR_PORT: String(port),
      },
    });
    attachMockBridge(primary);
    const wsRuntime = makeStandbyRuntime(wsDir, {
      primary: false,
      trusted: true,
    });
    const wsCtrl = attachMockBridge(wsRuntime);
    registry.add(wsRuntime);

    const bad = await postBootstrap(
      app,
      wsDir,
      makeBody(wsDir, { deferMcpDiscovery: 'true' }),
    );
    expect(bad.status).toBe(400);

    const ok = await postBootstrap(
      app,
      wsDir,
      makeBody(wsDir, { deferMcpDiscovery: true }),
    );
    expect(ok.status).toBe(202);
    expect(wsCtrl.spawnCalls[0]?.deferMcpDiscovery).toBe(true);
  });

  it('enforces 64 KiB cap, timeout fallback, and caller abort over node:http loopback', async () => {
    const primaryDir = dirs.makeDir('bp-http-p-');
    const wsDir = dirs.makeDir('bp-http-w-');
    fs.mkdirSync(path.join(wsDir, '.qwen'));
    fs.writeFileSync(
      path.join(wsDir, '.qwen', 'configuration-receipt.json'),
      JSON.stringify({ configurationDigest: DIGEST_A }),
    );
    const { registry } = makeStandbyServeApp(primaryDir);
    const wsRuntime = makeStandbyRuntime(wsDir, {
      primary: false,
      trusted: true,
    });
    registry.add(wsRuntime);

    // 1. Oversized (> 64 KiB) streamed body without Content-Length -> falls back to disk receipt.
    const { port: bigPort } = await startLoopbackServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ state: 'READY', pad: 'x'.repeat(70 * 1024) }));
    });
    const bigRes = await awaitBootstrapCoordinator({
      workspaceCwd: wsDir,
      expectedConfigDigest: DIGEST_A,
      bootstrapWaitMs: 50,
      workspaceRegistry: registry,
      env: { QWEN_BOOTSTRAP_COORDINATOR_PORT: String(bigPort) },
    });
    expect(bigRes).toEqual({ ok: true, bootstrapHit: false });

    // 2. Stalled coordinator -> hits bounded http timeout (waitMs + 250ms) and falls back.
    const openResponses: http.ServerResponse[] = [];
    const { port: slowPort } = await startLoopbackServer((_req, res) => {
      openResponses.push(res);
    });
    try {
      const slowRes = await awaitBootstrapCoordinator({
        workspaceCwd: wsDir,
        expectedConfigDigest: DIGEST_A,
        bootstrapWaitMs: 0,
        workspaceRegistry: registry,
        env: { QWEN_BOOTSTRAP_COORDINATOR_PORT: String(slowPort) },
      });
      expect(slowRes).toEqual({ ok: true, bootstrapHit: false });

      // 3. Caller AbortSignal aborts immediately while coordinator stalls.
      const ac = new AbortController();
      setTimeout(() => ac.abort(new Error('client-abort')), 15);
      await expect(
        awaitBootstrapCoordinator({
          workspaceCwd: wsDir,
          expectedConfigDigest: DIGEST_A,
          bootstrapWaitMs: 300,
          workspaceRegistry: registry,
          env: { QWEN_BOOTSTRAP_COORDINATOR_PORT: String(slowPort) },
          signal: ac.signal,
        }),
      ).rejects.toThrow('client-abort');
    } finally {
      for (const r of openResponses) r.destroy();
    }
  });
});
