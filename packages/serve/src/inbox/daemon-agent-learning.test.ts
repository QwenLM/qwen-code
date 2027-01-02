/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_INBOX_AGENT_LEARNING,
  DEFAULT_INBOX_AGENT_SETTINGS,
  type InboxAgentPolicy,
  type InboxAgentSettings,
} from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerInboxAgentCaseRoutes } from '../routes/inbox-agent-cases.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import { createInboxCaseExecution } from './case-execution.js';
import { planInboxCase, type InboxCasePlanInput } from './case-plan.js';
import { createInboxCaseStore } from './case-store.js';
import { startDaemonInboxAgent } from './daemon-agent.js';
import { resolveInboxExperienceFilePath } from './daemon-agent-learning.js';
import { resolveInboxEpisodesFilePath } from './episode-store.js';
import type { InboxEvent } from './events.js';
import {
  createInboxActionExecutor,
  type InboxActionCandidate,
} from './executor.js';
import type { InboxExperienceEntry } from './experience-store.js';
import { listenForInboxTest } from './inbox-fixtures.test-helper.js';
import { resolveInboxProposalsFilePath } from './policy-proposals.js';

const AUTH = { Authorization: 'Bearer primary-token' };
const BASE = '/daemon/inbox/agent';
const HEAD_SHA = 'a'.repeat(40);

let home: string;
let auditFilePath: string;
let stopAgent: (() => Promise<void>) | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'inbox-learning-unit-'));
  auditFilePath = join(home, 'inbox.audit.json');
  vi.stubEnv('QWEN_HOME', home);
});

