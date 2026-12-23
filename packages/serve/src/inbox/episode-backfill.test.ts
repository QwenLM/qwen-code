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
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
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

function writePrSidecar(
  runtime: BackfillTrustedRuntime,
  sessionId: string,
  archiveState: 'active' | 'archived',
  content: unknown,
  mtimeMs?: number,
): string {
  const service = new SessionService(runtime.workspaceCwd, {
    runtimeBaseDir: runtime.sessionRuntimeBaseDir,
  });
  const prPath = service.getPrSessionPathForArchiveState(
    sessionId,
    archiveState,
  );
  mkdirSync(dirname(prPath), { recursive: true });
  writeFileSync(prPath, JSON.stringify(content), { mode: 0o600 });
  if (mtimeMs !== undefined) {
    const sec = mtimeMs / 1000;
    utimesSync(prPath, sec, sec);
  }
  return prPath;
}

describe('episode-backfill', () => {
  it('blocks when learning is disabled, workspace is unauthorized/untrusted/internal, or request is invalid', async () => {
    const dir = makeTempDir('backfill-gates-');
    const episodesFile = join(dir, 'episodes.json');
    const learning: InboxAgentLearningSettings = {
      ...DEFAULT_INBOX_AGENT_LEARNING,
      enabled: false,
    };
    const authorized = new Set([
      'ws-a',
      'ws-untrusted',
      'ws-internal',
      'ws-closed',
    ]);
    const runtimes = new Map<string, BackfillTrustedRuntime>([
      [
        'ws-a',
        {
          workspaceId: 'ws-a',
          workspaceCwd: join(dir, 'proj-a'),
          trusted: true,
          sessionRuntimeBaseDir: join(dir, 'runtime'),
        },
      ],
      [
        'ws-untrusted',
        {
          workspaceId: 'ws-untrusted',
          workspaceCwd: join(dir, 'proj-u'),
          trusted: false,
          sessionRuntimeBaseDir: join(dir, 'runtime'),
        },
      ],
      [
        'ws-internal',
        {
          workspaceId: 'ws-internal',
          workspaceCwd: join(dir, 'proj-i'),
          trusted: true,
          provenance: 'live-conversation',
          sessionRuntimeBaseDir: join(dir, 'runtime'),
        },
      ],
      [
        'ws-closed',
        {
          workspaceId: 'ws-closed',
          workspaceCwd: join(dir, 'proj-c'),
          trusted: true,
          generationGuard: { closed: true },
          sessionRuntimeBaseDir: join(dir, 'runtime'),
        },
      ],
    ]);

    const store = createInboxEpisodeStore({
      file: episodesFile,
      visible: (ws) => authorized.has(ws),
      learning: () => learning,
    });
    const backfill = createInboxEpisodeBackfill({
      store,
      learning: () => learning,
      isWorkspaceAuthorized: (ws) => authorized.has(ws),
      resolveTrustedRuntime: (ws) => runtimes.get(ws),
    });

    // Disabled -> 403 and zero file written.
    await expect(
      backfill({ workspaceIds: ['ws-a'], sinceDays: 7, maxSessions: 10 }),
    ).rejects.toMatchObject({ status: 403 });
    expect(existsSync(episodesFile)).toBe(false);

    // Enable learning; test invalid requests -> 400.
    learning.enabled = true;
    for (const bad of [
      { workspaceIds: [], sinceDays: 7, maxSessions: 10 },
      { workspaceIds: ['ws-a', 'ws-a'], sinceDays: 7, maxSessions: 10 },
      { workspaceIds: ['ws-a'], sinceDays: 0, maxSessions: 10 },
      { workspaceIds: ['ws-a'], sinceDays: 91, maxSessions: 10 },
      { workspaceIds: ['ws-a'], sinceDays: 7, maxSessions: 0 },
      { workspaceIds: ['ws-a'], sinceDays: 7, maxSessions: 201 },
      { workspaceIds: ['ws-a'], sinceDays: 7, maxSessions: 10, extra: 1 },
    ]) {
      await expect(backfill(bad)).rejects.toMatchObject({ status: 400 });
    }

    // Unauthorized / untrusted / internal / closed workspaces -> 403.
    for (const ws of [
      'ws-unknown',
      'ws-untrusted',
      'ws-internal',
      'ws-closed',
    ]) {
      await expect(
        backfill({ workspaceIds: [ws], sinceDays: 7, maxSessions: 10 }),
      ).rejects.toMatchObject({ status: 403 });
    }
    expect(existsSync(episodesFile)).toBe(false);
  });

  it('scans .pr.json sidecars, audit log, and case journal idempotently without reading transcripts or .env', async () => {
    const dir = makeTempDir('backfill-scan-');
    const nowMs = Date.parse('2026-12-22T12:00:00.000Z');
    const dayMs = 86_400_000;
    const runtimeBaseDir = join(dir, 'runtime');
    const projectA = join(dir, 'project-a');
    mkdirSync(projectA, { recursive: true });

    // Place decoy .env with secrets inside project root; must never be read or persisted.
    writeFileSync(
      join(projectA, '.env'),
      'DECOY_ENV_SECRET=super_secret_env_value_12345\n',
      { mode: 0o600 },
    );

    const runtimeA: BackfillTrustedRuntime = {
      workspaceId: 'ws-a',
      workspaceCwd: projectA,
      trusted: true,
      sessionRuntimeBaseDir: runtimeBaseDir,
    };

    const sess1 = '11111111-1111-4111-8111-111111111111';
    const sess2 = '22222222-2222-4222-8222-222222222222';
    const sessOld = '33333333-3333-4333-8333-333333333333';
    const sessLink = '44444444-4444-4444-8444-444444444444';

    // Write decoy transcript .jsonl alongside sidecars; must never be scanned.
    const serviceA = new SessionService(projectA, { runtimeBaseDir });
    const transcriptPath = serviceA.getSessionTranscriptPath(sess1);
    mkdirSync(dirname(transcriptPath), { recursive: true });
    writeFileSync(
      transcriptPath,
      JSON.stringify({
        type: 'user',
        message: 'DECOY_CHAT_TRANSCRIPT_BODY_NEVER_PERSIST',
      }) + '\n',
      { mode: 0o600 },
    );

    // Sidecar 1 (active): open PR with failing CI + decoy raw PR comment body.
    writePrSidecar(
      runtimeA,
      sess1,
      'active',
      {
        prs: [
          {
            number: 101,
            url: 'https://github.com/org/repo-a/pull/101',
            createdAt: '2026-12-20T10:00:00.000Z',
            state: 'open',
            source: 'create',
            activity: {
              observedAt: '2026-12-21T10:00:00.000Z',
              checks: 'failing',
              latestComment: {
                id: 'c1',
                createdAt: '2026-12-21T09:00:00.000Z',
                excerpt: 'DECOY_RAW_PR_COMMENT_BODY_NEVER_PERSIST',
              },
            },
          },
          // Cross-repo PR in same chatsDir should be excluded by repo URL matcher.
          {
            number: 999,
            url: 'https://github.com/org/other-repo/pull/999',
            createdAt: '2026-12-21T10:00:00.000Z',
            state: 'merged',
            source: 'create',
          },
        ],
      },
      nowMs - 1000,
    );

    // Sidecar 2 (archived): merged PR.
    writePrSidecar(
      runtimeA,
      sess2,
      'archived',
      [
        {
          number: 102,
          url: 'https://github.com/org/repo-a/pull/102',
          createdAt: '2026-12-19T08:00:00.000Z',
          state: 'merged',
          source: 'worktree',
        },
      ],
      nowMs - 2000,
    );

    // Sidecar 3 (active): older than sinceDays -> skipped by time window.
    writePrSidecar(
      runtimeA,
      sessOld,
      'active',
      [
        {
          number: 50,
          url: 'https://github.com/org/repo-a/pull/50',
          createdAt: '2026-01-01T00:00:00.000Z',
          state: 'merged',
          source: 'create',
        },
      ],
      nowMs - 30 * dayMs,
    );

    // Symlink sidecar must be skipped safely.
    const symlinkPrPath = serviceA.getPrSessionPathForArchiveState(
      sessLink,
      'active',
    );
    symlinkSync(join(projectA, '.env'), symlinkPrPath);

    // Private audit log with authorized ws-a and unauthorized ws-other entries.
    const auditFilePath = join(dir, 'inbox.audit.json');
    writeFileSync(
      auditFilePath,
      JSON.stringify({
        version: 1,
        entries: [
          {
            executionId: 'exec-1',
            actionId: 'act-1',
            kind: 'archive_session',
            workspaceId: 'ws-a',
            sessionId: 'sess-2',
            eventId: 'evt-1',
            eventVersion: 'v1',
            title: 'Archived merged PR #102',
            status: 'undone',
            executedAt: nowMs - 2 * dayMs,
            undoneAt: nowMs - dayMs,
            canUndo: false,
            source: 'manual',
          },
          {
            executionId: 'exec-denied',
            actionId: 'act-2',
            kind: 'archive_session',
            workspaceId: 'ws-other',
            sessionId: 'sess-x',
            eventId: 'evt-2',
            eventVersion: 'v1',
            title: 'Other workspace entry must be ignored',
            status: 'succeeded',
            executedAt: nowMs - dayMs,
            canUndo: true,
          },
        ],
      }),
      { mode: 0o600 },
    );

    // Private case journal with operator feedback + readonly_diagnosis_ready.
    const caseFilePath = `${auditFilePath}.cases`;
    writeFileSync(
      caseFilePath,
      JSON.stringify([
        {
          evidence: {
            head: 'abc123',
            threads: [],
            signals: ['failingCi'],
          },
          case: {
            id: 'case-1',
            correlationKey: JSON.stringify([
              'ws-a',
              'pr',
              'github.com/org/repo-a',
              101,
            ]),
            workspaceId: 'ws-a',
            policyIds: ['pol-ci'],
            state: 'awaiting_user',
            title: 'PR #101 CI failure',
            updatedAt: nowMs - 3600_000,
            decision: {
              id: 'dec-1',
              action: 'dispatch_playbook',
              playbookId: 'investigate_pr_ci',
            },
          },
          history: [
            {
              at: nowMs - 3600_000,
              state: 'awaiting_user',
              reason: 'readonly_diagnosis_ready',
              decisionId: 'dec-1',
            },
          ],
          feedback: [
            {
              caseId: 'case-1',
              decisionId: 'dec-1',
              feedback: 'reject',
              outcome: 'awaiting_user',
              at: nowMs - 1800_000,
            },
          ],
          intents: [
            {
              decisionId: 'dec-1',
              action: 'dispatch_playbook',
              playbookId: 'investigate_pr_ci',
            },
          ],
        },
      ]),
      { mode: 0o600 },
    );

    const episodesFile = join(dir, 'episodes.json');
    const learning: InboxAgentLearningSettings = {
      ...DEFAULT_INBOX_AGENT_LEARNING,
      enabled: true,
    };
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
      resolveWorkspaceRepoUrl: () => 'https://github.com/org/repo-a',
      auditFilePath,
      caseFilePath,
      now: () => nowMs,
    });

    // Limit maxSessions=2 picks the 2 newest sidecars (sess-1, sess-2) and skips sess-old.
    const first = await backfill({
      workspaceIds: ['ws-a'],
      sinceDays: 7,
      maxSessions: 2,
    });
    expect(first).toEqual({
      scannedSessions: 2,
      addedEpisodes: 5,
      skippedDuplicates: 0,
    });

    // Second run is 100% idempotent by (source, workspaceId, correlationKey, recordedAt).
    const second = await backfill({
      workspaceIds: ['ws-a'],
      sinceDays: 7,
      maxSessions: 2,
    });
    expect(second).toEqual({
      scannedSessions: 2,
      addedEpisodes: 0,
      skippedDuplicates: 5,
    });

    const items = store.list().items;
    expect(items).toHaveLength(5);
    expect(items.every((e) => e.source === 'backfill')).toBe(true);
    expect(items.every((e) => e.workspaceId === 'ws-a')).toBe(true);
    expect(
      items.some((e) => e.humanAction === 'undo' && e.outcome === 'reverted'),
    ).toBe(true);
    expect(
      items.some((e) => e.humanAction === 'reject' && e.caseId === 'case-1'),
    ).toBe(true);
    expect(items.some((e) => e.outcome === 'readonly_diagnosis_ready')).toBe(
      true,
    );

    // Persisted file must never contain secrets, chat transcripts, PR comments, or cross-repo PRs.
    const persistedRaw = readFileSync(episodesFile, 'utf8');
    expect(persistedRaw).not.toContain('DECOY_ENV_SECRET');
    expect(persistedRaw).not.toContain('DECOY_CHAT_TRANSCRIPT_BODY');
    expect(persistedRaw).not.toContain('DECOY_RAW_PR_COMMENT_BODY');
    expect(persistedRaw).not.toContain('other-repo');
    expect(persistedRaw).not.toContain('ws-other');
  });

  it('aborts without persisting if learning is disabled during async repo resolution', async () => {
    const dir = makeTempDir('backfill-race-');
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
    writePrSidecar(
      runtimeA,
      '55555555-5555-4555-8555-555555555555',
      'active',
      [
        {
          number: 201,
          url: 'https://github.com/org/repo-a/pull/201',
          createdAt: '2026-12-21T10:00:00.000Z',
          state: 'merged',
          source: 'create',
        },
      ],
      nowMs - 1000,
    );

    const episodesFile = join(dir, 'episodes.json');
    const learning: InboxAgentLearningSettings = {
      ...DEFAULT_INBOX_AGENT_LEARNING,
      enabled: true,
    };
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
      resolveWorkspaceRepoUrl: async () => {
        learning.enabled = false;
        return 'https://github.com/org/repo-a';
      },
      now: () => nowMs,
    });

    await expect(
      backfill({ workspaceIds: ['ws-a'], sinceDays: 7, maxSessions: 10 }),
    ).rejects.toMatchObject({ status: 403 });
    expect(existsSync(episodesFile)).toBe(false);
    expect(store.size()).toBe(0);
  });
});
