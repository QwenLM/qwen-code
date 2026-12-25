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
import { replaceUserInboxAgentSettings } from '@qwen-code/settings/config/serve-inbox-agent-store.js';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import type { InboxCase } from './case-store.js';
import {
  createDaemonInboxLearning,
  type DaemonInboxLearningDeps,
} from './daemon-agent-learning.js';
import {
  createInboxEpisodeStore,
  inboxEpisodeUndoCorrelationKey,
  resolveInboxEpisodesFilePath,
  type InboxEpisodeInput,
} from './episode-store.js';
import type { InboxAuditEntry } from './executor.js';

const AUTH = { Authorization: 'Bearer primary-token' };
const NOW = 1_800_000_000_000;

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

function makeLearning(settings: InboxAgentSettings) {
  replaceUserInboxAgentSettings(settings, () => {});
  const app = express();
  app.use(express.json());
  const runtime = makeRuntime();
  const sshRuntime = makeRuntime('ws-ssh', true);
  const registry = {
    getByWorkspaceId: (id: string) =>
      id === 'ws-a' ? runtime : id === 'ws-ssh' ? sshRuntime : undefined,
    listAllEntries: () => [],
  } as unknown as WorkspaceRegistry;
  let currentCalls = 0;
  const view = {
    revision: 1,
    settings,
    workspaceIds: [...settings.workspaceIds],
    modelServiceIds: ['m'],
  };
  const service = {
    current: () => {
      currentCalls++;
      return view;
    },
    update: () => view,
  } as unknown as DaemonInboxLearningDeps['service'];
  const handle = createDaemonInboxLearning({
    app,
    runtimeToken: 'primary-token',
    strictGate: (_req, _res, next) => next(),
    auditFilePath,
    caseFilePath: `${auditFilePath}.cases`,
    registry,
    service,
    caseStore: {
      list: () => ({ items: [] }),
      journal: () => ({ proposedMode: 'assist', intents: [] }),
    } as unknown as DaemonInboxLearningDeps['caseStore'],
    inbox: { current: () => [] },
    gate: (_req, _res, next) => next(),
    models: () => [],
    resolveDefaultModelId: () => undefined,
    now: () => NOW,
  });
  return {
    app,
    handle,
    currentCalls: () => currentCalls,
    resetCurrentCalls: () => {
      currentCalls = 0;
    },
  };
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
    }>;
  };
  return raw.episodes;
}

describe('daemon inbox learning regressions', () => {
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

  it('records live undo under the shared workspace and execution identity', () => {
    const h = makeLearning(makeSettings());
    h.handle.recordUndo({
      executionId: 'exec-undo-1',
      actionId: 'dec-undo-1',
      kind: 'archive_session',
      workspaceId: 'ws-a',
      sessionId: 'dev-session-1',
      eventId: 'ev-1',
      eventVersion: 'v1',
      title: 'Archived session',
      undoneAt: NOW - 500,
    } as unknown as InboxAuditEntry);
    const episodes = readEpisodes();
    expect(episodes).toHaveLength(1);
    expect(episodes[0]).toMatchObject({
      source: 'live',
      humanAction: 'undo',
      summary: 'Archived session',
      correlationKey: inboxEpisodeUndoCorrelationKey('ws-a', 'exec-undo-1'),
    });
  });

  it('replays 2,000 episodes with one settings snapshot per request', async () => {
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
        humanAction: 'accept',
        outcome: 'completed',
        summary: `sample-${i}`,
        recordedAt: NOW - 100_000 - i,
      }),
    );
    expect(seed.appendBatch(inputs).addedEpisodes).toBe(2000);

    const h = makeLearning(settings);
    h.resetCurrentCalls();
    const started = Date.now();
    const first = await request(h.app)
      .post('/daemon/inbox/agent/learning/replay')
      .set(AUTH)
      .send({ settings })
      .expect(200);
    const elapsed = Date.now() - started;
    expect(first.body.sampleCount).toBe(2000);
    expect(h.currentCalls()).toBe(1);
    expect(elapsed).toBeLessThan(1500);
    const second = await request(h.app)
      .post('/daemon/inbox/agent/learning/replay')
      .set(AUTH)
      .send({ settings })
      .expect(200);
    expect(second.body.sampleCount).toBe(2000);
    expect(h.currentCalls()).toBe(2);
  });
});