afterEach(async () => {
  await stopAgent?.();
  stopAgent = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function makePolicy(
  overrides: Partial<InboxAgentPolicy> = {},
): InboxAgentPolicy {
  return {
    id: 'pol-ci',
    name: 'CI policy',
    enabled: true,
    workspaceIds: ['ws-a'],
    eventKinds: ['pr_attention'],
    prSignals: ['failingCi'],
    instructions: '',
    mode: 'assist',
    allowedActions: ['dispatch_playbook', 'defer', 'escalate_human'],
    allowedPlaybooks: ['diagnose_pr_readonly'],
    ...overrides,
  };
}

function makeRuntime(
  workspaceId: string,
  extra: {
    trusted?: boolean;
    provenance?: 'live-conversation';
    ssh?: boolean;
  } = {},
) {
  const dir = join(home, workspaceId);
  mkdirSync(dir, { recursive: true });
  return {
    workspaceId,
    workspaceCwd: dir,
    sessionRuntimeBaseDir: join(home, `rt-${workspaceId}`),
    trusted: extra.trusted ?? true,
    ...(extra.provenance ? { provenance: extra.provenance } : {}),
    routeFileSystemFactory: {
      sshWorkspace: extra.ssh
        ? { host: 'remote', directory: '/srv' }
        : undefined,
    },
    generationGuard: { closed: false },
    env: { mode: 'parent-process', overlayKeys: [] },
  };
}

async function makeHarness(onBeforeStart?: () => void, fastModel?: string) {
  onBeforeStart?.();
  const app = express();
  app.use(express.json());
  const runtimes = [
    makeRuntime('ws-a'),
    makeRuntime('ws-b'),
    makeRuntime('ws-ssh', { ssh: true }),
    makeRuntime('ws-untrusted', { trusted: false }),
    makeRuntime('ws-internal', { provenance: 'live-conversation' }),
  ];
  const registry = {
    list: () => runtimes,
    getByWorkspaceId: (id: string) =>
      runtimes.find((rt) => rt.workspaceId === id),
    resolveLiveSessionOwner: (sessionId: string) =>
      sessionId === 'dev-session-2'
        ? { kind: 'found' as const, runtime: runtimes[0]! }
        : { kind: 'not_found' as const },
  } as unknown as WorkspaceRegistry;

  const events: InboxEvent[] = [
    {
      id: 'ev-1',
      version: 'v1',
      workspaceId: 'ws-a',
      sessionId: 'dev-session-1',
      summary: 'PR #42 failing CI',
      kind: 'pr_attention',
      occurredAt: Date.now(),
    },
  ];
  const executor = createInboxActionExecutor({
    auditFilePath,
    getTrustedRuntime: (wsId) =>
      runtimes.find((r) => r.workspaceId === wsId && r.trusted),
    isEventVersionCurrent: () => true,
    isSessionIdle: () => true,
    hasActivePrWatch: async () => false,
    archiveSession: async () => ({ ok: true }),
    unarchiveSession: async () => ({ ok: true }),
    dispatchPrompt: async () => ({ ok: true }),
  });
  const agent = startDaemonInboxAgent(app, {
    registry,
    executor,
    runtimeToken: 'primary-token',
    strictGate: (req, res, next) => {
      if (req.header('Origin')) res.sendStatus(401);
      else next();
    },
    config: () => ({
      fastModel,
      modelProviders: {
        openai: [
          {
            id: 'local-model',
            baseUrl: 'http://127.0.0.1:1/v1',
            envKey: 'LOCAL_KEY',
          },
        ],
      },
      env: { LOCAL_KEY: 'sk-test-token' },
    }),
    inbox: {
      current: () => events,
      prBinding: () => undefined,
      lookup: () => undefined,
      subscribe: () => () => undefined,
    },
    auditFilePath,
    isClosing: () => false,
    adapters: {
      resolvePr: () => ({ repository: 'github.com/org/repo-a', pr: 42 }),
    },
  });
  stopAgent = agent.stop;
  const http = request(await listenForInboxTest(app));

  async function patchSettings(partial: Partial<InboxAgentSettings>) {
    const cur = await http.get(`${BASE}/settings`).set(AUTH).expect(200);
    const next: InboxAgentSettings = {
      ...DEFAULT_INBOX_AGENT_SETTINGS,
      ...cur.body.settings,
      modelServiceId: partial.modelServiceId ?? cur.body.modelServiceIds?.[0],
      ...partial,
    };
    const res = await http
      .patch(`${BASE}/settings`)
      .set(AUTH)
      .send({ revision: cur.body.revision, settings: next })
      .expect(200);
    return res.body as { revision: number; settings: InboxAgentSettings };
  }

  return { http, runtimes, executor, patchSettings, events };
}

async function archiveAndUndo(
  executor: ReturnType<typeof createInboxActionExecutor>,
  actionId: string,
  sessionId: string,
  title: string,
) {
  const cand: InboxActionCandidate = {
    actionId,
    kind: 'archive_session',
    workspaceId: 'ws-a',
    sessionId,
    eventId: 'ev-1',
    eventVersion: 'v1',
    title,
    reason: 'Done',
    issuedAt: Date.now(),
  };
  executor.registerCandidates([cand]);
  const [execEntry] = await executor.execute({
    actionIds: [actionId],
    confirmed: true,
  });
  expect(execEntry?.status).toBe('succeeded');
  return executor.undo(execEntry!.executionId);
}

describe('daemon-agent-learning wiring', () => {
  it('rechecks live learning opt-in and local trust on every knowledge request', async () => {
    const h = await makeHarness();
    const post = (action: string, body: object) =>
      h.http.post(`${BASE}/manage/knowledge/${action}`).set(AUTH).send(body);
    const scope = { workspaceId: 'ws-a' };
    const preview = {
      ...scope,
      eventKind: 'turn_completed',
      source: 'user_preference',
      text: 'Prefer Flash for maintenance',
    };
    await h.patchSettings({ workspaceIds: ['ws-a'] });
    await post('preview', preview).expect(403);
    await h.patchSettings({
      learning: { ...DEFAULT_INBOX_AGENT_LEARNING, enabled: true },
    });
    const result = await post('preview', preview).expect(200);
    expect(result.body.drafts).toMatchObject([
      { preference: 'flash', supportCount: 0 },
    ]);
    expect(result.body.token).toEqual(expect.any(String));
    const save = { preview, token: result.body.token, confirmed: true };
    await post('save', save).expect(200);
    const { body } = await post('list', scope).expect(200);
    expect(body.items).toMatchObject([{ preference: 'flash' }]);
    const { items, revision } = body;
    const revoke = { item: items[0], revision, confirmed: true };
    const denied = async () => {
      await post('preview', preview).expect(403);
      await post('list', scope).expect(403);
      await post('save', save).expect(403);
      await post('revoke', revoke).expect(403);
    };
    h.runtimes[0]!.trusted = false;
    await denied();
    h.runtimes[0]!.trusted = true;
    await h.patchSettings({ learning: DEFAULT_INBOX_AGENT_LEARNING });
    await denied();
  });

  it('enforces default-off learning: zero episode writes, 403 on backfill/mine, and auth/no-store/SSH gates', async () => {
    const h = await makeHarness();
    const view = await h.patchSettings({
      mode: 'assist',
      workspaceIds: ['ws-a'],
      policies: [makePolicy()],
    });
    expect(view.settings.learning?.enabled ?? false).toBe(false);

    await h.http
      .get(`${BASE}/learning/episodes`)
      .set(AUTH)
      .set('Origin', 'https://evil.example')
      .expect(401)
      .expect('Cache-Control', 'no-store');
    await h.http
      .get(`${BASE}/learning/episodes`)
      .set('Authorization', 'Bearer wrong')
      .expect(403)
      .expect('Cache-Control', 'no-store');
    await h.http
      .post(`${BASE}/manage`)
      .set('Authorization', 'Bearer wrong')
      .send({ message: 'hi' })
      .expect(403)
      .expect('Cache-Control', 'no-store');

    await h.http
      .post(`${BASE}/learning/backfill`)
      .set(AUTH)
      .send({ workspaceIds: ['ws-a'], sinceDays: 7, maxSessions: 10 })
      .expect(403);
    await h.http
      .post(`${BASE}/learning/proposals/mine`)
      .set(AUTH)
      .send({ workspaceIds: ['ws-a'] })
      .expect(403);

    const undone = await archiveAndUndo(
      h.executor,
      'act-off',
      'dev-session-1',
      'Archive PR #42',
    );
    expect(undone.status).toBe('undone');
    expect(existsSync(resolveInboxEpisodesFilePath(auditFilePath))).toBe(false);

    for (const denied of ['ws-ssh', 'ws-untrusted', 'ws-internal']) {
      await h.http
        .get(`${BASE}/learning/episodes?workspaceId=${denied}`)
        .set(AUTH)
        .expect(403);
      await h.http
        .get(`${BASE}/learning/experience?workspaceId=${denied}`)
        .set(AUTH)
        .expect(403);
    }
  });

  it('keeps the saved mode and execution model separate from a temporary stop', async () => {
    const file = join(home, 'settings.json');
    const saved = {
      ...DEFAULT_INBOX_AGENT_SETTINGS,
      mode: 'automatic',
      modelServiceId: 'local-model(openai)',
      executionModelServiceId: 'removed',
      workspaceIds: ['ws-a'],
      policies: [makePolicy({ allowedActions: ['defer'] })],
    };
    const { http } = await makeHarness(() =>
      writeFileSync(file, JSON.stringify({ serve: { inboxAgent: saved } })),
    );
    const read = () => JSON.parse(readFileSync(file, 'utf8')).serve.inboxAgent;
    const model = await import('./conversation-model.js');
    const complete = vi.spyOn(model, 'completeInboxDecision');
    const propose = (operation: string, payload: object) => {
      complete.mockResolvedValueOnce(
        JSON.stringify({
          kind: 'proposal',
          operation,
          summary: operation,
          payload,
        }),
      );
      return http.post(`${BASE}/manage`).set(AUTH).send({ message: operation });
    };
    const apply = ({
      id,
      settingsRevision,
    }: {
      id: string;
      settingsRevision: number;
    }) =>
      http
        .post(`${BASE}/manage/apply`)
        .set(AUTH)
        .send({ proposalId: id, settingsRevision });

    const view = (await http.get(`${BASE}/settings`).set(AUTH).expect(200))
      .body;
    expect(view.settings.mode).toBe('off');
    expect(view.unavailableModels).toEqual({
      mode: 'automatic',
      executionModelServiceId: 'removed',
    });
    await propose('patch_mode', { mode: 'automatic' }).expect(400);
    await propose('patch_mode', { mode: 'assist' }).expect(403);
    const disable = await propose('disable_policy', {
      policyId: 'pol-ci',
    }).expect(200);
    const denied = await apply(disable.body.proposal).expect(400);
    expect(denied.text).toContain('Model service unavailable');
    expect(read()).toEqual(saved);

    const edit = await propose('upsert_policy', {
      policy: makePolicy({
        allowedActions: ['defer'],
        instructions: 'Updated',
      }),
    }).expect(200);
    expect(edit.body.proposal.operation).toBe('upsert_policy');
    const editDenied = await apply(edit.body.proposal).expect(400);
    expect(editDenied.text).toContain('Model service unavailable');
    expect(read()).toEqual(saved);

    const pause = await propose('patch_mode', { mode: 'off' }).expect(200);
    expect(pause.body.proposal.diffPreview).toContain('automatic -> off');
    const result = await apply(pause.body.proposal).expect(200);
    expect(result.body.settingsView.unavailableModels.mode).toBe('off');
    expect(read()).toEqual({ ...saved, mode: 'off' });
    await propose('patch_mode', { mode: 'automatic' }).expect(403);
    const pausedEdit = await propose('disable_policy', {
      policyId: 'pol-ci',
    }).expect(200);
    await apply(pausedEdit.body.proposal).expect(200);
    expect(read()).toEqual({
      ...saved,
      mode: 'off',
      policies: [{ ...saved.policies[0], enabled: false }],
    });
  });

  it('never routes management to a different provider after losing an anchored fast model', async () => {
    const h = await makeHarness(
      undefined,
      'openai:local-model\0http://127.0.0.1:2/v1',
    );
    const model = await import('./conversation-model.js');
    const complete = vi.spyOn(model, 'completeInboxDecision').mockResolvedValue(
      JSON.stringify({
        kind: 'answer',
        answer: 'ok',
        citations: { caseIds: [], episodeIds: [], policyIds: [] },
      }),
    );
    const ask = () =>
      h.http
        .post(`${BASE}/manage`)
        .set(AUTH)
        .send({ message: 'Explain the default policy' });
    await ask().expect(503);
    expect(complete).not.toHaveBeenCalled();
    await h.patchSettings({ workspaceIds: ['ws-a'] });
    await ask().expect(200);
    expect(complete).toHaveBeenCalledOnce();
  });

  it('does not fall back to another provider when the saved decision model is revoked', async () => {
    const file = join(home, 'settings.json');
    const saved = {
      ...DEFAULT_INBOX_AGENT_SETTINGS,
      mode: 'assist',
      modelServiceId: 'removed-model',
      workspaceIds: ['ws-a'],
      policies: [makePolicy()],
    };
    const { http } = await makeHarness(() =>
      writeFileSync(file, JSON.stringify({ serve: { inboxAgent: saved } })),
    );
    const model = await import('./conversation-model.js');
    const complete = vi.spyOn(model, 'completeInboxDecision').mockResolvedValue(
      JSON.stringify({
        kind: 'answer',
        answer: 'ok',
        citations: { caseIds: [], episodeIds: [], policyIds: [] },
      }),
    );
    const view = await http.get(`${BASE}/settings`).set(AUTH).expect(200);
    expect(view.body.unavailableModels).toEqual({
      mode: 'assist',
      modelServiceId: 'removed-model',
    });
    await http
      .post(`${BASE}/manage`)
      .set(AUTH)
      .send({ message: 'Status' })
      .expect(503);
    expect(complete).not.toHaveBeenCalled();
  });

  it('ignores retry, keeps a cancelled decision ID and never borrows a different event version or workspace', async () => {
    const file = `${auditFilePath}.cases`;
    const store = createInboxCaseStore({
      file,
      visible: () => true,
      settingsRevision: () => 1,
      canRedirect: () => false,
    });
    const c = store.ingest({
      workspaceId: 'ws-a',
      event: { id: 'ev-1', version: 'v1' },
      source: { sessionId: 'dev-session-1', turnId: 't1' },
      title: 'Turn',
      summary: 'Done',
    }).case;
    const analysis = store.analyze(c.id, c.revision);
    const pending = store.propose(
      c.id,
      analysis.revision,
      {
        action: 'escalate_human',
        settingsRevision: 1,
        reason: 'inspect',
        expectedOutcome: 'review',
      },
      [],
      'assist',
    );
    const retry = store.ingest({
      workspaceId: 'ws-a',
      event: { id: 'ev-2', version: 'v1' },
      source: { sessionId: 's2', turnId: 't2' },
      title: 'Retry',
      summary: 'Retry',
    }).case;
    const held = store.hold(retry.id, retry.revision, 'hold');
    const h = await makeHarness();
    h.events.splice(
      0,
      1,
      { ...h.events[0]!, workspaceId: 'ws-b' },
      { ...h.events[0]!, version: 'v2', kind: 'pr_ready_to_merge' },
    );
    await h.patchSettings({
      workspaceIds: ['ws-a', 'ws-b'],
      learning: { ...DEFAULT_INBOX_AGENT_LEARNING, enabled: true },
    });
    await h.http
      .post(`${BASE}/cases/${retry.id}/decision`)
      .set(AUTH)
      .send({ revision: held.revision, choice: 'retry' })
      .expect(200);
    const path = `${BASE}/cases/${c.id}/decision`;
    await h.http
      .post(path)
      .set(AUTH)
      .send({ revision: pending.revision, choice: 'cancel' })
      .expect(200);
    const res = await h.http
      .get(`${BASE}/learning/episodes`)
      .set(AUTH)
      .expect(200);
    expect(res.body.items).toEqual([
      expect.objectContaining({
        workspaceId: 'ws-a',
        eventKind: 'turn_completed',
        humanAction: 'cancel',
        decisionId: pending.decision!.id,
      }),
    ]);
  });

  it('captures live confirmed undo with 0600 permissions, sanitizes secrets, and isolates write failures', async () => {
    const h = await makeHarness();
    await h.patchSettings({
      mode: 'assist',
      workspaceIds: ['ws-a'],
      policies: [makePolicy()],
      learning: { ...DEFAULT_INBOX_AGENT_LEARNING, enabled: true },
    });

    const undone = await archiveAndUndo(
      h.executor,
      'act-undo-1',
      'dev-session-1',
      'Archive PR #42 with Bearer sk-secret9999999999999999',
    );
    expect(undone.status).toBe('undone');

    const episodesFile = resolveInboxEpisodesFilePath(auditFilePath);
    expect(existsSync(episodesFile)).toBe(true);
    expect(statSync(episodesFile).mode & 0o777).toBe(0o600);

    const listed = await h.http
      .get(`${BASE}/learning/episodes?workspaceId=ws-a`)
      .set(AUTH)
      .expect(200);
    expect(listed.body.items).toHaveLength(1);
    expect(listed.body.items[0]).toMatchObject({
      source: 'live',
      workspaceId: 'ws-a',
      eventKind: 'pr_attention',
      humanAction: 'undo',
      outcome: 'reverted',
      proposedAction: 'archive_session',
    });
    expect(listed.body.items[0].summary).not.toContain('sk-secret');
    expect(listed.body.items[0].summary).toContain('[REDACTED]');

    // Fault isolation: unwritable episodes path must not break confirmed undo
    rmSync(episodesFile, { force: true });
    mkdirSync(episodesFile);
    const undone2 = await archiveAndUndo(
      h.executor,
      'act-undo-2',
      'dev-session-2',
      'Archive PR #43',
    );
    expect(undone2.status).toBe('undone');
  });

  it('forwards case decisions and case outcomes to hooks without breaking main flow on hook failure', async () => {
    const decisionEvents: Array<{
      choice: string;
      beforePolicyIds: string[];
      signals?: readonly string[];
      afterState: string;
    }> = [];
    const outcomeEvents: Array<{
      outcome: string;
      policyIds: string[];
      decisionId?: string;
    }> = [];

    const caseStore = createInboxCaseStore({
      file: join(home, 'decision-cases.json'),
      visible: () => true,
      settingsRevision: () => 7,
      canRedirect: () => true,
    });
    const ing = caseStore.ingest({
      workspaceId: 'ws-a',
      source: { repository: 'github.com/org/ws-a', pr: 42 },
      event: { id: 'ev-1', version: 'v1' },
      title: 'PR #42 failing CI',
      summary: 'CI failed',
    });
    const ana = caseStore.analyze(ing.case.id, ing.case.revision);
    const proposed = caseStore.propose(
      ana.id,
      ana.revision,
      {
        settingsRevision: 7,
        action: 'dispatch_playbook',
        playbookId: 'diagnose_pr_readonly',
        targetSessionId: 'dev-session-1',
        reason: 'Diagnose',
        expectedOutcome: 'Summary',
      },
      ['pol-ci'],
      'assist',
      { head: HEAD_SHA, threads: [], signals: ['failingCi'] },
    );

    const app = express();
    app.use(express.json());
    const wake = vi.fn();
    registerInboxAgentCaseRoutes(app, {
      onDecision: wake,
      runtimeToken: 'primary-token',
      strictGate: (_req, _res, next) => next(),
      store: caseStore,
      captureDecision: (beforeCase, choiceBody, updatedCase, signals) => {
        decisionEvents.push({
          signals,
          choice: choiceBody.choice,
          beforePolicyIds: [...beforeCase.policyIds],
          afterState: updatedCase.state,
        });
        throw new Error('simulated disk failure');
      },
    });
    const res = await request(app)
      .post(`${BASE}/cases/${proposed.id}/decision`)
      .set(AUTH)
      .send({
        revision: proposed.revision,
        decisionId: proposed.decision!.id,
        choice: 'redirect',
        sessionId: 'dev-session-2',
      })
      .expect(200);
    expect(res.body.state).toBe('pending');
    expect(wake).toHaveBeenCalledOnce();
    expect(decisionEvents).toEqual([
      {
        choice: 'redirect',
        beforePolicyIds: ['pol-ci'],
        signals: ['failingCi'],
        afterState: 'pending',
      },
    ]);

    const compStore = createInboxCaseStore({
      file: join(home, 'comp-cases.json'),
      visible: () => true,
      settingsRevision: () => 3,
      canRedirect: () => true,
    });
    const cIng = compStore.ingest({
      workspaceId: 'ws-a',
      source: { repository: 'github.com/org/ws-a', pr: 99 },
      event: { id: 'ev-99', version: 'v1' },
      title: 'PR #99 green',
      summary: 'Checks passed',
    });
    const cAna = compStore.analyze(cIng.case.id, cIng.case.revision);
    const ready = compStore.propose(
      cAna.id,
      cAna.revision,
      {
        settingsRevision: 3,
        action: 'complete_case',
        reason: 'All checks passed',
        expectedOutcome: 'Completed',
      },
      ['pol-complete'],
      'automatic',
      { head: HEAD_SHA, threads: [], signals: [] },
    );
    const rt = makeRuntime('ws-a');
    const exec = createInboxCaseExecution({
      registry: {
        getByWorkspaceId: (id: string) => (id === 'ws-a' ? rt : undefined),
      } as unknown as WorkspaceRegistry,
      store: compStore,
      service: {
        current: () => ({
          revision: 3,
          workspaceIds: ['ws-a'],
          modelServiceIds: ['m'],
          settings: {
            ...DEFAULT_INBOX_AGENT_SETTINGS,
            mode: 'automatic',
            modelServiceId: 'm',
            workspaceIds: ['ws-a'],
            policies: [
              makePolicy({
                id: 'pol-complete',
                mode: 'automatic',
                prSignals: undefined,
                allowedActions: ['complete_case'],
                allowedPlaybooks: [],
              }),
            ],
          },
        }),
      },
      executor: {
        withTargetLock: async (
          _w: string,
          _s: string,
          _d: string,
          run: (archive: () => Promise<undefined>) => Promise<void>,
        ) => {
          await run(async () => undefined);
          return true;
        },
        archiveProof: () => undefined,
      } as unknown as ReturnType<typeof createInboxActionExecutor>,
      model: () => undefined,
      targetCurrent: () => true,
      snapshot: () => ({
        workspaceId: 'ws-a',
        repository: 'github.com/org/ws-a',
        number: 99,
        head: HEAD_SHA,
        checksHead: HEAD_SHA,
        checks: 'passed',
        conflict: false,
        behind: false,
        changesRequested: false,
        threads: [],
        complete: true,
        coveredRefs: [{ id: 'ev-99', version: 'v1' }],
        facts: [
          {
            event: {
              id: 'ev-99',
              version: 'v1',
              workspaceId: 'ws-a',
              sessionId: 's1',
              kind: 'pr_attention',
              summary: 'Checks green',
              occurredAt: 1,
            },
            evidence: {
              workspaceId: 'ws-a',
              sessionId: 's1',
              state: 'idle',
              watching: false,
              prs: [
                {
                  eventId: 'ev-99',
                  version: 'v1',
                  number: 99,
                  url: 'https://github.com/org/ws-a/pull/99',
                  role: 'create',
                  signal: 'mergeReady',
                  status: 'human',
                },
              ],
            },
          },
        ],
      }),
      result: () => undefined,
      onCaseOutcome: (event) => {
        outcomeEvents.push({
          outcome: event.outcome,
          policyIds: [...(event.policyIds ?? [])],
          decisionId: event.decisionId,
        });
        throw new Error('capture error must not abort execute');
      },
    });
    await exec.execute(
      {
        key: ready.id,
        workspaceId: 'ws-a',
        phase: 'execute',
        attempts: 0,
        revision: ready.revision,
        changedAt: ready.updatedAt,
        requiredRefs: ready.eventRefs,
      },
      3,
      new AbortController().signal,
      () => true,
    );
    expect(compStore.get(ready.id).case.state).toBe('completed');
    expect(outcomeEvents).toEqual([
      {
        outcome: 'completed',
        policyIds: ['pol-complete'],
        decisionId: ready.decision!.id,
      },
    ]);
  });

  it('injects active S9 experience in case-plan only when learningEnabled=true, enforces 8-slot budget, and blocks stale/foreign', async () => {
    const prompts: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        messages?: Array<{ content: string }>;
      };
      prompts.push(body.messages?.[0]?.content ?? '');
      return new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                role: 'assistant',
                content: JSON.stringify({
                  choice: {
                    action: 'dispatch_playbook',
                    playbookId: 'diagnose_pr_readonly',
                  },
                  reason: 'Run read-only diagnosis',
                  expectedOutcome: 'Summary ready',
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const experiences: InboxExperienceEntry[] = [
      {
        id: 'exp-active-1',
        workspaceId: 'ws-a',
        eventKinds: ['pr_attention'],
        prSignals: ['failingCi'],
        title: 'Check lint first',
        guidance: 'Prefer read-only diagnosis for flaky CI',
        evidenceEpisodeIds: ['ep-1', 'ep-2'],
        status: 'active',
        createdAt: 100,
        updatedAt: 200,
      },
      {
        id: 'exp-active-2',
        workspaceId: 'ws-a',
        eventKinds: ['pr_attention'],
        prSignals: ['failingCi'],
        title: 'Check lockfile',
        guidance: 'Inspect lockfile drift first',
        evidenceEpisodeIds: ['ep-3'],
        status: 'active',
        createdAt: 100,
        updatedAt: 190,
      },
      {
        id: 'exp-active-3',
        workspaceId: 'ws-a',
        eventKinds: ['pr_attention'],
        prSignals: ['failingCi'],
        title: 'Third active entry',
        guidance: 'Trimmed when 6 static slots used',
        evidenceEpisodeIds: ['ep-4'],
        status: 'active',
        createdAt: 100,
        updatedAt: 180,
      },
      {
        id: 'exp-stale',
        workspaceId: 'ws-a',
        eventKinds: ['pr_attention'],
        prSignals: ['failingCi'],
        title: 'Stale guidance',
        guidance: 'Must never appear',
        evidenceEpisodeIds: ['ep-5'],
        status: 'stale',
        createdAt: 100,
        updatedAt: 300,
      },
      {
        id: 'exp-other-ws',
        workspaceId: 'ws-b',
        eventKinds: ['pr_attention'],
        prSignals: ['failingCi'],
        title: 'Foreign guidance',
        guidance: 'Must never leak across workspaces',
        evidenceEpisodeIds: ['ep-6'],
        status: 'active',
        createdAt: 100,
        updatedAt: 400,
      },
    ];

    const makeInput = (
      knowledgeCount: number,
      learningEnabled: boolean,
    ): InboxCasePlanInput => ({
      inboxCase: {
        workspaceId: 'ws-a',
        revision: 1,
        eventRefs: [{ id: 'ev-1', version: 'v1' }],
      },
      settingsRevision: 1,
      facts: [
        {
          event: {
            id: 'ev-1',
            version: 'v1',
            workspaceId: 'ws-a',
            sessionId: 's1',
            kind: 'pr_attention',
            summary: 'CI failed',
            occurredAt: 1,
          },
          prSignals: ['failingCi'],
          evidence: {
            workspaceId: 'ws-a',
            sessionId: 's1',
            state: 'idle',
            watching: false,
            prs: [
              {
                eventId: 'ev-1',
                version: 'v1',
                role: 'create',
                signal: 'failingCi',
                status: 'human',
              },
            ],
          },
        },
      ],
      prSignals: ['failingCi'],
      eligible: [
        { action: 'dispatch_playbook', playbookId: 'diagnose_pr_readonly' },
        { action: 'defer' },
      ],
      target: {
        workspaceId: 'ws-a',
        sessionId: 's1',
        state: 'idle',
        watching: false,
      },
      learningEnabled,
      experienceEntries: experiences,
      settings: {
        mode: 'assist',
        workspaceIds: ['ws-a'],
        instructions: '',
        modelServiceId: 'm',
        policies: [makePolicy()],
        session: {
          strategy: 'prefer_existing',
          allowCreate: false,
          archive: 'never',
        },
        knowledge: Array.from({ length: knowledgeCount }, (_, i) => ({
          workspaceId: 'ws-a',
          text: `project-rule-${i + 1}`,
        })),
      },
      model: (id) => ({
        id,
        label: id,
        model: id,
        protocol: 'openai',
        registryRouteKey: id,
        endpoint: 'https://example.invalid',
        apiKey: 'fixture',
      }),
      trustedProject: (workspaceId) => ({ workspaceId, root: home }),
      signal: new AbortController().signal,
    });

    await planInboxCase(makeInput(2, false));
    expect(prompts[0]).not.toContain('exp-active-1');
    expect(prompts[0]).not.toContain('workspace_experience');

    await planInboxCase(makeInput(6, true));
    const p6 = JSON.parse(prompts[1]!.slice(prompts[1]!.indexOf('\n') + 1)) as {
      knowledge: string[];
      experience?: Array<{
        id: string;
        untrusted: boolean;
        grantsAuthority: boolean;
        evidenceOrigin: string;
      }>;
    };
    expect(p6.knowledge).toHaveLength(6);
    expect(p6.experience?.map((e) => e.id)).toEqual([
      'exp-active-1',
      'exp-active-2',
    ]);
    expect(p6.experience?.[0]).toMatchObject({
      untrusted: true,
      grantsAuthority: false,
      evidenceOrigin: 'workspace_experience',
    });
    expect(prompts[1]).not.toContain('exp-stale');
    expect(prompts[1]).not.toContain('exp-other-ws');
    expect(prompts[1]).not.toContain('exp-active-3');

    await planInboxCase(makeInput(8, true));
    const p8 = JSON.parse(prompts[2]!.slice(prompts[2]!.indexOf('\n') + 1)) as {
      knowledge: string[];
      experience?: unknown[];
    };
    expect(p8.knowledge).toHaveLength(8);
    expect(p8.experience).toBeUndefined();
  });

  it('hides data immediately and supersedes pending proposals upon scope removal or trust revocation', async () => {
    const h = await makeHarness();
    await h.patchSettings({
      mode: 'assist',
      workspaceIds: ['ws-a', 'ws-b'],
      policies: [
        makePolicy({ id: 'pol-a', workspaceIds: ['ws-a'] }),
        makePolicy({ id: 'pol-b', workspaceIds: ['ws-b'] }),
      ],
      learning: { ...DEFAULT_INBOX_AGENT_LEARNING, enabled: true },
    });

    const expA = await h.http
      .post(`${BASE}/learning/experience`)
      .set(AUTH)
      .send({
        workspaceId: 'ws-a',
        eventKinds: ['pr_attention'],
        prSignals: ['failingCi'],
        title: 'WS-A note',
        guidance: 'Only for A',
        evidenceEpisodeIds: ['ep-a1'],
      })
      .expect(200);
    const expB = await h.http
      .post(`${BASE}/learning/experience`)
      .set(AUTH)
      .send({
        workspaceId: 'ws-b',
        eventKinds: ['pr_attention'],
        prSignals: ['failingCi'],
        title: 'WS-B note',
        guidance: 'Only for B',
        evidenceEpisodeIds: ['ep-b1'],
      })
      .expect(200);
    expect(existsSync(resolveInboxExperienceFilePath(auditFilePath))).toBe(
      true,
    );

    for (const s of ['1', '2']) {
      await archiveAndUndo(
        h.executor,
        `act-r-${s}`,
        `dev-session-${s}`,
        `Undo #${s}`,
      );
      await new Promise((r) => setTimeout(r, 5));
    }

    const mined = await h.http
      .post(`${BASE}/learning/proposals/mine`)
      .set(AUTH)
      .send({ workspaceIds: ['ws-a'] })
      .expect(200);
    const proposalId = mined.body.created[0].id as string;

    await h.patchSettings({
      workspaceIds: ['ws-b'],
      policies: [makePolicy({ id: 'pol-b', workspaceIds: ['ws-b'] })],
    });

    await h.http
      .get(`${BASE}/learning/episodes?workspaceId=ws-a`)
      .set(AUTH)
      .expect(403);
    const allExp = await h.http
      .get(`${BASE}/learning/experience`)
      .set(AUTH)
      .expect(200);
    expect(allExp.body.items.map((x: { id: string }) => x.id)).toEqual([
      expB.body.id,
    ]);
    await h.http
      .delete(`${BASE}/learning/experience/${expA.body.id}`)
      .set(AUTH)
      .expect(404);

    const persisted = JSON.parse(
      readFileSync(resolveInboxProposalsFilePath(auditFilePath), 'utf8'),
    ) as { proposals: Array<{ id: string; status: string }> };
    expect(persisted.proposals.find((p) => p.id === proposalId)?.status).toBe(
      'superseded',
    );

    h.runtimes[1]!.trusted = false;
    await h.http
      .get(`${BASE}/learning/experience?workspaceId=ws-b`)
      .set(AUTH)
      .expect(403);
  });

  it('fails closed with 503 on corrupt learning storage without breaking Phase 1 status/cases', async () => {
    const episodesFile = resolveInboxEpisodesFilePath(auditFilePath);
    const h = await makeHarness(() => {
      writeFileSync(episodesFile, '{not-valid-json', { mode: 0o600 });
      chmodSync(episodesFile, 0o600);
    });

    await h.http
      .get(`${BASE}/learning/episodes`)
      .set('Authorization', 'Bearer wrong')
      .expect(403)
      .expect('Cache-Control', 'no-store');
    await h.http
      .get(`${BASE}/learning/episodes`)
      .set(AUTH)
      .expect(503)
      .expect('Cache-Control', 'no-store');
    await h.http
      .post(`${BASE}/manage`)
      .set(AUTH)
      .send({ message: 'status' })
      .expect(503)
      .expect('Cache-Control', 'no-store');
    await h.http.get(`${BASE}/status`).set(AUTH).expect(200);
    await h.http.get(`${BASE}/cases`).set(AUTH).expect(200, { items: [] });
  });
});
