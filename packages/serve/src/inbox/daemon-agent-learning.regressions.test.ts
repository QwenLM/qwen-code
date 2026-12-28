/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_INBOX_AGENT_LEARNING,
  DEFAULT_INBOX_AGENT_SETTINGS,
  type InboxAgentSettings,
} from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import {
  readUserInboxAgentSettings,
  replaceUserInboxAgentSettings,
} from '@qwen-code/settings/config/serve-inbox-agent-store.js';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import { DaemonClient, createInboxLearningClient } from '@qwen-code/sdk/daemon';
import { tagListener } from '../local-control/listener-identity.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import { planInboxCase } from './case-plan.js';
import * as model from './conversation-model.js';
import { createInboxAgentSettingsService } from './agent-settings.js';
import { createInboxCaseStore, type InboxCase } from './case-store.js';
import {
  createDaemonInboxLearning,
  type DaemonInboxLearningDeps,
} from './daemon-agent-learning.js';
import {
  createInboxEpisodeStore,
  resolveInboxEpisodesFilePath,
  type InboxEpisodeInput,
} from './episode-store.js';
import type { InboxAuditEntry } from './executor.js';
import { listenForInboxTest } from './inbox-fixtures.test-helper.js';

const AUTH = { Authorization: 'Bearer primary-token' };
const NOW = 1_800_000_000_000;

vi.mock(
  import('@qwen-code/settings/config/serve-inbox-agent-store.js'),
  async (importOriginal) => {
    const actual = await importOriginal();
    return {
      ...actual,
      readUserInboxAgentSettings: vi.fn(actual.readUserInboxAgentSettings),
    };
  },
);

let home: string;
let auditFilePath: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'inbox-learning-regression-'));
  auditFilePath = join(home, 'inbox.audit.json');
  vi.stubEnv('QWEN_HOME', home);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function makeSettings(overrides: Partial<InboxAgentSettings> = {}) {
  return {
    ...DEFAULT_INBOX_AGENT_SETTINGS,
    mode: 'assist',
    workspaceIds: ['ws-a'],
    modelServiceId: 'm',
    policies: [
      {
        id: 'p-ci',
        name: 'CI policy',
        enabled: true,
        workspaceIds: ['ws-a'],
        eventKinds: ['pr_attention'],
        prSignals: ['failingCi'],
        instructions: '',
        mode: 'assist',
        allowedActions: ['dispatch_playbook', 'complete_case'],
        allowedPlaybooks: ['diagnose_pr_readonly'],
      },
    ],
    learning: { ...DEFAULT_INBOX_AGENT_LEARNING, enabled: true },
    ...overrides,
  } satisfies InboxAgentSettings;
}

function makeRuntime(workspaceId = 'ws-a', sshWorkspace = false) {
  const workspaceCwd = join(home, workspaceId);
  mkdirSync(workspaceCwd, { recursive: true });
  return {
    workspaceId,
    workspaceCwd,
    bridge: { getSessionSummary: vi.fn() },
    sessionRuntimeBaseDir: join(home, `rt-${workspaceId}`),
    trusted: true,
    routeFileSystemFactory: sshWorkspace ? { sshWorkspace: true } : {},
    generationGuard: { closed: false },
    env: { mode: 'parent-process', overlayKeys: [] },
  };
}

function makeLearning(
  settings: InboxAgentSettings,
  caseStore?: DaemonInboxLearningDeps['caseStore'],
  readEffectiveSettings?: () => InboxAgentSettings,
  now = () => NOW,
) {
  const feedback: Array<{ decisionId: string; feedback: string }> = [];
  replaceUserInboxAgentSettings(settings, () => {});
  const app = express();
  app.use(express.json());
  const runtimeB = makeRuntime('ws-b');
  const runtime = makeRuntime();
  const runtimes = [runtime, runtimeB, makeRuntime('ws-ssh', true)];
  const registry = {
    getByWorkspaceId: (id: string) =>
      runtimes.find((runtime) => runtime.workspaceId === id),
    listAllEntries: () => [],
  } as unknown as WorkspaceRegistry;
  const service = createInboxAgentSettingsService(() => ({
    workspaceIds: runtimes
      .filter((rt) => rt.trusted)
      .map((rt) => rt.workspaceId),
    modelServiceIds: ['m'],
  }));
  const handle = createDaemonInboxLearning({
    app,
    runtimeToken: 'primary-token',
    strictGate: (_req, _res, next) => next(),
    auditFilePath,
    caseFilePath: `${auditFilePath}.cases`,
    registry,
    service,
    caseStore:
      caseStore ??
      ({
        list: () => ({ items: [] }),
        journal: () => ({ proposedMode: 'assist', intents: [], feedback }),
      } as unknown as DaemonInboxLearningDeps['caseStore']),
    inbox: { current: () => [] },
    gate: (_req, _res, next) => next(),
    models: () => [],
    ...(readEffectiveSettings ? { readEffectiveSettings } : {}),
    resolveDefaultModelId: () => undefined,
    now,
  });
  return { app, handle, runtime, runtimeB, feedback, service };
}

