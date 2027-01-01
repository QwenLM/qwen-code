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
import {
  createInboxEpisodeBackfill,
  type BackfillTrustedRuntime,
} from './episode-backfill.js';
import {
  createInboxEpisodeStore,
  inboxEpisodeUndoCorrelationKey,
} from './episode-store.js';
const NOW_MS = Date.parse('2026-12-22T12:00:00.000Z');
const HOUR_MS = 3600_000;
const REQUEST = { workspaceIds: ['ws-a'], sinceDays: 7, maxSessions: 10 };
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
function auditRecord(
  status: 'succeeded' | 'undone',
  overrides: Record<string, unknown> = {},
) {
  return {
    executionId: 'receipt-undo',
    kind: 'archive_session',
    workspaceId: 'ws-a',
    sessionId: 'sess-u',
    eventId: 'evt-u',
    title: 'Archived session',
    status,
    executedAt: NOW_MS - 2 * HOUR_MS,
    ...(status === 'undone' ? { undoneAt: NOW_MS - HOUR_MS } : {}),
    ...overrides,
  };
}
function caseUndoRow() {
  return {
    evidence: { signals: ['merged'] },
    case: {
      id: 'case-undo',
      correlationKey: prKey(612),
      workspaceId: 'ws-a',
      policyIds: [],
      state: 'completed',
      title: 'PR #612 merged cleanup',
      updatedAt: NOW_MS - HOUR_MS,
    },
    history: [
      {
        at: NOW_MS - 2 * HOUR_MS,
        state: 'awaiting_user',
        reason: 'proposed',
        decisionId: 'dec-undo',
      },
      {
        at: NOW_MS - HOUR_MS,
        state: 'pending',
        reason: 'undo',
        decisionId: 'dec-undo',
      },
    ],
    feedback: [
      {
        caseId: 'case-undo',
        decisionId: 'dec-undo',
        feedback: 'undo',
        outcome: 'completed',
        at: NOW_MS - HOUR_MS,
      },
    ],
    intents: [
      {
        decisionId: 'dec-undo',
        action: 'archive_session',
        receipt: { id: 'receipt-undo', sessionId: 'sess-u' },
      },
    ],
  };
}
function makeFixture(
  prefix: string,
  auditSnapshot: unknown,
  caseRows: unknown[] = [],
) {
  const dir = makeTempDir(prefix);
  const projectA = join(dir, 'project-a');
  mkdirSync(projectA, { recursive: true });
  const runtimeA: BackfillTrustedRuntime = {
    workspaceId: 'ws-a',
    workspaceCwd: projectA,
    trusted: true,
    sessionRuntimeBaseDir: join(dir, 'runtime'),
  };
  const auditFilePath = join(dir, 'inbox.audit.json');
  const caseFilePath = `${auditFilePath}.cases`;
  writeFileSync(auditFilePath, JSON.stringify(auditSnapshot), {
    mode: 0o600,
  });
  writeFileSync(caseFilePath, JSON.stringify(caseRows), { mode: 0o600 });
  const learning: InboxAgentLearningSettings = {
    ...DEFAULT_INBOX_AGENT_LEARNING,
    enabled: true,
  };
  const episodesFile = join(dir, 'episodes.json');
  const createRunner = () => {
    const store = createInboxEpisodeStore({
      file: episodesFile,
      visible: (ws) => ws === 'ws-a',
      learning: () => learning,
      now: () => NOW_MS,
    });
    const backfill = createInboxEpisodeBackfill({
      store,
      learning: () => learning,
      isWorkspaceAuthorized: (ws) => ws === 'ws-a',
      resolveTrustedRuntime: (ws) => (ws === 'ws-a' ? runtimeA : undefined),
      auditFilePath,
      caseFilePath,
      now: () => NOW_MS,
    });
    return { store, backfill };
  };
  return { caseFilePath, createRunner };
}
function counts(
  scannedSessions: number,
  addedEpisodes: number,
  skippedDuplicates: number,
) {
  return { scannedSessions, addedEpisodes, skippedDuplicates };
}
const prKey = (pr: number) =>
  JSON.stringify(['ws-a', 'pr', 'github.com/org/repo-a', pr]);
