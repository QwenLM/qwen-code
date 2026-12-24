/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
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
import { createInboxCaseStore } from './case-store.js';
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
const ZERO = counts(0, 0, 0);
function counts(
  scannedSessions: number,
  addedEpisodes: number,
  skippedDuplicates: number,
) {
  return { scannedSessions, addedEpisodes, skippedDuplicates };
}
describe('episode-backfill edge cases', () => {
  it('blocks disabled backfill before any runtime lookup', async () => {
    const dir = makeTempDir('backfill-disabled-');
    const runtimeBaseDir = join(dir, 'runtime');
    const projectA = join(dir, 'project-a');
    mkdirSync(projectA, { recursive: true });
    const learning: InboxAgentLearningSettings = {
      ...DEFAULT_INBOX_AGENT_LEARNING,
      enabled: false,
    };
    const store = createInboxEpisodeStore({
      file: join(dir, 'episodes.json'),
      visible: () => true,
      learning: () => learning,
    });
    const isWorkspaceAuthorized = vi.fn(() => true);
    const resolveTrustedRuntime = vi.fn(
      (): BackfillTrustedRuntime => ({
        workspaceId: 'ws-a',
        workspaceCwd: projectA,
        trusted: true,
        sessionRuntimeBaseDir: runtimeBaseDir,
      }),
    );
    const resolveWorkspaceRepoUrl = vi.fn(
      () => 'https://github.com/org/repo-a',
    );
    const backfill = createInboxEpisodeBackfill({
      store,
      learning: () => learning,
      isWorkspaceAuthorized,
      resolveTrustedRuntime,
      resolveWorkspaceRepoUrl,
    });
    await expect(
      backfill({ workspaceIds: ['ws-a'], sinceDays: 7, maxSessions: 10 }),
    ).rejects.toMatchObject({ status: 403 });
    expect(isWorkspaceAuthorized).not.toHaveBeenCalled();
    expect(resolveTrustedRuntime).not.toHaveBeenCalled();
    expect(resolveWorkspaceRepoUrl).not.toHaveBeenCalled();
  });
  it('imports long sidecar URLs and long-id audit entries, and skips non-PR case journal rows', async () => {
    const dir = makeTempDir('backfill-long-');
    const nowMs = Date.parse('2026-12-22T12:00:00.000Z');
    const dayMs = 86_400_000;
    const runtimeBaseDir = join(dir, 'runtime');
    const projectA = join(dir, 'project-a');
    mkdirSync(projectA, { recursive: true });
    const longWorkspaceId = 'w'.repeat(512);
    const runtimeA: BackfillTrustedRuntime = {
      workspaceId: longWorkspaceId,
      workspaceCwd: projectA,
      trusted: true,
      sessionRuntimeBaseDir: runtimeBaseDir,
    };
    const longRepo = 'r'.repeat(560);
    const longUrl = `https://github.com/org/${longRepo}/pull/303`;
    expect(longUrl.length).toBeGreaterThan(512);
    expect(longUrl.length).toBeLessThanOrEqual(2048);
    writePrSidecar(
      runtimeA,
      '66666666-6666-4666-8666-666666666666',
      'active',
      [
        {
          number: 303,
          url: longUrl,
          createdAt: '2026-12-20T10:00:00.000Z',
          state: 'merged',
          source: 'create',
        },
      ],
      nowMs - 1000,
    );
    const longSessionId = 's'.repeat(512);
    const longEventId = 'e'.repeat(512);
    const auditFilePath = join(dir, 'inbox.audit.json');
    writeFileSync(
      auditFilePath,
      JSON.stringify({
        version: 1,
        entries: [
          {
            executionId: 'exec-long',
            kind: 'dispatch_playbook',
            workspaceId: longWorkspaceId,
            sessionId: longSessionId,
            eventId: longEventId,
            title: 'Executed long id',
            status: 'succeeded',
            executedAt: nowMs - dayMs,
            source: 'manual',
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
          case: {
            id: 'case-turn',
            correlationKey: JSON.stringify([
              longWorkspaceId,
              'turn',
              'sess-1',
              'turn-1',
            ]),
            workspaceId: longWorkspaceId,
            policyIds: [],
            state: 'awaiting_user',
            title: 'Turn failed',
            updatedAt: nowMs - 3600_000,
            decision: {
              id: 'dec-t',
              action: 'dispatch_playbook',
              playbookId: 'retry_transient_error',
            },
          },
          history: [
            {
              at: nowMs - 3600_000,
              state: 'awaiting_user',
              reason: 'readonly_diagnosis_ready',
              decisionId: 'dec-t',
            },
          ],
          feedback: [
            {
              caseId: 'case-turn',
              decisionId: 'dec-t',
              feedback: 'accept',
              outcome: 'completed',
              at: nowMs - 1800_000,
            },
          ],
          intents: [
            {
              decisionId: 'dec-t',
              action: 'dispatch_playbook',
              playbookId: 'retry_transient_error',
            },
          ],
        },
        {
          evidence: { signals: ['merged'] },
          case: {
            id: 'case-pr',
            correlationKey: JSON.stringify([
              longWorkspaceId,
              'pr',
              'github.com/org/repo-a',
              404,
            ]),
            workspaceId: longWorkspaceId,
            policyIds: ['pol-a'],
            state: 'completed',
            title: 'PR #404 merged',
            updatedAt: nowMs - 3600_000,
            decision: { id: 'dec-pr', action: 'archive_session' },
          },
          feedback: [
            {
              caseId: 'case-pr',
              decisionId: 'dec-pr',
              feedback: 'undo',
              outcome: 'completed',
              at: nowMs - 900_000,
            },
          ],
          intents: [{ decisionId: 'dec-pr', action: 'archive_session' }],
        },
      ]),
      { mode: 0o600 },
    );
    const learning = enabledLearning();
    const store = createInboxEpisodeStore({
      file: join(dir, 'episodes.json'),
      visible: (ws) => ws === longWorkspaceId,
      learning: () => learning,
      now: () => nowMs,
    });
    const backfill = createInboxEpisodeBackfill({
      store,
      learning: () => learning,
      isWorkspaceAuthorized: (ws) => ws === longWorkspaceId,
      resolveTrustedRuntime: (ws) =>
        ws === longWorkspaceId ? runtimeA : undefined,
      listWorkspaceDirectories: () => [runtimeA],
      auditFilePath,
      caseFilePath,
      now: () => nowMs,
    });
    const result = await backfill({
      workspaceIds: [longWorkspaceId],
      sinceDays: 7,
      maxSessions: 10,
    });
    expect(result).toEqual(counts(1, 3, 0));
    const items = store.list().items;
    expect(items.every((e) => e.eventKind !== 'turn_errored')).toBe(true);
    expect(
      items.some(
        (e) =>
          e.correlationKey.includes(`github.com/org/${longRepo}`) &&
          e.eventKind === 'pr_merged_cleanup',
      ),
    ).toBe(true);
    expect(
      items.some(
        (e) =>
          e.correlationKey.includes('"audit"') &&
          e.correlationKey.length > 1024,
      ),
    ).toBe(true);
    expect(
      items.some(
        (e) =>
          e.caseId === 'case-pr' &&
          e.eventKind === 'pr_merged_cleanup' &&
          e.humanAction === 'undo',
      ),
    ).toBe(true);
    expect(items.some((e) => e.correlationKey.includes('"turn"'))).toBe(false);
    expect(items.some((e) => e.caseId === 'case-turn')).toBe(false);
  });
  it('enforces sinceDays windows for sidecars, audit entries, and case feedback', async () => {
    const dir = makeTempDir('backfill-window-');
    const nowMs = Date.parse('2026-12-22T12:00:00.000Z');
    const dayMs = 86_400_000;
    const runtimeBaseDir = join(dir, 'runtime');
    const projectA = join(dir, 'project-a');
    mkdirSync(projectA, { recursive: true });
    const runtimeA = makeRuntime('ws-a', projectA, runtimeBaseDir);
    writePrSidecar(
      runtimeA,
      '77777777-7777-4777-8777-777777777777',
      'active',
      [
        {
          number: 501,
          url: 'https://github.com/org/repo-a/pull/501',
          createdAt: new Date(nowMs - 30 * dayMs).toISOString(),
          state: 'merged',
          source: 'create',
        },
      ],
      nowMs - 1000,
    );
    const auditFilePath = join(dir, 'inbox.audit.json');
    writeFileSync(
      auditFilePath,
      JSON.stringify({
        version: 1,
        entries: [
          {
            executionId: 'exec-old',
            kind: 'dispatch_playbook',
            workspaceId: 'ws-a',
            sessionId: 'sess-old',
            eventId: 'evt-old',
            title: 'Old audit',
            status: 'succeeded',
            executedAt: nowMs - 30 * dayMs,
          },
          {
            executionId: 'exec-new',
            kind: 'dispatch_playbook',
            workspaceId: 'ws-a',
            sessionId: 'sess-new',
            eventId: 'evt-new',
            title: 'Recent audit',
            status: 'succeeded',
            executedAt: nowMs - dayMs,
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
          evidence: { signals: ['failingCi'] },
          case: {
            id: 'case-win',
            correlationKey: JSON.stringify([
              'ws-a',
              'pr',
              'github.com/org/repo-a',
              502,
            ]),
            workspaceId: 'ws-a',
            policyIds: [],
            state: 'awaiting_user',
            title: 'PR #502 CI failure',
            updatedAt: nowMs - dayMs,
            decision: {
              id: 'dec-new',
              action: 'dispatch_playbook',
              playbookId: 'investigate_pr_ci',
            },
          },
          history: [
            {
              at: nowMs - 30 * dayMs,
              state: 'awaiting_user',
              reason: 'readonly_diagnosis_ready',
              decisionId: 'dec-new',
            },
          ],
          feedback: [
            {
              caseId: 'case-win',
              decisionId: 'dec-old',
              feedback: 'accept',
              outcome: 'completed',
              at: nowMs - 30 * dayMs,
            },
            {
              caseId: 'case-win',
              decisionId: 'dec-new',
              feedback: 'reject',
              outcome: 'awaiting_user',
              at: nowMs - dayMs,
            },
          ],
        },
        {
          case: {
            id: 'case-cleared',
            correlationKey: JSON.stringify([
              'ws-a',
              'pr',
              'github.com/org/repo-a',
              503,
            ]),
            workspaceId: 'ws-a',
            policyIds: [],
            state: 'pending',
            title: 'PR #503 cleared',
            updatedAt: nowMs - dayMs,
          },
          history: [
            {
              at: nowMs - 2 * dayMs,
              state: 'pending',
              reason: 'redirect',
              decisionId: 'dec-cleared',
            },
            {
              at: nowMs - dayMs,
              state: 'pending',
              reason: 'readonly_diagnosis_ready',
              decisionId: 'dec-cleared',
            },
          ],
          feedback: [],
        },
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
      resolveTrustedRuntime: (ws) => (ws === 'ws-a' ? runtimeA : undefined),
      resolveWorkspaceRepoUrl: () => 'https://github.com/org/repo-a',
      listWorkspaceDirectories: () => [runtimeA],
      auditFilePath,
      caseFilePath,
      now: () => nowMs,
    });
    const result = await backfill({
      workspaceIds: ['ws-a'],
      sinceDays: 7,
      maxSessions: 10,
    });
    expect(result).toEqual(counts(1, 2, 0));
    const items = store.list().items;
    expect(items.map((e) => e.summary).sort()).toEqual([
      'PR #502 CI failure',
      'Recent audit',
    ]);
    expect(
      items.some(
        (e) => e.decisionId === 'dec-new' && e.humanAction === 'reject',
      ),
    ).toBe(true);
    expect(items.some((e) => e.decisionId === 'dec-old')).toBe(false);
    expect(items.some((e) => e.outcome === 'readonly_diagnosis_ready')).toBe(
      false,
    );
    expect(items.some((e) => e.caseId === 'case-cleared')).toBe(false);
  });
  it('ignores audit and case files that are not private', async () => {
    if (process.platform === 'win32') return;
    const dir = makeTempDir('backfill-perms-');
    const nowMs = Date.parse('2026-12-22T12:00:00.000Z');
    const dayMs = 86_400_000;
    const runtimeBaseDir = join(dir, 'runtime');
    const projectA = join(dir, 'project-a');
    mkdirSync(projectA, { recursive: true });
    const runtimeA = makeRuntime('ws-a', projectA, runtimeBaseDir);
    const auditFilePath = join(dir, 'inbox.audit.json');
    writeFileSync(
      auditFilePath,
      JSON.stringify({
        version: 1,
        entries: [
          {
            executionId: 'exec-1',
            kind: 'dispatch_playbook',
            workspaceId: 'ws-a',
            sessionId: 'sess-1',
            eventId: 'evt-1',
            title: 'Audit entry',
            status: 'succeeded',
            executedAt: nowMs - dayMs,
          },
        ],
      }),
      { mode: 0o644 },
    );
    const caseFilePath = `${auditFilePath}.cases`;
    writeFileSync(
      caseFilePath,
      JSON.stringify([
        {
          evidence: { signals: ['failingCi'] },
          case: {
            id: 'case-perm',
            correlationKey: JSON.stringify([
              'ws-a',
              'pr',
              'github.com/org/repo-a',
              601,
            ]),
            workspaceId: 'ws-a',
            policyIds: [],
            state: 'awaiting_user',
            title: 'PR #601 CI failure',
            updatedAt: nowMs - dayMs,
            decision: {
              id: 'dec-perm',
              action: 'dispatch_playbook',
              playbookId: 'investigate_pr_ci',
            },
          },
          feedback: [
            {
              caseId: 'case-perm',
              decisionId: 'dec-perm',
              feedback: 'accept',
              outcome: 'awaiting_user',
              at: nowMs - dayMs,
            },
          ],
        },
      ]),
      { mode: 0o644 },
    );
    chmodSync(auditFilePath, 0o644);
    chmodSync(caseFilePath, 0o644);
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
      resolveTrustedRuntime: (ws) => (ws === 'ws-a' ? runtimeA : undefined),
      auditFilePath,
      caseFilePath,
      now: () => nowMs,
    });
    const blocked = await backfill({
      workspaceIds: ['ws-a'],
      sinceDays: 7,
      maxSessions: 10,
    });
    expect(blocked).toEqual(ZERO);
    chmodSync(auditFilePath, 0o600);
    chmodSync(caseFilePath, 0o600);
    const allowed = await backfill({
      workspaceIds: ['ws-a'],
      sinceDays: 7,
      maxSessions: 10,
    });
    expect(allowed).toEqual(counts(0, 2, 0));
  });
  it('imports PR feedback from a journal written by the real Phase 1 case store', async () => {
    const dir = makeTempDir('backfill-real-case-');
    const nowMs = Date.now();
    const runtimeBaseDir = join(dir, 'runtime');
    const projectA = join(dir, 'project-a');
    mkdirSync(projectA, { recursive: true });
    const runtimeA = makeRuntime('ws-a', projectA, runtimeBaseDir);
    const caseFilePath = join(dir, 'cases.json');
    const caseStore = createInboxCaseStore({
      file: caseFilePath,
      settingsRevision: () => 1,
      visible: () => true,
      canRedirect: () => true,
    });
    let prCase = caseStore.ingest({
      workspaceId: 'ws-a',
      source: { repository: 'github.com/org/repo-a', pr: 701 },
      title: 'Pull request needs attention #701',
      summary: 'CI is failing',
      event: { id: 'evt-pr', version: 'v1' },
    }).case;
    prCase = caseStore.analyze(prCase.id, prCase.revision);
    prCase = caseStore.propose(
      prCase.id,
      prCase.revision,
      {
        settingsRevision: 1,
        action: 'dispatch_playbook',
        reason: 'Fix CI',
        expectedOutcome: 'CI passes',
        playbookId: 'investigate_pr_ci',
        targetSessionId: 'sess-dev',
      },
      ['pol-a'],
      'assist',
      { head: 'a'.repeat(40), threads: [], signals: ['failingCi'] },
    );
    prCase = caseStore.decide(prCase.id, {
      revision: prCase.revision,
      choice: 'reject',
      decisionId: prCase.decision!.id,
    });
    let turnCase = caseStore.ingest({
      workspaceId: 'ws-a',
      source: { sessionId: 'sess-1', turnId: 'turn-1' },
      title: 'Turn failed',
      summary: 'Turn failed',
      event: { id: 'evt-turn', version: 'v1' },
    }).case;
    turnCase = caseStore.analyze(turnCase.id, turnCase.revision);
    turnCase = caseStore.propose(
      turnCase.id,
      turnCase.revision,
      {
        settingsRevision: 1,
        action: 'escalate_human',
        reason: 'Needs human',
        expectedOutcome: 'User reviews',
      },
      [],
      'assist',
    );
    caseStore.decide(turnCase.id, {
      revision: turnCase.revision,
      choice: 'cancel',
      decisionId: turnCase.decision!.id,
    });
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
      resolveTrustedRuntime: (ws) => (ws === 'ws-a' ? runtimeA : undefined),
      caseFilePath,
      now: () => nowMs,
    });
    const result = await backfill({
      workspaceIds: ['ws-a'],
      sinceDays: 7,
      maxSessions: 10,
    });
    expect(result).toEqual(counts(0, 1, 0));
    const items = store.list().items;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      caseId: prCase.id,
      decisionId: prCase.decision!.id,
      eventKind: 'pr_attention',
      prSignals: ['failingCi'],
      proposedAction: 'dispatch_playbook',
      proposedPlaybook: 'investigate_pr_ci',
      humanAction: 'reject',
      outcome: 'escalated',
      summary: 'Pull request needs attention #701',
      correlationKey: JSON.stringify([
        'ws-a',
        'pr',
        'github.com/org/repo-a',
        701,
      ]),
    });
    expect(items.some((e) => e.caseId === turnCase.id)).toBe(false);
  });
  it('skips case feedback that cannot be attributed to the current decision snapshot', async () => {
    const dir = makeTempDir('backfill-case-attribute-');
    const runtimeBaseDir = join(dir, 'runtime');
    const projectA = join(dir, 'project-a');
    mkdirSync(projectA, { recursive: true });
    const runtimeA = makeRuntime('ws-a', projectA, runtimeBaseDir);
    const caseFilePath = join(dir, 'cases.json');
    const caseStore = createInboxCaseStore({
      file: caseFilePath,
      settingsRevision: () => 1,
      visible: () => true,
      canRedirect: () => true,
    });
    let first = caseStore.ingest({
      workspaceId: 'ws-a',
      source: { repository: 'github.com/org/repo-a', pr: 502 },
      title: 'First CI failure',
      summary: 'CI failed',
      event: { id: 'evt-1', version: 'v1' },
    }).case;
    first = caseStore.analyze(first.id, first.revision);
    first = caseStore.propose(
      first.id,
      first.revision,
      {
        settingsRevision: 1,
        action: 'dispatch_playbook',
        reason: 'Fix CI',
        expectedOutcome: 'CI passes',
        playbookId: 'investigate_pr_ci',
        targetSessionId: 'sess-dev',
      },
      ['p-ci'],
      'assist',
      { head: 'a'.repeat(40), threads: [], signals: ['failingCi'] },
    );
    first = caseStore.decide(first.id, {
      revision: first.revision,
      choice: 'reject',
      decisionId: first.decision!.id,
    });
    let second = caseStore.ingest({
      workspaceId: 'ws-a',
      source: { repository: 'github.com/org/repo-a', pr: 502 },
      title: 'Second conflict',
      summary: 'Conflict detected',
      event: { id: 'evt-2', version: 'v2' },
    }).case;
    second = caseStore.analyze(second.id, second.revision);
    second = caseStore.propose(
      second.id,
      second.revision,
      {
        settingsRevision: 1,
        action: 'dispatch_playbook',
        reason: 'Resolve conflict',
        expectedOutcome: 'Conflict resolved',
        playbookId: 'resolve_pr_conflict',
        targetSessionId: 'sess-dev',
      },
      ['p-conflict'],
      'assist',
      { head: 'b'.repeat(40), threads: [], signals: ['conflict'] },
    );
    const secondDecisionId = second.decision!.id;
    const learning = enabledLearning();
    const store = createInboxEpisodeStore({
      file: join(dir, 'episodes.json'),
      visible: () => true,
      learning: () => learning,
    });
    const backfill = createInboxEpisodeBackfill({
      store,
      learning: () => learning,
      isWorkspaceAuthorized: (ws) => ws === 'ws-a',
      resolveTrustedRuntime: (ws) => (ws === 'ws-a' ? runtimeA : undefined),
      caseFilePath,
    });
    const request = {
      workspaceIds: ['ws-a'],
      sinceDays: 1,
      maxSessions: 10,
    };
    expect(await backfill(request)).toEqual(ZERO);
    second = caseStore.decide(second.id, {
      revision: second.revision,
      choice: 'reject',
      decisionId: secondDecisionId,
    });
    expect(await backfill(request)).toEqual(counts(0, 1, 0));
    expect(store.list().items).toHaveLength(1);
    expect(store.list().items[0]).toMatchObject({
      decisionId: secondDecisionId,
      policyIds: ['p-conflict'],
      prSignals: ['conflict'],
      summary: 'Second conflict',
      proposedPlaybook: 'resolve_pr_conflict',
      humanAction: 'reject',
      outcome: 'escalated',
    });
  });
  it('filters review-only sidecars and keeps merged events distinct after refresh', async () => {
    const dir = makeTempDir('backfill-review-merge-');
    const nowMs = Date.parse('2026-12-22T12:00:00.000Z');
    const runtimeBaseDir = join(dir, 'runtime');
    const projectA = join(dir, 'project-a');
    mkdirSync(projectA, { recursive: true });
    const runtimeA = makeRuntime('ws-a', projectA, runtimeBaseDir);
    const learning = enabledLearning();
    let seq = 0;
    const createRunner = () => {
      const store = createInboxEpisodeStore({
        file: join(dir, `episodes-${seq++}.json`),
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
      return { store, backfill };
    };
    const request = { workspaceIds: ['ws-a'], sinceDays: 7, maxSessions: 10 };
    const pr = (
      number: number,
      source: string,
      overrides: Record<string, unknown> = {},
    ) => ({
      number,
      url: `https://github.com/org/repo-a/pull/${number}`,
      createdAt: new Date(nowMs - 3600_000).toISOString(),
      state: 'open',
      source,
      activity: {
        observedAt: new Date(nowMs - 1800_000).toISOString(),
        checks: 'failing',
      },
      ...overrides,
    });
    const reviewOnlyPath = writePrSidecar(
      runtimeA,
      '55555555-5555-4555-8555-555555555555',
      'active',
      { prs: [pr(601, 'review')] },
      nowMs - 1000,
    );
    const reviewOnly = createRunner();
    expect(await reviewOnly.backfill(request)).toEqual(counts(1, 0, 0));
    expect(reviewOnly.store.list().items).toEqual([]);
    rmSync(reviewOnlyPath);
    const createPath = writePrSidecar(
      runtimeA,
      '66666666-6666-4666-8666-666666666666',
      'active',
      { prs: [pr(602, 'create')] },
      nowMs - 1000,
    );
    const reviewPath = writePrSidecar(
      runtimeA,
      '77777777-7777-4777-8777-777777777777',
      'active',
      { prs: [pr(602, 'review')] },
      nowMs - 2000,
    );
    for (const reviewNewer of [true, false]) {
      const reviewTime = reviewNewer ? nowMs - 500 : nowMs - 3000;
      const createTime = reviewNewer ? nowMs - 3000 : nowMs - 500;
      utimesSync(reviewPath, reviewTime / 1000, reviewTime / 1000);
      utimesSync(createPath, createTime / 1000, createTime / 1000);
      const fx = createRunner();
      expect(await fx.backfill(request)).toEqual(counts(2, 1, 0));
      expect(fx.store.list().items[0]).toMatchObject({
        eventKind: 'pr_attention',
        sessionOwnership: 'developer',
      });
    }
    for (const nonDeveloper of [
      { role: 'review' },
      { role: 'verify', source: 'worktree' },
      { source: undefined, role: undefined },
    ]) {
      writePrSidecar(
        runtimeA,
        '66666666-6666-4666-8666-666666666666',
        'active',
        { prs: [pr(604, 'create')] },
        nowMs - 1000,
      );
      writePrSidecar(
        runtimeA,
        '77777777-7777-4777-8777-777777777777',
        'active',
        { prs: [{ ...pr(604, 'create'), ...nonDeveloper }] },
        nowMs - 2000,
      );
      for (const nonDevNewer of [true, false]) {
        const devTime = nonDevNewer ? nowMs - 3000 : nowMs - 500;
        const otherTime = nonDevNewer ? nowMs - 500 : nowMs - 3000;
        utimesSync(createPath, devTime / 1000, devTime / 1000);
        utimesSync(reviewPath, otherTime / 1000, otherTime / 1000);
        const fx = createRunner();
        expect(await fx.backfill(request)).toEqual(counts(2, 1, 1));
        expect(fx.store.list().items[0]).toMatchObject({
          eventKind: 'pr_attention',
          sessionOwnership: 'developer',
        });
      }
    }
    rmSync(createPath);
    rmSync(reviewPath);
    writePrSidecar(
      runtimeA,
      '88888888-8888-4888-8888-888888888888',
      'active',
      { prs: [pr(603, 'create')] },
      nowMs - 1000,
    );
    const mergeFx = createRunner();
    expect(await mergeFx.backfill(request)).toEqual(counts(1, 1, 0));
    writePrSidecar(
      runtimeA,
      '88888888-8888-4888-8888-888888888888',
      'active',
      { prs: [pr(603, 'create', { state: 'merged' })] },
      nowMs - 500,
    );
    expect(await mergeFx.backfill(request)).toEqual(counts(1, 1, 0));
    expect(await mergeFx.backfill(request)).toEqual(counts(1, 0, 1));
    expect(
      mergeFx.store
        .list()
        .items.map((episode) => episode.eventKind)
        .sort(),
    ).toEqual(['pr_attention', 'pr_merged_cleanup']);
    const fresh = createRunner();
    expect(await fresh.backfill(request)).toEqual(counts(1, 1, 0));
    expect(fresh.store.list().items).toEqual([
      expect.objectContaining({
        eventKind: 'pr_merged_cleanup',
        prSignals: ['merged'],
        sessionOwnership: 'developer',
      }),
    ]);
  });
});
