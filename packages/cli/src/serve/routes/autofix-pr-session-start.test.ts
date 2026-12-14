/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express, { type RequestHandler } from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import {
  PromptQueueFullError,
  SessionNotFoundError,
  type AcpSessionBridge,
} from '../acp-session-bridge.js';
import { sendBridgeError } from '../server/error-response.js';
import { SessionArchiveCoordinator } from '../server/session-archive.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceGenerationGuard,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  buildAutofixPrStartCommand,
  parseAutofixPrUrl,
  registerAutofixPrSessionStartRoutes,
} from './autofix-pr-session-start.js';

const SESSION_A = '11111111-1111-4111-8111-111111111111';
const SESSION_B = '22222222-2222-4222-8222-222222222222';
const SESSION_MISSING = '33333333-3333-4333-8333-333333333333';

function makeRuntime(opts: {
  workspaceId: string;
  workspaceCwd: string;
  primary: boolean;
  trusted: boolean;
  provenance?: 'live-conversation';
  liveSessionIds?: string[];
  generationGuard?: WorkspaceGenerationGuard;
  sendPromptImpl?: AcpSessionBridge['sendPrompt'];
}): {
  runtime: WorkspaceRuntime;
  sendPrompt: ReturnType<typeof vi.fn>;
} {
  const liveSet = new Set(opts.liveSessionIds ?? []);
  const sendPrompt = vi.fn(
    opts.sendPromptImpl ??
      (async (_sessionId, _req, _signal, callOpts) => {
        callOpts?.onPromptAdmitted?.();
        return { stopReason: 'end_turn' as const };
      }),
  );
  const bridge = {
    getSessionSummary: vi.fn((id: string) => {
      if (!liveSet.has(id)) throw new SessionNotFoundError(id);
      return { sessionId: id };
    }),
    listSessions: vi.fn(() => [...liveSet].map((sessionId) => ({ sessionId }))),
    getSessionLastEventId: vi.fn(() => 7),
    getSessionEventEpoch: vi.fn(() => 'epoch-1'),
    sendPrompt,
  } as unknown as AcpSessionBridge;

  const runtime = {
    workspaceId: opts.workspaceId,
    workspaceCwd: opts.workspaceCwd,
    primary: opts.primary,
    trusted: opts.trusted,
    ...(opts.provenance ? { provenance: opts.provenance } : {}),
    bridge,
    generationGuard: opts.generationGuard ?? createWorkspaceGenerationGuard(),
  } as unknown as WorkspaceRuntime;

  return { runtime, sendPrompt };
}

function makeApp(
  runtimes: WorkspaceRuntime[],
  extra: { dedupeWindowMs?: number; now?: () => number } = {},
) {
  const app = express();
  app.use(express.json());
  const registry = createWorkspaceRegistry(runtimes);
  const archiveCoordinator = new SessionArchiveCoordinator();
  const mutate = (): RequestHandler => (_req, _res, next) => next();
  registerAutofixPrSessionStartRoutes(app, {
    workspaceRegistry: registry,
    archiveCoordinator,
    mutate,
    sendBridgeError,
    ...extra,
  });
  return { app, registry, archiveCoordinator };
}

describe('autofix-pr session start helpers', () => {
  it('parses and normalizes valid PR URLs and rejects malformed or credentialed URLs', () => {
    expect(
      parseAutofixPrUrl('https://GitHub.com/QwenLM/qwen-code/pull/42/files'),
    ).toEqual({
      prUrl: 'https://github.com/QwenLM/qwen-code/pull/42',
      host: 'github.com',
      owner: 'QwenLM',
      repo: 'qwen-code',
      prNumber: 42,
    });
    expect(
      parseAutofixPrUrl('https://user:pass@github.com/o/r/pull/1'),
    ).toBeNull();
    expect(parseAutofixPrUrl('javascript:alert(1)')).toBeNull();
    expect(parseAutofixPrUrl('https://github.com/o/r/issues/1')).toBeNull();
    expect(
      parseAutofixPrUrl('https://github.com/o/r/pull/1\n--yes'),
    ).toBeNull();
    expect(parseAutofixPrUrl('https://github.com/-bad/r/pull/1')).toBeNull();
    expect(parseAutofixPrUrl('https://github.com/o/../pull/1')).toBeNull();
  });

  it('builds canonical /autofix-pr commands for every mode and sanitizes instructions', () => {
    expect(
      buildAutofixPrStartCommand({
        prUrl: 'https://github.com/o/r/pull/10',
        mode: 'auto',
        autonomous: true,
        auditOnStart: true,
        instructions: '  keep\npublic\tAPI\u200b intact  ',
      }),
    ).toBe(
      '/autofix-pr https://github.com/o/r/pull/10 --auto-workspace --watch --autonomous --audit-on-start -- keep public API intact',
    );
    expect(
      buildAutofixPrStartCommand({
        prUrl: 'https://github.com/o/r/pull/11',
        mode: 'in_place',
      }),
    ).toBe('/autofix-pr https://github.com/o/r/pull/11 --in-place --watch');
    expect(
      buildAutofixPrStartCommand({
        prUrl: 'https://github.com/o/r/pull/12',
        mode: 'worktree',
      }),
    ).toBe('/autofix-pr https://github.com/o/r/pull/12 --watch');
  });
});

