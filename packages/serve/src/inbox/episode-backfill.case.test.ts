/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import {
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
  type InboxAgentLearningSettings,
} from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import { afterEach, describe, expect, it } from 'vitest';
import { createInboxCaseStore } from './case-store.js';
import {
  createInboxEpisodeBackfill,
  type BackfillTrustedRuntime,
} from './episode-backfill.js';
import { createInboxEpisodeStore, type InboxEpisode } from './episode-store.js';
const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});
function makeFixture(prefix: string) {
  const dir = makeTempDir(prefix);
  const projectA = join(dir, 'project-a');
  mkdirSync(projectA, { recursive: true });
  const runtime: BackfillTrustedRuntime = {
    workspaceId: 'ws-a',
    workspaceCwd: projectA,
    trusted: true,
    sessionRuntimeBaseDir: join(dir, 'runtime'),
  };
  const caseFilePath = join(dir, 'cases.json');
  const caseStore = createInboxCaseStore({
    file: caseFilePath,
    settingsRevision: () => 1,
    visible: () => true,
    canRedirect: () => true,
  });
  const learning: InboxAgentLearningSettings = {
    ...DEFAULT_INBOX_AGENT_LEARNING,
    enabled: true,
  };
  return { dir, runtime, caseFilePath, caseStore, learning };
}
type Fixture = ReturnType<typeof makeFixture>;
type CaseItem = ReturnType<Fixture['caseStore']['ingest']>['case'];
function ingestEvent(
  fixture: Fixture,
  pr: number,
  title: string,
  eventId = `${pr}-evt-1`,
  version = 'v1',
) {
  return fixture.caseStore.ingest({
    workspaceId: 'ws-a',
    source: { repository: 'github.com/org/repo-a', pr },
    title,
    summary: title,
    event: { id: eventId, version },
  }).case;
}
function analyzed(fixture: Fixture, pr: number, title: string): CaseItem {
  const item = ingestEvent(fixture, pr, title);
  return fixture.caseStore.analyze(item.id, item.revision);
}
function propose(
  fixture: Fixture,
  item: CaseItem,
  options: {
    action?: 'dispatch_playbook' | 'archive_session';
    targetSessionId: string;
    playbookId?: 'resolve_pr_conflict';
    signals?: Array<'conflict' | 'merged'>;
    policyIds?: string[];
  },
): CaseItem {
  const {
    action = 'dispatch_playbook',
    targetSessionId,
    playbookId,
    signals = ['conflict'],
    policyIds = ['p-conflict'],
  } = options;
  return fixture.caseStore.propose(
    item.id,
    item.revision,
    {
      settingsRevision: 1,
      action,
      reason: 'Reason',
      expectedOutcome: 'Outcome',
      ...(playbookId ? { playbookId } : {}),
      targetSessionId,
    },
    policyIds,
    'assist',
    { head: 'a'.repeat(40), threads: [], signals },
  );
}
function redirect(
  fixture: Fixture,
  item: CaseItem,
  targetSessionId: string,
): CaseItem {
  return fixture.caseStore.decide(item.id, {
    revision: item.revision,
    choice: 'redirect',
    decisionId: item.decision!.id,
    sessionId: targetSessionId,
  });
}
function acceptAndAcknowledge(
  fixture: Fixture,
  item: CaseItem,
  decisionId: string,
  targetSessionId: string,
  receipt: { id: string; turnId?: string },
): CaseItem {
  let next = fixture.caseStore.decide(item.id, {
    revision: item.revision,
    choice: 'accept',
    decisionId,
  });
  const reserved = fixture.caseStore.reserve(
    next.id,
    next.revision,
    decisionId,
    targetSessionId,
  );
  next = fixture.caseStore.acknowledge(next.id, reserved.key, {
    id: receipt.id,
    sessionId: targetSessionId,
    ...(receipt.turnId ? { turnId: receipt.turnId } : {}),
  });
  return next;
}
function archiveDecision(fixture: Fixture, pr: number, title: string) {
  let item = analyzed(fixture, pr, title);
  item = propose(fixture, item, {
    action: 'archive_session',
    targetSessionId: 'sess-undo',
    signals: ['merged'],
    policyIds: ['p-cleanup'],
  });
  return item;
}
async function backfillFixture(
  fixture: Fixture,
): Promise<{ result: unknown; items: InboxEpisode[] }> {
  const store = createInboxEpisodeStore({
    file: join(fixture.dir, 'episodes.json'),
    visible: (id) => id === 'ws-a',
    learning: () => fixture.learning,
  });
  const backfill = createInboxEpisodeBackfill({
    store,
    learning: () => fixture.learning,
    isWorkspaceAuthorized: (id) => id === 'ws-a',
    resolveTrustedRuntime: (id) =>
      id === 'ws-a' ? fixture.runtime : undefined,
    caseFilePath: fixture.caseFilePath,
  });
  const result = await backfill({
    workspaceIds: ['ws-a'],
    sinceDays: 1,
    maxSessions: 10,
  });
  return { result, items: store.list().items };
}
const ZERO = counts(0, 0, 0);
function counts(
  scannedSessions: number,
  addedEpisodes: number,
  skippedDuplicates: number,
) {
  return { scannedSessions, addedEpisodes, skippedDuplicates };
}
describe('episode-backfill case attribution', () => {
  it('restores a private diagnosis approval from its own session and policy receipts', async () => {
    const fixture = makeFixture('backfill-private-approval-');
    const store = fixture.caseStore;
    const head = 'a'.repeat(40);
    const evidence = { head, signals: ['failingCi'], threads: [] };
    const plan = {
      settingsRevision: 1,
      reason: 'CI failure',
      expectedOutcome: 'review',
    };
    let item = analyzed(fixture, 506, 'CI failure');
    item = store.propose(
      item.id,
      item.revision,
      { ...plan, action: 'create_session' },
      ['p-create'],
      'automatic',
      evidence,
    );
    const { key } = store.reserve(item.id, item.revision, item.decision!.id);
    item = store.acknowledge(item.id, key, {
      id: 'create',
      sessionId: 'private',
    });
    item = store.analyze(item.id, item.revision, head);
    item = store.propose(
      item.id,
      item.revision,
      {
        ...plan,
        action: 'dispatch_playbook',
        playbookId: 'diagnose_pr_readonly',
        targetSessionId: 'private',
      },
      ['p-ci'],
      'assist',
      evidence,
    );
    const decisionId = item.decision!.id;
    item = acceptAndAcknowledge(fixture, item, decisionId, 'private', {
      id: 'dispatch',
      turnId: 'turn',
    });
    item = store.verify(item.id, item.revision);
    store.recordReadOnlyDiagnosis(
      item.id,
      item.revision,
      head,
      'Diagnosis ready',
    );

    const { items } = await backfillFixture(fixture);
    expect(items).toHaveLength(2);
    expect(items.find((ep) => ep.humanAction === 'accept')).toMatchObject({
      decisionId,
      sessionOwnership: 'agent_private',
      selectedTargetKind: 'agent_private',
      policyIds: ['p-ci'],
      proposedMode: 'assist',
    });
    expect(items.find((ep) => ep.humanAction === 'none')).toMatchObject({
      decisionId,
      hasHumanDecision: true,
    });
  });

  it('keeps the original diagnosis mode across retries and does not guess for legacy intents', async () => {
    const fixture = makeFixture('backfill-diagnosis-mode-');
    const store = fixture.caseStore;
    const head = 'a'.repeat(40);
    const evidence = { head, signals: ['failingCi'], threads: [] };
    const plan = {
      settingsRevision: 1,
      reason: 'CI failure',
      expectedOutcome: 'review',
    };
    let item = analyzed(fixture, 504, 'CI failure');
    item = store.propose(
      item.id,
      item.revision,
      {
        ...plan,
        action: 'dispatch_playbook',
        playbookId: 'diagnose_pr_readonly',
        targetSessionId: 'sess',
      },
      ['p-ci'],
      'automatic',
      evidence,
    );
    const decisionId = item.decision!.id;
    const { key } = store.reserve(item.id, item.revision, decisionId, 'sess');
    item = store.acknowledge(item.id, key, {
      id: 'receipt',
      sessionId: 'sess',
      turnId: 'turn',
    });
    item = store.verify(item.id, item.revision);
    item = store.recordReadOnlyDiagnosis(
      item.id,
      item.revision,
      head,
      'Diagnosis ready',
    );
    item = store.retry(item.id, item.revision);
    item = store.analyze(item.id, item.revision, head);
    store.propose(
      item.id,
      item.revision,
      { ...plan, action: 'escalate_human' },
      ['p-review'],
      'assist',
      evidence,
    );
    const { items } = await backfillFixture(fixture);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      decisionId,
      proposedMode: 'automatic',
      policyIds: ['p-ci'],
    });

    const rows = JSON.parse(
      readFileSync(fixture.caseFilePath, 'utf8'),
    ) as Array<{ intents: Array<{ proposedMode?: string }> }>;
    delete rows[0]!.intents[0]!.proposedMode;
    writeFileSync(fixture.caseFilePath, JSON.stringify(rows));
    rmSync(join(fixture.dir, 'episodes.json'));
    const legacy = await backfillFixture(fixture);
    expect(legacy.items[0]?.decisionId).toBe(decisionId);
    expect(legacy.items[0]?.proposedMode).toBeUndefined();
  });

  it('does not backfill another copy of a live rejection on the same decision', async () => {
    const fixture = makeFixture('backfill-live-reject-');
    const item = propose(fixture, analyzed(fixture, 505, 'PR conflict'), {
      targetSessionId: 'sess',
      playbookId: 'resolve_pr_conflict',
    });
    const decisionId = item.decision!.id;
    fixture.caseStore.decide(item.id, {
      decisionId,
      revision: item.revision,
      choice: 'reject',
    });
    const store = createInboxEpisodeStore({
      file: join(fixture.dir, 'episodes.json'),
      visible: () => true,
      learning: () => fixture.learning,
    });
    const live = store.append({
      source: 'live',
      workspaceId: item.workspaceId,
      correlationKey: item.correlationKey,
      caseId: item.id,
      decisionId,
      eventKind: 'pr_attention',
      prSignals: ['conflict'],
      sessionOwnership: 'agent_private',
      hadActiveWatch: false,
      humanAction: 'reject',
      outcome: 'escalated',
      summary: item.title,
      recordedAt: Date.now() + 1,
    });
    const { result, items } = await backfillFixture(fixture);
    expect(result).toEqual(counts(0, 0, 1));
    expect(items).toEqual([live.episode]);
  });

  it('imports redirect feedback after the case store clears the decision', async () => {
    const fixture = makeFixture('backfill-redirect-');
    let item = analyzed(fixture, 503, 'PR conflict');
    item = propose(fixture, item, {
      targetSessionId: 'sess-r',
      playbookId: 'resolve_pr_conflict',
    });
    const decisionId = item.decision!.id;
    item = redirect(fixture, item, 'sess-r2');
    expect(item.decision).toBeUndefined();
    const { result, items } = await backfillFixture(fixture);
    expect(result).toEqual(counts(0, 1, 0));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      humanAction: 'redirect',
      outcome: 'escalated',
      decisionId,
      prSignals: ['conflict'],
      eventKind: 'pr_attention',
      summary: 'PR conflict',
      policyIds: [],
    });
  });
  it('imports accept and undo feedback after non-terminal undo clears the plan', async () => {
    const fixture = makeFixture('backfill-undo-replan-');
    let item = archiveDecision(fixture, 504, 'PR merged cleanup');
    const decisionId = item.decision!.id;
    item = acceptAndAcknowledge(fixture, item, decisionId, 'sess-undo', {
      id: 'receipt-1',
    });
    item = fixture.caseStore.verify(item.id, item.revision);
    item = fixture.caseStore.recordUndo(item.id, item.revision, decisionId);
    expect(item.decision).toBeUndefined();
    const { result, items } = await backfillFixture(fixture);
    expect(result).toEqual(counts(0, 2, 0));
    expect(
      items.map((episode) => [episode.humanAction, episode.decisionId]).sort(),
    ).toEqual([
      ['accept', decisionId],
      ['undo', decisionId],
    ]);
    expect(
      items.find((episode) => episode.humanAction === 'undo'),
    ).toMatchObject({
      humanAction: 'undo',
      outcome: 'reverted',
      proposedAction: 'archive_session',
      decisionId,
      prSignals: ['merged'],
      eventKind: 'pr_merged_cleanup',
      policyIds: [],
    });
    expect(
      items.find((episode) => episode.humanAction === 'accept'),
    ).toMatchObject({
      humanAction: 'accept',
      outcome: 'completed',
      proposedAction: 'archive_session',
      decisionId,
      policyIds: [],
    });
  });
  it('skips cleared-decision feedback after a later event ingest overwrites context', async () => {
    const fixture = makeFixture('backfill-cleared-ingest-');
    let item = analyzed(fixture, 505, 'First event');
    item = propose(fixture, item, {
      targetSessionId: 'sess-r',
      playbookId: 'resolve_pr_conflict',
    });
    redirect(fixture, item, 'sess-r2');
    ingestEvent(fixture, 505, 'Second event', '505-evt-2', 'v2');
    const { result, items } = await backfillFixture(fixture);
    expect(result).toEqual(ZERO);
    expect(items).toEqual([]);
  });
  it('skips cleared-decision feedback after ready or merged notice ingest', async () => {
    for (const [pr, notice] of [
      [506, 'pr_merged_cleanup'],
      [507, 'pr_ready_to_merge'],
    ] as const) {
      const fixture = makeFixture(`backfill-notice-${notice}-`);
      let item = analyzed(fixture, pr, 'PR conflict');
      item = propose(fixture, item, {
        targetSessionId: 'sess-r',
        playbookId: 'resolve_pr_conflict',
      });
      redirect(fixture, item, 'sess-r2');
      fixture.caseStore.ingest(
        {
          workspaceId: 'ws-a',
          source: { repository: 'github.com/org/repo-a', pr },
          title: `Event ${pr}`,
          summary: `Event ${pr}`,
          event: { id: `${pr}-evt-2`, version: 'v2' },
        },
        notice,
      );
      const { result, items } = await backfillFixture(fixture);
      expect(result).toEqual(ZERO);
      expect(items).toEqual([]);
    }
    const fixture = makeFixture('backfill-notice-undo-');
    let item = archiveDecision(fixture, 508, 'PR merged cleanup');
    const decisionId = item.decision!.id;
    item = acceptAndAcknowledge(fixture, item, decisionId, 'sess-undo', {
      id: 'receipt-1',
    });
    item = fixture.caseStore.verify(item.id, item.revision);
    fixture.caseStore.recordUndo(item.id, item.revision, decisionId);
    fixture.caseStore.ingest(
      {
        workspaceId: 'ws-a',
        source: { repository: 'github.com/org/repo-a', pr: 508 },
        title: 'PR merged again',
        summary: 'PR merged again',
        event: { id: '508-evt-2', version: 'v2' },
      },
      'pr_merged_cleanup',
    );
    const { result, items } = await backfillFixture(fixture);
    expect(result).toEqual(ZERO);
    expect(items).toEqual([]);
  });
  it('attributes only the latest cleared decision after multiple redirects', async () => {
    const fixture = makeFixture('backfill-multiple-cleared-');
    let item = analyzed(fixture, 509, 'PR conflict');
    item = propose(fixture, item, {
      targetSessionId: 'sess-r',
      playbookId: 'resolve_pr_conflict',
    });
    const firstDecisionId = item.decision!.id;
    item = redirect(fixture, item, 'sess-r2');
    item = fixture.caseStore.analyze(item.id, item.revision);
    item = propose(fixture, item, {
      targetSessionId: 'sess-r',
      playbookId: 'resolve_pr_conflict',
    });
    const latestDecisionId = item.decision!.id;
    expect(latestDecisionId).not.toBe(firstDecisionId);
    item = redirect(fixture, item, 'sess-r3');
    const { result, items } = await backfillFixture(fixture);
    expect(result).toEqual(counts(0, 1, 0));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      humanAction: 'redirect',
      decisionId: latestDecisionId,
    });
    expect(
      items.some((episode) => episode.decisionId === firstDecisionId),
    ).toBe(false);
  });
  it('skips cleared feedback when a merged notice arrives between verify and undo', async () => {
    const fixture = makeFixture('backfill-notice-between-');
    let item = archiveDecision(fixture, 510, 'PR merged cleanup');
    const decisionId = item.decision!.id;
    item = acceptAndAcknowledge(fixture, item, decisionId, 'sess-undo', {
      id: 'receipt-1',
    });
    item = fixture.caseStore.verify(item.id, item.revision);
    item = fixture.caseStore.ingest(
      {
        workspaceId: 'ws-a',
        source: { repository: 'github.com/org/repo-a', pr: 510 },
        title: 'PR merged during verification',
        summary: 'PR merged during verification',
        event: { id: '510-evt-2', version: 'v2' },
      },
      'pr_merged_cleanup',
    ).case;
    fixture.caseStore.recordUndo(item.id, item.revision, decisionId);
    const { result, items } = await backfillFixture(fixture);
    expect(result).toEqual(ZERO);
    expect(items).toEqual([]);
  });
  it('skips feedback when a merged notice arrives while the accepted case is running', async () => {
    const fixture = makeFixture('backfill-notice-running-');
    let item = analyzed(fixture, 511, 'PR conflict');
    item = propose(fixture, item, {
      targetSessionId: 'sess-r',
      playbookId: 'resolve_pr_conflict',
    });
    const decisionId = item.decision!.id;
    item = acceptAndAcknowledge(fixture, item, decisionId, 'sess-r', {
      id: 'turn-1',
      turnId: 'turn-1',
    });
    expect(item.state).toBe('running');
    fixture.caseStore.ingest(
      {
        workspaceId: 'ws-a',
        source: { repository: 'github.com/org/repo-a', pr: 511 },
        title: 'PR merged while running',
        summary: 'PR merged while running',
        event: { id: '511-evt-2', version: 'v2' },
      },
      'pr_merged_cleanup',
    );
    const { result, items } = await backfillFixture(fixture);
    expect(result).toEqual(ZERO);
    expect(items).toEqual([]);
  });
});
