/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  DEFAULT_INBOX_AGENT_LEARNING,
  DEFAULT_INBOX_AGENT_SETTINGS,
} from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import type { InboxPrSnapshot } from './case-result.js';
import * as model from './conversation-model.js';
import {
  startDaemonInboxAgent,
  type InboxAgentAdapters,
} from './daemon-agent.js';
import type { DaemonInboxLearningHandle } from './daemon-agent-learning.js';
import type { InboxEvent } from './events.js';
import type { InboxAgentExecutor } from './executor.js';
import { listenForInboxTest } from './inbox-fixtures.test-helper.js';

const learningCapture = vi.hoisted(() => ({
  handle: undefined as DaemonInboxLearningHandle | undefined,
}));
vi.mock('./daemon-agent-learning.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./daemon-agent-learning.js')>();
  return {
    ...actual,
    createDaemonInboxLearning(
      deps: Parameters<typeof actual.createDaemonInboxLearning>[0],
    ) {
      const handle = actual.createDaemonInboxLearning(deps);
      learningCapture.handle = handle;
      return handle;
    },
  };
});

const auth = { Authorization: 'Bearer test' };
const base = '/daemon/inbox/agent';
let home: string;
let stop: (() => Promise<void>) | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'inbox-daemon-observe-'));
  learningCapture.handle = undefined;
  vi.stubEnv('QWEN_HOME', home);
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
});

afterEach(async () => {
  await stop?.();
  stop = undefined;
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

it('records an observation for a daemon-driven observe suggestion', async () => {
  vi.spyOn(model, 'completeInboxDecisionWithUsage').mockResolvedValue({
    text: JSON.stringify({
      choice: { action: 'defer' },
      reason: 'Hold',
      expectedOutcome: 'Review',
    }),
    metadata: {
      configuredModel: 'm',
      responseModel: 'served',
      inputTokens: 12,
      outputTokens: 3,
      cacheReadTokens: 2,
    },
  });
  const prEvent: InboxEvent = {
    id: 'pr-observe',
    version: 'v1',
    workspaceId: 'a',
    sessionId: 's',
    summary: 'Pull request needs attention',
    kind: 'pr_attention',
    occurredAt: 1,
  };
  const snapshot: InboxPrSnapshot = {
    workspaceId: 'a',
    repository: 'github.com/o/r',
    number: 7,
    head: 'a'.repeat(40),
    checksHead: 'a'.repeat(40),
    checks: 'failed',
    conflict: false,
    behind: false,
    changesRequested: false,
    threads: [],
    complete: true,
    coveredRefs: [{ id: prEvent.id, version: prEvent.version }],
    facts: [
      {
        event: prEvent,
        evidence: {
          workspaceId: 'a',
          sessionId: 's',
          state: 'idle',
          watching: false,
          prs: [
            {
              url: 'https://github.com/o/r/pull/7',
              number: 7,
              eventId: prEvent.id,
              version: prEvent.version,
              role: 'create',
              status: 'human',
              signal: 'failingCi',
            },
          ],
        },
      },
    ],
  };
  const app = express();
  app.use(express.json());
  const runtimes = [
    {
      workspaceId: 'a',
      trusted: true,
      generationGuard: { closed: false },
    },
  ];
  const registry = {
    list: () => runtimes,
    getByWorkspaceId: (id: string) =>
      runtimes.find((r) => r.workspaceId === id),
  } as unknown as WorkspaceRegistry;
  let events: InboxEvent[] = [];
  let notify: (() => void) | undefined;
  const adapters: InboxAgentAdapters = {
    resolvePr: () => ({ repository: 'github.com/o/r', pr: 7 }),
    snapshot: () => snapshot,
    refresh: async () => true,
  };
  const agent = startDaemonInboxAgent(app, {
    registry,
    adapters,
    executor: {} as InboxAgentExecutor,
    runtimeToken: 'test',
    config: () => ({
      modelProviders: {
        openai: [
          {
            id: 'm',
            baseUrl: 'https://example.invalid/v1',
            envKey: 'LOCAL',
          },
        ],
      },
      env: { LOCAL: 'fixture' },
    }),
    auditFilePath: join(home, 'audit'),
    isClosing: () => false,
    strictGate(_req, res, next) {
      if (_req.header('Origin')) res.sendStatus(401);
      else next();
    },
    inbox: {
      current: () => events,
      lookup: () => undefined,
      prBinding: () => undefined,
      subscribe(fn) {
        notify = fn;
        return () => {
          notify = undefined;
        };
      },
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
        ...DEFAULT_INBOX_AGENT_SETTINGS,
        mode: 'observe',
        modelServiceId: initial.modelServiceIds[0],
        workspaceIds: ['a'],
        learning: { ...DEFAULT_INBOX_AGENT_LEARNING, enabled: true },
        policies: [
          {
            id: 'p-observe',
            name: 'Observe PR',
            enabled: true,
            workspaceIds: ['a'],
            eventKinds: ['pr_attention'],
            instructions: '',
            mode: 'automatic',
            allowedActions: ['defer'],
            allowedPlaybooks: [],
          },
        ],
      },
    })
    .expect(200);
  events = [prEvent];
  notify?.();
  await vi.advanceTimersByTimeAsync(5000);
  await vi.waitFor(async () => {
    const items = (await get('/cases')).body.items as Array<{
      id: string;
      state: string;
    }>;
    expect(items).toHaveLength(1);
    expect(items[0]!.state).toBe('awaiting_user');
    expect(learningCapture.handle?.listObservations('a')).toHaveLength(1);
  });
  const observed = learningCapture.handle!.listObservations('a');
  expect(observed).toStrictEqual([
    expect.objectContaining({
      workspaceId: 'a',
      action: 'defer',
      prSignals: ['failingCi'],
      usage: {
        configuredModel: 'm',
        responseModel: 'served',
        inputTokens: 12,
        outputTokens: 3,
        cacheReadTokens: 2,
      },
    }),
  ]);
  expect(observed[0]).not.toHaveProperty('playbookId');
  const items = (await get('/cases')).body.items as Array<{
    id: string;
    decision?: unknown;
  }>;
  expect(items[0]!.decision).toBeUndefined();
});
