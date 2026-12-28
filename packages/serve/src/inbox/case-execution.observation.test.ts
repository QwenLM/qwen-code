/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import express from 'express';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import {
  DEFAULT_INBOX_AGENT_LEARNING,
  DEFAULT_INBOX_AGENT_SETTINGS,
  type InboxAgentSettings,
} from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import { replaceUserInboxAgentSettings } from '@qwen-code/settings/config/serve-inbox-agent-store.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import { createInboxAgentSettingsService } from './agent-settings.js';
import { createInboxCaseExecution } from './case-execution.js';
import type { InboxPrSnapshot } from './case-result.js';
import { createInboxCaseStore } from './case-store.js';
import { inboxRoutes, type InboxModelRoute } from './conversation-model.js';
import { createDaemonInboxLearning } from './daemon-agent-learning.js';
import { resolveInboxEpisodesFilePath } from './episode-store.js';
import { createInboxActionExecutor } from './executor.js';
import { gh, mkColdChats, mkSum, sig } from './inbox-fixtures.test-helper.js';

const NOW = 1_800_000_000_000;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('wires sanitized triage usage from live fetch into M7 observations without changing non-observe contracts', async () => {
  const sessions: Array<ReturnType<typeof mkSum>> = [];
  const f = await mkColdChats('inbox-m6-m7-', {
    sessions,
    bridge: { hasSessionOrPendingRegistration: () => false },
  });
  onTestFinished(() => rm(f.base, { recursive: true, force: true }));
  vi.stubEnv('QWEN_HOME', f.base);
  vi.stubEnv('HOME', f.base);
  const { rt, ws, base } = f;
  Object.assign(rt.env, { effectiveEnv: { HOME: base, QWEN_HOME: base } });
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: ws, stdio: 'pipe' });
  git('init');
  git('remote', 'add', 'origin', 'https://github.com/org/repo.git');

  const workspaceId = rt.workspaceId;
  const dev = randomUUID();
  await f.writeRec(dev);
  const pr = { url: gh(7), number: 7, source: 'create' as const };
  sessions.push(mkSum({ sessionId: dev, workspaceCwd: ws, prs: [pr] }));
  const [httpRoute] = inboxRoutes({
    modelProviders: {
      gemini: [
        {
          id: 'gemini-flash',
          name: 'Flash',
          baseUrl: 'http://models.example:8080/team/v1beta',
          envKey: 'KEY',
        },
      ],
    },
    env: { KEY: 'secret-http-key' },
    inboxHttpModelBaseUrls: ['http://models.example:8080/team/v1beta'],
  });
  const anthropicRoute: InboxModelRoute = {
    id: 'kimi-k2(anthropic)',
    label: 'Kimi',
    model: 'kimi-k2',
    protocol: 'anthropic',
    registryRouteKey: 'anthropic:kimi-k2',
    endpoint: 'https://models.example/v1/messages',
    apiKey: 'secret-ant-key',
  };
  let activeRoute = anthropicRoute;
  const settings: InboxAgentSettings = {
    ...structuredClone(DEFAULT_INBOX_AGENT_SETTINGS),
    mode: 'observe',
    modelServiceId: activeRoute.id,
    workspaceIds: [workspaceId],
    learning: { ...DEFAULT_INBOX_AGENT_LEARNING, enabled: true },
    policies: [
      {
        id: 'p',
        name: 'PR',
        enabled: true,
        workspaceIds: [workspaceId],
        eventKinds: ['pr_attention'],
        instructions: '',
        mode: 'automatic',
        allowedActions: ['dispatch_playbook'],
        allowedPlaybooks: ['maintain_pr'],
      },
    ],
  };
  replaceUserInboxAgentSettings(settings, () => {});
  const registry = {
    getByWorkspaceId: (id: string) => (id === workspaceId ? rt : undefined),
    listAllEntries: () => [{ workspaceId, runtime: rt }],
    getManagedEntryByWorkspaceId: () => undefined,
    resolveLiveSessionOwner: (id: string) =>
      id === dev ? { kind: 'found', runtime: rt } : { kind: 'not_found' },
  } as unknown as WorkspaceRegistry;
  const view = {
    revision: 1,
    settings,
    workspaceIds: [workspaceId],
    modelServiceIds: [anthropicRoute.id, httpRoute!.id],
  };
  const store = createInboxCaseStore({
    file: join(base, 'cases.json'),
    settingsRevision: () => view.revision,
    visible: () => true,
    canRedirect: () => false,
  });
  const auditFilePath = join(base, 'inbox.audit.json');
  const learning = createDaemonInboxLearning({
    app: express(),
    strictGate: (_req, _res, next) => next(),
    auditFilePath,
    caseFilePath: join(base, 'cases.json'),
    registry,
    service: createInboxAgentSettingsService(() => ({
      workspaceIds: [workspaceId],
      modelServiceIds: [anthropicRoute.id, httpRoute!.id],
    })),
    caseStore: store,
    inbox: { current: () => [] },
    gate: (_req, _res, next) => next(),
    models: () => [anthropicRoute, httpRoute!],
    resolveDefaultModelId: () => anthropicRoute.id,
    now: () => NOW,
  });
  const event = {
    workspaceId,
    sessionId: dev,
    kind: 'pr_attention' as const,
    id: 'e1',
    version: '1',
    summary: 'CI failed',
    occurredAt: 1,
  };
  const snapshot: InboxPrSnapshot = {
    workspaceId,
    repository: 'github.com/Org/Repo',
    number: 7,
    head: 'a'.repeat(40),
    checksHead: 'a'.repeat(40),
    checks: 'failed',
    conflict: false,
    behind: false,
    changesRequested: false,
    threads: [],
    complete: true,
    coveredRefs: [{ id: event.id, version: event.version }],
    facts: [
      {
        event,
        evidence: {
          workspaceId,
          sessionId: dev,
          state: 'idle',
          watching: false,
          prs: [
            {
              ...pr,
              eventId: event.id,
              version: event.version,
              role: 'create',
              status: 'human',
              signal: 'failingCi',
            },
          ],
        },
      },
    ],
  };
  const executor = createInboxActionExecutor({
    auditFilePath,
    maxAuditEntries: 1,
    getTrustedRuntime: () => rt,
    isEventVersionCurrent: () => true,
    isSessionIdle: () => true,
    hasActivePrWatch: async () => false,
    archiveSession: async () => ({ ok: true }),
    unarchiveSession: async () => ({ ok: true }),
    dispatchPrompt: async () => {
      throw new Error('unrestricted');
    },
  });
  const admit = vi.fn();
  const outcome = vi.fn();
  const execution = createInboxCaseExecution({
    store,
    service: { current: () => view },
    registry,
    executor,
    collectPrWatches: async () => new Map(),
    model: (id) => (id === activeRoute.id ? activeRoute : undefined),
    snapshot: () => snapshot,
    targetCurrent: () => true,
    result: () => undefined,
    restricted: {
      admit,
      supports: () => true,
      lookup: async () => undefined,
    },
    onObservation: learning.recordObservation,
    onCaseOutcome: outcome,
  });
  const decisionText = JSON.stringify({
    choice: { action: 'dispatch_playbook', playbookId: 'maintain_pr' },
    reason: 'SECRET_REASON',
    expectedOutcome: 'SECRET_OUTCOME',
  });
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({
        role: 'assistant',
        stop_reason: 'end_turn',
        model: 'kimi-k2-thinking',
        content: [
          { type: 'thinking', thinking: 'SECRET_THOUGHT' },
          { type: 'text', text: decisionText },
        ],
        usage: {
          input_tokens: 9,
          output_tokens: 7,
          cache_read_input_tokens: 8,
          cache_creation_input_tokens: 3,
          reasoning_tokens: 42,
        },
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        modelVersion: httpRoute!.id,
        candidates: [
          {
            finishReason: 'STOP',
            content: { parts: [{ text: decisionText }] },
          },
        ],
        usageMetadata: {
          promptTokenCount: 15,
          candidatesTokenCount: 5,
          cachedContentTokenCount: 4,
          thoughtsTokenCount: 30,
        },
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        role: 'assistant',
        stop_reason: 'end_turn',
        model: 'kimi-k2-thinking',
        content: [{ type: 'text', text: decisionText }],
        usage: { input_tokens: 9, output_tokens: 7 },
      }),
    );
  vi.stubGlobal('fetch', fetcher);

  const ingestAndDecide = async (version: string) => {
    event.version = version;
    snapshot.coveredRefs = [{ id: event.id, version }];
    snapshot.facts[0]!.evidence!.prs![0]!.version = version;
    store.ingest({
      workspaceId,
      source: { repository: 'github.com/org/repo', pr: 7 },
      title: 'PR',
      summary: 'PR',
      event: { id: event.id, version },
    });
    const work = execution.work()[0]!;
    await execution.decide(work, view.revision, sig());
    return store.get(work.key).case;
  };

  const c1 = await ingestAndDecide('1');
  expect(c1.state).toBe('awaiting_user');
  expect(c1.decision).toBeUndefined();
  expect(admit).not.toHaveBeenCalled();
  expect(outcome).not.toHaveBeenCalled();
  expect(existsSync(resolveInboxEpisodesFilePath(auditFilePath))).toBe(false);

  activeRoute = httpRoute!;
  settings.modelServiceId = httpRoute!.id;
  replaceUserInboxAgentSettings(settings, () => {});
  const c2 = await ingestAndDecide('2');
  expect(c2.decision).toBeUndefined();

  const observed = learning.listObservations(workspaceId);
  expect(observed).toStrictEqual([
    {
      workspaceId,
      caseId: c1.id,
      caseRevision: c1.revision - 1,
      action: 'dispatch_playbook',
      playbookId: 'maintain_pr',
      prSignals: ['failingCi'],
      usage: {
        configuredModel: 'kimi-k2',
        responseModel: 'kimi-k2-thinking',
        inputTokens: 20,
        outputTokens: 7,
        cacheReadTokens: 8,
        cacheCreationTokens: 3,
      },
      recordedAt: NOW,
    },
    {
      workspaceId,
      caseId: c2.id,
      caseRevision: c2.revision - 1,
      action: 'dispatch_playbook',
      playbookId: 'maintain_pr',
      prSignals: ['failingCi'],
      usage: {
        configuredModel: 'gemini-flash',
        inputTokens: 15,
        outputTokens: 35,
        cacheReadTokens: 4,
      },
      recordedAt: NOW,
    },
  ]);
  expect(JSON.stringify(observed)).not.toMatch(
    /SECRET_|secret-|inbox-http:|models\.example/,
  );

  // Automatic mode keeps existing decision/propose contract with no usage attached or observation logged.
  activeRoute = anthropicRoute;
  settings.mode = 'automatic';
  settings.modelServiceId = anthropicRoute.id;
  replaceUserInboxAgentSettings(settings, () => {});
  const c3 = await ingestAndDecide('3');
  expect(c3.state).toBe('ready');
  expect(c3.decision).toMatchObject({
    action: 'dispatch_playbook',
    playbookId: 'maintain_pr',
  });
  expect(c3.decision).not.toHaveProperty('usage');
  expect(learning.listObservations(workspaceId)).toHaveLength(2);
  expect(fetcher).toHaveBeenCalledTimes(3);
});
