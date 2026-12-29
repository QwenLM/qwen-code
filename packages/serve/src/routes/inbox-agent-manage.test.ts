/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { once } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DaemonClient, createInboxLearningClient } from '@qwen-code/sdk/daemon';
import {
  DEFAULT_INBOX_AGENT_LEARNING,
  DEFAULT_INBOX_AGENT_SETTINGS,
  inboxAgentSettingsSchema,
  type InboxAgentPolicy,
  type InboxAgentSettings,
} from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import {
  InboxAgentSettingsError,
  type InboxAgentSettingsService,
  type SettingsView,
} from '../inbox/agent-settings.js';
import { createInboxCaseStore } from '../inbox/case-store.js';
import { createInboxEpisodeStore } from '../inbox/episode-store.js';
import { createInboxExperienceStore } from '../inbox/experience-store.js';
import { createInboxKnowledgePreferenceStore } from '../inbox/knowledge-preference-store.js';
import {
  MAX_MANAGE_PROPOSAL_TTL_MS,
  createInboxManageAgent,
} from '../inbox/manage-agent.js';
import {
  createInboxPolicyProposalService,
  resolveInboxProposalsFilePath,
  SUPPORTED_PROPOSAL_PLAYBOOKS,
} from '../inbox/policy-proposals.js';
import { tagListener } from '../local-control/listener-identity.js';
import {
  INBOX_AGENT_MANAGE_ROUTE_BASE,
  registerInboxAgentManageRoutes,
} from './inbox-agent-manage.js';

const base = INBOX_AGENT_MANAGE_ROUTE_BASE;
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const makePolicy = (
  overrides: Partial<InboxAgentPolicy> = {},
): InboxAgentPolicy => ({
  id: 'pol-a',
  name: 'Workspace A Policy',
  enabled: true,
  workspaceIds: ['ws-a'],
  eventKinds: ['turn_completed'],
  instructions: 'Dismiss routine completions.',
  mode: 'assist',
  allowedActions: ['dismiss_event', 'defer'],
  allowedPlaybooks: [],
  ...overrides,
});