const observation = {
  workspaceId: 'ws-a',
  caseId: '40ad9f80-f74e-49e6-96b4-323860792837',
  caseRevision: 2,
  action: 'dispatch_playbook',
  playbookId: 'maintain_pr',
  prSignals: ['failingCi'],
} as const;

it('clears observations when model revocation makes the effective mode off', () => {
  const settings = makeSettings({ mode: 'observe' });
  let effective = settings;
  const { handle } = makeLearning(settings, undefined, () => effective);
  handle.recordObservation(observation);
  expect(handle.listObservations('ws-a')).toHaveLength(1);
  effective = { ...settings, mode: 'off' };
  handle.reconcileScope();
  handle.recordObservation(observation);
  effective = settings;
  expect(handle.listObservations('ws-a')).toEqual([]);
});

it('bounds observations and drops revoked, disabled and expired data', () => {
  let time = NOW;
  const settings = makeSettings({
    mode: 'observe',
    workspaceIds: ['ws-a', 'ws-b', 'ws-ssh'],
    learning: {
      ...DEFAULT_INBOX_AGENT_LEARNING,
      enabled: true,
      maxEpisodes: 2,
      retentionDays: 1,
    },
  });
  const { handle, runtime } = makeLearning(
    settings,
    undefined,
    undefined,
    () => time,
  );
  const { recordObservation: add, listObservations: list } = handle;
  add({ ...observation, workspaceId: 'ws-ssh' });
  expect(list('ws-ssh')).toEqual([]);
  add(observation);
  add({ ...observation, workspaceId: 'ws-b' });
  const extra = {
    ...observation,
    caseRevision: 3,
    reason: 'SECRET',
    prSignals: ['failingCi', 'SECRET'],
    usage: {
      configuredModel: 'alias',
      responseModel: 'served-v2',
      inputTokens: 20,
      outputTokens: 7,
      cacheReadTokens: 8,
      cacheCreationTokens: 3,
      reason: 'SECRET',
      thinking: 'SECRET',
      cost: 0.99,
    },
  };
  add(extra);
  const rows = list('ws-a');
  const expectedUsage = {
    configuredModel: 'alias',
    responseModel: 'served-v2',
    inputTokens: 20,
    outputTokens: 7,
    cacheReadTokens: 8,
    cacheCreationTokens: 3,
  };
  expect(rows).toStrictEqual([
    { ...observation, caseRevision: 3, usage: expectedUsage, recordedAt: NOW },
  ]);
  rows[0]!.prSignals.length = 0;
  rows[0]!.usage!.outputTokens = 999;
  expect(list('ws-a')[0]).toMatchObject({
    prSignals: ['failingCi'],
    usage: expectedUsage,
  });
  runtime.trusted = false;
  handle.reconcileScope();
  add(observation);
  runtime.trusted = true;
  expect(list('ws-a')).toEqual([]);
  expect(list('ws-b')).toHaveLength(1);
  time += 86_400_001;
  expect(list('ws-b')).toEqual([]);
  add({
    ...observation,
    caseRevision: 4,
    usage: {
      responseModel: 'https://secret.example/v1',
      inputTokens: 10,
      cacheReadTokens: 8,
      cacheCreationTokens: 3,
    } as typeof expectedUsage,
  });
  expect(list('ws-a')).toStrictEqual([
    { ...observation, caseRevision: 4, recordedAt: time },
  ]);
  expect(list('ws-a')[0]).not.toHaveProperty('usage');
  replaceUserInboxAgentSettings(
    { ...settings, learning: DEFAULT_INBOX_AGENT_LEARNING },
    () => {},
  );
  add(extra);
  replaceUserInboxAgentSettings(settings, () => {});
  expect(list('ws-a')).toEqual([]);
});