describe('POST /workspaces/:workspace/sessions/:sessionId/autofix-pr/start & /sessions/:sessionId/autofix-pr/start', () => {
  it('admits non-preemptive start in selected trusted runtime and supports multi-PR concurrency', async () => {
    const primary = makeRuntime({
      workspaceId: 'ws-primary',
      workspaceCwd: '/repo/primary',
      primary: true,
      trusted: true,
      liveSessionIds: [SESSION_A],
    });
    const secondary = makeRuntime({
      workspaceId: 'ws-secondary',
      workspaceCwd: '/repo/secondary',
      primary: false,
      trusted: true,
      liveSessionIds: [SESSION_B],
    });
    const { app } = makeApp([primary.runtime, secondary.runtime]);

    const [res1, res2] = await Promise.all([
      request(app)
        .post(`/workspaces/ws-secondary/sessions/${SESSION_B}/autofix-pr/start`)
        .send({
          prUrl: 'https://github.com/o/r/pull/101',
          prNumber: 101,
          mode: 'auto',
          autonomous: true,
        }),
      request(app)
        .post(`/workspaces/ws-secondary/sessions/${SESSION_B}/autofix-pr/start`)
        .send({
          prUrl: 'https://github.com/o/r/pull/102',
          mode: 'worktree',
          auditOnStart: true,
          instructions: 'focus on CI',
        }),
    ]);

    expect(res1.status).toBe(200);
    expect(res1.body).toMatchObject({
      ok: true,
      sessionId: SESSION_B,
      prUrl: 'https://github.com/o/r/pull/101',
      prNumber: 101,
      command:
        '/autofix-pr https://github.com/o/r/pull/101 --auto-workspace --watch --autonomous',
      admitted: true,
    });
    expect(res1.body.deduplicated).toBeUndefined();

    expect(res2.status).toBe(200);
    expect(res2.body).toMatchObject({
      ok: true,
      sessionId: SESSION_B,
      prUrl: 'https://github.com/o/r/pull/102',
      command:
        '/autofix-pr https://github.com/o/r/pull/102 --watch --audit-on-start -- focus on CI',
      admitted: true,
    });

    // Both enqueued on secondary runtime; primary runtime was never touched.
    expect(secondary.sendPrompt).toHaveBeenCalledTimes(2);
    expect(primary.sendPrompt).not.toHaveBeenCalled();
  });

  it('deduplicates rapid duplicate clicks within sliding window and re-admits after window expires', async () => {
    let clock = 1_000_000;
    const rt = makeRuntime({
      workspaceId: 'ws-a',
      workspaceCwd: '/repo/a',
      primary: true,
      trusted: true,
      liveSessionIds: [SESSION_A],
    });
    const { app } = makeApp([rt.runtime], {
      dedupeWindowMs: 10_000,
      now: () => clock,
    });

    const first = await request(app)
      .post(`/workspaces/ws-a/sessions/${SESSION_A}/autofix-pr/start`)
      .send({ prUrl: 'https://github.com/o/r/pull/55', autonomous: true });
    expect(first.status).toBe(200);
    expect(first.body.deduplicated).toBeUndefined();

    clock += 3_000;
    const dup = await request(app)
      .post(`/workspaces/ws-a/sessions/${SESSION_A}/autofix-pr/start`)
      .send({ prUrl: 'https://github.com/o/r/pull/55', autonomous: true });
    expect(dup.status).toBe(200);
    expect(dup.body).toMatchObject({
      ok: true,
      admitted: true,
      deduplicated: true,
      promptId: first.body.promptId,
    });
    expect(rt.sendPrompt).toHaveBeenCalledTimes(1);

    clock += 11_000;
    const afterExpiry = await request(app)
      .post(`/workspaces/ws-a/sessions/${SESSION_A}/autofix-pr/start`)
      .send({ prUrl: 'https://github.com/o/r/pull/55', autonomous: true });
    expect(afterExpiry.status).toBe(200);
    expect(afterExpiry.body.deduplicated).toBeUndefined();
    expect(afterExpiry.body.promptId).not.toBe(first.body.promptId);
    expect(rt.sendPrompt).toHaveBeenCalledTimes(2);
  });

  it('honors explicit Idempotency-Key header and rolls back sliding window on queue-full failure', async () => {
    let failNext = true;
    const rt = makeRuntime({
      workspaceId: 'ws-a',
      workspaceCwd: '/repo/a',
      primary: true,
      trusted: true,
      liveSessionIds: [SESSION_A],
      sendPromptImpl: (() => {
        if (failNext) {
          failNext = false;
          throw new PromptQueueFullError(1, 1, SESSION_A);
        }
        return Promise.resolve({ stopReason: 'end_turn' as const });
      }) as AcpSessionBridge['sendPrompt'],
    });
    const { app } = makeApp([rt.runtime]);

    // First attempt fails with 503 queue full -> sliding window entry released.
    const failed = await request(app)
      .post(`/sessions/${SESSION_A}/autofix-pr/start`)
      .send({ prUrl: 'https://github.com/o/r/pull/70' });
    expect(failed.status).toBe(503);
    expect(failed.body.code).toBe('prompt_queue_full');

    // Immediate retry succeeds instead of being stuck deduplicated.
    const retried = await request(app)
      .post(`/sessions/${SESSION_A}/autofix-pr/start`)
      .send({ prUrl: 'https://github.com/o/r/pull/70' });
    expect(retried.status).toBe(200);
    expect(retried.body.deduplicated).toBeUndefined();

    // Explicit Idempotency-Key deduplicates across requests.
    const h1 = await request(app)
      .post(`/sessions/${SESSION_A}/autofix-pr/start`)
      .set('Idempotency-Key', 'click-71-abc')
      .send({ prUrl: 'https://github.com/o/r/pull/71' });
    const h2 = await request(app)
      .post(`/sessions/${SESSION_A}/autofix-pr/start`)
      .set('Idempotency-Key', 'click-71-abc')
      .send({ prUrl: 'https://github.com/o/r/pull/71' });
    expect(h1.status).toBe(200);
    expect(h2.status).toBe(200);
    expect(h2.body.deduplicated).toBe(true);
    expect(h2.body.promptId).toBe(h1.body.promptId);
  });

  it('enforces strict zod schema, prNumber match, and workspace trust/ownership/generation boundaries without primary fallback', async () => {
    const primary = makeRuntime({
      workspaceId: 'ws-primary',
      workspaceCwd: '/repo/primary',
      primary: true,
      trusted: true,
      liveSessionIds: [SESSION_A],
    });
    const untrusted = makeRuntime({
      workspaceId: 'ws-untrusted',
      workspaceCwd: '/repo/untrusted',
      primary: false,
      trusted: false,
      liveSessionIds: [SESSION_B],
    });
    const guard = createWorkspaceGenerationGuard();
    const closing = makeRuntime({
      workspaceId: 'ws-closing',
      workspaceCwd: '/repo/closing',
      primary: false,
      trusted: true,
      liveSessionIds: ['44444444-4444-4444-8444-444444444444'],
      generationGuard: guard,
    });
    const { app, registry } = makeApp([
      primary.runtime,
      untrusted.runtime,
      closing.runtime,
    ]);

    // Strict zod rejects unknown keys.
    const extraField = await request(app)
      .post(`/workspaces/ws-primary/sessions/${SESSION_A}/autofix-pr/start`)
      .send({ prUrl: 'https://github.com/o/r/pull/1', forcePush: true });
    expect(extraField.status).toBe(400);

    // Mismatched prNumber rejected.
    const mismatch = await request(app)
      .post(`/workspaces/ws-primary/sessions/${SESSION_A}/autofix-pr/start`)
      .send({ prUrl: 'https://github.com/o/r/pull/1', prNumber: 2 });
    expect(mismatch.status).toBe(400);
    expect(mismatch.body.code).toBe('pr_number_mismatch');

    // Untrusted workspace rejected with 403.
    const untrustedRes = await request(app)
      .post(`/workspaces/ws-untrusted/sessions/${SESSION_B}/autofix-pr/start`)
      .send({ prUrl: 'https://github.com/o/r/pull/1' });
    expect(untrustedRes.status).toBe(403);

    // Cross-workspace session ownership conflict rejected with 409 (never routes to primary).
    const conflict = await request(app)
      .post(`/workspaces/ws-closing/sessions/${SESSION_A}/autofix-pr/start`)
      .send({ prUrl: 'https://github.com/o/r/pull/1' });
    expect(conflict.status).toBe(409);

    // Missing session in selected workspace returns 404 (never falls back to primary).
    const notFound = await request(app)
      .post(
        `/workspaces/ws-closing/sessions/${SESSION_MISSING}/autofix-pr/start`,
      )
      .send({ prUrl: 'https://github.com/o/r/pull/1' });
    expect(notFound.status).toBe(404);

    // Unqualified /sessions/:id also never falls back to primary for unknown session.
    const notFoundUnqualified = await request(app)
      .post(`/sessions/${SESSION_MISSING}/autofix-pr/start`)
      .send({ prUrl: 'https://github.com/o/r/pull/1' });
    expect(notFoundUnqualified.status).toBe(404);

    // Closed generation fails with 503 workspace_runtime_unavailable.
    guard.close();
    const closedGen = await request(app)
      .post(
        '/workspaces/ws-closing/sessions/44444444-4444-4444-8444-444444444444/autofix-pr/start',
      )
      .send({ prUrl: 'https://github.com/o/r/pull/1' });
    expect(closedGen.status).toBe(503);

    // Draining workspace fails with 503.
    const secondary2 = makeRuntime({
      workspaceId: 'ws-draining',
      workspaceCwd: '/repo/draining',
      primary: false,
      trusted: true,
      liveSessionIds: ['55555555-5555-4555-8555-555555555555'],
    });
    registry.add(secondary2.runtime);
    registry.beginDrain(secondary2.runtime);
    const drainingRes = await request(app)
      .post(
        '/workspaces/ws-draining/sessions/55555555-5555-4555-8555-555555555555/autofix-pr/start',
      )
      .send({ prUrl: 'https://github.com/o/r/pull/1' });
    expect(drainingRes.status).toBe(503);

    expect(primary.sendPrompt).not.toHaveBeenCalled();
    expect(untrusted.sendPrompt).not.toHaveBeenCalled();
    expect(closing.sendPrompt).not.toHaveBeenCalled();
    expect(secondary2.sendPrompt).not.toHaveBeenCalled();
  });

  it('rejects internal/standalone sessions with 400 unsupported_action', async () => {
    const primary = makeRuntime({
      workspaceId: 'ws-primary',
      workspaceCwd: '/repo/primary',
      primary: true,
      trusted: true,
      liveSessionIds: [],
    });
    const standalone = makeRuntime({
      workspaceId: 'ws-internal',
      workspaceCwd: '/internal/conversations',
      primary: false,
      trusted: true,
      provenance: 'live-conversation',
      liveSessionIds: [SESSION_A],
    });
    const { app } = makeApp([primary.runtime, standalone.runtime]);

    const res = await request(app)
      .post(`/sessions/${SESSION_A}/autofix-pr/start`)
      .send({ prUrl: 'https://github.com/o/r/pull/9' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('unsupported_action');
    expect(standalone.sendPrompt).not.toHaveBeenCalled();
  });

  it('rejects ambiguous live session owner with 500 ambiguous_session_owner and invalid sessionId/headers with 400', async () => {
    const ws1 = makeRuntime({
      workspaceId: 'ws-1',
      workspaceCwd: '/repo/1',
      primary: true,
      trusted: true,
      liveSessionIds: [SESSION_A],
    });
    const ws2 = makeRuntime({
      workspaceId: 'ws-2',
      workspaceCwd: '/repo/2',
      primary: false,
      trusted: true,
      liveSessionIds: [SESSION_A],
    });
    const { app } = makeApp([ws1.runtime, ws2.runtime]);

    const ambiguous = await request(app)
      .post(`/workspaces/ws-1/sessions/${SESSION_A}/autofix-pr/start`)
      .send({ prUrl: 'https://github.com/o/r/pull/1' });
    expect(ambiguous.status).toBe(500);
    expect(ambiguous.body.code).toBe('ambiguous_session_owner');

    const badSession = await request(app)
      .post('/workspaces/ws-1/sessions/not-a-valid-id!!/autofix-pr/start')
      .send({ prUrl: 'https://github.com/o/r/pull/1' });
    expect(badSession.status).toBe(400);
    expect(badSession.body.code).toBe('invalid_session_id');

    const wsSingle = makeRuntime({
      workspaceId: 'ws-solo',
      workspaceCwd: '/repo/solo',
      primary: true,
      trusted: true,
      liveSessionIds: [SESSION_B],
    });
    const soloApp = makeApp([wsSingle.runtime]).app;
    const badKey = await request(soloApp)
      .post(`/workspaces/ws-solo/sessions/${SESSION_B}/autofix-pr/start`)
      .set('Idempotency-Key', '   ')
      .send({ prUrl: 'https://github.com/o/r/pull/1' });
    expect(badKey.status).toBe(400);
    expect(badKey.body.code).toBe('invalid_idempotency_key');
    expect(ws1.sendPrompt).not.toHaveBeenCalled();
    expect(ws2.sendPrompt).not.toHaveBeenCalled();
    expect(wsSingle.sendPrompt).not.toHaveBeenCalled();
  });
});