describe('episode-backfill archive receipt merge', () => {
  it('deduplicates an audit undo already captured live', async () => {
    const fixture = makeFixture('backfill-undo-live-dedup-', {
      version: 1,
      entries: [auditRecord('undone')],
    });
    const { store, backfill } = fixture.createRunner();
    store.append({
      source: 'live',
      workspaceId: 'ws-a',
      correlationKey: inboxEpisodeUndoCorrelationKey('ws-a', 'receipt-undo'),
      eventKind: 'turn_completed',
      prSignals: [],
      sessionOwnership: 'developer',
      hadActiveWatch: false,
      proposedAction: 'archive_session',
      policyIds: [],
      humanAction: 'undo',
      outcome: 'reverted',
      summary: 'Archived session',
      recordedAt: NOW_MS - HOUR_MS,
    });
    expect(await backfill(REQUEST)).toEqual(counts(0, 0, 1));
    expect(store.size()).toBe(1);
    expect(store.list().items[0]).toMatchObject({
      source: 'live',
      humanAction: 'undo',
      outcome: 'reverted',
    });
  });
  it('imports one undo when audit and case journal share an archive receipt', async () => {
    const fixture = makeFixture(
      'backfill-undo-dedup-',
      {
        version: 1,
        entries: [
          auditRecord('succeeded'),
          auditRecord('undone', {
            executionId: 'receipt-audit-only',
            sessionId: 'sess-v',
            eventId: 'evt-v',
            title: 'Audit only undo',
          }),
        ],
        suppressions: [auditRecord('undone')],
      },
      [caseUndoRow()],
    );
    const { store, backfill } = fixture.createRunner();
    expect(await backfill(REQUEST)).toEqual(counts(0, 2, 0));
    const items = store.list().items;
    expect(items.filter((e) => e.humanAction === 'undo')).toHaveLength(2);
    expect(items.find((e) => e.caseId === 'case-undo')).toMatchObject({
      humanAction: 'undo',
      outcome: 'reverted',
      summary: 'PR #612 merged cleanup',
    });
    expect(
      items.find((e) => e.humanAction === 'undo' && e.caseId === undefined)
        ?.summary,
    ).toBe('Audit only undo');
    expect(items.some((e) => e.summary === 'Archived session')).toBe(false);
  });
  it('replaces an earlier audit undo when the case journal sync arrives later', async () => {
    const fixture = makeFixture('backfill-undo-cross-request-', {
      version: 1,
      entries: [auditRecord('succeeded')],
      suppressions: [auditRecord('undone')],
    });
    const beforeSync = fixture.createRunner();
    expect(await beforeSync.backfill(REQUEST)).toEqual(counts(0, 1, 0));
    expect(beforeSync.store.list().items).toEqual([
      expect.objectContaining({
        humanAction: 'undo',
        summary: 'Archived session',
        eventKind: 'turn_completed',
      }),
    ]);
    writeFileSync(fixture.caseFilePath, JSON.stringify([caseUndoRow()]), {
      mode: 0o600,
    });
    const afterSync = fixture.createRunner();
    expect(await afterSync.backfill(REQUEST)).toEqual(counts(0, 1, 0));
    expect(afterSync.store.list().items).toEqual([
      expect.objectContaining({
        caseId: 'case-undo',
        humanAction: 'undo',
        summary: 'PR #612 merged cleanup',
        eventKind: 'pr_merged_cleanup',
      }),
    ]);
    const reopened = fixture.createRunner();
    expect(await reopened.backfill(REQUEST)).toEqual(counts(0, 0, 1));
    expect(reopened.store.list().items).toEqual([
      expect.objectContaining({ caseId: 'case-undo' }),
    ]);
    const caseRows = JSON.parse(
      readFileSync(fixture.caseFilePath, 'utf8'),
    ) as Array<{ history: Array<Record<string, unknown>> }>;
    caseRows[0]!.history.push({
      at: NOW_MS - 1000,
      state: 'pending',
      reason: 'pr_merged_cleanup',
      decisionId: 'dec-undo',
    });
    writeFileSync(fixture.caseFilePath, JSON.stringify(caseRows), {
      mode: 0o600,
    });
    expect(await reopened.backfill(REQUEST)).toEqual(counts(0, 0, 1));
    expect(reopened.store.list().items).toEqual([
      expect.objectContaining({
        caseId: 'case-undo',
        eventKind: 'pr_merged_cleanup',
      }),
    ]);
  });
});
