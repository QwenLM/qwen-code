/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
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

async function backfillFixture(
  fixture: ReturnType<typeof makeFixture>,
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

describe('episode-backfill case attribution', () => {
  it('imports redirect feedback after the case store clears the decision', async () => {
    const fixture = makeFixture('backfill-redirect-');
    let item = fixture.caseStore.ingest({
      workspaceId: 'ws-a',
      source: { repository: 'github.com/org/repo-a', pr: 503 },
      title: 'PR conflict',
      summary: 'Conflict detected',
      event: { id: 'evt-1', version: 'v1' },
    }).case;
    item = fixture.caseStore.analyze(item.id, item.revision);
    item = fixture.caseStore.propose(
      item.id,
      item.revision,
      {
        settingsRevision: 1,
        action: 'dispatch_playbook',
        reason: 'Resolve conflict',
        expectedOutcome: 'Conflict resolved',
        playbookId: 'resolve_pr_conflict',
        targetSessionId: 'sess-r',
      },
      ['p-conflict'],
      'assist',
      { head: 'a'.repeat(40), threads: [], signals: ['conflict'] },
    );
    const decisionId = item.decision!.id;
    item = fixture.caseStore.decide(item.id, {
      revision: item.revision,
      choice: 'redirect',
      decisionId,
      sessionId: 'sess-r2',
    });
    expect(item.decision).toBeUndefined();

    const { result, items } = await backfillFixture(fixture);
    expect(result).toEqual({
      scannedSessions: 0,
      addedEpisodes: 1,
      skippedDuplicates: 0,
    });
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
    let item = fixture.caseStore.ingest({
      workspaceId: 'ws-a',
      source: { repository: 'github.com/org/repo-a', pr: 504 },
      title: 'PR merged cleanup',
      summary: 'Merged',
      event: { id: 'evt-1', version: 'v1' },
    }).case;
    item = fixture.caseStore.analyze(item.id, item.revision);
    item = fixture.caseStore.propose(
      item.id,
      item.revision,
      {
        settingsRevision: 1,
        action: 'archive_session',
        reason: 'Cleanup merged session',
        expectedOutcome: 'Session archived',
        targetSessionId: 'sess-undo',
      },
      ['p-cleanup'],
      'assist',
      { head: 'a'.repeat(40), threads: [], signals: ['merged'] },
    );
    const decisionId = item.decision!.id;
    item = fixture.caseStore.decide(item.id, {
      revision: item.revision,
      choice: 'accept',
      decisionId,
    });
    const reserved = fixture.caseStore.reserve(
      item.id,
      item.revision,
      decisionId,
      'sess-undo',
    );
    item = fixture.caseStore.acknowledge(item.id, reserved.key, {
      id: 'receipt-1',
      sessionId: 'sess-undo',
    });
    item = fixture.caseStore.verify(item.id, item.revision);
    item = fixture.caseStore.recordUndo(item.id, item.revision, decisionId);
    expect(item.decision).toBeUndefined();

    const { result, items } = await backfillFixture(fixture);
    expect(result).toEqual({
      scannedSessions: 0,
      addedEpisodes: 2,
      skippedDuplicates: 0,
    });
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
      proposedAction: 'archive_session',
      decisionId,
      policyIds: [],
    });
  });

  it('skips cleared-decision feedback after a later event ingest overwrites context', async () => {
    const fixture = makeFixture('backfill-cleared-ingest-');
    let item = fixture.caseStore.ingest({
      workspaceId: 'ws-a',
      source: { repository: 'github.com/org/repo-a', pr: 505 },
      title: 'First event',
      summary: 'First',
      event: { id: 'evt-1', version: 'v1' },
    }).case;
    item = fixture.caseStore.analyze(item.id, item.revision);
    item = fixture.caseStore.propose(
      item.id,
      item.revision,
      {
        settingsRevision: 1,
        action: 'dispatch_playbook',
        reason: 'Resolve',
        expectedOutcome: 'Resolved',
        playbookId: 'resolve_pr_conflict',
        targetSessionId: 'sess-r',
      },
      ['p-conflict'],
      'assist',
      { head: 'a'.repeat(40), threads: [], signals: ['conflict'] },
    );
    const decisionId = item.decision!.id;
    item = fixture.caseStore.decide(item.id, {
      revision: item.revision,
      choice: 'redirect',
      decisionId,
      sessionId: 'sess-r2',
    });
    fixture.caseStore.ingest({
      workspaceId: 'ws-a',
      source: { repository: 'github.com/org/repo-a', pr: 505 },
      title: 'Second event',
      summary: 'Second',
      event: { id: 'evt-2', version: 'v2' },
    });

    const { result, items } = await backfillFixture(fixture);
    expect(result).toEqual({
      scannedSessions: 0,
      addedEpisodes: 0,
      skippedDuplicates: 0,
    });
    expect(items).toEqual([]);
  });

  it('skips cleared-decision feedback after ready or merged notice ingest', async () => {
    for (const [pr, notice] of [
      [506, 'pr_merged_cleanup'],
      [507, 'pr_ready_to_merge'],
    ] as const) {
      const fixture = makeFixture(`backfill-notice-${notice}-`);
      const event = (id: string, version: string) => ({
        workspaceId: 'ws-a',
        source: { repository: 'github.com/org/repo-a', pr },
        title: `Event ${id}`,
        summary: `Event ${id}`,
        event: { id: `${pr}-${id}`, version },
      });
      let item = fixture.caseStore.ingest(event('evt-1', 'v1')).case;
      item = fixture.caseStore.analyze(item.id, item.revision);
      item = fixture.caseStore.propose(
        item.id,
        item.revision,
        {
          settingsRevision: 1,
          action: 'dispatch_playbook',
          reason: 'Resolve',
          expectedOutcome: 'Resolved',
          playbookId: 'resolve_pr_conflict',
          targetSessionId: 'sess-r',
        },
        ['p-conflict'],
        'assist',
        { head: 'a'.repeat(40), threads: [], signals: ['conflict'] },
      );
      item = fixture.caseStore.decide(item.id, {
        revision: item.revision,
        choice: 'redirect',
        decisionId: item.decision!.id,
        sessionId: 'sess-r2',
      });
      fixture.caseStore.ingest(event('evt-2', 'v2'), notice);

      const { result, items } = await backfillFixture(fixture);
      expect(result).toEqual({
        scannedSessions: 0,
        addedEpisodes: 0,
        skippedDuplicates: 0,
      });
      expect(items).toEqual([]);
    }

    const fixture = makeFixture('backfill-notice-undo-');
    let item = fixture.caseStore.ingest({
      workspaceId: 'ws-a',
      source: { repository: 'github.com/org/repo-a', pr: 508 },
      title: 'PR merged cleanup',
      summary: 'Merged',
      event: { id: '508-evt-1', version: 'v1' },
    }).case;
    item = fixture.caseStore.analyze(item.id, item.revision);
    item = fixture.caseStore.propose(
      item.id,
      item.revision,
      {
        settingsRevision: 1,
        action: 'archive_session',
        reason: 'Cleanup merged session',
        expectedOutcome: 'Session archived',
        targetSessionId: 'sess-undo',
      },
      ['p-cleanup'],
      'assist',
      { head: 'a'.repeat(40), threads: [], signals: ['merged'] },
    );
    const decisionId = item.decision!.id;
    item = fixture.caseStore.decide(item.id, {
      revision: item.revision,
      choice: 'accept',
      decisionId,
    });
    const reserved = fixture.caseStore.reserve(
      item.id,
      item.revision,
      decisionId,
      'sess-undo',
    );
    item = fixture.caseStore.acknowledge(item.id, reserved.key, {
      id: 'receipt-1',
      sessionId: 'sess-undo',
    });
    item = fixture.caseStore.verify(item.id, item.revision);
    item = fixture.caseStore.recordUndo(item.id, item.revision, decisionId);
    fixture.caseStore.ingest(
      {
        workspaceId: 'ws-a',
        source: { repository: 'github.com/org/repo-a', pr: 508 },
        title: 'PR merged again',
        summary: 'Merged again',
        event: { id: '508-evt-2', version: 'v2' },
      },
      'pr_merged_cleanup',
    );

    const { result, items } = await backfillFixture(fixture);
    expect(result).toEqual({
      scannedSessions: 0,
      addedEpisodes: 0,
      skippedDuplicates: 0,
    });
    expect(items).toEqual([]);
  });

  it('attributes only the latest cleared decision after multiple redirects', async () => {
    const fixture = makeFixture('backfill-multiple-cleared-');
    const event = (id: string, version: string) => ({
      workspaceId: 'ws-a',
      source: { repository: 'github.com/org/repo-a', pr: 509 },
      title: 'PR conflict',
      summary: 'Conflict',
      event: { id: `509-${id}`, version },
    });
    const propose = (
      item: ReturnType<typeof fixture.caseStore.ingest>['case'],
    ) =>
      fixture.caseStore.propose(
        item.id,
        item.revision,
        {
          settingsRevision: 1,
          action: 'dispatch_playbook',
          reason: 'Resolve',
          expectedOutcome: 'Resolved',
          playbookId: 'resolve_pr_conflict',
          targetSessionId: 'sess-r',
        },
        ['p-conflict'],
        'assist',
        { head: 'a'.repeat(40), threads: [], signals: ['conflict'] },
      );
    let item = fixture.caseStore.ingest(event('evt-1', 'v1')).case;
    item = fixture.caseStore.analyze(item.id, item.revision);
    item = propose(item);
    const firstDecisionId = item.decision!.id;
    item = fixture.caseStore.decide(item.id, {
      revision: item.revision,
      choice: 'redirect',
      decisionId: firstDecisionId,
      sessionId: 'sess-r2',
    });
    item = fixture.caseStore.analyze(item.id, item.revision);
    item = propose(item);
    const latestDecisionId = item.decision!.id;
    expect(latestDecisionId).not.toBe(firstDecisionId);
    item = fixture.caseStore.decide(item.id, {
      revision: item.revision,
      choice: 'redirect',
      decisionId: latestDecisionId,
      sessionId: 'sess-r3',
    });

    const { result, items } = await backfillFixture(fixture);
    expect(result).toEqual({
      scannedSessions: 0,
      addedEpisodes: 1,
      skippedDuplicates: 0,
    });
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
    let item = fixture.caseStore.ingest({
      workspaceId: 'ws-a',
      source: { repository: 'github.com/org/repo-a', pr: 510 },
      title: 'PR merged cleanup',
      summary: 'Merged',
      event: { id: '510-evt-1', version: 'v1' },
    }).case;
    item = fixture.caseStore.analyze(item.id, item.revision);
    item = fixture.caseStore.propose(
      item.id,
      item.revision,
      {
        settingsRevision: 1,
        action: 'archive_session',
        reason: 'Cleanup merged session',
        expectedOutcome: 'Session archived',
        targetSessionId: 'sess-undo',
      },
      ['p-cleanup'],
      'assist',
      { head: 'a'.repeat(40), threads: [], signals: ['merged'] },
    );
    const decisionId = item.decision!.id;
    item = fixture.caseStore.decide(item.id, {
      revision: item.revision,
      choice: 'accept',
      decisionId,
    });
    const reserved = fixture.caseStore.reserve(
      item.id,
      item.revision,
      decisionId,
      'sess-undo',
    );
    item = fixture.caseStore.acknowledge(item.id, reserved.key, {
      id: 'receipt-1',
      sessionId: 'sess-undo',
    });
    item = fixture.caseStore.verify(item.id, item.revision);
    item = fixture.caseStore.ingest(
      {
        workspaceId: 'ws-a',
        source: { repository: 'github.com/org/repo-a', pr: 510 },
        title: 'PR merged during verification',
        summary: 'Merged during verification',
        event: { id: '510-evt-2', version: 'v2' },
      },
      'pr_merged_cleanup',
    ).case;
    fixture.caseStore.recordUndo(item.id, item.revision, decisionId);

    const { result, items } = await backfillFixture(fixture);
    expect(result).toEqual({
      scannedSessions: 0,
      addedEpisodes: 0,
      skippedDuplicates: 0,
    });
    expect(items).toEqual([]);
  });

  it('skips feedback when a merged notice arrives while the accepted case is running', async () => {
    const fixture = makeFixture('backfill-notice-running-');
    let item = fixture.caseStore.ingest({
      workspaceId: 'ws-a',
      source: { repository: 'github.com/org/repo-a', pr: 511 },
      title: 'PR conflict',
      summary: 'Conflict detected',
      event: { id: '511-evt-1', version: 'v1' },
    }).case;
    item = fixture.caseStore.analyze(item.id, item.revision);
    item = fixture.caseStore.propose(
      item.id,
      item.revision,
      {
        settingsRevision: 1,
        action: 'dispatch_playbook',
        reason: 'Resolve conflict',
        expectedOutcome: 'Conflict resolved',
        playbookId: 'resolve_pr_conflict',
        targetSessionId: 'sess-r',
      },
      ['p-conflict'],
      'assist',
      { head: 'a'.repeat(40), threads: [], signals: ['conflict'] },
    );
    const decisionId = item.decision!.id;
    item = fixture.caseStore.decide(item.id, {
      revision: item.revision,
      choice: 'accept',
      decisionId,
    });
    const reserved = fixture.caseStore.reserve(
      item.id,
      item.revision,
      decisionId,
      'sess-r',
    );
    item = fixture.caseStore.acknowledge(item.id, reserved.key, {
      id: 'turn-1',
      sessionId: 'sess-r',
      turnId: 'turn-1',
    });
    expect(item.state).toBe('running');
    fixture.caseStore.ingest(
      {
        workspaceId: 'ws-a',
        source: { repository: 'github.com/org/repo-a', pr: 511 },
        title: 'PR merged while running',
        summary: 'Merged while running',
        event: { id: '511-evt-2', version: 'v2' },
      },
      'pr_merged_cleanup',
    );

    const { result, items } = await backfillFixture(fixture);
    expect(result).toEqual({
      scannedSessions: 0,
      addedEpisodes: 0,
      skippedDuplicates: 0,
    });
    expect(items).toEqual([]);
  });
});
