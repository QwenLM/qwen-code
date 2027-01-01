/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import type { RequestHandler } from 'express';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_INBOX_AGENT_SETTINGS as defaults } from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import type { InboxAgentAdapters } from '../inbox/daemon-agent.js';
import type { InboxEvent } from '../inbox/events.js';
import type { InboxAgentExecutor } from '../inbox/executor.js';
import {
  createInboxExecutorModelPoolBindings,
  mountDaemonInboxAgent,
} from './daemon-inbox-agent.js';
import { InboxKnowledgePreferencesUnavailableError } from '../inbox/knowledge-preference-store.js';

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'inbox-mount-'));
  vi.stubEnv('QWEN_HOME', home);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const provider = {
  id: 'm',
  baseUrl: 'https://example.invalid/v1',
  envKey: 'LOCAL',
};
const modelConfig = () => ({
  modelProviders: { openai: [provider] },
  env: { LOCAL: 'fixture' },
});
const event: InboxEvent = {
  id: 'pr',
  version: 'v1',
  workspaceId: 'a',
  sessionId: 's',
  summary: 'PR ready',
  kind: 'pr_ready_to_merge',
  occurredAt: 1,
};
const strictGate: RequestHandler = (_req, _res, next) => next();
const enabled = {
  ...defaults,
  mode: 'assist' as const,
  modelServiceId: 'm',
  workspaceIds: ['a'],
};

async function mount(
  bootLayers: Parameters<typeof mountDaemonInboxAgent>[0]['bootLayers'],
) {
  const runtime = {
    workspaceId: 'a',
    trusted: true,
    generationGuard: { closed: false },
  };
  const registry = {
    list: () => [runtime],
    getByWorkspaceId: (id: string) => (id === 'a' ? runtime : undefined),
    resolveLiveSessionOwner: () => ({ kind: 'not_found' }),
  } as unknown as WorkspaceRegistry;
  const journal = join(home, 'audit.runner');
  writeFileSync(
    journal,
    JSON.stringify({
      baseline: [],
      initialized: ['a'],
      seen: [],
      pending: [],
      calls: [],
      created: [],
    }),
    { mode: 0o600 },
  );
  let notify: (() => void) | undefined;
  const drains: Array<() => Promise<void>> = [];
  const config = vi.fn(modelConfig);
  mountDaemonInboxAgent({
    app: express(),
    lifecycle: {
      whenAdmitted: () => Promise.resolve(),
      addAppDrain(drain) {
        drains.push(drain);
      },
    },
    shared: {
      runtimeToken: 'test',
      strictGate,
      registry,
      config,
    },
    inbox: {
      current: () => [event],
      prBinding: () => undefined,
      lookup: () => undefined,
      subscribe(fn) {
        notify = fn;
        return () => {
          notify = undefined;
        };
      },
      durable: () => true,
    },
    auditFilePath: join(home, 'audit'),
    executor: {} as InboxAgentExecutor,
    adapters: {
      resolvePr: () => ({ repository: 'github.com/o/r', pr: 1 }),
    } satisfies InboxAgentAdapters,
    isClosing: () => false,
    bootLayers,
    env: {},
  });
  await new Promise((resolve) => setImmediate(resolve));
  await Promise.all(drains.map((drain) => drain()));
  return {
    config,
    notify,
    casesFile: join(home, 'audit.cases'),
    journal: JSON.parse(readFileSync(journal, 'utf8')),
  };
}

it('does not admit work when the user paused the agent despite a system override', async () => {
  writeFileSync(
    join(home, 'settings.json'),
    JSON.stringify({
      serve: { inboxAgent: { ...defaults, mode: 'off' } },
    }),
    { mode: 0o600 },
  );
  const result = await mount({
    merged: {
      ...modelConfig(),
      serve: { inboxAgent: enabled },
    },
    user: {
      originalSettings: { serve: { inboxAgent: { ...defaults, mode: 'off' } } },
    },
  });
  expect(existsSync(result.casesFile)).toBe(false);
  expect(result.journal.seen).toEqual([]);
  expect(result.config).not.toHaveBeenCalled();
});

it('does not admit work when settings turn off before admission', async () => {
  writeFileSync(
    join(home, 'settings.json'),
    JSON.stringify({
      serve: { inboxAgent: { ...defaults, mode: 'off' } },
    }),
    { mode: 0o600 },
  );
  const result = await mount({
    merged: {
      ...modelConfig(),
      serve: { inboxAgent: enabled },
    },
    user: { originalSettings: { serve: { inboxAgent: enabled } } },
  });
  expect(existsSync(result.casesFile)).toBe(false);
  expect(result.journal.seen).toEqual([]);
  expect(result.config).toHaveBeenCalled();
});

it('reports an unavailable preference source until the learning reader is mounted', () => {
  const bindings = createInboxExecutorModelPoolBindings({
    modelRouteHealthTracker: {
      snapshot: () => ({
        v: 1,
        generatedAt: 0,
        windowMs: 0,
        activeSessionWindowMs: 0,
        routes: [],
      }),
      recordLocalEvent: vi.fn(),
    },
    getRoutesConfig: vi.fn(modelConfig) as never,
    loadDaemonSettings: () => ({
      user: { originalSettings: { serve: { inboxAgent: enabled } } },
    }),
  });
  expect(() => bindings.executorDeps.readConfirmedPreferences('a')).toThrow(
    InboxKnowledgePreferencesUnavailableError,
  );
  const reader = vi.fn(() => []);
  bindings.mountDeps.onConfirmedPreferencesReady(reader);
  expect(bindings.executorDeps.readConfirmedPreferences('a')).toEqual([]);
  expect(reader).toHaveBeenCalledWith('a');
});
