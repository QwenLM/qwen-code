/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
import { createInboxEpisodeStore } from './episode-store.js';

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

describe('episode-backfill archive receipt merge', () => {
  it('imports one undo when audit and case journal share an archive receipt', async () => {
    const dir = makeTempDir('backfill-undo-dedup-');
    const nowMs = Date.parse('2026-12-22T12:00:00.000Z');
    const runtimeBaseDir = join(dir, 'runtime');
    const projectA = join(dir, 'project-a');
    mkdirSync(projectA, { recursive: true });
    const runtimeA: BackfillTrustedRuntime = {
      workspaceId: 'ws-a',
      workspaceCwd: projectA,
      trusted: true,
      sessionRuntimeBaseDir: runtimeBaseDir,
    };
    const auditFilePath = join(dir, 'inbox.audit.json');
    writeFileSync(
      auditFilePath,
      JSON.stringify({
        version: 1,
        entries: [
          {
            executionId: 'receipt-undo',
            kind: 'archive_session',
            workspaceId: 'ws-a',
            sessionId: 'sess-u',
            eventId: 'evt-u',
            title: 'Archived session',
            status: 'succeeded',
            executedAt: nowMs - 2 * 3600_000,
          },
          {
            executionId: 'receipt-audit-only',
            kind: 'archive_session',
            workspaceId: 'ws-a',
            sessionId: 'sess-v',
            eventId: 'evt-v',
            title: 'Audit only undo',
            status: 'undone',
            executedAt: nowMs - 2 * 3600_000,
            undoneAt: nowMs - 3600_000,
          },
        ],
        suppressions: [
          {
            executionId: 'receipt-undo',
            kind: 'archive_session',
            workspaceId: 'ws-a',
            sessionId: 'sess-u',
            eventId: 'evt-u',
            title: 'Archived session',
            status: 'undone',
            executedAt: nowMs - 2 * 3600_000,
            undoneAt: nowMs - 3600_000,
          },
        ],
      }),
      { mode: 0o600 },
    );
    const caseFilePath = `${auditFilePath}.cases`;
    writeFileSync(
      caseFilePath,
      JSON.stringify([
        {
          evidence: { signals: ['merged'] },
          case: {
            id: 'case-undo',
            correlationKey: JSON.stringify([
              'ws-a',
              'pr',
              'github.com/org/repo-a',
              612,
            ]),
            workspaceId: 'ws-a',
            policyIds: [],
            state: 'completed',
            title: 'PR #612 merged cleanup',
            updatedAt: nowMs - 3600_000,
          },
          history: [
            {
              at: nowMs - 2 * 3600_000,
              state: 'awaiting_user',
              reason: 'proposed',
              decisionId: 'dec-undo',
            },
            {
              at: nowMs - 3600_000,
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
              at: nowMs - 3600_000,
            },
          ],
          intents: [
            {
              decisionId: 'dec-undo',
              action: 'archive_session',
              receipt: { id: 'receipt-undo', sessionId: 'sess-u' },
            },
          ],
        },
      ]),
      { mode: 0o600 },
    );
    const learning: InboxAgentLearningSettings = {
      ...DEFAULT_INBOX_AGENT_LEARNING,
      enabled: true,
    };
    const store = createInboxEpisodeStore({
      file: join(dir, 'episodes.json'),
      visible: (ws) => ws === 'ws-a',
      learning: () => learning,
      now: () => nowMs,
    });
    const backfill = createInboxEpisodeBackfill({
      store,
      learning: () => learning,
      isWorkspaceAuthorized: (ws) => ws === 'ws-a',
      resolveTrustedRuntime: (ws) => (ws === 'ws-a' ? runtimeA : undefined),
      auditFilePath,
      caseFilePath,
      now: () => nowMs,
    });

    expect(
      await backfill({ workspaceIds: ['ws-a'], sinceDays: 7, maxSessions: 10 }),
    ).toEqual({
      scannedSessions: 0,
      addedEpisodes: 2,
      skippedDuplicates: 0,
    });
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
    const dir = makeTempDir('backfill-undo-cross-request-');
    const nowMs = Date.parse('2026-12-22T12:00:00.000Z');
    const runtimeBaseDir = join(dir, 'runtime');
    const projectA = join(dir, 'project-a');
    mkdirSync(projectA, { recursive: true });
    const runtimeA: BackfillTrustedRuntime = {
      workspaceId: 'ws-a',
      workspaceCwd: projectA,
      trusted: true,
      sessionRuntimeBaseDir: runtimeBaseDir,
    };
    const auditFilePath = join(dir, 'inbox.audit.json');
    writeFileSync(
      auditFilePath,
      JSON.stringify({
        version: 1,
        entries: [
          {
            executionId: 'receipt-undo',
            kind: 'archive_session',
            workspaceId: 'ws-a',
            sessionId: 'sess-u',
            eventId: 'evt-u',
            title: 'Archived session',
            status: 'succeeded',
            executedAt: nowMs - 2 * 3600_000,
          },
        ],
        suppressions: [
          {
            executionId: 'receipt-undo',
            kind: 'archive_session',
            workspaceId: 'ws-a',
            sessionId: 'sess-u',
            eventId: 'evt-u',
            title: 'Archived session',
            status: 'undone',
            executedAt: nowMs - 2 * 3600_000,
            undoneAt: nowMs - 3600_000,
          },
        ],
      }),
      { mode: 0o600 },
    );
    const caseFilePath = `${auditFilePath}.cases`;
    writeFileSync(caseFilePath, JSON.stringify([]), { mode: 0o600 });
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
        now: () => nowMs,
      });
      const backfill = createInboxEpisodeBackfill({
        store,
        learning: () => learning,
        isWorkspaceAuthorized: (ws) => ws === 'ws-a',
        resolveTrustedRuntime: (ws) => (ws === 'ws-a' ? runtimeA : undefined),
        auditFilePath,
        caseFilePath,
        now: () => nowMs,
      });
      return { store, backfill };
    };
    const request = { workspaceIds: ['ws-a'], sinceDays: 7, maxSessions: 10 };
    const beforeSync = createRunner();
    expect(await beforeSync.backfill(request)).toEqual({
      scannedSessions: 0,
      addedEpisodes: 1,
      skippedDuplicates: 0,
    });
    expect(beforeSync.store.list().items).toEqual([
      expect.objectContaining({
        humanAction: 'undo',
        summary: 'Archived session',
        eventKind: 'turn_completed',
      }),
    ]);

    writeFileSync(
      caseFilePath,
      JSON.stringify([
        {
          evidence: { signals: ['merged'] },
          case: {
            id: 'case-undo',
            correlationKey: JSON.stringify([
              'ws-a',
              'pr',
              'github.com/org/repo-a',
              612,
            ]),
            workspaceId: 'ws-a',
            policyIds: [],
            state: 'completed',
            title: 'PR #612 merged cleanup',
            updatedAt: nowMs - 3600_000,
          },
          history: [
            {
              at: nowMs - 2 * 3600_000,
              state: 'awaiting_user',
              reason: 'proposed',
              decisionId: 'dec-undo',
            },
            {
              at: nowMs - 3600_000,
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
              at: nowMs - 3600_000,
            },
          ],
          intents: [
            {
              decisionId: 'dec-undo',
              action: 'archive_session',
              receipt: { id: 'receipt-undo', sessionId: 'sess-u' },
            },
          ],
        },
      ]),
      { mode: 0o600 },
    );

    const afterSync = createRunner();
    expect(await afterSync.backfill(request)).toEqual({
      scannedSessions: 0,
      addedEpisodes: 1,
      skippedDuplicates: 0,
    });
    expect(afterSync.store.list().items).toEqual([
      expect.objectContaining({
        caseId: 'case-undo',
        humanAction: 'undo',
        summary: 'PR #612 merged cleanup',
        eventKind: 'pr_merged_cleanup',
      }),
    ]);
    const reopened = createRunner();
    expect(await reopened.backfill(request)).toEqual({
      scannedSessions: 0,
      addedEpisodes: 0,
      skippedDuplicates: 1,
    });
    expect(reopened.store.list().items).toEqual([
      expect.objectContaining({ caseId: 'case-undo' }),
    ]);
  });
});