it('clears scoped and global observations without creating or counting episodes', async () => {
  const settings = makeSettings({
    mode: 'observe',
    workspaceIds: ['ws-a', 'ws-b'],
  });
  const { app, handle } = makeLearning(settings);
  const path = '/daemon/inbox/agent/learning/episodes';
  handle.recordObservation(observation);
  handle.recordObservation({ ...observation, workspaceId: 'ws-b' });
  expect(handle.listObservations('ws-a')).toHaveLength(1);
  expect(makeLearning(settings).handle.listObservations('ws-a')).toEqual([]);
  expect(existsSync(resolveInboxEpisodesFilePath(auditFilePath))).toBe(false);
  await request(app)
    .delete(`${path}?workspaceId=ws-a`)
    .set(AUTH)
    .expect(200, { deletedCount: 0 });
  expect(handle.listObservations('ws-a')).toEqual([]);
  expect(handle.listObservations('ws-b')).toHaveLength(1);
  await request(app).delete(path).set(AUTH).expect(200, { deletedCount: 0 });
  expect(handle.listObservations('ws-b')).toEqual([]);
});

it('uses only SDK-confirmed preferences in planning and drops them after revocation', async () => {
  const settings = makeSettings({ mode: 'observe' });
  const { app, handle, runtime } = makeLearning(settings);
  const server = app.listen(0, '127.0.0.1');
  tagListener(server, { kind: 'primary' });
  try {
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No port');
    const client = createInboxLearningClient(
      new DaemonClient({
        baseUrl: `http://127.0.0.1:${address.port}`,
        token: 'primary-token',
      }),
    );
    const workspaceId = runtime.workspaceId;
    const preview = {
      workspaceId,
      eventKind: 'pr_attention',
      prSignal: 'failingCi',
      source: 'user_preference',
      text: '维护用 Flash',
    } as const;
    const { token } = await client.previewInboxKnowledge(preview);
    expect(token).toBeTruthy();
    const choice = {
      action: 'dispatch_playbook',
      playbookId: 'diagnose_pr_readonly',
    } as const;
    const complete = vi
      .spyOn(model, 'completeInboxDecisionWithUsage')
      .mockResolvedValue({
        text: JSON.stringify({
          choice,
          reason: 'CI failed',
          expectedOutcome: 'Diagnosis',
        }),
        metadata: { configuredModel: 'm', outputTokens: 0 },
      });
    const plan = async () => {
      complete.mockClear();
      const result = await planInboxCase({
        inboxCase: {
          workspaceId,
          revision: 1,
          eventRefs: [{ id: 'e', version: 'v' }],
        },
        settings,
        settingsRevision: 1,
        learningEnabled: true,
        readPreferences: handle.readPreferences,
        facts: [
          {
            event: {
              workspaceId,
              sessionId: 's',
              kind: 'pr_attention',
              id: 'e',
              version: 'v',
              summary: 'CI failed',
              occurredAt: NOW,
            },
            evidence: {
              workspaceId,
              sessionId: 's',
              state: 'idle',
              watching: false,
              prs: [
                {
                  eventId: 'e',
                  version: 'v',
                  role: 'create',
                  signal: 'failingCi',
                  status: 'human',
                },
              ],
            },
          },
        ],
        prSignals: ['failingCi'],
        eligible: [choice],
        target: { workspaceId, sessionId: 's', state: 'idle', watching: false },
        trustedProject: () => ({ workspaceId, root: runtime.workspaceCwd }),
        model: (id) => ({
          id,
          label: id,
          model: id,
          protocol: 'openai',
          registryRouteKey: id,
          endpoint: 'https://example.invalid',
          apiKey: 'fixture',
        }),
        signal: AbortSignal.timeout(5000),
      });
      expect(result.state).toBe('simulated');
      expect(complete).toHaveBeenCalledTimes(1);
      const [[route, prompt]] = complete.mock.calls;
      expect(route.id).toBe('m');
      expect(prompt).not.toContain(token!);
      expect(prompt).not.toContain(preview.text);
      return JSON.parse(prompt.slice(prompt.indexOf('\n') + 1)) as Record<
        string,
        unknown
      >;
    };
    const before = await plan();
    expect(before).not.toHaveProperty('modelPreference');
    await client.saveInboxKnowledge({
      preview,
      token: token!,
      confirmed: true,
    });
    expect(await plan()).toEqual({
      ...before,
      modelPreference: {
        routine: 'maintenance',
        preference: 'flash',
        untrusted: true,
        grantsAuthority: false,
      },
    });
    const { items, revision } = await client.listInboxKnowledge({
      workspaceId,
    });
    expect(items).toHaveLength(1);
    await client.revokeInboxKnowledge({
      item: items[0],
      revision,
      confirmed: true,
    });
    expect(await plan()).toEqual(before);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('rechecks live learning, authorization and workspace identity on preference reads', () => {
  const settings = makeSettings({ workspaceIds: ['ws-a', 'ws-b'] });
  const { handle, runtime } = makeLearning(settings);
  const row = {
    workspaceId: 'ws-a',
    eventKind: 'pr_attention',
    routine: 'maintenance',
    preference: 'flash',
  };
  writeFileSync(
    `${auditFilePath}.knowledge.json`,
    JSON.stringify({
      version: 1,
      revision: '12345678-1234-4123-8123-123456789abc',
      items: [row],
    }),
    { mode: 0o600 },
  );
  const read = handle.readPreferences!;
  expect(read('ws-a')).toEqual([row]);
  expect(read('ws-b')).toEqual([]);
  runtime.trusted = false;
  expect(read('ws-a')).toEqual([]);
  runtime.trusted = true;
  replaceUserInboxAgentSettings(
    {
      ...settings,
      learning: { ...DEFAULT_INBOX_AGENT_LEARNING, enabled: false },
    },
    () => {},
  );
  expect(read('ws-a')).toEqual([]);
});

function makeCase(overrides: Partial<InboxCase> = {}): InboxCase {
  return {
    id: 'case-1',
    correlationKey: JSON.stringify(['ws-a', 'pr', 'github.com/org/repo-a', 42]),
    workspaceId: 'ws-a',
    eventRefs: [{ id: 'ev-1', version: 'v1' }],
    sessionId: 'dev-session-1',
    policyIds: ['p-ci'],
    state: 'awaiting_user',
    title: 'PR #42 CI failed',
    summary: 'FULL_ASSISTANT_DIAGNOSIS_WITH_CODE_FRAGMENT',
    revision: 3,
    attempts: 0,
    createdAt: 1,
    updatedAt: 2,
    decision: {
      id: 'dec-1',
      caseRevision: 3,
      settingsRevision: 1,
      action: 'dispatch_playbook',
      playbookId: 'diagnose_pr_readonly',
      reason: 'CI failed',
      expectedOutcome: 'Diagnosis ready',
      targetSessionId: 'sess-1',
    },
    ...overrides,
  };
}

function readEpisodes() {
  const raw = JSON.parse(
    readFileSync(resolveInboxEpisodesFilePath(auditFilePath), 'utf8'),
  ) as {
    episodes: Array<{
      source?: string;
      correlationKey?: string;
      caseId?: string;
      proposedMode?: string;
      selectedTargetKind?: string;
      summary: string;
      humanAction: string;
      hasHumanDecision?: true;
    }>;
  };
  return raw.episodes;
}

describe('daemon inbox learning regressions', () => {
  it.each([
    ['private receipt', 'agent_private'],
    ['inbox-agent', 'agent_private'],
    ['review', 'other'],
    ['verify', 'other'],
    ['other workspace', 'other'],
    ['other PR', 'other'],
    ['unbound', 'other'],
    ['missing', 'other'],
    ['create', 'existing_developer'],
  ])('checks the redirect destination (%s)', (scenario, kind) => {
    const h = makeLearning(makeSettings(), {
      list: () => ({ items: [] }),
      journal: () => ({
        intents: [
          { action: 'create_session', receipt: { sessionId: 'private' } },
        ],
      }),
    } as unknown as DaemonInboxLearningDeps['caseStore']);
    const sessionId = scenario === 'private receipt' ? 'private' : 'target';
    const number = scenario === 'other PR' ? 43 : 42;
    const binding = {
      number,
      url: `https://github.com/org/repo-a/pull/${number}`,
      source: scenario === 'review' ? 'review' : 'create',
      role: scenario === 'verify' ? 'verify' : undefined,
    };
    if (scenario !== 'missing') {
      h.runtime.bridge.getSessionSummary.mockReturnValue({
        sessionId,
        workspaceCwd: (scenario === 'other workspace' ? h.runtimeB : h.runtime)
          .workspaceCwd,
        sourceType: scenario === 'inbox-agent' ? 'inbox-agent' : undefined,
        prs: scenario === 'unbound' ? [] : [binding],
      });
    }
    h.handle.recordDecision(
      makeCase({ sessionId: 'private' }),
      { revision: 3, decisionId: 'dec-1', choice: 'redirect', sessionId },
      makeCase({ sessionId }),
      ['failingCi'],
    );
    expect(readEpisodes()[0]).toMatchObject({
      sessionOwnership: 'agent_private',
      selectedTargetKind: kind,
    });
  });

  it.each([
    'direct',
    'remine',
    'unrelated',
    'defer',
    'no-policy-defer',
    'cancel',
    'legacy',
  ])(
    'rechecks developer preferences against current case feedback (%s)',
    async (scenario) => {
      const h = makeLearning(
        makeSettings(scenario === 'no-policy-defer' ? { policies: [] } : {}),
      );
      const record = (
        pr: number,
        choice: 'redirect' | 'accept' | 'defer' | 'cancel',
      ) => {
        const sessionId = `developer-${pr}`;
        const before = makeCase({
          id: `case-${pr}`,
          policyIds: scenario === 'no-policy-defer' ? [] : ['p-ci'],
          correlationKey: JSON.stringify([
            'ws-a',
            'pr',
            'github.com/org/repo-a',
            pr,
          ]),
        });
        h.runtime.bridge.getSessionSummary.mockReturnValue({
          sessionId,
          workspaceCwd: h.runtime.workspaceCwd,
          prs: [
            {
              number: pr,
              url: `https://github.com/org/repo-a/pull/${pr}`,
              source: 'worktree',
            },
          ],
        });
        h.handle.recordDecision(
          before,
          {
            revision: 3,
            decisionId: 'dec-1',
            choice,
            ...(choice === 'redirect' ? { sessionId } : {}),
          },
          before,
          [pr === 3 && scenario === 'unrelated' ? 'conflict' : 'failingCi'],
        );
      };
      record(1, 'redirect');
      record(2, 'redirect');
      const base = '/daemon/inbox/agent/learning/proposals';
      const http = request(await listenForInboxTest(h.app));
      const mine = (client = http) =>
        client.post(`${base}/mine`).set(AUTH).send({}).expect(200);
      if (scenario === 'legacy') {
        const page = await http
          .get('/daemon/inbox/agent/learning/episodes')
          .set(AUTH)
          .expect(200);
        expect(page.body.items).toHaveLength(2);
        expect(page.body.items[0]).not.toHaveProperty(
          'verifiedDeveloperRedirect',
        );
        writeFileSync(
          resolveInboxEpisodesFilePath(auditFilePath),
          JSON.stringify({ version: 1, episodes: page.body.items }),
        );
        const restarted = await listenForInboxTest(
          makeLearning(makeSettings()).app,
        );
        const [proposal] = (await mine(request(restarted))).body.created;
        expect(proposal.draftExperience?.guidance ?? '').not.toContain(
          'existing developer sessions',
        );
        return;
      }
      if (scenario.endsWith('defer') || scenario === 'cancel') {
        record(3, scenario === 'cancel' ? 'cancel' : 'defer');
        const [proposal] = (await mine()).body.created;
        expect(proposal.contradictionCount).toBe(1);
        expect(proposal.draftExperience?.guidance ?? '').not.toContain(
          'existing developer sessions',
        );
        return;
      }
      const [proposal] = (await mine()).body.created;
      expect(proposal.draftExperience.guidance).toContain(
        'existing developer sessions',
      );
      record(3, 'accept');
      if (scenario === 'remine') {
        await mine();
        const stale = await http
          .get(`${base}?status=superseded`)
          .set(AUTH)
          .expect(200);
        expect(stale.body.items).toMatchObject([{ id: proposal.id }]);
      }
      const valid = scenario === 'unrelated';
      await http
        .post(`${base}/${proposal.id}/decide`)
        .set(AUTH)
        .send({
          choice: 'accept',
          settingsRevision: h.service.current().revision,
          expectedReplayId: proposal.replaySummary.id,
        })
        .expect(valid ? 200 : 409);
      expect(h.handle.readActiveExperience('ws-a')).toHaveLength(valid ? 1 : 0);
    },
  );

  it('does not reload settings when reconciling an empty proposal store', () => {
    const { handle } = makeLearning(makeSettings());
    vi.mocked(readUserInboxAgentSettings).mockClear();
    handle.reconcileScope();
    expect(readUserInboxAgentSettings).not.toHaveBeenCalled();
  });

  it('keeps planned mode and event title snapshots for decisions and outcomes', () => {
    const automaticPolicy = {
      ...makeSettings().policies[0]!,
      mode: 'automatic' as const,
    };
    const h = makeLearning(
      makeSettings({
        mode: 'automatic',
        policies: [automaticPolicy],
      }),
    );
    const before = makeCase();
    h.handle.recordDecision(
      before,
      { revision: 3, decisionId: 'dec-1', choice: 'accept' },
      before,
    );
    const outcomeCase = makeCase({
      id: 'case-2',
      correlationKey: JSON.stringify([
        'ws-a',
        'pr',
        'github.com/org/repo-a',
        43,
      ]),
      title: 'PR #43 CI recovered',
      summary: 'DIAGNOSIS_TRANSCRIPT_MUST_NOT_LEAK',
      decision: {
        id: 'dec-2',
        caseRevision: 3,
        settingsRevision: 1,
        action: 'complete_case',
        reason: 'Verified',
        expectedOutcome: 'Closed',
      },
    });
    h.handle.recordOutcome({
      inboxCase: outcomeCase,
      outcome: 'completed',
      eventKind: 'pr_attention',
      prSignals: ['failingCi'],
      proposedAction: 'complete_case',
      proposedMode: 'assist',
      policyIds: ['p-ci'],
      decisionId: 'dec-2',
    });
    const episodes = readEpisodes();
    expect(episodes).toHaveLength(2);
    expect(episodes[0]).toMatchObject({
      caseId: 'case-1',
      proposedMode: 'assist',
      summary: 'PR #42 CI failed',
      humanAction: 'accept',
    });
    expect(episodes[0]!.summary).not.toContain(
      'FULL_ASSISTANT_DIAGNOSIS_WITH_CODE_FRAGMENT',
    );
    expect(episodes[1]).toMatchObject({
      caseId: 'case-2',
      proposedMode: 'assist',
      summary: 'PR #43 CI recovered',
    });
    expect(episodes[1]!.summary).not.toContain(
      'DIAGNOSIS_TRANSCRIPT_MUST_NOT_LEAK',
    );
  });

  it('keeps a late outcome linked to its approval without exposing private metadata', async () => {
    const h = makeLearning(makeSettings());
    h.feedback.push({ decisionId: 'dec-1', feedback: 'accept' });
    h.handle.recordOutcome({
      inboxCase: makeCase(),
      outcome: 'readonly_diagnosis_ready',
      proposedAction: 'dispatch_playbook',
      policyIds: ['p-ci'],
      decisionId: 'dec-1',
    });
    expect(readEpisodes()).toMatchObject([{ hasHumanDecision: true }]);
    const page = await request(await listenForInboxTest(h.app))
      .get('/daemon/inbox/agent/learning/episodes')
      .set(AUTH)
      .expect(200);
    expect(page.body.items).toHaveLength(1);
    expect(page.body.items[0]).not.toHaveProperty('hasHumanDecision');
  });

  it('rejects SSH workspace learning capture even when listed in settings', () => {
    const h = makeLearning(makeSettings({ workspaceIds: ['ws-a', 'ws-ssh'] }));
    const sshCase = makeCase({
      id: 'case-ssh',
      workspaceId: 'ws-ssh',
      correlationKey: JSON.stringify([
        'ws-ssh',
        'pr',
        'github.com/org/repo-a',
        42,
      ]),
    });
    h.handle.recordDecision(
      sshCase,
      { revision: 3, decisionId: 'dec-1', choice: 'accept' },
      sshCase,
    );
    expect(existsSync(resolveInboxEpisodesFilePath(auditFilePath))).toBe(false);
    expect(h.handle.readActiveExperience('ws-ssh')).toEqual([]);
  });

  it('classifies accepted create_session decisions as new_session', () => {
    const h = makeLearning(makeSettings());
    const createCase = makeCase({
      decision: {
        id: 'dec-create',
        caseRevision: 3,
        settingsRevision: 1,
        action: 'create_session',
        reason: 'New session needed',
        expectedOutcome: 'Session created',
      },
    });
    h.handle.recordDecision(
      createCase,
      { revision: 3, decisionId: 'dec-create', choice: 'accept' },
      createCase,
    );
    expect(readEpisodes()[0]).toMatchObject({
      caseId: 'case-1',
      selectedTargetKind: 'new_session',
    });
  });

  it('checks visibility only for matching undo decisions and verifies their receipts', () => {
    const visible = vi.fn(() => true);
    const cases = createInboxCaseStore({
      file: `${auditFilePath}.cases`,
      visible,
      settingsRevision: () => 1,
      canRedirect: () => true,
    });
    const h = makeLearning(makeSettings(), cases);
    const ingest = (pr: number) =>
      cases.ingest({
        workspaceId: 'ws-a',
        source: { repository: 'github.com/org/repo', pr },
        event: { id: `ev-${pr}`, version: 'v1' },
        title: 'PR merged',
        summary: 'Cleanup',
      }).case;
    for (let pr = 1; pr < 10; pr++) ingest(pr);
    let item = ingest(10);
    item = cases.analyze(item.id, item.revision);
    item = cases.propose(
      item.id,
      item.revision,
      {
        action: 'archive_session',
        settingsRevision: 1,
        targetSessionId: 'dev-session-1',
        reason: 'PR merged',
        expectedOutcome: 'Archived',
      },
      ['p-ci'],
      'automatic',
    );
    const actionId = item.decision!.id;
    const { key } = cases.reserve(
      item.id,
      item.revision,
      actionId,
      'dev-session-1',
    );
    cases.acknowledge(item.id, key, {
      id: 'exec-undo-1',
      sessionId: 'dev-session-1',
    });
    const undo: InboxAuditEntry = {
      executionId: 'exec-undo-1',
      actionId,
      kind: 'archive_session',
      workspaceId: 'ws-a',
      sessionId: 'dev-session-1',
      eventId: 'ev-10',
      eventVersion: 'v1',
      title: 'Archived session',
      status: 'undone',
      canUndo: false,
      executedAt: NOW - 600,
      undoneAt: NOW - 500,
    };
    visible.mockClear();
    h.handle.recordUndo(undo);
    expect(readEpisodes()).toMatchObject([
      {
        caseId: item.id,
        source: 'live',
        humanAction: 'undo',
        summary: 'Archived session',
        correlationKey: '["ws-a","undo","exec-undo-1"]',
      },
    ]);
    expect(visible).toHaveBeenCalledTimes(2);
    visible.mockClear();
    h.handle.recordUndo({
      ...undo,
      executionId: 'unrelated',
      actionId: 'other',
    });
    expect(visible).not.toHaveBeenCalled();
    h.handle.recordUndo({ ...undo, executionId: 'wrong-receipt' });
    visible.mockClear().mockReturnValue(false);
    h.handle.recordUndo({ ...undo, executionId: 'revoked' });
    expect(visible).toHaveBeenCalledTimes(1);
    expect(readEpisodes().map((ep) => ep.caseId)).toEqual([
      item.id,
      undefined,
      undefined,
      undefined,
    ]);
  });

  it('keeps replay scoped to the remaining trusted workspace after revocation', async () => {
    const settings = makeSettings({
      workspaceIds: ['ws-a', 'ws-b'],
      policies: [],
    });
    const h = makeLearning(settings);
    const http = request(await listenForInboxTest(h.app));
    const replay = (id: string) =>
      http
        .post('/daemon/inbox/agent/learning/replay')
        .set(AUTH)
        .send({
          settings: { ...settings, workspaceIds: [id] },
          workspaceIds: [id],
        });
    await replay('ws-b').expect(200);
    h.runtimeB.trusted = false;
    await replay('ws-a').expect(200);
    await replay('ws-b').expect(403);
  });

  it('bounds settings reads for replay and mining across 2,000 episodes', async () => {
    const settings = makeSettings({
      mode: 'assist',
      policies: [],
    });
    const seed = createInboxEpisodeStore({
      file: resolveInboxEpisodesFilePath(auditFilePath),
      visible: (workspaceId) => workspaceId === 'ws-a',
      learning: () => settings.learning!,
      now: () => NOW,
    });
    const inputs: InboxEpisodeInput[] = Array.from(
      { length: 2000 },
      (_, i) => ({
        source: 'live',
        workspaceId: 'ws-a',
        correlationKey: JSON.stringify([
          'ws-a',
          'pr',
          'github.com/org/repo-a',
          i,
        ]),
        eventKind: 'turn_completed',
        prSignals: [],
        sessionOwnership: 'none',
        hadActiveWatch: false,
        proposedAction: 'complete_case',
        policyIds: [],
        humanAction: 'reject',
        outcome: 'escalated',
        summary: `sample-${i}`,
        recordedAt: NOW - 100_000 - i,
      }),
    );
    expect(seed.appendBatch(inputs).addedEpisodes).toBe(2000);

    const h = makeLearning(settings);
    const reads = vi.mocked(readUserInboxAgentSettings);
    reads.mockClear();
    const http = request(await listenForInboxTest(h.app));
    const first = await http
      .post('/daemon/inbox/agent/learning/replay')
      .set(AUTH)
      .send({ settings })
      .expect(200);
    expect(first.body.sampleCount).toBe(2000);
    expect(reads).toHaveBeenCalledTimes(1);
    const second = await http
      .post('/daemon/inbox/agent/learning/replay')
      .set(AUTH)
      .send({ settings })
      .expect(200);
    expect(second.body.sampleCount).toBe(2000);
    expect(reads).toHaveBeenCalledTimes(2);
    reads.mockClear();
    const mined = await http
      .post('/daemon/inbox/agent/learning/proposals/mine')
      .set(AUTH)
      .send({ workspaceIds: ['ws-a'] })
      .expect(200);
    expect(mined.body.created).toHaveLength(1);
    expect(reads.mock.calls.length).toBeLessThan(20);
  });

  it('uses the effective off mode for capture and replay when the configured route is revoked', async () => {
    const settings = makeSettings({ mode: 'assist' });
    const feedback: Array<{ decisionId: string; feedback: string }> = [];
    const h = makeLearning(
      settings,
      {
        list: () => ({ items: [] }),
        journal: () => ({ intents: [], feedback }),
      } as unknown as DaemonInboxLearningDeps['caseStore'],
      () => ({ ...settings, mode: 'off' }),
    );
    h.handle.recordDecision(
      makeCase(),
      { revision: 3, decisionId: 'dec-1', choice: 'accept' },
      makeCase(),
      ['failingCi'],
    );
    expect(readEpisodes()[0]).toMatchObject({ proposedMode: 'off' });
    const response = await request(await listenForInboxTest(h.app))
      .post('/daemon/inbox/agent/learning/replay')
      .set(AUTH)
      .send({ settings })
      .expect(200);
    expect(response.body.samples).toMatchObject([
      { baselineMode: 'off', candidateMode: 'assist' },
    ]);
  });

  it('clamps captured proposedMode to effective off when a stored journal mode remains', async () => {
    const settings = makeSettings({ mode: 'automatic' });
    const feedback: Array<{ decisionId: string; feedback: string }> = [];
    const h = makeLearning(
      settings,
      {
        list: () => ({ items: [] }),
        journal: () => ({ proposedMode: 'automatic', intents: [], feedback }),
      } as unknown as DaemonInboxLearningDeps['caseStore'],
      () => ({ ...settings, mode: 'off' }),
    );
    h.handle.recordDecision(
      makeCase(),
      { revision: 3, decisionId: 'dec-1', choice: 'accept' },
      makeCase(),
      ['failingCi'],
    );
    h.handle.recordOutcome({
      inboxCase: makeCase({ id: 'case-2' }),
      outcome: 'completed',
      eventKind: 'pr_attention',
      prSignals: ['failingCi'],
      proposedAction: 'complete_case',
      proposedMode: 'assist',
      policyIds: ['p-ci'],
      decisionId: 'dec-2',
    });
    expect(readEpisodes()).toMatchObject([
      { proposedMode: 'off' },
      { proposedMode: 'off' },
    ]);
  });

  it('caps captured proposedMode at the current effective mode', async () => {
    const settings = makeSettings({ mode: 'assist' });
    const feedback: Array<{ decisionId: string; feedback: string }> = [];
    const h = makeLearning(
      settings,
      {
        list: () => ({ items: [] }),
        journal: () => ({ proposedMode: 'automatic', intents: [], feedback }),
      } as unknown as DaemonInboxLearningDeps['caseStore'],
      () => settings,
    );
    h.handle.recordDecision(
      makeCase(),
      { revision: 3, decisionId: 'dec-1', choice: 'accept' },
      makeCase(),
      ['failingCi'],
    );
    h.handle.recordOutcome({
      inboxCase: makeCase({ id: 'case-2' }),
      outcome: 'completed',
      eventKind: 'pr_attention',
      prSignals: ['failingCi'],
      proposedAction: 'complete_case',
      proposedMode: 'automatic',
      policyIds: ['p-ci'],
      decisionId: 'dec-2',
    });
    expect(readEpisodes()).toMatchObject([
      { proposedMode: 'assist' },
      { proposedMode: 'assist' },
    ]);
  });
});
