/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { SESSION_MODEL_PERSIST_DEFAULT_META_KEY } from '@qwen-code/acp-bridge/bridgeTypes';
import express, { type RequestHandler } from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import {
  PromptQueueFullError,
  SessionNotFoundError,
  type AcpSessionBridge,
} from '../acp-session-bridge.js';
import { AutofixConcurrencyGate } from '../server/autofix-concurrency-gate.js';
import { AutofixCentralDriver } from '../server/autofix-central-driver.js';
import { PrRepairModelRouter } from '../server/pr-repair-model-router.js';
import { DEFAULT_AUTOFIX_PR_REPAIR_CONFIG } from '../server/pr-watch-config.js';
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
  SlidingStartDedupeStore,
  type RegisterAutofixPrSessionStartRoutesDeps,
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
  setSessionModelImpl?: AcpSessionBridge['setSessionModel'];
}): {
  runtime: WorkspaceRuntime;
  sendPrompt: ReturnType<typeof vi.fn>;
  setSessionModel: ReturnType<typeof vi.fn>;
} {
  const liveSet = new Set(opts.liveSessionIds ?? []);
  const sendPrompt = vi.fn(
    opts.sendPromptImpl ??
      (async (_sessionId, _req, _signal, callOpts) => {
        callOpts?.onPromptAdmitted?.();
        return { stopReason: 'end_turn' as const };
      }),
  );
  const setSessionModel = vi.fn(opts.setSessionModelImpl ?? (async () => ({})));
  const bridge = {
    getSessionSummary: vi.fn((id: string) => {
      if (!liveSet.has(id)) throw new SessionNotFoundError(id);
      return { sessionId: id };
    }),
    listSessions: vi.fn(() => [...liveSet].map((sessionId) => ({ sessionId }))),
    getSessionLastEventId: vi.fn(() => 7),
    getSessionEventEpoch: vi.fn(() => 'epoch-1'),
    sendPrompt,
    setSessionModel,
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

  return { runtime, sendPrompt, setSessionModel };
}

function makeApp(
  runtimes: WorkspaceRuntime[],
  extra: {
    strictSupported?: () => boolean;
    dedupeWindowMs?: number;
    now?: () => number;
    dedupeStore?: SlidingStartDedupeStore;
    gate?: AutofixConcurrencyGate;
    repairModelRouter?: PrRepairModelRouter;
    applySessionModel?: RegisterAutofixPrSessionStartRoutesDeps['applySessionModel'];
  } = {},
) {
  const app = express();
  app.use(express.json());
  const registry = createWorkspaceRegistry(runtimes);
  const archiveCoordinator = new SessionArchiveCoordinator();
  const mutateCalls: Array<{ strict?: boolean } | undefined> = [];
  const mutate = (opts?: { strict?: boolean }): RequestHandler => {
    mutateCalls.push(opts);
    return (_req, _res, next) => next();
  };
  registerAutofixPrSessionStartRoutes(app, {
    workspaceRegistry: registry,
    archiveCoordinator,
    mutate,
    sendBridgeError,
    ...extra,
  });
  return { app, registry, archiveCoordinator, mutateCalls };
}

function sentPromptTexts(sendPrompt: ReturnType<typeof vi.fn>): string[] {
  return sendPrompt.mock.calls.map((call) => {
    const req = call[1] as {
      prompt?: Array<{ type?: string; text?: string }>;
    };
    return (req.prompt ?? []).map((part) => part.text ?? '').join('');
  });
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
    const { app, mutateCalls } = makeApp([primary.runtime, secondary.runtime]);
    expect(mutateCalls).toEqual([{ strict: true }, { strict: true }]);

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
    // The exact commands handed to the session bridge (order between two
    // concurrent PR locks is intentionally unspecified).
    expect(sentPromptTexts(secondary.sendPrompt).sort()).toEqual(
      [
        '/autofix-pr https://github.com/o/r/pull/101 --auto-workspace --watch --autonomous',
        '/autofix-pr https://github.com/o/r/pull/102 --watch --audit-on-start -- focus on CI',
      ].sort(),
    );
  });

  it('queues Strict independently of autonomy and rejects non-booleans', async () => {
    const rt = makeRuntime({
      workspaceId: 'ws-a',
      workspaceCwd: '/repo/a',
      primary: true,
      trusted: true,
      liveSessionIds: [SESSION_A],
    });
    let supported = false;
    const { app } = makeApp([rt.runtime], { strictSupported: () => supported });
    const start = (strict: unknown) =>
      request(app).post(`/sessions/${SESSION_A}/autofix-pr/start`).send({
        prUrl: 'https://github.com/o/r/pull/77',
        strict,
        instructions: 'check CI',
      });
    await start('true').expect(400);
    await start(true).expect(501);
    supported = true;
    await start(true).expect(200);
    expect(sentPromptTexts(rt.sendPrompt)).toEqual([
      '/autofix-pr https://github.com/o/r/pull/77 --auto-workspace --watch --strict -- check CI',
    ]);
  });

  it('defaults omitted mode to auto and hands the exact --auto-workspace --watch command to sendPrompt', async () => {
    const rt = makeRuntime({
      workspaceId: 'ws-a',
      workspaceCwd: '/repo/a',
      primary: true,
      trusted: true,
      liveSessionIds: [SESSION_A],
    });
    const { app } = makeApp([rt.runtime]);
    const res = await request(app)
      .post(`/workspaces/ws-a/sessions/${SESSION_A}/autofix-pr/start`)
      .send({ prUrl: 'https://github.com/o/r/pull/77' });
    expect(res.status).toBe(200);
    expect(res.body.command).toBe(
      '/autofix-pr https://github.com/o/r/pull/77 --auto-workspace --watch',
    );
    expect(sentPromptTexts(rt.sendPrompt)).toEqual([
      '/autofix-pr https://github.com/o/r/pull/77 --auto-workspace --watch',
    ]);
  });

  it('fences a long start across routes and drains changes once against the latest head', async () => {
    let now = Date.now();
    let task: string | undefined;
    const gate = new AutofixConcurrencyGate({
      leaseTimeoutMs: 10,
      registeredOwner: () =>
        task
          ? {
              task,
              scheduler: 'central',
              workspaceId: 'ws-a',
              sessionId: SESSION_A,
            }
          : undefined,
    });
    const rt = makeRuntime({
      workspaceId: 'ws-a',
      workspaceCwd: '/repo/a',
      primary: true,
      trusted: true,
      liveSessionIds: [SESSION_A, SESSION_B],
    });
    let finish!: () => void;
    rt.sendPrompt.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    const { app } = makeApp([rt.runtime], { gate, now: () => now });
    const prUrl = 'https://github.com/O/R/pull/55';
    const recipient = {
      sessionId: SESSION_A,
      workspaceCwd: '/repo/a',
      url: prUrl,
    };
    let settleBatch!: () => void;
    const settled = new Promise<void>((resolve) => {
      settleBatch = resolve;
    });
    const deliverPrompt = vi.fn(async (_input: { promptText: string }) => ({
      deduplicated: false,
      settled,
    }));
    const driver = new AutofixCentralDriver({
      gate,
      config: {
        centralDriver: true,
        maxConcurrentRounds: 2,
        onMerged: 'notify_only',
        deleteMergedBranch: false,
      },
      resolveWorkspaceRuntime: () => ({ kind: 'ok', runtime: rt.runtime }),
      isSessionLive: () => true,
      wakeSession: async () => ({ kind: 'gone' }),
      deliverPrompt,
    });
    const state = {
      pr: { host: 'github.com', repo: 'o/r', number: 55 },
      state: 'open' as const,
      headSha: 'a',
      unresolvedReviewThreads: 1,
      observedAt: new Date(now).toISOString(),
    };
    await driver.handlePrWatchState({ state, recipient, pending: [] });
    const route = `/sessions/${SESSION_A}/autofix-pr/start`;
    const first = await request(app).post(route).send({ prUrl }).expect(200);
    expect(first.body).not.toHaveProperty('registered');
    now += 3 * 60 * 60 * 1000;
    await vi.waitFor(() => expect(gate.getSnapshot().running).toHaveLength(0));
    const repeat = await request(app)
      .post(`/workspaces/ws-a${route}`)
      .set('Idempotency-Key', 'another')
      .send({ prUrl })
      .expect(200);
    expect(repeat.body).toMatchObject({
      deduplicated: true,
      promptId: first.body.promptId,
    });
    await request(app)
      .post(route)
      .send({ prUrl, autonomous: true })
      .expect(409);
    await request(app)
      .post(`/sessions/${SESSION_B}/autofix-pr/start`)
      .send({ prUrl: 'https://www.github.com/o/r/pull/55' })
      .expect(409);
    expect(rt.sendPrompt).toHaveBeenCalledTimes(1);
    const pending = ['b', 'c'].map((headSha) => ({
      type: 'head_change' as const,
      key: `head:${headSha}`,
      summary: `new ${headSha}`,
      headSha,
      detectedAt: state.observedAt,
    }));
    const observe = () =>
      driver.handlePrWatchState({
        recipient,
        state: { ...state, headSha: 'c', unresolvedReviewThreads: 3 },
        pending,
      });
    task = 'aaaaaaaaaaaa';
    expect((await observe()).deferredPendingKeys.size).toBe(2);
    expect(deliverPrompt).not.toHaveBeenCalled();
    finish();
    await new Promise((resolve) => setImmediate(resolve));
    gate.pause();
    await observe();
    expect(gate.getSnapshot().queued).toHaveLength(1);
    task = 'bbbbbbbbbbbb';
    gate.resume();
    await new Promise((resolve) => setImmediate(resolve));
    expect(deliverPrompt).not.toHaveBeenCalled();
    await observe();
    await vi.waitFor(() => expect(deliverPrompt).toHaveBeenCalledTimes(1));
    const text = deliverPrompt.mock.calls[0]![0].promptText;
    expect(text).toContain('Head SHA: c');
    expect(text).toContain('new b');
    expect(text).toContain('new c');
    expect(text).toContain('unresolvedReviewThreads=1->3');
    await new Promise((resolve) => setImmediate(resolve));
    expect((await observe()).deferredPendingKeys.size).toBe(2);
    settleBatch();
    await new Promise((resolve) => setImmediate(resolve));
    expect((await observe()).handledPendingKeys).toEqual(
      new Set(['head:b', 'head:c']),
    );
    expect(deliverPrompt).toHaveBeenCalledTimes(1);
    driver.dispose();
  });

  it('honors registration ownership and releases failed and cancelled starts for immediate retry', async () => {
    const rt = makeRuntime({
      workspaceId: 'ws-a',
      workspaceCwd: '/repo/a',
      primary: true,
      trusted: true,
      liveSessionIds: [SESSION_A],
    });
    const owner = {
      workspaceId: 'ws-b',
      sessionId: SESSION_A,
      task: 'aaaaaaaaaaaa',
      scheduler: 'cron' as const,
    };
    let expired = false;
    const { app } = makeApp([rt.runtime], {
      gate: new AutofixConcurrencyGate({
        registeredOwner: (key) =>
          !expired && key === 'github.com/o/r#55' ? owner : undefined,
      }),
    });
    const start = () =>
      request(app)
        .post(`/sessions/${SESSION_A}/autofix-pr/start`)
        .set('Idempotency-Key', 'same-retry')
        .send({ prUrl: 'https://github.com/o/r/pull/55' });
    await start().expect(409);
    owner.workspaceId = 'ws-a';
    await start().expect(409);
    expect(rt.sendPrompt).not.toHaveBeenCalled();
    expired = true;
    rt.sendPrompt
      .mockRejectedValueOnce(new Error('failed'))
      .mockResolvedValueOnce({ stopReason: 'cancelled' });
    for (let i = 0; i < 3; i++)
      expect((await start().expect(200)).body.deduplicated).toBeUndefined();
    expect(rt.sendPrompt).toHaveBeenCalledTimes(3);
  });

  it('blocks central driver on native-owned PRs while keeping legacy non-native PRs deliverable', async () => {
    const rt = makeRuntime({
      workspaceId: 'ws-a',
      workspaceCwd: '/repo/a',
      primary: true,
      trusted: true,
      liveSessionIds: [SESSION_A],
    });
    let nativeOwned = true;
    const gate = new AutofixConcurrencyGate({
      registeredOwner: (key) =>
        nativeOwned && key === 'github.com/o/r#55'
          ? {
              workspaceId: 'ws-a',
              sessionId: SESSION_A,
              task: 'aaaaaaaaaaaa',
              scheduler: 'native',
            }
          : undefined,
    });
    const deliverPrompt = vi.fn(async () => ({ deduplicated: false }));
    const driver = new AutofixCentralDriver({
      gate,
      config: {
        centralDriver: true,
        maxConcurrentRounds: 2,
        onMerged: 'notify_only',
        deleteMergedBranch: false,
      },
      resolveWorkspaceRuntime: () => ({ kind: 'ok', runtime: rt.runtime }),
      isSessionLive: () => true,
      wakeSession: async () => ({ kind: 'gone' }),
      deliverPrompt,
    });
    const event = {
      prKey: 'github.com/o/r#55',
      prNumber: 55,
      prUrl: 'https://github.com/o/r/pull/55',
      host: 'github.com',
      repo: 'o/r',
      sessionId: SESSION_A,
      workspaceCwd: '/repo/a',
      reason: 'ci_failure' as const,
      summary: 'CI failed',
      fingerprint: 'fp-1',
      detectedAt: new Date().toISOString(),
    };
    expect(driver.submitEvent(event)).toEqual({ status: 'disabled' });
    expect(deliverPrompt).not.toHaveBeenCalled();

    nativeOwned = false;
    expect(driver.submitEvent(event).status).toBe('started');
    await vi.waitFor(() => expect(deliverPrompt).toHaveBeenCalledTimes(1));
    driver.dispose();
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
    const store = new SlidingStartDedupeStore(10_000, () => 1_000);
    const releaseSpy = vi.spyOn(store, 'releaseIfMatches');
    const { app } = makeApp([rt.runtime], { dedupeStore: store });

    // First attempt fails with 503 queue full -> sliding window entry released.
    const failed = await request(app)
      .post(`/sessions/${SESSION_A}/autofix-pr/start`)
      .send({ prUrl: 'https://github.com/o/r/pull/70' });
    expect(failed.status).toBe(503);
    expect(failed.body.code).toBe('prompt_queue_full');
    expect(releaseSpy).toHaveBeenCalledTimes(1);
    expect(releaseSpy.mock.calls[0]?.[0]).toContain('/pull/70');

    // Immediate retry succeeds instead of being stuck deduplicated.
    const retried = await request(app)
      .post(`/sessions/${SESSION_A}/autofix-pr/start`)
      .send({ prUrl: 'https://github.com/o/r/pull/70' });
    expect(retried.status).toBe(200);
    expect(retried.body.deduplicated).toBeUndefined();

    // Explicit Idempotency-Key deduplicates across requests for the same payload.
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

    // The same header value reused for a different PR is bound to its payload:
    // it must not deduplicate against #71's receipt or echo #71's admission.
    const h3 = await request(app)
      .post(`/sessions/${SESSION_A}/autofix-pr/start`)
      .set('Idempotency-Key', 'click-71-abc')
      .send({ prUrl: 'https://github.com/o/r/pull/72' });
    expect(h3.status).toBe(200);
    expect(h3.body.deduplicated).toBeUndefined();
    expect(h3.body.promptId).not.toBe(h1.body.promptId);
    expect(h3.body.prUrl).toBe('https://github.com/o/r/pull/72');
    expect(h3.body.command).toBe(
      '/autofix-pr https://github.com/o/r/pull/72 --auto-workspace --watch',
    );
    // failed attempt (1) + retry (2) + h1 (3) + h3 (4); h2 deduplicated.
    expect(rt.sendPrompt).toHaveBeenCalledTimes(4);
  });

  const rt = (
    id: string,
    liveSessionIds: string[],
    over: Partial<Parameters<typeof makeRuntime>[0]> = {},
  ) =>
    makeRuntime({
      workspaceId: id,
      workspaceCwd: `/repo/${id}`,
      primary: false,
      trusted: true,
      liveSessionIds,
      ...over,
    });

  it('enforces strict zod schema, prNumber match, and workspace trust/ownership/generation boundaries without primary fallback', async () => {
    const primary = rt('ws-primary', [SESSION_A], { primary: true });
    const untrusted = rt('ws-untrusted', [SESSION_B], { trusted: false });
    const guard = createWorkspaceGenerationGuard();
    const closing = rt('ws-closing', ['44444444-4444-4444-8444-444444444444'], {
      generationGuard: guard,
    });
    const { app, registry } = makeApp([
      primary.runtime,
      untrusted.runtime,
      closing.runtime,
    ]);
    const pr1 = { prUrl: 'https://github.com/o/r/pull/1' };
    const post = (path: string, body: Record<string, unknown> = pr1) =>
      request(app).post(path).send(body);

    expect(
      (
        await post(
          `/workspaces/ws-primary/sessions/${SESSION_A}/autofix-pr/start`,
          {
            ...pr1,
            forcePush: true,
          },
        )
      ).status,
    ).toBe(400);
    const mismatch = await post(
      `/workspaces/ws-primary/sessions/${SESSION_A}/autofix-pr/start`,
      { ...pr1, prNumber: 2 },
    );
    expect([mismatch.status, mismatch.body.code]).toEqual([
      400,
      'pr_number_mismatch',
    ]);
    expect(
      (
        await post(
          `/workspaces/ws-untrusted/sessions/${SESSION_B}/autofix-pr/start`,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await post(
          `/workspaces/ws-closing/sessions/${SESSION_A}/autofix-pr/start`,
        )
      ).status,
    ).toBe(409);
    expect(
      (
        await post(
          `/workspaces/ws-closing/sessions/${SESSION_MISSING}/autofix-pr/start`,
        )
      ).status,
    ).toBe(404);
    expect(
      (await post(`/sessions/${SESSION_MISSING}/autofix-pr/start`)).status,
    ).toBe(404);

    guard.close();
    expect(
      (
        await post(
          '/workspaces/ws-closing/sessions/44444444-4444-4444-8444-444444444444/autofix-pr/start',
        )
      ).status,
    ).toBe(503);

    const secondary2 = rt('ws-draining', [
      '55555555-5555-4555-8555-555555555555',
    ]);
    registry.add(secondary2.runtime);
    registry.beginDrain(secondary2.runtime);
    expect(
      (
        await post(
          '/workspaces/ws-draining/sessions/55555555-5555-4555-8555-555555555555/autofix-pr/start',
        )
      ).status,
    ).toBe(503);

    expect(primary.sendPrompt).not.toHaveBeenCalled();
    expect(untrusted.sendPrompt).not.toHaveBeenCalled();
    expect(closing.sendPrompt).not.toHaveBeenCalled();
    expect(secondary2.sendPrompt).not.toHaveBeenCalled();
  });

  it('rejects internal/standalone sessions with 400 unsupported_action', async () => {
    const primary = rt('ws-primary', [], { primary: true });
    const standalone = rt('ws-internal', [SESSION_A], {
      workspaceCwd: '/internal/conversations',
      provenance: 'live-conversation',
    });
    const res = await request(
      makeApp([primary.runtime, standalone.runtime]).app,
    )
      .post(`/sessions/${SESSION_A}/autofix-pr/start`)
      .send({ prUrl: 'https://github.com/o/r/pull/9' });
    expect([res.status, res.body.code]).toEqual([400, 'unsupported_action']);
    expect(standalone.sendPrompt).not.toHaveBeenCalled();
  });

  it('returns 503 when another workspace runtime holding the same live session is draining', async () => {
    const selected = rt('ws-sel', [SESSION_A], { primary: true });
    const draining = rt('ws-drain', [SESSION_A]);
    const { app, registry } = makeApp([selected.runtime, draining.runtime]);
    expect(registry.beginDrain(draining.runtime)).toBe(true);
    const res = await request(app)
      .post(`/workspaces/ws-sel/sessions/${SESSION_A}/autofix-pr/start`)
      .send({ prUrl: 'https://github.com/o/r/pull/1' });
    expect([res.status, res.body.code]).toEqual([
      503,
      'workspace_runtime_unavailable',
    ]);
    expect(selected.sendPrompt).not.toHaveBeenCalled();
    expect(draining.sendPrompt).not.toHaveBeenCalled();
  });

  it('enforces workspace trust on the unqualified live-session-owner route', async () => {
    const untrustedPrimary = rt('ws-primary', [SESSION_B], {
      primary: true,
      trusted: false,
    });
    const res = await request(makeApp([untrustedPrimary.runtime]).app)
      .post(`/sessions/${SESSION_B}/autofix-pr/start`)
      .send({ prUrl: 'https://github.com/o/r/pull/1' });
    expect(res.status).toBe(403);
    expect(untrustedPrimary.sendPrompt).not.toHaveBeenCalled();
  });

  it('rejects ambiguous live session owner with 500 ambiguous_session_owner and invalid sessionId/headers with 400', async () => {
    const ws1 = rt('ws-1', [SESSION_A], { primary: true });
    const ws2 = rt('ws-2', [SESSION_A]);
    const { app } = makeApp([ws1.runtime, ws2.runtime]);

    const ambiguous = await request(app)
      .post(`/workspaces/ws-1/sessions/${SESSION_A}/autofix-pr/start`)
      .send({ prUrl: 'https://github.com/o/r/pull/1' });
    expect([ambiguous.status, ambiguous.body.code]).toEqual([
      500,
      'ambiguous_session_owner',
    ]);

    const badSession = await request(app)
      .post('/workspaces/ws-1/sessions/not-a-valid-id!!/autofix-pr/start')
      .send({ prUrl: 'https://github.com/o/r/pull/1' });
    expect([badSession.status, badSession.body.code]).toEqual([
      400,
      'invalid_session_id',
    ]);

    const wsSingle = rt('ws-solo', [SESSION_B], { primary: true });
    const badKey = await request(makeApp([wsSingle.runtime]).app)
      .post(`/workspaces/ws-solo/sessions/${SESSION_B}/autofix-pr/start`)
      .set('Idempotency-Key', '   ')
      .send({ prUrl: 'https://github.com/o/r/pull/1' });
    expect([badKey.status, badKey.body.code]).toEqual([
      400,
      'invalid_idempotency_key',
    ]);
    expect(ws1.sendPrompt).not.toHaveBeenCalled();
    expect(ws2.sendPrompt).not.toHaveBeenCalled();
    expect(wsSingle.sendPrompt).not.toHaveBeenCalled();
  });

  it('validates optional modelServiceId, switches session model transiently before sendPrompt, and rolls back on failure', async () => {
    const order: string[] = [];
    const ws = makeRuntime({
      workspaceId: 'ws-model',
      workspaceCwd: '/tmp/ws-model',
      primary: true,
      trusted: true,
      liveSessionIds: [SESSION_A],
      setSessionModelImpl: async (_sid, req) => {
        order.push(`set:${req.modelId}`);
        expect(req._meta?.[SESSION_MODEL_PERSIST_DEFAULT_META_KEY]).toBe(false);
        return {};
      },
      sendPromptImpl: async (_sid, _req, _sig, opts) => {
        order.push('sendPrompt');
        opts?.onPromptAdmitted?.();
        return { stopReason: 'end_turn' as const };
      },
    });
    const { app } = makeApp([ws.runtime]);
    const url = `/workspaces/ws-model/sessions/${SESSION_A}/autofix-pr/start`;

    // Rejects invalid modelServiceId variants with 400 before touching bridge.
    for (const bad of [
      '',
      '   ',
      '\nlead(a)',
      'bad\u0007id',
      'x'.repeat(257),
      42,
    ]) {
      const res = await request(app)
        .post(url)
        .send({ prUrl: 'https://github.com/o/r/pull/1', modelServiceId: bad });
      expect([res.status, res.body.code]).toEqual([
        400,
        'invalid_autofix_pr_start_body',
      ]);
    }
    expect(ws.setSessionModel).not.toHaveBeenCalled();
    expect(ws.sendPrompt).not.toHaveBeenCalled();

    // Valid modelServiceId trims and applies transient switch before sendPrompt.
    const ok = await request(app).post(url).send({
      prUrl: 'https://github.com/o/r/pull/1',
      modelServiceId: '  deepseek-flash(ch-a)  ',
    });
    expect(ok.status).toBe(200);
    expect(ok.body.modelServiceId).toBe('deepseek-flash(ch-a)');
    expect(order).toEqual(['set:deepseek-flash(ch-a)', 'sendPrompt']);

    // Omitted modelServiceId with unconfigured repair pool is a pure no-op.
    order.length = 0;
    const noOp = await request(app)
      .post(url)
      .send({ prUrl: 'https://github.com/o/r/pull/2' });
    expect(noOp.status).toBe(200);
    expect(noOp.body.modelServiceId).toBeUndefined();
    expect(order).toEqual(['sendPrompt']);

    // Failed applySessionModel blocks sendPrompt and rolls back dedupe for retry.
    const applySessionModel = vi
      .fn()
      .mockResolvedValueOnce({
        applied: false as const,
        reason: 'rate_limited',
        message: '429 rate limited',
      })
      .mockResolvedValueOnce({
        applied: true as const,
        modelServiceId: 'deepseek-flash(ch-b)',
      });
    const ws2 = makeRuntime({
      workspaceId: 'ws-retry',
      workspaceCwd: '/tmp/ws-retry',
      primary: true,
      trusted: true,
      liveSessionIds: [SESSION_B],
    });
    const retryApp = makeApp([ws2.runtime], { applySessionModel }).app;
    const retryUrl = `/workspaces/ws-retry/sessions/${SESSION_B}/autofix-pr/start`;
    const first = await request(retryApp).post(retryUrl).send({
      prUrl: 'https://github.com/o/r/pull/3',
      modelServiceId: 'deepseek-flash(ch-a)',
    });
    expect([first.status, first.body.code, first.body.reason]).toEqual([
      429,
      'model_switch_failed',
      'rate_limited',
    ]);
    expect(ws2.sendPrompt).not.toHaveBeenCalled();

    const retried = await request(retryApp).post(retryUrl).send({
      prUrl: 'https://github.com/o/r/pull/3',
      modelServiceId: 'deepseek-flash(ch-a)',
    });
    expect(retried.status).toBe(200);
    expect(retried.body.modelServiceId).toBe('deepseek-flash(ch-b)');
    expect(ws2.sendPrompt).toHaveBeenCalledTimes(1);

    // Configured repairModelRouter applies default pool when modelServiceId is omitted.
    const router = new PrRepairModelRouter({
      ...DEFAULT_AUTOFIX_PR_REPAIR_CONFIG,
      modelServiceId: 'deepseek-flash(pool-1)',
    });
    const ws3 = makeRuntime({
      workspaceId: 'ws-pool',
      workspaceCwd: '/tmp/ws-pool',
      primary: true,
      trusted: true,
      liveSessionIds: [SESSION_A],
    });
    const poolApp = makeApp([ws3.runtime], { repairModelRouter: router }).app;
    const poolRes = await request(poolApp)
      .post(`/workspaces/ws-pool/sessions/${SESSION_A}/autofix-pr/start`)
      .send({ prUrl: 'https://github.com/o/r/pull/4' });
    expect(poolRes.status).toBe(200);
    expect(poolRes.body.modelServiceId).toBe('deepseek-flash(pool-1)');
    expect(ws3.setSessionModel).toHaveBeenCalledTimes(1);

    // Concurrent click while applySessionModel is in-flight returns 409 busy
    // instead of racing ahead to sendPrompt before model switch completes.
    let releaseSwitch!: () => void;
    let markSwitchEntered!: () => void;
    const switchPending = new Promise<void>((resolve) => {
      releaseSwitch = resolve;
    });
    const switchStarted = new Promise<void>((resolve) => {
      markSwitchEntered = resolve;
    });
    const ws4 = makeRuntime({
      workspaceId: 'ws-race',
      workspaceCwd: '/tmp/ws-race',
      primary: true,
      trusted: true,
      liveSessionIds: [SESSION_A],
    });
    const raceApp = makeApp([ws4.runtime], {
      applySessionModel: async () => {
        markSwitchEntered();
        await switchPending;
        return { applied: true, modelServiceId: 'deepseek-flash(ch-a)' };
      },
    }).app;
    const raceUrl = `/workspaces/ws-race/sessions/${SESSION_A}/autofix-pr/start`;
    const firstReq = request(raceApp)
      .post(raceUrl)
      .send({
        prUrl: 'https://git.internal.example/o/r/pull/5',
        modelServiceId: 'deepseek-flash(ch-a)',
      })
      .then((r) => r);
    await switchStarted;
    const secondReq = await request(raceApp).post(raceUrl).send({
      prUrl: 'https://git.internal.example/o/r/pull/5',
      modelServiceId: 'deepseek-flash(ch-a)',
    });
    expect([secondReq.status, secondReq.body.code]).toEqual([
      409,
      'autofix_pr_busy',
    ]);
    expect(ws4.sendPrompt).not.toHaveBeenCalled();
    releaseSwitch();
    expect((await firstReq).status).toBe(200);
    expect(ws4.sendPrompt).toHaveBeenCalledTimes(1);
  });
});
