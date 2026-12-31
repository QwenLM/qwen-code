/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { onTestFinished, vi } from 'vitest';
import {
  DEFAULT_INBOX_AGENT_SETTINGS,
  type InboxAgentSettings,
} from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import {
  createInboxCaseExecution,
  type InboxExecutionDeps,
} from './case-execution.js';
import type { InboxPrSnapshot } from './case-result.js';
import { createInboxCaseStore } from './case-store.js';
import * as model from './conversation-model.js';
import {
  createInboxActionExecutor,
  type InboxArchiveAdmissionPhase,
} from './executor.js';
import { gh, mkColdChats, mkSum, sig } from './inbox-fixtures.test-helper.js';

export const dispatch = {
  action: 'dispatch_playbook',
  playbookId: 'maintain_pr',
};
export const source = { repository: 'github.com/org/repo', pr: 7 };
export const pr = { url: gh(7), number: 7, source: 'create' as const };
export const reply = (choice: object) =>
  JSON.stringify({ choice, reason: 'UNTRUSTED', expectedOutcome: 'UNTRUSTED' });

export async function fixture(singleEvent = false) {
  const sessions: Array<ReturnType<typeof mkSum>> = [];
  const f = await mkColdChats('inbox-s6-', {
    sessions,
    bridge: { hasSessionOrPendingRegistration: () => false },
  });
  onTestFinished(() => rm(f.base, { recursive: true, force: true }));
  const { rt, ws, base } = f;
  Object.assign(rt.env, { effectiveEnv: { HOME: base, QWEN_HOME: base } });
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: ws, stdio: 'pipe' });
  git('init');
  git('remote', 'add', 'origin', 'https://github.com/org/repo.git');
  const workspaceId = rt.workspaceId;
  const dev = randomUUID();
  await f.writeRec(dev);
  const live = (sessionId: string) =>
    mkSum({ sessionId, workspaceCwd: ws, prs: [pr] });
  sessions.push(live(dev));
  const registry = {
    getByWorkspaceId: () => rt,
    getManagedEntryByWorkspaceId: () => undefined,
    resolveLiveSessionOwner: (id: string) =>
      sessions.some((s) => s.sessionId === id)
        ? { kind: 'found', runtime: rt }
        : { kind: 'not_found' },
  } as unknown as WorkspaceRegistry;
  const settings: InboxAgentSettings = {
    ...structuredClone(DEFAULT_INBOX_AGENT_SETTINGS),
    mode: 'automatic',
    modelServiceId: 'm',
    workspaceIds: [workspaceId],
    policies: [
      {
        id: 'p',
        name: 'PR',
        enabled: true,
        workspaceIds: [workspaceId],
        eventKinds: ['pr_attention'],
        instructions: '',
        mode: 'automatic',
        allowedActions: [
          'dispatch_playbook',
          'create_session',
          'resume_session',
          'archive_session',
        ],
        allowedPlaybooks: ['maintain_pr'],
      },
    ],
  };
  const view = {
    revision: 1,
    settings,
    workspaceIds: [workspaceId, 'visible'],
    modelServiceIds: ['m'],
  };
  const open = () =>
    createInboxCaseStore({
      file: join(base, 'cases.json'),
      settingsRevision: () => view.revision,
      visible: () => true,
      canRedirect: () => false,
    });
  const store = open();
  const signals = [
    'failingCi',
    'conflict',
    'changesRequested',
    'unresolvedThreads',
  ] as const;
  const facts = signals
    .slice(0, singleEvent ? 1 : signals.length)
    .map((signal) => {
      const event = {
        workspaceId,
        sessionId: dev,
        kind: 'pr_attention',
        id: signal,
        version: '1',
        summary: 'UNTRUSTED',
        occurredAt: 1,
      };
      return {
        event,
        evidence: {
          workspaceId,
          sessionId: dev,
          state: 'idle' as const,
          watching: false,
          prs: [
            {
              ...pr,
              eventId: signal,
              version: '1',
              role: 'create' as const,
              status: 'human' as const,
              signal,
            },
          ],
        },
      };
    });
  const snapshot: InboxPrSnapshot = {
    workspaceId,
    repository: 'github.com/Org/Repo',
    number: 7,
    head: 'a'.repeat(40),
    checksHead: 'a'.repeat(40),
    checks: 'failed',
    conflict: true,
    behind: false,
    changesRequested: true,
    threads: [{ id: 'review', resolved: false }],
    complete: true,
    get coveredRefs() {
      return facts.map(({ event }) => ({
        id: event.id,
        version: event.version,
      }));
    },
    facts,
  };
  const ingest = (id: string, version: string) =>
    store.ingest({
      workspaceId,
      source,
      title: 'PR',
      summary: 'PR',
      event: { id, version },
    });
  for (const { event } of facts) ingest(event.id, event.version);
  const id = store.list().items[0]!.id;
  const run = vi
    .spyOn(model, 'completeInboxDecision')
    .mockResolvedValue(reply(dispatch));
  vi.spyOn(model, 'completeInboxDecisionWithUsage').mockImplementation(
    async (...args) => ({
      text: await model.completeInboxDecision(...args),
      metadata: { configuredModel: 'm', outputTokens: 7 },
    }),
  );
  const archiveSession = vi.fn(
    async (
      _runtime: typeof rt,
      _sessionId: string,
      guard?: (phase: InboxArchiveAdmissionPhase) => void | Promise<void>,
    ): Promise<
      { ok: true; maintenanceError?: string } | { ok: false; reason: string }
    > => {
      guard?.('before_close');
      guard?.('after_close');
      return { ok: true };
    },
  );
  const idle = { value: true };
  const executor = createInboxActionExecutor({
    auditFilePath: join(base, 'audit.json'),
    maxAuditEntries: 1,
    getTrustedRuntime: () => rt,
    isEventVersionCurrent: () => true,
    isSessionIdle: () => idle.value,
    hasActivePrWatch: async () => false,
    archiveSession,
    unarchiveSession: async () => ({ ok: true }),
    dispatchPrompt: async () => {
      throw new Error('unrestricted');
    },
  });
  type Adapter = NonNullable<InboxExecutionDeps['restricted']>;
  const proofs = new Map<string, Awaited<ReturnType<Adapter['admit']>>>();
  const admit = vi.fn<Adapter['admit']>(async (op) => {
    op.assertCurrent();
    if (op.action === 'create_session') {
      await f.writeRec(op.sessionId);
      sessions.push({
        ...live(op.sessionId),
        prs: [{ ...pr, state: 'merged' as const }],
      });
    }
    if (op.action === 'resume_session') sessions.push(live(op.sessionId));
    const proof = {
      durable: true as const,
      key: op.key,
      workspaceId,
      action: op.action,
      id: randomUUID(),
      sessionId: op.sessionId,
      turnId: op.action === 'create_session' ? undefined : randomUUID(),
    };
    proofs.set(op.key, proof);
    return proof;
  });
  const supports = vi.fn(() => true);
  const deps: InboxExecutionDeps = {
    store,
    service: { current: () => view },
    registry,
    executor,
    collectPrWatches: async () => new Map(),
    model: (id) => ({
      id,
      label: id,
      model: id,
      protocol: 'openai',
      registryRouteKey: id,
      endpoint: 'https://example.invalid',
      apiKey: 'fixture',
    }),
    snapshot: () => snapshot,
    targetCurrent: () => true,
    result: () => undefined,
    restricted: { admit, supports, lookup: async (_, key) => proofs.get(key) },
  };
  const hooks = () => createInboxCaseExecution(deps);
  const current = () => deps.store.get(id).case;
  const decide = async (choice: object = dispatch) => {
    run.mockResolvedValueOnce(reply(choice));
    const h = hooks();
    await h.decide(h.work()[0]!, 1, sig());
    return current();
  };
  const execute = async (budget = true, signal = sig()) => {
    const h = hooks();
    await h.execute(h.work()[0]!, 1, signal, () => budget);
    return current();
  };
  const pass = () => {
    Object.assign(snapshot, {
      checks: 'passed',
      conflict: false,
      changesRequested: false,
      threads: [{ id: 'review', resolved: true }],
    });
    deps.result = () => snapshot;
  };
  return {
    ...f,
    dev,
    live,
    sessions,
    settings,
    view,
    store,
    open,
    admit,
    supports,
    proofs,
    archiveSession,
    executor,
    idle,
    snapshot,
    facts,
    id,
    hooks,
    deps,
    run,
    decide,
    execute,
    current,
    ingest,
    pass,
  };
}
