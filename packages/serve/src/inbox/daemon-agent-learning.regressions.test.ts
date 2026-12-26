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
import type { WorkspaceRegistry } from '../workspace-registry.js';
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
) {
  const feedback: Array<{ decisionId: string; feedback: string }> = [];
  replaceUserInboxAgentSettings(settings, () => {});
  const app = express();
  app.use(express.json());
  const runtimeB = makeRuntime('ws-b');
  const runtimes = [makeRuntime(), runtimeB, makeRuntime('ws-ssh', true)];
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
    resolveDefaultModelId: () => undefined,
    now: () => NOW,
  });
  return { app, handle, runtimeB, feedback };
}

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
    const page = await request(h.app)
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
    const replay = (id: string) =>
      request(h.app)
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
    const first = await request(h.app)
      .post('/daemon/inbox/agent/learning/replay')
      .set(AUTH)
      .send({ settings })
      .expect(200);
    expect(first.body.sampleCount).toBe(2000);
    expect(reads).toHaveBeenCalledTimes(1);
    const second = await request(h.app)
      .post('/daemon/inbox/agent/learning/replay')
      .set(AUTH)
      .send({ settings })
      .expect(200);
    expect(second.body.sampleCount).toBe(2000);
    expect(reads).toHaveBeenCalledTimes(2);
    reads.mockClear();
    const mined = await request(h.app)
      .post('/daemon/inbox/agent/learning/proposals/mine')
      .set(AUTH)
      .send({ workspaceIds: ['ws-a'] })
      .expect(200);
    expect(mined.body.created).toHaveLength(1);
    expect(reads.mock.calls.length).toBeLessThan(20);
  });
});