async function startServer(
  onTestFinished: (fn: () => Promise<void> | void) => void,
  routeTimeoutMs?: number,
) {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-manage-http-'));
  tempDirs.push(dir);
  const state = {
    nowMs: Date.parse('2026-12-23T12:00:00.000Z'),
    revision: 5,
    visible: new Set(['ws-a', 'ws-b']),
    offline: false,
    modelReply: JSON.stringify({
      kind: 'answer',
      answer: 'Ready.',
      citations: { caseIds: [], episodeIds: [], policyIds: [] },
    }),
    onModelCall: undefined as
      | ((signal: AbortSignal) => Promise<string>)
      | undefined,
    settings: {
      ...DEFAULT_INBOX_AGENT_SETTINGS,
      mode: 'assist',
      modelServiceId: 'model-1',
      workspaceIds: ['ws-a', 'ws-b'],
      policies: [makePolicy()],
      learning: {
        ...DEFAULT_INBOX_AGENT_LEARNING,
        enabled: true,
        minPatternSupport: 3,
        minAgreementRate: 0.75,
      },
    } as InboxAgentSettings,
  };
  const isVisible = (ws: string) => {
    if (state.offline) throw new Error('internal secret /etc/daemon.key');
    return state.visible.has(ws);
  };
  const view = (): SettingsView => {
    if (state.offline) throw new Error('secret settings path /tmp/key');
    return structuredClone({
      revision: state.revision,
      settings: state.settings,
      workspaceIds: [...state.visible],
      modelServiceIds: ['model-1'],
    });
  };
  const settingsService: Pick<InboxAgentSettingsService, 'current' | 'update'> =
    {
      current: view,
      update(input: unknown): SettingsView {
        if (state.offline) throw new Error('secret settings path /tmp/key');
        const req = input as { revision: number; settings: InboxAgentSettings };
        const parsed = inboxAgentSettingsSchema.safeParse(req.settings);
        if (!parsed.success)
          throw new InboxAgentSettingsError(400, 'Invalid settings');
        if (req.revision !== state.revision)
          throw new InboxAgentSettingsError(
            409,
            'Inbox Agent settings changed',
          );
        state.settings = structuredClone(parsed.data);
        state.revision++;
        return view();
      },
    };
  const caseStore = createInboxCaseStore({
    file: join(dir, 'inbox.cases.json'),
    visible: isVisible,
    settingsRevision: () => state.revision,
    canRedirect: () => true,
  });
  const seededCase = caseStore.ingest({
    workspaceId: 'ws-a',
    event: { id: 'ev-1', version: 'v1' },
    title: 'PR #12 ready for check',
    summary: 'CI check complete',
    source: { repository: 'github.com/org/repo-a', pr: 12 },
  }).case;
  const episodeStore = createInboxEpisodeStore({
    file: join(dir, 'inbox.episodes.json'),
    visible: isVisible,
    learning: () => state.settings.learning!,
    now: () => state.nowMs,
  });
  for (let i = 0; i < 3; i++) {
    episodeStore.append({
      id: `ep-b-${i}`,
      source: 'live',
      workspaceId: 'ws-b',
      correlationKey: `corr-b-${i}`,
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
      id: `ep-a-${i}`,
      source: 'live',
      workspaceId: 'ws-a',
      correlationKey: `corr-a-${i}`,
      eventKind: 'pr_attention',
      prSignals: ['failingCi'],
      sessionOwnership: 'developer',
      hadActiveWatch: false,
      humanAction: 'reject',
      outcome: 'escalated',
      summary: `Rejected CI ${i}`,
      recordedAt: state.nowMs - 20_000 + i * 1_000,
    });
  }
  const experienceStore = createInboxExperienceStore({
    file: join(dir, 'inbox.experience.json'),
    isWorkspaceAuthorized: isVisible,
    now: () => state.nowMs,
  });
  const proposalService = createInboxPolicyProposalService({
    file: resolveInboxProposalsFilePath(join(dir, 'inbox.audit.json')),
    isWorkspaceVisible: isVisible,
    episodeStore,
    settingsService,
    experienceStore,
    now: () => state.nowMs,
  });
  const service = createInboxManageAgent({
    knowledgeStore: createInboxKnowledgePreferenceStore({
      file: join(dir, 'knowledge.json'),
      canAccess: isVisible,
    }),
    isWorkspaceVisible: isVisible,
    settingsService,
    caseStore,
    episodeStore,
    experienceStore,
    proposalService,
    completeModel: async ({ signal }) =>
      state.onModelCall ? state.onModelCall(signal) : state.modelReply,
    now: () => state.nowMs,
  });
  const app = express();
  app.use(express.json());
  registerInboxAgentManageRoutes(app, {
    runtimeToken: 'primary-secret',
    strictGate: (req, res, next) => {
      if (req.headers['x-strict'] === '0') {
        res.sendStatus(401);
        return;
      }
      next();
    },
    service,
    timeoutMs: routeTimeoutMs,
  });
  const server = app.listen(0, '127.0.0.1');
  onTestFinished(
    () => new Promise<void>((resolve) => server.close(() => resolve())),
  );
  tagListener(server, { kind: 'primary' });
  await once(server, 'listening');
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    state,
    seededCase,
    snapshot: () =>
      readdirSync(dir)
        .sort()
        .map((name) => [name, readFileSync(join(dir, name))]),
    experienceStore,
    proposalService,
    setReply(value: unknown) {
      state.modelReply =
        typeof value === 'string' ? value : JSON.stringify(value);
    },
  };
}

