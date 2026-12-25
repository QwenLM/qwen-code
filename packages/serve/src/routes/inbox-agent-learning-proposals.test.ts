/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DaemonClient, createInboxLearningClient } from '@qwen-code/sdk/daemon';
import {
  DEFAULT_INBOX_AGENT_LEARNING,
  DEFAULT_INBOX_AGENT_SETTINGS,
  INBOX_AGENT_PLAYBOOK_IDS,
  inboxAgentSettingsSchema,
  type InboxAgentSettings,
} from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import {
  InboxAgentSettingsError,
  type InboxAgentSettingsService,
  type SettingsView,
} from '../inbox/agent-settings.js';
import { createInboxEpisodeStore } from '../inbox/episode-store.js';
import { createInboxExperienceStore } from '../inbox/experience-store.js';
import { replayInboxPolicies } from '../inbox/policy-replay.js';
import {
  createInboxPolicyProposalService,
  resolveInboxProposalsFilePath,
  type InboxMineProposalsResult,
} from '../inbox/policy-proposals.js';
import { tagListener } from '../local-control/listener-identity.js';
import {
  INBOX_AGENT_LEARNING_PROPOSALS_ROUTE_BASE,
  registerInboxAgentLearningProposalRoutes,
} from './inbox-agent-learning-proposals.js';
const base = INBOX_AGENT_LEARNING_PROPOSALS_ROUTE_BASE;
const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});
async function startServer(
  onTestFinished: (fn: () => Promise<void> | void) => void,
) {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-proposals-http-'));
  tempDirs.push(dir);
  const state = {
    nowMs: Date.parse('2026-12-22T12:00:00.000Z'),
    revision: 5,
    visible: new Set(['ws-a', 'ws-b']),
    offline: false,
    settings: {
      ...DEFAULT_INBOX_AGENT_SETTINGS,
      mode: 'assist',
      modelServiceId: 'model-1',
      workspaceIds: ['ws-a', 'ws-b'],
      policies: [],
      learning: {
        ...DEFAULT_INBOX_AGENT_LEARNING,
        enabled: true,
        minPatternSupport: 3,
        minAgreementRate: 0.75,
      },
    } as InboxAgentSettings,
  };
  const isVisible = (ws: string) => {
    if (state.offline) throw new Error('internal disk path /secret/leak');
    return state.visible.has(ws);
  };
  const episodeStore = createInboxEpisodeStore({
    file: join(dir, 'inbox.episodes.json'),
    visible: isVisible,
    learning: () => state.settings.learning!,
    now: () => state.nowMs,
  });
  const experienceStore = createInboxExperienceStore({
    file: join(dir, 'inbox.experience.json'),
    isWorkspaceAuthorized: isVisible,
    now: () => state.nowMs,
  });
  const settingsService: Pick<InboxAgentSettingsService, 'current' | 'update'> =
    {
      current(): SettingsView {
        if (state.offline) throw new Error('sensitive settings path');
        return structuredClone({
          revision: state.revision,
          settings: state.settings,
          workspaceIds: [...state.visible],
          modelServiceIds: ['model-1'],
        });
      },
      update(input: unknown): SettingsView {
        if (state.offline) throw new Error('sensitive settings path');
        const req = input as { revision: number; settings: InboxAgentSettings };
        const parsed = inboxAgentSettingsSchema.safeParse(req.settings);
        if (!parsed.success) {
          throw new InboxAgentSettingsError(400, 'Invalid settings');
        }
        if (req.revision !== state.revision) {
          throw new InboxAgentSettingsError(
            409,
            'Inbox Agent settings changed',
          );
        }
        state.settings = structuredClone(parsed.data);
        state.revision++;
        return structuredClone({
          revision: state.revision,
          settings: state.settings,
          workspaceIds: [...state.visible],
          modelServiceIds: ['model-1'],
        });
      },
    };
  // Seed episodes for ws-a positive pattern and ws-b unmatched corrections.
  for (let i = 0; i < 3; i++) {
    episodeStore.append({
      source: 'live',
      workspaceId: 'ws-a',
      correlationKey: `corr-a-${i}`,
      eventKind: 'turn_completed',
      prSignals: [],
      sessionOwnership: 'developer',
      hadActiveWatch: false,
      proposedAction: 'dismiss_event',
      humanAction: 'accept',
      outcome: 'completed',
      summary: `Accepted dismiss ${i}`,
      recordedAt: state.nowMs - 30_000 + i * 1_000,
    });
  }
  for (let i = 0; i < 2; i++) {
    episodeStore.append({
      source: 'live',
      workspaceId: 'ws-b',
      correlationKey: `corr-b-${i}`,
      eventKind: 'pr_attention',
      prSignals: ['failingCi'],
      sessionOwnership: 'developer',
      hadActiveWatch: false,
      policyIds: [],
      humanAction: 'reject',
      outcome: 'escalated',
      summary: `Rejected CI ${i}`,
      recordedAt: state.nowMs - 20_000 + i * 1_000,
    });
  }
  const service = createInboxPolicyProposalService({
    file: resolveInboxProposalsFilePath(join(dir, 'inbox.audit.json')),
    isWorkspaceVisible: isVisible,
    episodeStore,
    settingsService,
    experienceStore,
    now: () => state.nowMs,
  });
  const app = express();
  app.use(express.json());
  registerInboxAgentLearningProposalRoutes(app, {
    runtimeToken: 'primary-secret',
    strictGate: (req, res, next) => {
      if (req.headers['x-strict'] === '0') {
        res.sendStatus(401);
        return;
      }
      next();
    },
    service,
  });
  const server = app.listen(0, '127.0.0.1');
  onTestFinished(
    () => new Promise<void>((resolve) => server.close(() => resolve())),
  );
  tagListener(server, { kind: 'primary' });
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { baseUrl, state, episodeStore, experienceStore, service };
}
describe('registerInboxAgentLearningProposalRoutes', () => {
  const diagnosis = INBOX_AGENT_PLAYBOOK_IDS.find(
    (id: string) => id === 'diagnose_pr_readonly',
  );
  for (const kind of ['create_policy', 'update_policy'] as const) {
    it.runIf(diagnosis)(
      `mines, replays and accepts registered PR diagnosis through ${kind}`,
      async ({ onTestFinished }) => {
        const { baseUrl, state, episodeStore } =
          await startServer(onTestFinished);
        const learning = createInboxLearningClient(
          new DaemonClient({ baseUrl, token: 'primary-secret' }),
        );
        episodeStore.clear('ws-a');
        if (kind === 'update_policy') {
          state.settings.policies.push({
            id: 'ci',
            name: 'CI',
            enabled: true,
            workspaceIds: ['ws-a'],
            eventKinds: ['pr_attention'],
            prSignals: ['failingCi', 'conflict'],
            mode: 'assist',
            instructions: '',
            allowedActions: ['defer'],
            allowedPlaybooks: [],
          });
        }
        for (let i = 0; i < 3; i++) {
          episodeStore.append({
            source: 'live',
            workspaceId: 'ws-a',
            correlationKey: `diag-${i}`,
            eventKind: 'pr_attention',
            prSignals: ['failingCi', 'conflict'],
            sessionOwnership: 'agent_private',
            hadActiveWatch: false,
            proposedAction: 'dispatch_playbook',
            proposedPlaybook: diagnosis,
            humanAction: 'accept',
            outcome: 'readonly_diagnosis_ready',
            summary: 'Diagnosed CI',
            recordedAt: state.nowMs - 1000 + i,
          });
        }
        const { created } = await learning.mineInboxProposals({
          workspaceIds: ['ws-a'],
        });
        expect(created).toMatchObject([
          {
            kind,
            supportCount: 3,
            draftPolicy: { allowedPlaybooks: [diagnosis] },
            replaySummary: { eligibleCount: 3, exactActionMatchCount: 3 },
          },
        ]);
        const accepted = await learning.decideInboxProposal(created[0]!.id, {
          settingsRevision: state.revision,
          choice: 'accept',
          expectedReplayId: created[0]!.replaySummary.id!,
        });
        expect(accepted.proposal.status).toBe('accepted');
        expect(state.settings.policies).toMatchObject([
          {
            allowedActions: expect.arrayContaining(['dispatch_playbook']),
            allowedPlaybooks: [diagnosis],
          },
        ]);
      },
    );
  }
  it('passes real SDK learningValidators end-to-end across mine, list, snooze, accept, and rollback', async ({
    onTestFinished,
  }) => {
    const { baseUrl, state, episodeStore, experienceStore } =
      await startServer(onTestFinished);
    const client = new DaemonClient({ baseUrl, token: 'primary-secret' });
    const learning = createInboxLearningClient(client);
    // Initial empty list validated by SDK learningValidators().proposalList
    expect(await learning.listInboxProposals()).toEqual({ items: [] });
    // Mine proposals validated by SDK learningValidators().mineProposalsResult
    const mined = await learning.mineInboxProposals();
    expect(mined.created).toHaveLength(2);
    expect(mined.skippedExisting).toBe(0);
    const policyProp = mined.created.find((p) => p.kind === 'create_policy')!;
    const expProp = mined.created.find(
      (p) => p.kind === 'experience_candidate',
    )!;
    const listedA = await learning.listInboxProposals({
      workspaceId: 'ws-a',
      status: 'pending',
    });
    expect(listedA.items).toEqual([policyProp]);
    const snoozed = await learning.decideInboxProposal(policyProp.id, {
      settingsRevision: state.revision,
      choice: 'snooze',
      snoozeDays: 2,
    });
    expect(snoozed.proposal.status).toBe('snoozed');
    state.nowMs += 2 * 86_400_000;
    const wokenList = await learning.listInboxProposals({
      workspaceId: 'ws-a',
      status: 'pending',
    });
    expect(wokenList.items).toHaveLength(1);
    // Accept policy proposal validated by SDK learningValidators().decideResult(id)
    const editedPolicy = { ...policyProp.draftPolicy!, name: 'Edited dismiss' };
    const editedReplay = replayInboxPolicies({
      baselineSettings: state.settings,
      candidateSettings: { ...state.settings, policies: [editedPolicy] },
      episodes: episodeStore.list({ workspaceId: 'ws-a', limit: 100 }).items,
      authorizedWorkspaceIds: ['ws-a'],
      workspaceIds: ['ws-a'],
      now: state.nowMs,
    });
    const accepted = await learning.decideInboxProposal(policyProp.id, {
      settingsRevision: state.revision,
      choice: 'accept',
      editedPolicy,
      expectedReplayId: editedReplay.id,
    });
    expect(accepted.proposal.status).toBe('accepted');
    expect(accepted.proposal.draftPolicy).toEqual(editedPolicy);
    expect(accepted.proposal.previousPolicy).toBeNull();
    expect(accepted.settingsView?.settings.policies).toHaveLength(1);
    // Accept experience proposal validated by SDK learningValidators().decideResult(id)
    const acceptedExp = await learning.decideInboxProposal(expProp.id, {
      settingsRevision: accepted.settingsView!.revision,
      choice: 'accept',
      expectedReplayId: expProp.replaySummary.id!,
    });
    expect(acceptedExp.proposal.status).toBe('accepted');
    expect(acceptedExp.settingsView).toBeUndefined();
    expect(experienceStore.list({ workspaceId: 'ws-b' })).toHaveLength(1);
    // Rollback policy proposal validated by SDK learningValidators().rollbackResult(id)
    const rolled = await learning.rollbackInboxProposal(policyProp.id, {
      settingsRevision: accepted.settingsView!.revision,
    });
    expect(rolled.proposal.status).toBe('rolled_back');
    expect(rolled.settingsView.settings.policies).toEqual([]);
    const next = await learning.mineInboxProposals({ workspaceIds: ['ws-a'] });
    const dismissed = await learning.decideInboxProposal(next.created[0]!.id, {
      settingsRevision: rolled.settingsView.revision,
      choice: 'dismiss',
    });
    expect(dismissed.proposal.status).toBe('dismissed');
    expect(dismissed.settingsView).toBeUndefined();
  });
  it('enforces Cache-Control: no-store, strictGate, primary credential, 400/403/404/409, and sanitized 503', async ({
    onTestFinished,
  }) => {
    const { baseUrl, state } = await startServer(onTestFinished);
    const req = (
      method: string,
      path: string,
      options?: {
        body?: unknown;
        token?: string;
        strict?: boolean;
      },
    ) =>
      fetch(`${baseUrl}${path}`, {
        method,
        headers: {
          ...(options?.token !== undefined
            ? { Authorization: `Bearer ${options.token}` }
            : { Authorization: 'Bearer primary-secret' }),
          ...(options?.strict === false ? { 'x-strict': '0' } : {}),
          ...(options?.body !== undefined
            ? { 'Content-Type': 'application/json' }
            : {}),
        },
        ...(options?.body !== undefined
          ? { body: JSON.stringify(options.body) }
          : {}),
      });
    // 401 strictGate + 403 wrong credential across all 4 routes, all with no-store
    for (const [method, path, body] of [
      ['GET', base, undefined],
      ['POST', `${base}/mine`, {}],
      [
        'POST',
        `${base}/p-1/decide`,
        { settingsRevision: 5, choice: 'dismiss' },
      ],
      ['POST', `${base}/p-1/rollback`, { settingsRevision: 5 }],
    ] as const) {
      const r401 = await req(method, path, { body, strict: false });
      expect(r401.status).toBe(401);
      expect(r401.headers.get('cache-control')).toBe('no-store');
      const r403 = await req(method, path, { body, token: 'wrong-token' });
      expect(r403.status).toBe(403);
      expect(r403.headers.get('cache-control')).toBe('no-store');
    }
    // 400 strict validation
    for (const query of [
      'unknown=1',
      'status=bogus',
      'workspaceId=',
      'workspaceId=ws-a&workspaceId=ws-b',
    ]) {
      expect((await req('GET', `${base}?${query}`)).status).toBe(400);
    }
    expect(
      (await req('POST', `${base}/mine`, { body: { extra: 1 } })).status,
    ).toBe(400);
    expect(
      (
        await req('POST', `${base}/%20%20/decide`, {
          body: { settingsRevision: 5, choice: 'dismiss' },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await req('POST', `${base}/bad%00id/rollback`, {
          body: { settingsRevision: 5 },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await req('POST', `${base}/p-1/decide`, {
          body: { settingsRevision: 5, choice: 'accept', snoozeDays: 2 },
        })
      ).status,
    ).toBe(400);
    // Mine once, then verify 403 escalation, 409 stale revision, 404 visibility isolation, and sanitized 503
    const mineRes = await req('POST', `${base}/mine`, { body: {} });
    expect(mineRes.status).toBe(200);
    expect(mineRes.headers.get('cache-control')).toBe('no-store');
    const mined: InboxMineProposalsResult = await mineRes.json();
    const prop = mined.created.find((p) => p.kind === 'create_policy')!;
    const dispatch = (allowedPlaybooks: readonly string[]) =>
      req('POST', `${base}/${prop.id}/decide`, {
        body: {
          settingsRevision: state.revision,
          choice: 'accept',
          expectedReplayId: prop.replaySummary.id!,
          editedPolicy: {
            ...prop.draftPolicy,
            allowedActions: ['dispatch_playbook'],
            allowedPlaybooks,
          },
        },
      });
    const registered: readonly string[] = INBOX_AGENT_PLAYBOOK_IDS;
    for (const [allowedPlaybooks, status] of [
      [[], 403],
      [['investigate_pr_ci'], 403],
      [['maintain_pr'], registered.includes('maintain_pr') ? 403 : 400],
      [['diagnose_pr_readonly'], diagnosis ? 403 : 400],
      [['unregistered'], 400],
    ] as const) {
      const rEscalation = await dispatch(allowedPlaybooks);
      expect(rEscalation.status).toBe(status);
      expect(rEscalation.headers.get('cache-control')).toBe('no-store');
    }
    expect(state.settings.policies).toEqual([]);
    // 409 stale revision
    const rConflict = await req('POST', `${base}/${prop.id}/decide`, {
      body: {
        settingsRevision: state.revision - 1,
        choice: 'accept',
        expectedReplayId: prop.replaySummary.id!,
      },
    });
    expect(rConflict.status).toBe(409);
    // 404 unknown proposal
    expect(
      (
        await req('POST', `${base}/nonexistent/decide`, {
          body: { settingsRevision: state.revision, choice: 'dismiss' },
        })
      ).status,
    ).toBe(404);
    // Revoke ws-a -> 403 on workspace filter, 404 on decide
    state.visible.delete('ws-a');
    expect((await req('GET', `${base}?workspaceId=ws-a`)).status).toBe(403);
    expect(
      (
        await req('POST', `${base}/${prop.id}/decide`, {
          body: { settingsRevision: state.revision, choice: 'dismiss' },
        })
      ).status,
    ).toBe(404);
    // Sanitized 503 on dependency failure (must not leak internal paths)
    state.offline = true;
    const r503 = await req('GET', base);
    expect(r503.status).toBe(503);
    expect(r503.headers.get('cache-control')).toBe('no-store');
    const body503 = await r503.json();
    expect(body503).toEqual({ error: 'Inbox learning proposals unavailable' });
  });
});
