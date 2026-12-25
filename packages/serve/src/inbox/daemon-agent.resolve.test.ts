/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_INBOX_AGENT_SETTINGS as defaults } from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import { startDaemonInboxAgent } from './daemon-agent.js';
import type { InboxAgentExecutor } from './executor.js';
import { listenForInboxTest } from './inbox-fixtures.test-helper.js';

const auth = { Authorization: 'Bearer test' };
const base = '/daemon/inbox/agent';
let home: string;
let stop: (() => Promise<void>) | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'inbox-resolve-'));
  vi.stubEnv('QWEN_HOME', home);
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
});
afterEach(async () => {
  await stop?.();
  stop = undefined;
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

it('holds review-flagged cases during auto-settle and prunes unreferenced tombstones', async () => {
  const head = 'a'.repeat(40);
  const seedCase = (
    id: string,
    pr: number,
    refId: string,
    extra: Record<string, unknown> = {},
  ) => ({
    case: {
      id,
      correlationKey: JSON.stringify(['a', 'pr', 'github.com/o/r', pr]),
      workspaceId: 'a',
      eventRefs: [{ id: refId, version: 'v1' }],
      policyIds: [],
      state: 'awaiting_user',
      title: `PR #${pr}`,
      summary: `PR #${pr}`,
      revision: 2,
      attempts: 1,
      createdAt: 1,
      updatedAt: 2,
    },
    seen: [{ id: refId, version: 'v1' }],
    history: [{ at: 2, state: 'awaiting_user', reason: 'assist' }],
    feedback: [],
    intents: [],
    review: false,
    ...extra,
  });
  writeFileSync(
    join(home, 'audit.cases'),
    JSON.stringify([
      seedCase('case-settle', 7, 'pr-gone'),
      seedCase('case-review-hold', 8, 'pr-review', {
        failureReviewHead: head,
        case: {
          ...seedCase('case-review-hold', 8, 'pr-review').case,
          state: 'pending',
          revision: 4,
        },
        history: [],
        intents: [
          {
            key: 'k1',
            decisionId: 'd1',
            action: 'dispatch_playbook',
            head,
            failure: { id: 'f1', sessionId: 's', terminal: 'error' },
          },
        ],
        review: true,
      }),
    ]),
    { mode: 0o600 },
  );

  const resolved = new Map<string, string>([
    ['pr-gone', 'v1'],
    ['pr-review', 'v1'],
    ['pr-live', 'v1'],
    // Lives in a temporarily invisible workspace: hasEventRow sees it, current()
    // omits it; its tombstone must survive for the whole run.
    ['pr-hidden', 'v1'],
  ]);
  const forget = vi.fn((ids: readonly string[]) => {
    for (const id of ids) resolved.delete(id);
  });
  const listeners = new Set<() => void>();
  const app = express();
  app.use(express.json());
  const runtimes = ['a'].map((workspaceId) => ({
    workspaceId,
    trusted: true,
    generationGuard: { closed: false },
  }));
  const agent = startDaemonInboxAgent(app, {
    registry: {
      list: () => runtimes,
      getByWorkspaceId: (id: string) =>
        runtimes.find((r) => r.workspaceId === id),
    } as unknown as WorkspaceRegistry,
    adapters: { refresh: async () => false },
    executor: {} as InboxAgentExecutor,
    runtimeToken: 'test',
    config: () => ({
      modelProviders: {
        openai: [{ id: 'm', baseUrl: 'https://x.invalid/v1', envKey: 'LOCAL' }],
      },
      env: { LOCAL: 'fixture' },
    }),
    auditFilePath: join(home, 'audit'),
    isClosing: () => false,
    strictGate: (_req, res, next) => {
      if (_req.header('Origin')) res.sendStatus(401);
      else next();
    },
    inbox: {
      current: () => [
        {
          id: 'pr-live',
          version: 'v1',
          workspaceId: 'a',
          sessionId: 's',
          summary: 'ready',
          kind: 'pr_ready_to_merge',
          occurredAt: 1,
        },
      ],
      prBinding: () => undefined,
      hasEventRow: (id: string) => id === 'pr-live' || id === 'pr-hidden',
      subscribe(fn) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      resolvedPrAttention: () => new Map(resolved),
      forgetResolvedPrAttention: forget,
      livePrAttention: () => [],
      durable: () => true,
      fingerprint: () => undefined,
      refs: () => [],
      closedIds: () => [],
      restored: true,
    },
  });
  stop = agent.stop;
  const api = request(await listenForInboxTest(app));
  const get = (path: string) =>
    api
      .get(base + path)
      .set(auth)
      .expect('Cache-Control', 'no-store');

  const { body: initial } = await get('/settings').expect(200);
  await api
    .patch(base + '/settings')
    .set(auth)
    .send({
      revision: initial.revision,
      settings: {
        ...defaults,
        mode: 'observe',
        modelServiceId: initial.modelServiceIds[0],
        workspaceIds: ['a'],
      },
    })
    .expect(200);
  for (const listener of listeners) listener();

  await vi.waitFor(async () => {
    const detail = (await get('/cases/case-settle').expect(200)).body;
    expect(detail.case.state).toBe('completed');
  });
  await vi.waitFor(() => {
    expect(forget).toHaveBeenCalled();
  });
  expect(resolved.has('pr-gone')).toBe(false);

  // Failure-review hands off to the user (clearing the review flag), then
  // resolved attention settles the case and releases its tombstone instead of
  // leaking both forever.
  await vi.waitFor(async () => {
    const settled = (await get('/cases/case-review-hold').expect(200)).body;
    expect(settled.case.state).toBe('completed');
    expect(settled.history.at(-1)?.reason).toBe('pr_attention_resolved');
    expect(
      settled.history.some(
        (h: { state: string; reason: string }) =>
          h.state === 'awaiting_user' && h.reason === 'dispatch_failed',
      ),
    ).toBe(true);
  });
  expect(resolved.has('pr-review')).toBe(false);
  expect(resolved.get('pr-live')).toBe('v1');
  expect(forget.mock.calls.flat()).not.toContain('pr-hidden');

  forget.mockClear();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(forget).not.toHaveBeenCalled();
  expect(resolved.get('pr-hidden')).toBe('v1');
});
