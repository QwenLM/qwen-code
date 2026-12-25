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
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createInboxEpisodeBackfill,
  type BackfillTrustedRuntime,
} from './episode-backfill.js';
import { createInboxCaseStore, type InboxCaseStore } from './case-store.js';
import { createInboxEpisodeStore } from './episode-store.js';
import {
  createInboxActionExecutor,
  DEFAULT_INBOX_AUDIT_FILE_BYTES,
} from './executor.js';
const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
function makeRuntime(
  workspaceId: string,
  workspaceCwd: string,
  sessionRuntimeBaseDir: string,
): BackfillTrustedRuntime {
  return { workspaceId, workspaceCwd, trusted: true, sessionRuntimeBaseDir };
}
function enabledLearning(
  overrides: Partial<InboxAgentLearningSettings> = {},
): InboxAgentLearningSettings {
  return { ...DEFAULT_INBOX_AGENT_LEARNING, enabled: true, ...overrides };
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
function prEntry(
  number: number,
  state: 'open' | 'merged' = 'open',
  source = 'create',
  overrides: Record<string, unknown> = {},
) {
  return {
    number,
    url: `https://github.com/org/repo-a/pull/${number}`,
    createdAt: '2026-12-20T10:00:00.000Z',
    state,
    source,
    ...overrides,
  };
}
function auditEntry(
  workspaceId: string,
  executionId: string,
  title: string,
  overrides: Record<string, unknown> = {},
) {
  return {
    workspaceId,
    executionId,
    eventId: `evt-${workspaceId}-${executionId}`,
    sessionId: 'session',
    title,
    kind: 'archive_session',
    status: 'succeeded',
    executedAt: Date.now() - 1000,
    ...overrides,
  };
}
const confirmedUndo = (ws: string, id: string, title: string, at: number) =>
  auditEntry(ws, id, title, { status: 'undone', undoneAt: at });
function auditBackfill(
  snapshot: unknown,
  { padTo, workspaces = ['a'] }: { padTo?: number; workspaces?: string[] } = {},
) {
  const dir = makeTempDir('backfill-audit-');
  const file = join(dir, 'inbox.audit.json');
  const raw = JSON.stringify(snapshot);
  expect(raw.length).toBeLessThan(DEFAULT_INBOX_AUDIT_FILE_BYTES);
  writeFileSync(file, padTo ? raw.padEnd(padTo) : raw, { mode: 0o600 });
  const runtimes = workspaces.map((workspaceId) => ({
    workspaceId,
    trusted: true,
    workspaceCwd: dir,
    sessionRuntimeBaseDir: dir,
  }));
  const visible = (id: string) => workspaces.includes(id);
  const store = createInboxEpisodeStore({
    file: join(dir, 'episodes.json'),
    visible,
    learning: () => ({ ...DEFAULT_INBOX_AGENT_LEARNING, enabled: true }),
  });
  const backfill = createInboxEpisodeBackfill({
    auditFilePath: file,
    store,
    learning: () => ({ ...DEFAULT_INBOX_AGENT_LEARNING, enabled: true }),
    isWorkspaceAuthorized: visible,
    resolveTrustedRuntime: (id) => runtimes.find((r) => r.workspaceId === id),
  });
  return {
    store,
    run: (ids = workspaces) =>
      backfill({ workspaceIds: ids, sinceDays: 1, maxSessions: 1 }),
  };
}
const prKey = (pr: number) =>
  JSON.stringify(['ws-a', 'pr', 'github.com/org/repo-a', pr]);
const ZERO = counts(0, 0, 0);
const ONE = counts(1, 1, 0);
function counts(
  scannedSessions: number,
  addedEpisodes: number,
  skippedDuplicates: number,
) {
  return { scannedSessions, addedEpisodes, skippedDuplicates };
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
    await expect(
      backfill({ workspaceIds: ['ws-a'], sinceDays: 7, maxSessions: 10 }),
    ).rejects.toMatchObject({ status: 403 });
    expect(existsSync(episodesFile)).toBe(false);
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
    writeFileSync(
      join(projectA, '.env'),
      'DECOY_ENV_SECRET=super_secret_env_value_12345\n',
      { mode: 0o600 },
    );
    const runtimeA = makeRuntime('ws-a', projectA, runtimeBaseDir);
    const sess1 = '11111111-1111-4111-8111-111111111111';
    const sess2 = '22222222-2222-4222-8222-222222222222';
    const sessOld = '33333333-3333-4333-8333-333333333333';
    const sessLink = '44444444-4444-4444-8444-444444444444';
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
    writePrSidecar(
      runtimeA,
      sess1,
      'active',
      {
        prs: [
          prEntry(101, 'open', 'create', {
            activity: {
              observedAt: '2026-12-21T10:00:00.000Z',
              checks: 'failing',
              latestComment: {
                id: 'c1',
                createdAt: '2026-12-21T09:00:00.000Z',
                excerpt: 'DECOY_RAW_PR_COMMENT_BODY_NEVER_PERSIST',
              },
            },
          }),
          prEntry(999, 'merged', 'create', {
            url: 'https://github.com/org/other-repo/pull/999',
            createdAt: '2026-12-21T10:00:00.000Z',
          }),
        ],
      },
      nowMs - 1000,
    );
    writePrSidecar(
      runtimeA,
      sess2,
      'archived',
      [
        prEntry(102, 'merged', 'worktree', {
          createdAt: '2026-12-19T08:00:00.000Z',
        }),
      ],
      nowMs - 2000,
    );
    writePrSidecar(
      runtimeA,
      sessOld,
      'active',
      [
        prEntry(50, 'merged', 'create', {
          createdAt: '2026-01-01T00:00:00.000Z',
        }),
      ],
      nowMs - 30 * dayMs,
    );
    const symlinkPrPath = serviceA.getPrSessionPathForArchiveState(
      sessLink,
      'active',
    );
    symlinkSync(join(projectA, '.env'), symlinkPrPath);
    const auditFilePath = join(dir, 'inbox.audit.json');
    writeFileSync(
      auditFilePath,
      JSON.stringify({
        version: 1,
        entries: [
          auditEntry('ws-a', 'exec-1', 'Archived merged PR #102', {
            actionId: 'act-1',
            sessionId: 'sess-2',
            eventId: 'evt-1',
            eventVersion: 'v1',
            status: 'undone',
            executedAt: nowMs - 2 * dayMs,
            undoneAt: nowMs - dayMs,
            canUndo: false,
            source: 'manual',
          }),
          auditEntry(
            'ws-other',
            'exec-denied',
            'Other workspace entry must be ignored',
            {
              actionId: 'act-2',
              sessionId: 'sess-x',
              eventId: 'evt-2',
              eventVersion: 'v1',
              executedAt: nowMs - dayMs,
              canUndo: true,
            },
          ),
        ],
      }),
      { mode: 0o600 },
    );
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
            correlationKey: prKey(101),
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
            {
              at: nowMs - 3500_000,
              state: 'awaiting_user',
              reason: 'readonly_diagnosis_ready',
              decisionId: 'dec-old',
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
              receipt: { id: 'receipt-dec-1' },
            },
          ],
        },
      ]),
      { mode: 0o600 },
    );
    const episodesFile = join(dir, 'episodes.json');
    const learning = enabledLearning();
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
      listWorkspaceDirectories: () => [runtimeA],
      auditFilePath,
      caseFilePath,
      now: () => nowMs,
    });
    const first = await backfill({
      workspaceIds: ['ws-a'],
      sinceDays: 7,
      maxSessions: 2,
    });
    expect(first).toEqual(counts(2, 5, 0));
    const second = await backfill({
      workspaceIds: ['ws-a'],
      sinceDays: 7,
      maxSessions: 2,
    });
    expect(second).toEqual(counts(2, 0, 5));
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
    const persistedRaw = readFileSync(episodesFile, 'utf8');
    expect(persistedRaw).not.toContain('DECOY_ENV_SECRET');
    expect(persistedRaw).not.toContain('DECOY_CHAT_TRANSCRIPT_BODY');
    expect(persistedRaw).not.toContain('DECOY_RAW_PR_COMMENT_BODY');
    expect(persistedRaw).not.toContain('other-repo');
    expect(persistedRaw).not.toContain('ws-other');
  });
  it('backfills a readonly diagnosis milestone after its current decision is cleared', async () => {
    const dir = makeTempDir('backfill-readonly-');
    const nowMs = Date.parse('2026-12-22T12:00:00.000Z');
    const runtime = makeRuntime('ws-a', dir, join(dir, 'runtime'));
    const caseFilePath = join(dir, 'cases.json');
    const entry = (
      id: string,
      pr: number,
      decisionId: string,
      receipt?: string,
      current?: string,
    ) =>
      `{"evidence":{"head":"abc123","threads":[],"signals":["failingCi"]},"case":{"id":"${id}","correlationKey":${JSON.stringify(prKey(pr))},"workspaceId":"ws-a","policyIds":["pol-diag"],"state":"awaiting_user","title":"PR #${pr} CI failure","updatedAt":${nowMs - 3600_000}${current ? `,"decision":{"id":"${current}","action":"defer"}` : ''}},"history":[{"at":${nowMs - 3600_000},"state":"awaiting_user","reason":"readonly_diagnosis_ready","decisionId":"${decisionId}"}],"feedback":[],"intents":[{"decisionId":"${decisionId}","action":"dispatch_playbook","playbookId":"diagnose_pr_readonly"${receipt ? `,"receipt":{"id":"${receipt}"}` : ''}}]}`;
    writeFileSync(
      caseFilePath,
      `[${entry('case-diag', 101, 'dec-diag', 'receipt-diag')},${entry('case-unconfirmed', 102, 'dec-no-receipt')},${entry('case-superseded', 103, 'dec-old', 'receipt-old', 'dec-new')}]`,
      { mode: 0o600 },
    );
    const learning = enabledLearning();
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
      resolveTrustedRuntime: (ws) => (ws === 'ws-a' ? runtime : undefined),
      resolveWorkspaceRepoUrl: () => 'https://github.com/org/repo-a',
      listWorkspaceDirectories: () => [runtime],
      caseFilePath,
      now: () => nowMs,
    });
    expect(
      await backfill({ workspaceIds: ['ws-a'], sinceDays: 7, maxSessions: 2 }),
    ).toEqual(counts(0, 2, 0));
    expect(
      store
        .list()
        .items.map((item) => item.decisionId)
        .sort(),
    ).toEqual(['dec-diag', 'dec-old']);
    expect(store.list().items[0]).toMatchObject({
      source: 'backfill',
      outcome: 'readonly_diagnosis_ready',
      proposedAction: 'dispatch_playbook',
      proposedPlaybook: 'diagnose_pr_readonly',
      sessionOwnership: 'agent_private',
    });
    expect(
      store.list().items.find((item) => item.decisionId === 'dec-old'),
    ).toMatchObject({ prSignals: [], policyIds: [], summary: '' });
  });
  it('backfills each superseded milestone with its own dispatch context and skips overwritten context', async () => {
    const dir = makeTempDir('backfill-readonly-attribution-');
    const nowMs = Date.parse('2026-12-22T12:00:00.000Z');
    const runtime = makeRuntime('ws-a', dir, join(dir, 'runtime'));
    const caseFilePath = join(dir, 'cases.json');
    const at = nowMs - 3600_000;
    const entry = (
      id: string,
      pr: number,
      title: string,
      history: unknown[],
      intents: unknown[],
    ) => ({
      evidence: {
        head: 'abc123',
        threads: [],
        signals: ['changesRequested', 'failingCi'],
      },
      case: {
        id,
        correlationKey: prKey(pr),
        workspaceId: 'ws-a',
        policyIds: ['policy-D2'],
        state: 'awaiting_user',
        title,
        updatedAt: at,
      },
      history,
      feedback: [],
      intents,
    });
    const intent = (
      decisionId: string,
      receipt: string,
      signals: string[],
      policyIds: string[],
      title: string,
    ) => ({
      decisionId,
      action: 'dispatch_playbook',
      playbookId: 'diagnose_pr_readonly',
      signals,
      policyIds,
      title,
      receipt: { id: receipt },
    });
    writeFileSync(
      caseFilePath,
      JSON.stringify([
        entry(
          'case-d1d2',
          101,
          'PR #101 changes requested',
          [
            {
              at: at - 5000,
              state: 'ready',
              reason: 'automatic',
              decisionId: 'dec-d1',
            },
            {
              at: at - 4000,
              state: 'awaiting_user',
              reason: 'readonly_diagnosis_ready',
              decisionId: 'dec-d1',
            },
            { at: at - 3000, state: 'awaiting_user', reason: 'retry' },
            {
              at: at - 2000,
              state: 'ready',
              reason: 'automatic',
              decisionId: 'dec-d2',
            },
            {
              at: at - 1000,
              state: 'awaiting_user',
              reason: 'readonly_diagnosis_ready',
              decisionId: 'dec-d2',
            },
          ],
          [
            intent(
              'dec-d1',
              'r1',
              ['failingCi'],
              ['policy-D1'],
              'PR #101 CI failure',
            ),
            intent(
              'dec-d2',
              'r2',
              ['changesRequested', 'failingCi'],
              ['policy-D2'],
              'PR #101 changes requested',
            ),
          ],
        ),
        entry(
          'case-overwritten',
          102,
          'PR #102 updated',
          [
            {
              at: at - 5000,
              state: 'ready',
              reason: 'automatic',
              decisionId: 'dec-o1',
            },
            {
              at: at - 4500,
              state: 'running',
              reason: 'review_required',
              decisionId: 'dec-o1',
            },
            {
              at: at - 4000,
              state: 'awaiting_user',
              reason: 'readonly_diagnosis_ready',
              decisionId: 'dec-o1',
            },
            {
              at: at - 2000,
              state: 'ready',
              reason: 'automatic',
              decisionId: 'dec-o2',
            },
            {
              at: at - 1000,
              state: 'awaiting_user',
              reason: 'readonly_diagnosis_ready',
              decisionId: 'dec-o2',
            },
          ],
          [
            intent(
              'dec-o1',
              'ro1',
              ['failingCi'],
              ['policy-O1'],
              'PR #102 CI failure',
            ),
            intent(
              'dec-o2',
              'ro2',
              ['changesRequested', 'failingCi'],
              ['policy-O2'],
              'PR #102 updated',
            ),
          ],
        ),
        entry(
          'case-legacy-overwritten',
          103,
          'PR #103 newer title',
          [
            {
              at: at - 5000,
              state: 'ready',
              reason: 'automatic',
              decisionId: 'dec-l1',
            },
            {
              at: at - 4000,
              state: 'awaiting_user',
              reason: 'readonly_diagnosis_ready',
              decisionId: 'dec-l1',
            },
            { at: at - 3000, state: 'awaiting_user', reason: 'evidence' },
            {
              at: at - 2000,
              state: 'awaiting_user',
              reason: 'attempt_limit',
            },
          ],
          [
            {
              decisionId: 'dec-l1',
              action: 'dispatch_playbook',
              playbookId: 'diagnose_pr_readonly',
              receipt: { id: 'rl1' },
            },
          ],
        ),
        entry(
          'case-d2-interposed',
          104,
          'PR #104 newer title',
          [
            {
              at: at - 5000,
              state: 'ready',
              reason: 'automatic',
              decisionId: 'dec-p1',
            },
            {
              at: at - 4000,
              state: 'awaiting_user',
              reason: 'readonly_diagnosis_ready',
              decisionId: 'dec-p1',
            },
            {
              at: at - 3000,
              state: 'ready',
              reason: 'automatic',
              decisionId: 'dec-p2',
            },
            {
              at: at - 2500,
              state: 'running',
              reason: 'review_required',
              decisionId: 'dec-p2',
            },
            {
              at: at - 2000,
              state: 'awaiting_user',
              reason: 'readonly_diagnosis_ready',
              decisionId: 'dec-p2',
            },
          ],
          [
            intent(
              'dec-p1',
              'rp1',
              ['failingCi'],
              ['policy-P1'],
              'PR #104 first diagnosis',
            ),
            intent(
              'dec-p2',
              'rp2',
              ['changesRequested', 'failingCi'],
              ['policy-P2'],
              'PR #104 second diagnosis',
            ),
          ],
        ),
      ]),
      { mode: 0o600 },
    );
    const learning = enabledLearning();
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
      resolveTrustedRuntime: (ws) => (ws === 'ws-a' ? runtime : undefined),
      resolveWorkspaceRepoUrl: () => 'https://github.com/org/repo-a',
      listWorkspaceDirectories: () => [runtime],
      caseFilePath,
      now: () => nowMs,
    });
    expect(
      await backfill({ workspaceIds: ['ws-a'], sinceDays: 7, maxSessions: 2 }),
    ).toEqual(counts(0, 5, 0));
    const byDecision = new Map(
      store.list().items.map((item) => [item.decisionId, item]),
    );
    expect(byDecision.get('dec-d1')).toMatchObject({
      prSignals: ['failingCi'],
      policyIds: ['policy-D1'],
      summary: 'PR #101 CI failure',
    });
    expect(byDecision.get('dec-d2')).toMatchObject({
      prSignals: ['changesRequested', 'failingCi'],
      policyIds: ['policy-D2'],
      summary: 'PR #101 changes requested',
    });
    expect(byDecision.has('dec-o1')).toBe(false);
    expect(byDecision.get('dec-o2')).toMatchObject({
      prSignals: ['changesRequested', 'failingCi'],
      policyIds: ['policy-O2'],
      summary: 'PR #102 updated',
    });
    expect(byDecision.get('dec-l1')).toMatchObject({
      prSignals: [],
      policyIds: [],
      summary: '',
    });
    expect(byDecision.get('dec-p1')).toMatchObject({
      prSignals: ['failingCi'],
      policyIds: ['policy-P1'],
      summary: 'PR #104 first diagnosis',
    });
    expect(byDecision.has('dec-p2')).toBe(false);
  });
  it('backfills a store-written journal using each intent snapshot', async () => {
    const dir = makeTempDir('backfill-real-store-');
    const runtime = makeRuntime('ws-a', dir, join(dir, 'runtime'));
    const caseFilePath = join(dir, 'cases.json');
    const caseStore: InboxCaseStore = createInboxCaseStore({
      file: caseFilePath,
      visible: () => true,
      settingsRevision: () => 1,
      canRedirect: () => true,
    });
    const head = 'a'.repeat(40);
    const c = caseStore.ingest({
      workspaceId: 'ws-a',
      source: { repository: 'github.com/org/repo-a', pr: 101 },
      event: { id: 'ci', version: '1' },
      title: 'PR #101 CI failure',
      summary: 'failed',
    }).case;
    const dispatch = (
      signals: string[],
      policyIds: string[],
      turnId: string,
    ) => {
      const analyzed = caseStore.analyze(
        c.id,
        caseStore.get(c.id).case.revision,
      );
      const proposed = caseStore.propose(
        c.id,
        analyzed.revision,
        {
          action: 'dispatch_playbook',
          playbookId: 'diagnose_pr_readonly',
          targetSessionId: 's',
          settingsRevision: 1,
          reason: 'diagnose',
          expectedOutcome: 'reported',
        },
        policyIds,
        'automatic',
        { head, threads: [], signals },
      );
      const { key } = caseStore.reserve(
        c.id,
        proposed.revision,
        proposed.decision!.id,
        's',
      );
      caseStore.acknowledge(c.id, key, {
        id: `receipt-${turnId}`,
        sessionId: 's',
        turnId,
      });
      const verifying = caseStore.verify(
        c.id,
        caseStore.get(c.id).case.revision,
      );
      caseStore.recordReadOnlyDiagnosis(
        c.id,
        verifying.revision,
        head,
        `${policyIds[0]} summary`,
      );
      return caseStore.journal(c.id).intents.at(-1)!.decisionId;
    };
    const d1 = dispatch(['failingCi'], ['policy-D1'], 't1');
    caseStore.decide(c.id, {
      revision: caseStore.get(c.id).case.revision,
      choice: 'retry',
    });
    const d2 = dispatch(['changesRequested', 'failingCi'], ['policy-D2'], 't2');
    const nowMs = Date.now() + 1000;
    const learning = enabledLearning();
    const episodes = createInboxEpisodeStore({
      file: join(dir, 'episodes.json'),
      visible: (ws) => ws === 'ws-a',
      learning: () => learning,
      now: () => nowMs,
    });
    const backfill = createInboxEpisodeBackfill({
      store: episodes,
      learning: () => learning,
      isWorkspaceAuthorized: (ws) => ws === 'ws-a',
      resolveTrustedRuntime: (ws) => (ws === 'ws-a' ? runtime : undefined),
      resolveWorkspaceRepoUrl: () => 'https://github.com/org/repo-a',
      listWorkspaceDirectories: () => [runtime],
      caseFilePath,
      now: () => nowMs,
    });
    expect(
      await backfill({ workspaceIds: ['ws-a'], sinceDays: 7, maxSessions: 2 }),
    ).toEqual(counts(0, 2, 0));
    const byDecision = new Map(
      episodes.list().items.map((item) => [item.decisionId, item]),
    );
    expect(byDecision.get(d1)).toMatchObject({
      prSignals: ['failingCi'],
      policyIds: ['policy-D1'],
      summary: 'PR #101 CI failure',
    });
    expect(byDecision.get(d2)).toMatchObject({
      prSignals: ['changesRequested', 'failingCi'],
      policyIds: ['policy-D2'],
      summary: 'PR #101 CI failure',
    });
  });
  it('keeps an earlier diagnosis backfillable after a new event and attempt limit across reload', async () => {
    const dir = makeTempDir('backfill-real-reload-');
    const runtime = makeRuntime('ws-a', dir, join(dir, 'runtime'));
    const caseFilePath = join(dir, 'cases.json');
    const openCaseStore = () =>
      createInboxCaseStore({
        file: caseFilePath,
        visible: () => true,
        settingsRevision: () => 1,
        canRedirect: () => true,
      });
    let caseStore = openCaseStore();
    const head = 'b'.repeat(40);
    const source = { repository: 'github.com/org/repo-a', pr: 101 };
    const c = caseStore.ingest({
      workspaceId: 'ws-a',
      source,
      event: { id: 'ci', version: '1' },
      title: 'PR #101 CI failure',
      summary: 'failed',
    }).case;
    const createAnalyzed = caseStore.analyze(
      c.id,
      caseStore.get(c.id).case.revision,
    );
    const createProposed = caseStore.propose(
      c.id,
      createAnalyzed.revision,
      {
        action: 'create_session',
        settingsRevision: 1,
        reason: 'connect',
        expectedOutcome: 'bound',
      },
      ['policy-D1'],
      'automatic',
      { head, threads: [], signals: ['failingCi'] },
    );
    const createReserved = caseStore.reserve(
      c.id,
      createProposed.revision,
      createProposed.decision!.id,
    );
    caseStore.acknowledge(c.id, createReserved.key, {
      id: 'ack-create',
      sessionId: 's',
    });
    const analyzed = caseStore.analyze(c.id, caseStore.get(c.id).case.revision);
    const proposed = caseStore.propose(
      c.id,
      analyzed.revision,
      {
        action: 'dispatch_playbook',
        playbookId: 'diagnose_pr_readonly',
        targetSessionId: 's',
        settingsRevision: 1,
        reason: 'diagnose',
        expectedOutcome: 'reported',
      },
      ['policy-D1'],
      'automatic',
      { head, threads: [], signals: ['failingCi'] },
    );
    const reserved = caseStore.reserve(
      c.id,
      proposed.revision,
      proposed.decision!.id,
      's',
    );
    caseStore.acknowledge(c.id, reserved.key, {
      id: 'receipt-d1',
      sessionId: 's',
      turnId: 't1',
    });
    const verifying = caseStore.verify(c.id, caseStore.get(c.id).case.revision);
    caseStore.recordReadOnlyDiagnosis(
      c.id,
      verifying.revision,
      head,
      'D1 summary',
    );
    const d1 = caseStore.journal(c.id).intents.at(-1)!.decisionId;
    caseStore.ingest({
      workspaceId: 'ws-a',
      source,
      event: { id: 'ci', version: '2' },
      title: 'PR #101 updated title',
      summary: 'new event',
    });
    const reanalyzed = caseStore.analyze(
      c.id,
      caseStore.get(c.id).case.revision,
    );
    caseStore.hold(c.id, reanalyzed.revision, 'attempt_limit');
    caseStore = openCaseStore();
    expect(caseStore.get(c.id).history.map((entry) => entry.reason)).toEqual(
      expect.arrayContaining(['evidence', 'analysis', 'attempt_limit']),
    );
    const nowMs = Date.now() + 1000;
    const learning = enabledLearning();
    const episodes = createInboxEpisodeStore({
      file: join(dir, 'episodes.json'),
      visible: (ws) => ws === 'ws-a',
      learning: () => learning,
      now: () => nowMs,
    });
    const backfill = createInboxEpisodeBackfill({
      store: episodes,
      learning: () => learning,
      isWorkspaceAuthorized: (ws) => ws === 'ws-a',
      resolveTrustedRuntime: (ws) => (ws === 'ws-a' ? runtime : undefined),
      resolveWorkspaceRepoUrl: () => 'https://github.com/org/repo-a',
      listWorkspaceDirectories: () => [runtime],
      caseFilePath,
      now: () => nowMs,
    });
    expect(
      await backfill({ workspaceIds: ['ws-a'], sinceDays: 7, maxSessions: 2 }),
    ).toEqual(counts(0, 1, 0));
    expect(
      await backfill({ workspaceIds: ['ws-a'], sinceDays: 7, maxSessions: 2 }),
    ).toEqual(counts(0, 0, 1));
    expect(
      episodes.list().items.find((item) => item.decisionId === d1),
    ).toMatchObject({
      prSignals: ['failingCi'],
      policyIds: ['policy-D1'],
      summary: 'PR #101 CI failure',
    });
  });
  it('recovers confirmed undos from real-bound audit snapshots once, ignoring pending entries', async () => {
    expect(DEFAULT_INBOX_AUDIT_FILE_BYTES).toBe(6_553_600);
    const entry = confirmedUndo('a', 'first', 'Undo first', Date.now());
    const second = confirmedUndo('a', 'second', 'Undo second', Date.now());
    const fixture = auditBackfill(
      {
        version: 1,
        entries: [auditEntry('a', 'first', 'Undo first'), entry],
        suppressions: [entry, second],
        pending: [auditEntry('a', 'third', 'Pending undo')],
      },
      { padTo: DEFAULT_INBOX_AUDIT_FILE_BYTES },
    );
    expect(await fixture.run()).toMatchObject({
      addedEpisodes: 2,
      skippedDuplicates: 0,
    });
    const items = fixture.store.list().items;
    expect(items.map((item) => item.summary).sort()).toEqual([
      'Undo first',
      'Undo second',
    ]);
    for (const item of items) {
      expect(item.humanAction).toBe('undo');
      expect(item.outcome).toBe('reverted');
      expect(item.eventKind).toBe('turn_completed');
      expect(item.prSignals).toEqual([]);
    }
  });
  it('handles legacy snapshots, cross-workspace dedupe, malformed entries, and unconfirmed undos', async () => {
    const legacy = auditBackfill({
      version: 1,
      entries: [
        confirmedUndo('a', 'legacy-undo', 'Legacy undone', Date.now() - 500),
        auditEntry('a', 'legacy-archive', 'Legacy archived'),
        auditEntry('a', 'legacy-dispatch', 'Legacy dispatched', {
          kind: 'dispatch_playbook',
        }),
      ],
    });
    expect(await legacy.run()).toMatchObject({
      addedEpisodes: 3,
      skippedDuplicates: 0,
    });
    const legacyItems = legacy.store.list().items;
    expect(legacyItems).toHaveLength(3);
    legacyItems.sort((a, b) => a.summary.localeCompare(b.summary));
    expect(
      legacyItems.map((item) => [
        item.summary,
        item.humanAction,
        item.outcome,
        item.eventKind,
        item.prSignals,
      ]),
    ).toEqual([
      ['Legacy archived', 'manual_archive', 'completed', 'turn_completed', []],
      ['Legacy dispatched', 'accept', 'completed', 'pr_attention', []],
      ['Legacy undone', 'undo', 'reverted', 'turn_completed', []],
    ]);
    const undoneAt = Date.now() - 500;
    const edge = auditBackfill(
      {
        version: 1,
        entries: [
          ...[null, 'malformed', {}],
          auditEntry('a', 'shared', 'A shared'),
          auditEntry('b', 'shared', 'B shared'),
          auditEntry('c', 'c-only', 'C unauthorized'),
          auditEntry('a', 'overridden', 'Stale A overridden'),
          auditEntry('b', 'overridden', 'B overridden'),
          auditEntry('a', 'pending-copy', 'Pending copy'),
        ],
        suppressions: [
          ...[null, 'malformed', {}],
          confirmedUndo('a', 'overridden', 'Confirmed undo a', undoneAt),
          auditEntry('a', 'bogus-suppression', 'Bogus suppression'),
        ],
        pending: [
          ...[null, 'malformed', {}],
          { workspaceId: 'a', executionId: 'pending-copy' },
          auditEntry('a', 'pending-only', 'Pending only'),
        ],
      },
      { workspaces: ['a', 'b'] },
    );
    expect(await edge.run(['a', 'b'])).toMatchObject({
      addedEpisodes: 4,
      skippedDuplicates: 0,
    });
    const edgeItems = edge.store.list().items;
    edgeItems.sort((a, b) => a.summary.localeCompare(b.summary));
    for (const item of edgeItems) {
      expect(item.eventKind).toBe('turn_completed');
      expect(item.prSignals).toEqual([]);
    }
    expect(
      edgeItems.map((item) => [
        item.summary,
        item.workspaceId,
        item.humanAction,
        item.outcome,
      ]),
    ).toEqual([
      ['A shared', 'a', 'manual_archive', 'completed'],
      ['B overridden', 'b', 'manual_archive', 'completed'],
      ['B shared', 'b', 'manual_archive', 'completed'],
      ['Confirmed undo a', 'a', 'undo', 'reverted'],
    ]);
    expect(edgeItems[3]?.recordedAt).toBe(undoneAt);
  });
  it('ignores audit snapshots above the real executor bound', async () => {
    const fixture = auditBackfill(
      { version: 1, entries: [auditEntry('a', 'too-large', 'Unread')] },
      { padTo: DEFAULT_INBOX_AUDIT_FILE_BYTES + 1 },
    );
    expect(await fixture.run()).toEqual(ZERO);
    expect(fixture.store.list().items).toEqual([]);
  });
  it('maps autopilot archive successes to humanAction none while keeping manual archives and undos', async () => {
    const dir = makeTempDir('backfill-autopilot-');
    const auditFilePath = join(dir, 'inbox.audit.json');
    const nowMs = Date.now();
    const runtime = {
      workspaceId: 'ws-a',
      workspaceCwd: dir,
      trusted: true,
      sessionRuntimeBaseDir: join(dir, 'runtime'),
    };
    const executor = createInboxActionExecutor<{ workspaceId: string }>({
      auditFilePath,
      getTrustedRuntime: (id) => (id === 'ws-a' ? runtime : undefined),
      isEventVersionCurrent: () => true,
      isSessionIdle: async () => true,
      hasActivePrWatch: async () => false,
      archiveSession: async () => ({ ok: true }),
      unarchiveSession: async () => ({ ok: true }),
      dispatchPrompt: async () => ({ ok: true }),
      now: () => nowMs,
    });
    const candidate = (
      actionId: string,
      sessionId: string,
      source: 'manual' | 'autopilot',
      kind: 'archive_session' | 'dispatch_playbook' = 'archive_session',
    ) => ({
      actionId,
      kind,
      workspaceId: 'ws-a',
      sessionId,
      eventId: `evt-${actionId}`,
      eventVersion: 'v1',
      title: `${sessionId} ${kind === 'archive_session' ? 'archive' : 'dispatch'}`,
      reason: 'Session completed',
      issuedAt: nowMs,
      source,
      ...(kind === 'dispatch_playbook' ? { promptText: 'diagnose' } : {}),
    });
    executor.registerCandidates([
      candidate('manual-1', 'sess-manual', 'manual'),
      candidate('auto-1', 'sess-auto', 'autopilot'),
      candidate('auto-2', 'sess-undo', 'autopilot'),
      candidate(
        'dispatch-auto',
        'sess-dispatch',
        'autopilot',
        'dispatch_playbook',
      ),
    ]);
    const results = await executor.execute({
      actionIds: ['manual-1', 'auto-1', 'auto-2', 'dispatch-auto'],
      confirmed: true,
    });
    const undoId = results.find((r) => r.actionId === 'auto-2')!.executionId;
    await executor.undo(undoId);
    const learning = enabledLearning();
    const store = createInboxEpisodeStore({
      file: join(dir, 'episodes.json'),
      visible: () => true,
      learning: () => learning,
      now: () => nowMs,
    });
    const backfill = createInboxEpisodeBackfill({
      auditFilePath,
      store,
      learning: () => learning,
      isWorkspaceAuthorized: (ws) => ws === 'ws-a',
      resolveTrustedRuntime: (ws) => (ws === 'ws-a' ? runtime : undefined),
      now: () => nowMs,
    });
    expect(
      await backfill({ workspaceIds: ['ws-a'], sinceDays: 1, maxSessions: 1 }),
    ).toEqual(counts(0, 4, 0));
    expect(
      store
        .list()
        .items.map((item) => [item.summary, item.humanAction, item.outcome])
        .sort(),
    ).toEqual([
      ['sess-auto archive', 'none', 'completed'],
      ['sess-dispatch dispatch', 'none', 'completed'],
      ['sess-manual archive', 'manual_archive', 'completed'],
      ['sess-undo archive', 'undo', 'reverted'],
    ]);
  });
  it('keeps the same retained episode when repeating a capacity-boundary backfill', async () => {
    const dir = makeTempDir('backfill-capacity-');
    const nowMs = Date.now();
    const runtimeBaseDir = join(dir, 'runtime');
    const projectA = join(dir, 'project-a');
    mkdirSync(projectA, { recursive: true });
    const runtimeA = makeRuntime('ws-a', projectA, runtimeBaseDir);
    const createdAt = new Date(nowMs - 3600_000).toISOString();
    writePrSidecar(
      runtimeA,
      '66666666-6666-4666-8666-666666666666',
      'active',
      [
        {
          number: 101,
          url: 'https://github.com/org/repo-a/pull/101',
          createdAt,
          state: 'merged',
          source: 'create',
        },
        {
          number: 102,
          url: 'https://github.com/org/repo-a/pull/102',
          createdAt,
          state: 'merged',
          source: 'create',
        },
      ],
      nowMs - 1000,
    );
    const learning: InboxAgentLearningSettings = {
      ...DEFAULT_INBOX_AGENT_LEARNING,
      enabled: true,
      maxEpisodes: 1,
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
      resolveWorkspaceRepoUrl: () => 'https://github.com/org/repo-a',
      listWorkspaceDirectories: () => [runtimeA],
      now: () => nowMs,
    });
    const request = {
      workspaceIds: ['ws-a'],
      sinceDays: 7,
      maxSessions: 1,
    };
    expect(await backfill(request)).toMatchObject({ addedEpisodes: 1 });
    const retained = store.list().items[0]!;
    expect(retained).toBeDefined();
    for (let i = 0; i < 3; i++) {
      expect(await backfill(request)).toMatchObject({
        addedEpisodes: 0,
        skippedDuplicates: 1,
      });
      const items = store.list().items;
      expect(items).toHaveLength(1);
      expect(items[0]!.id).toBe(retained.id);
      expect(items[0]!.summary).toBe(retained.summary);
    }
  });
  it('aborts without persisting if learning is disabled during async repo resolution', async () => {
    const dir = makeTempDir('backfill-race-');
    const nowMs = Date.parse('2026-12-22T12:00:00.000Z');
    const runtimeBaseDir = join(dir, 'runtime');
    const projectA = join(dir, 'project-a');
    mkdirSync(projectA, { recursive: true });
    const runtimeA = makeRuntime('ws-a', projectA, runtimeBaseDir);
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
    const learning = enabledLearning();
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
    const headSpy = vi.spyOn(
      SessionService.prototype,
      'readSessionHeadOwnership',
    );
    const cwdSpy = vi.spyOn(
      SessionService.prototype,
      'readSessionRecordedCwdIfReadable',
    );
    const listSpy = vi.spyOn(
      SessionService.prototype,
      'listSessionIdsWithPrSidecar',
    );
    try {
      await expect(
        backfill({ workspaceIds: ['ws-a'], sinceDays: 7, maxSessions: 10 }),
      ).rejects.toMatchObject({ status: 403 });
      expect(listSpy).not.toHaveBeenCalled();
      expect(headSpy).not.toHaveBeenCalled();
      expect(cwdSpy).not.toHaveBeenCalled();
    } finally {
      headSpy.mockRestore();
      cwdSpy.mockRestore();
      listSpy.mockRestore();
    }
    expect(existsSync(episodesFile)).toBe(false);
    expect(store.size()).toBe(0);
  });
  it('bounds sidecar selection with maxSessions without reading transcripts for ownership', async () => {
    const dir = makeTempDir('backfill-transcript-');
    const nowMs = Date.parse('2026-12-22T12:00:00.000Z');
    const runtimeBaseDir = join(dir, 'runtime');
    const projectA = join(dir, 'project-a');
    mkdirSync(projectA, { recursive: true });
    const runtimeA = makeRuntime('ws-a', projectA, runtimeBaseDir);
    const service = new SessionService(projectA, {
      runtimeBaseDir,
    });
    for (let i = 1; i <= 4; i++) {
      const sessionId = `88888888-8888-4888-8888-00000000000${i}`;
      writePrSidecar(
        runtimeA,
        sessionId,
        'active',
        [
          {
            number: 300 + i,
            url: `https://github.com/org/repo-a/pull/${300 + i}`,
            createdAt: '2026-12-21T10:00:00.000Z',
            state: 'merged',
            source: 'create',
          },
        ],
        nowMs - 1000 - i,
      );
      const transcriptPath = service.getSessionTranscriptPath(sessionId);
      mkdirSync(dirname(transcriptPath), { recursive: true });
      writeFileSync(
        transcriptPath,
        `${JSON.stringify({
          type: 'user',
          sessionId,
          cwd: projectA,
          message: 'DECOY_CHAT_TRANSCRIPT_BODY_NEVER_READ',
        })}\n`,
        { mode: 0o600 },
      );
    }
    const episodesFile = join(dir, 'episodes.json');
    const learning = enabledLearning();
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
      listWorkspaceDirectories: () => [runtimeA],
      now: () => nowMs,
    });
    const headSpy = vi.spyOn(
      SessionService.prototype,
      'readSessionHeadOwnership',
    );
    const cwdSpy = vi.spyOn(
      SessionService.prototype,
      'readSessionRecordedCwdIfReadable',
    );
    try {
      expect(
        await backfill({
          workspaceIds: ['ws-a'],
          sinceDays: 7,
          maxSessions: 1,
        }),
      ).toEqual(ONE);
      expect(headSpy).not.toHaveBeenCalled();
      expect(cwdSpy).not.toHaveBeenCalled();
    } finally {
      headSpy.mockRestore();
      cwdSpy.mockRestore();
    }
    expect(readFileSync(episodesFile, 'utf8')).not.toContain(
      'DECOY_CHAT_TRANSCRIPT_BODY_NEVER_READ',
    );
  });
});