describe('registerInboxAgentManageRoutes', () => {
  it('binds explicit knowledge confirmation to preview and both revisions', async ({
    onTestFinished,
  }) => {
    const h = await startServer(onTestFinished);
    const post = async (
      action: string,
      body: object,
      status = 200,
      headers = {},
    ) => {
      const res = await fetch(`${h.baseUrl}${base}/knowledge/${action}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer primary-secret',
          ...headers,
        },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(status);
      expect(res.headers.get('cache-control')).toBe('no-store');
      if (res.ok) return res.json();
      return undefined;
    };
    const scope = { workspaceId: 'ws-a' };
    const preview = {
      ...scope,
      eventKind: 'pr_attention',
      prSignal: 'failingCi',
      source: 'user_preference',
      text: '维护用 Flash',
    };
    const before = h.snapshot();
    const { token } = await post('preview', preview);
    const save = { preview, token, confirmed: true };
    for (const action of ['list', 'save', 'revoke']) {
      await post(action, {}, 403, { Authorization: 'Bearer wrong' });
      await post(action, {}, 401, { 'x-strict': '0' });
    }
    await post('save', { preview, token }, 400);
    await post('save', { ...save, confirmed: false }, 400);
    await post('save', { ...save, drafts: [] }, 400);
    await post('save', { ...save, token: '0'.repeat(64) }, 409);
    for (const patch of [
      { source: 'user_correction' },
      { workspaceId: 'ws-b' },
      { text: '日常维护用 Flash' },
      { text: '维护用高能力模型' },
    ]) {
      await post('save', { ...save, preview: { ...preview, ...patch } }, 409);
    }
    for (const text of [
      '维护用 Flash，维护用高能力模型',
      '如果可以，维护用 Flash',
      '...',
    ]) {
      const input = { ...preview, text };
      expect(await post('preview', input)).not.toHaveProperty('token');
      await post('save', { ...save, preview: input }, 409);
    }
    h.state.revision++;
    await post('save', save, 409);
    expect(h.snapshot()).toEqual(before);
    const fresh = { ...save, token: (await post('preview', preview)).token };
    await post('save', fresh);
    const saved = await post('list', scope);
    expect(saved.items).toEqual([
      {
        ...scope,
        eventKind: 'pr_attention',
        prSignal: 'failingCi',
        routine: 'maintenance',
        preference: 'flash',
      },
    ]);
    expect((await post('list', { workspaceId: 'ws-b' })).items).toEqual([]);
    const confirm = async (text: string, status: number) => {
      const input = { ...preview, text };
      await post(
        'save',
        {
          preview: input,
          token: (await post('preview', input)).token,
          confirmed: true,
        },
        status,
      );
    };
    await confirm(preview.text, 200);
    await confirm('开发用 Flash，维护用低成本模型', 409);
    expect(await post('list', scope)).toEqual(saved);
    const revoke = {
      item: saved.items[0],
      revision: saved.revision,
      confirmed: true,
    };
    await post('revoke', { ...revoke, confirmed: false }, 400);
    await post(
      'revoke',
      { ...revoke, item: { ...revoke.item, preference: 'low_cost' } },
      409,
    );
    await post('revoke', revoke);
    await post('save', fresh, 409);
    expect((await post('list', scope)).items).toEqual([]);
    await confirm(preview.text, 200);
    await post('revoke', revoke, 409);
  });

  it('keeps knowledge preview local, scoped and read-only', async ({
    onTestFinished,
  }) => {
    const h = await startServer(onTestFinished);
    const before = h.snapshot();
    let calls = 0;
    h.state.onModelCall = async () => {
      calls++;
      return h.state.modelReply;
    };
    const post = async (overrides = {}, headers = {}, status = 200) => {
      const res = await fetch(`${h.baseUrl}${base}/knowledge/preview`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer primary-secret',
          ...headers,
        },
        body: JSON.stringify({
          workspaceId: 'ws-a',
          eventKind: 'pr_attention',
          prSignal: 'failingCi',
          source: 'user_preference',
          text: '维护用 Flash',
          ...overrides,
        }),
      });
      expect(res.status).toBe(status);
      expect(res.headers.get('cache-control')).toBe('no-store');
      const body = await res.text();
      expect(body).not.toMatch(/维护用|Bearer|ep-[ab]-|secret/);
      return res.ok ? (JSON.parse(body) as unknown) : body;
    };
    const first = await post();
    expect(first).toMatchObject({
      drafts: [
        {
          workspaceId: 'ws-a',
          eventKind: 'pr_attention',
          prSignal: 'failingCi',
          source: 'user_preference',
          status: 'draft',
          untrusted: true,
          grantsAuthority: false,
          preference: 'flash',
          supportCount: 0,
          evidenceFingerprints: [],
        },
      ],
    });
    expect(await post()).toEqual(first);
    for (const [text, reviewReason] of [
      ['维护用 Flash，维护用高能力模型', 'conflict'],
      ['Bearer secret', 'ambiguous'],
    ]) {
      expect(await post({ text, source: 'user_correction' })).toMatchObject({
        drafts: [
          {
            source: 'user_correction',
            preference: null,
            reviewReason,
            grantsAuthority: false,
          },
        ],
      });
    }
    await post({}, { Authorization: 'Bearer wrong' }, 403);
    await post({}, { 'x-strict': '0' }, 401);
    for (const invalid of [
      { evidence: [{ episodeId: 'ep-b-0' }] },
      { eventKind: 'turn_completed' },
      { text: ' ' },
      { text: 'x'.repeat(4097) },
    ])
      await post(invalid, {}, 400);
    h.state.settings.workspaceIds = ['ws-a'];
    await post({ workspaceId: 'ws-b' }, {}, 403);
    h.state.visible.delete('ws-a');
    await post({}, {}, 403);
    h.state.visible.add('ws-a');
    h.state.settings.learning!.enabled = false;
    await post({}, {}, 403);
    h.state.offline = true;
    await post({}, {}, 503);
    expect(calls).toBe(0);
    expect(h.state.revision).toBe(5);
    expect(h.snapshot()).toEqual(before);
  });

  it('passes real SDK learningValidators end-to-end for answer and all 7 operations', async ({
    onTestFinished,
  }) => {
    const h = await startServer(onTestFinished);
    h.state.settings.session = {
      ...h.state.settings.session,
      useWorktree: false,
    };
    const learning = createInboxLearningClient(
      new DaemonClient({ baseUrl: h.baseUrl, token: 'primary-secret' }),
    );
    const askAndApply = async (
      reply: unknown,
      message: string,
      ws?: string,
    ) => {
      h.setReply(reply);
      const res = await learning.askInboxAgentManager({
        message,
        ...(ws ? { workspaceId: ws } : {}),
      });
      expect(res.kind).toBe('proposal');
      if (res.kind !== 'proposal') throw new Error('expected proposal');
      const applied = await learning.applyInboxAgentProposal({
        proposalId: res.proposal.id,
        settingsRevision: res.proposal.settingsRevision,
      });
      expect(applied.applied).toBe(true);
      return { proposal: res.proposal, applied };
    };

    h.setReply({
      kind: 'answer',
      answer: 'Case was evaluated under pol-a.',
      citations: {
        caseIds: [h.seededCase.id, 'fabricated-case'],
        episodeIds: ['ep-a-0'],
        policyIds: ['pol-a'],
      },
    });
    expect(
      await learning.askInboxAgentManager({
        message: 'Why did this happen?',
        workspaceId: 'ws-a',
        conversationId: 'conv-sdk',
      }),
    ).toEqual({
      kind: 'answer',
      answer: 'Case was evaluated under pol-a.',
      citations: {
        caseIds: [h.seededCase.id],
        episodeIds: ['ep-a-0'],
        policyIds: ['pol-a'],
      },
    });

    // 1. patch_mode
    const m1 = await askAndApply(
      {
        kind: 'proposal',
        operation: 'patch_mode',
        summary: 'Observe',
        payload: { mode: 'observe' },
      },
      'Switch to observe',
    );
    expect(m1.proposal.replayReport?.sampleCount).toBe(5);
    expect(m1.applied.settingsView?.settings.mode).toBe('observe');
    await askAndApply(
      {
        kind: 'proposal',
        operation: 'patch_mode',
        summary: 'Assist',
        payload: { mode: 'assist' },
      },
      'Back to assist',
    );

    // 2. upsert_policy & 3. disable_policy
    const m2 = await askAndApply(
      {
        kind: 'proposal',
        operation: 'upsert_policy',
        summary: 'Add PR readonly diagnosis policy',
        payload: {
          policy: makePolicy({
            id: 'pol-ro',
            name: 'PR Readonly',
            workspaceIds: ['ws-b'],
            eventKinds: ['pr_attention'],
            prSignals: ['failingCi'],
            allowedActions: SUPPORTED_PROPOSAL_PLAYBOOKS.length
              ? ['dispatch_playbook', 'escalate_human']
              : ['escalate_human'],
            allowedPlaybooks: [...SUPPORTED_PROPOSAL_PLAYBOOKS],
          }),
        },
      },
      'Create readonly policy',
      'ws-b',
    );
    expect(
      m2.applied.settingsView?.settings.policies.some((p) => p.id === 'pol-ro'),
    ).toBe(true);
    const m3 = await askAndApply(
      {
        kind: 'proposal',
        operation: 'disable_policy',
        summary: 'Disable',
        payload: { policyId: 'pol-ro' },
      },
      'Disable pol-ro',
    );
    expect(
      m3.applied.settingsView?.settings.policies.find((p) => p.id === 'pol-ro')
        ?.enabled,
    ).toBe(false);

    // 4. update_experience
    const m4 = await askAndApply(
      {
        kind: 'proposal',
        operation: 'update_experience',
        summary: 'Add ws-a CI experience',
        payload: {
          workspaceId: 'ws-a',
          eventKinds: ['pr_attention'],
          prSignals: ['failingCi'],
          title: 'Escalate ws-a failing CI',
          guidance: 'Confirm before running diagnosis.',
          evidenceEpisodeIds: ['ep-a-0'],
        },
      },
      'Save experience',
      'ws-a',
    );
    expect(m4.proposal.replayReport).toBeUndefined();
    expect(h.experienceStore.list({ workspaceId: 'ws-a' })).toHaveLength(1);

    // 5. apply_proposal, 6. rollback_policy, 7. dismiss_proposal
    const mined = await h.proposalService.mine();
    const policyProp = mined.created.find((p) => p.kind === 'create_policy')!;
    const expProp = mined.created.find(
      (p) => p.kind === 'experience_candidate',
    )!;
    const m5 = await askAndApply(
      {
        kind: 'proposal',
        operation: 'apply_proposal',
        summary: 'Accept',
        payload: { proposalId: policyProp.id },
      },
      'Accept learned policy',
    );
    expect(m5.proposal.replayReport?.workspaceIds).toEqual(['ws-b']);
    expect(m5.applied.proposal?.status).toBe('accepted');
    const m6 = await askAndApply(
      {
        kind: 'proposal',
        operation: 'rollback_policy',
        summary: 'Rollback',
        payload: { proposalId: policyProp.id },
      },
      'Rollback policy',
    );
    expect(m6.applied.proposal?.status).toBe('rolled_back');
    const m7 = await askAndApply(
      {
        kind: 'proposal',
        operation: 'dismiss_proposal',
        summary: 'Dismiss',
        payload: { proposalId: expProp.id },
      },
      'Dismiss proposal',
    );
    expect(m7.applied.proposal?.status).toBe('dismissed');
  });

  it('enforces no-store, 401/403/400/409/503, AbortSignal disconnect, and route timeout', async ({
    onTestFinished,
  }) => {
    const h = await startServer(onTestFinished);
    const req = (
      path: string,
      opts?: {
        body?: unknown;
        token?: string;
        strict?: boolean;
        signal?: AbortSignal;
      },
    ) =>
      fetch(`${h.baseUrl}${path}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${opts?.token ?? 'primary-secret'}`,
          ...(opts?.strict === false ? { 'x-strict': '0' } : {}),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(opts?.body ?? {}),
        signal: opts?.signal,
      });

    for (const path of [base, `${base}/apply`]) {
      const r401 = await req(path, { strict: false });
      expect(r401.status).toBe(401);
      expect(r401.headers.get('cache-control')).toBe('no-store');
      const r403 = await req(path, { token: 'wrong-token' });
      expect(r403.status).toBe(403);
      expect(r403.headers.get('cache-control')).toBe('no-store');
    }

    expect((await req(base, { body: { message: '' } })).status).toBe(400);
    expect(
      (await req(base, { body: { message: 'Check', workspaceId: 'ws-evil' } }))
        .status,
    ).toBe(403);
    h.setReply({
      kind: 'proposal',
      operation: 'upsert_policy',
      summary: 'Write playbook',
      payload: {
        policy: makePolicy({
          id: 'pol-w',
          eventKinds: ['pr_attention'],
          allowedActions: ['dispatch_playbook'],
          allowedPlaybooks: ['maintain_pr'],
        }),
      },
    });
    expect((await req(base, { body: { message: 'Fix PR' } })).status).toBe(403);
    h.setReply({
      kind: 'proposal',
      operation: 'disable_policy',
      summary: 'Disable missing',
      payload: { policyId: 'pol-missing' },
    });
    expect(
      (await req(base, { body: { message: 'Disable missing rule' } })).status,
    ).toBe(409);
    h.setReply({
      kind: 'proposal',
      operation: 'rollback_policy',
      summary: 'Rollback missing',
      payload: { proposalId: 'prop-missing' },
    });
    expect(
      (await req(base, { body: { message: 'Rollback missing proposal' } }))
        .status,
    ).toBe(409);
    expect(
      (
        await req(`${base}/apply`, {
          body: {
            proposalId: 'mgmt-unknown',
            settingsRevision: h.state.revision,
          },
        })
      ).status,
    ).toBe(409);

    // 409 conflict, replay, and TTL expiry
    h.setReply({
      kind: 'proposal',
      operation: 'patch_mode',
      summary: 'Pause',
      payload: { mode: 'off' },
    });
    const created = (await (
      await req(base, { body: { message: 'Pause' } })
    ).json()) as {
      proposal: { id: string; settingsRevision: number };
    };
    const apply = ({
      id: proposalId,
      settingsRevision,
    }: typeof created.proposal) =>
      req(`${base}/apply`, { body: { proposalId, settingsRevision } });
    const { id, settingsRevision } = created.proposal;
    expect(
      (await apply({ id, settingsRevision: settingsRevision + 1 })).status,
    ).toBe(409);
    const applied = await apply(created.proposal);
    expect(applied.status).toBe(200);
    expect(applied.headers.get('cache-control')).toBe('no-store');
    expect((await apply(created.proposal)).status).toBe(409);

    h.setReply({
      kind: 'proposal',
      operation: 'patch_mode',
      summary: 'Resume',
      payload: { mode: 'assist' },
    });
    const expiring = (await (
      await req(base, { body: { message: 'Resume' } })
    ).json()) as {
      proposal: { id: string; settingsRevision: number };
    };
    h.state.nowMs += MAX_MANAGE_PROPOSAL_TTL_MS;
    expect((await apply(expiring.proposal)).status).toBe(409);

    // 503 invalid model JSON & sanitized dependency failure
    h.setReply('not-json');
    expect((await req(base, { body: { message: 'Explain' } })).status).toBe(
      503,
    );
    h.state.offline = true;
    const offline = await req(base, { body: { message: 'Explain' } });
    expect(offline.status).toBe(503);
    const offlineBody = await offline.text();
    expect(offlineBody).not.toContain('/etc/daemon.key');
    expect(offlineBody).not.toContain('/tmp/key');
    h.state.offline = false;

    // Client disconnect aborts downstream model signal
    let onAbort!: () => void;
    const abortedSeen = new Promise<void>((r) => {
      onAbort = r;
    });
    let onStart!: () => void;
    const started = new Promise<void>((r) => {
      onStart = r;
    });
    h.state.onModelCall = (signal) =>
      new Promise<string>((_res, rej) => {
        onStart();
        signal.addEventListener('abort', () => {
          onAbort();
          rej(new DOMException('Aborted', 'AbortError'));
        });
      });
    const ctrl = new AbortController();
    const inflight = req(base, {
      body: { message: 'Long' },
      signal: ctrl.signal,
    }).catch(() => undefined);
    await started;
    ctrl.abort();
    await abortedSeen;
    await inflight;

    // Route timeout returns sanitized 503 with Cache-Control: no-store
    const hShort = await startServer(onTestFinished, 40);
    hShort.state.onModelCall = (signal) =>
      new Promise<string>((_res, rej) => {
        signal.addEventListener('abort', () =>
          rej(new DOMException('Timeout', 'AbortError')),
        );
      });
    const timedOut = await fetch(`${hShort.baseUrl}${base}`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer primary-secret',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ message: 'Slow' }),
    });
    expect(timedOut.status).toBe(503);
    expect(timedOut.headers.get('cache-control')).toBe('no-store');
  });
});
