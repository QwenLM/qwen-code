/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_INBOX_AGENT_SETTINGS,
  type InboxAgentSettings,
} from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import {
  createWorkspaceRuntimeSessionService,
  runWithWorkspaceRuntimeStorage,
} from '../workspace-runtime-storage.js';
import {
  createInboxCaseExecution,
  type InboxExecutionDeps,
} from './case-execution.js';
import type { InboxPrSnapshot } from './case-result.js';
import { createInboxCaseStore } from './case-store.js';
import {
  completeInboxDecision,
  type InboxModelRoute,
} from './conversation-model.js';
import { deferred, gh, mkSum, prEv } from './inbox-fixtures.test-helper.js';
import { RESTRICTED_READONLY_PLAYBOOK_ID } from './readonly-diagnosis.js';
import { createInboxRestrictedAdmission } from './restricted-admission.js';
import type { RestrictedThreadConnection } from './restricted-thread.js';
import { createRuntimeFixture } from './restricted-runtime.test-helper.js';

vi.mock('./conversation-model.js', async (orig) => ({
  ...(await orig<typeof import('./conversation-model.js')>()),
  completeInboxDecision: vi.fn(),
}));

const completeMock = vi.mocked(completeInboxDecision);
const dirs: string[] = [];

afterEach(async () => {
  completeMock.mockReset();
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

const HEAD_A = 'a'.repeat(40);
const ROUTE: InboxModelRoute = {
  id: 'm1',
  label: 'test-model',
  model: 'test-model',
  protocol: 'openai',
  registryRouteKey: 'openai:test-model',
  endpoint: 'http://127.0.0.1:1/v1',
  apiKey: 'test-key',
};

const planReply = (choice: Record<string, unknown>, reason = 'plan') =>
  JSON.stringify({ choice, reason, expectedOutcome: 'ok' });

function makeReadOnlySettings(workspaceId: string): InboxAgentSettings {
  return {
    ...DEFAULT_INBOX_AGENT_SETTINGS,
    mode: 'automatic',
    modelServiceId: 'm1',
    workspaceIds: [workspaceId],
    session: {
      ...DEFAULT_INBOX_AGENT_SETTINGS.session,
      strategy: 'new_per_case',
      allowCreate: true,
      useWorktree: false,
    },
    limits: {
      ...DEFAULT_INBOX_AGENT_SETTINGS.limits,
      maxAttemptsPerCase: 4,
    },
    policies: [
      {
        id: 'pr-diag',
        name: 'PR diagnosis',
        enabled: true,
        workspaceIds: [workspaceId],
        eventKinds: ['pr_attention'],
        prSignals: [
          'failingCi',
          'conflict',
          'changesRequested',
          'unresolvedThreads',
        ],
        instructions: '',
        mode: 'automatic',
        allowedActions: [
          'create_session',
          'dispatch_playbook',
          'complete_case',
          'defer',
          'escalate_human',
        ],
        allowedPlaybooks: ['diagnose_pr_readonly', 'maintain_pr'],
      },
    ],
  };
}

function makeSnapshot(
  workspaceId: string,
  devSessionId: string,
  event: { id: string; version: string },
  opts: {
    head?: string;
    checks?: 'failed' | 'passed' | 'pending';
    changesRequested?: boolean;
    eventKind?: 'pr_attention' | 'pr_ready_to_merge' | 'pr_merged_cleanup';
    closed?: boolean;
  } = {},
): InboxPrSnapshot {
  const head = opts.head ?? HEAD_A;
  const checks = opts.checks ?? 'failed';
  const changesRequested = opts.changesRequested ?? false;
  const eventKind = opts.eventKind ?? 'pr_attention';
  if (opts.closed)
    return {
      workspaceId,
      repository: 'github.com/org/repo',
      number: 42,
      head,
      checksHead: head,
      checks: 'pending',
      conflict: false,
      behind: false,
      changesRequested: false,
      threads: [],
      complete: true,
      coveredRefs: [event],
      facts: [],
      closed: true,
    };
  return {
    workspaceId,
    repository: 'github.com/org/repo',
    number: 42,
    head,
    checksHead: head,
    checks,
    conflict: false,
    behind: false,
    changesRequested,
    threads: [],
    complete: true,
    coveredRefs: [event],
    facts: [
      {
        event: {
          id: event.id,
          version: event.version,
          kind: eventKind,
          workspaceId,
          sessionId: devSessionId,
          summary:
            eventKind === 'pr_merged_cleanup'
              ? 'PR #42 merged'
              : eventKind === 'pr_ready_to_merge'
                ? 'PR #42 ready'
                : 'PR #42 needs attention',
          occurredAt: 100,
        },
        evidence: prEv(
          devSessionId,
          event.id,
          {
            version: event.version,
            number: 42,
            url: gh(42),
            role: 'create',
            signal:
              eventKind !== 'pr_attention'
                ? undefined
                : changesRequested
                  ? 'changesRequested'
                  : checks === 'failed'
                    ? 'failingCi'
                    : undefined,
          },
          { workspaceId },
        ),
      },
    ],
  };
}

async function setupExecution(
  opts: {
    terminal?: 'completed' | 'error' | 'cancelled';
    hangBeforeReply?: ReturnType<typeof deferred<void>>;
  } = {},
) {
  const devSession = randomUUID();
  let assistantText =
    'Root cause: src/calc.ts divides by zero when count=0. Minimal fix: guard count === 0 before dividing.';
  const terminal: 'completed' | 'error' | 'cancelled' =
    opts.terminal ?? 'completed';
  let checks: 'failed' | 'passed' | 'pending' = 'failed';
  let changesRequested = false;
  let closed = false;
  let eventKind: 'pr_attention' | 'pr_ready_to_merge' | 'pr_merged_cleanup' =
    'pr_attention';
  let head = HEAD_A;
  let eventRef = { id: 'ev-1', version: 'v1' };
  const calls: string[] = [];
  const workerPrompts: string[] = [];

  const fixtureBox: {
    current?: Awaited<ReturnType<typeof createRuntimeFixture>>;
  } = {};
  const f = await createRuntimeFixture({
    connectImpl: async (_opts, runtime, sessionId, sourceId) => {
      const transcriptPath = runWithWorkspaceRuntimeStorage(runtime, () =>
        createWorkspaceRuntimeSessionService(runtime).getSessionTranscriptPath(
          sessionId,
        ),
      );
      await writeFile(
        transcriptPath,
        `${JSON.stringify({ uuid: randomUUID(), parentUuid: null, sessionId, cwd: runtime.workspaceCwd, type: 'system', subtype: 'session_source', systemPayload: { sourceType: 'inbox-agent', sourceId } })}\n`,
      );
      fixtureBox.current!.sessions.push(
        mkSum({
          sessionId,
          workspaceCwd: runtime.workspaceCwd,
          sourceType: 'inbox-agent',
          sourceId,
        }),
      );
      let closed = false;
      let busy = false;
      let resolveExit!: () => void;
      const exited = new Promise<void>((r) => {
        resolveExit = r;
      });
      const conn: RestrictedThreadConnection = {
        close: async () => {
          if (closed) return;
          closed = true;
          const idx = fixtureBox.current!.sessions.findIndex(
            (s) => s.sessionId === sessionId,
          );
          if (idx >= 0) fixtureBox.current!.sessions.splice(idx, 1);
          resolveExit();
        },
        exited,
        isBusy: () => busy,
        isClosed: () => closed,
        run: async (operation) => {
          try {
            return await operation({
              extMethod: async (
                _m: string,
                params: Record<string, unknown>,
              ) => {
                busy = true;
                calls.push(String(params['ceiling']));
                workerPrompts.push(String(params['text']));
                if (opts.hangBeforeReply) await opts.hangBeforeReply.promise;
                const promptId = String(params['promptId']);
                const turnId = `turn-${randomUUID().slice(0, 8)}`;
                const uId = randomUUID();
                const aId = randomUUID();
                const rows: unknown[] =
                  terminal === 'completed'
                    ? [
                        {
                          uuid: uId,
                          parentUuid: null,
                          sessionId,
                          cwd: runtime.workspaceCwd,
                          type: 'user',
                          promptId: turnId,
                          message: {
                            role: 'user',
                            parts: [{ text: 'Diagnose PR #42' }],
                          },
                        },
                        {
                          uuid: aId,
                          parentUuid: uId,
                          sessionId,
                          cwd: runtime.workspaceCwd,
                          type: 'assistant',
                          message: {
                            role: 'model',
                            parts: [{ text: assistantText }],
                          },
                        },
                      ]
                    : [];
                rows.push({
                  uuid: randomUUID(),
                  parentUuid: terminal === 'completed' ? aId : null,
                  sessionId,
                  cwd: runtime.workspaceCwd,
                  type: 'system',
                  subtype: 'turn_result',
                  promptId: turnId,
                  systemPayload: {
                    promptId,
                    state: terminal,
                    ...(terminal === 'completed'
                      ? { stopReason: 'end_turn' }
                      : {}),
                    endedAt: Date.now(),
                  },
                });
                await writeFile(
                  transcriptPath,
                  `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`,
                  { flag: 'a' },
                );
                return { sessionId, promptId, terminal, turnId };
              },
            } as unknown as Parameters<
              Parameters<RestrictedThreadConnection['run']>[0]
            >[0]);
          } finally {
            busy = false;
          }
        },
      };
      return conn;
    },
  });
  fixtureBox.current = f;
  dirs.push(f.base);

  Object.assign(f.rt.env, {
    effectiveEnv: {
      HOME: f.base,
      QWEN_HOME: f.base,
      PATH: process.env['PATH'],
    },
  });
  execFileSync('git', ['init'], { cwd: f.ws, stdio: 'pipe' });
  execFileSync(
    'git',
    ['remote', 'add', 'origin', 'https://github.com/org/repo.git'],
    { cwd: f.ws, stdio: 'pipe' },
  );
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: f.ws });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], {
    cwd: f.ws,
  });
  execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: f.ws });
  await writeFile(join(f.ws, 'state.txt'), 'A');
  execFileSync('git', ['add', 'state.txt'], { cwd: f.ws, stdio: 'pipe' });
  execFileSync('git', ['commit', '--no-verify', '-m', 'A'], {
    cwd: f.ws,
    stdio: 'pipe',
  });
  head = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: f.ws,
    encoding: 'utf8',
  }).trim();
  const headA = head;
  await f.writeRec(devSession);
  f.sessions.push(
    mkSum({
      sessionId: devSession,
      workspaceCwd: f.ws,
      prs: [{ url: gh(42), number: 42, source: 'create' }],
    }),
  );

  const settings = makeReadOnlySettings(f.workspaceId);
  f.setAgentSettings(settings);
  const storeFile = join(f.stateDir, 'cases.json');
  const makeStore = () =>
    createInboxCaseStore({
      file: storeFile,
      visible: (id) => id === f.workspaceId,
      settingsRevision: () => 1,
      canRedirect: () => true,
    });
  const store = makeStore();
  const admission = createInboxRestrictedAdmission({
    registry: f.registry,
    stateDir: f.stateDir,
    supportsCreate: f.runtime.canCreate,
    createThread: f.runtime.createThread,
    supportsReadOnlyDispatch: f.runtime.canRunReadOnly,
    dispatchReadOnly: f.runtime.runReadOnlyTurn,
    lookupReadOnly: f.runtime.lookupReadOnlyTurn,
  });
  const archiveProofs = new Map<
    string,
    NonNullable<ReturnType<InboxExecutionDeps['executor']['archiveProof']>>
  >();
  const archiveCalls: unknown[] = [];
  let archiveSeq = 0;
  const executorPartial: Pick<
    InboxExecutionDeps['executor'],
    'withTargetLock' | 'archiveProof' | 'isAutopilotSuppressed'
  > = {
    withTargetLock: async (_w, _t, _d, fn) => {
      await fn(async (candidate, reserve, assertCurrent) => {
        archiveCalls.push(candidate);
        if (!reserve()) return undefined;
        await assertCurrent('verify_after_close');
        archiveSeq += 1;
        const audit = {
          actionId: candidate.actionId,
          kind: 'archive_session',
          source: 'autopilot',
          status: 'succeeded',
          executionId: `archive-${archiveSeq}`,
          workspaceId: candidate.workspaceId,
          sessionId: candidate.sessionId,
        } as unknown as NonNullable<
          ReturnType<InboxExecutionDeps['executor']['archiveProof']>
        >;
        archiveProofs.set(candidate.actionId, audit);
        return audit;
      });
      return true;
    },
    archiveProof: (actionId) => archiveProofs.get(actionId),
    isAutopilotSuppressed: () => false,
  };
  const executor = executorPartial as unknown as InboxExecutionDeps['executor'];

  const makeExecution = (
    s = store,
    adm = admission,
    reg: WorkspaceRegistry = f.registry as unknown as WorkspaceRegistry,
  ) =>
    createInboxCaseExecution({
      registry: reg,
      executor,
      collectPrWatches: async () => new Map(),
      store: s,
      service: {
        current: () => ({
          revision: 1,
          settings,
          workspaceIds: [f.workspaceId],
          modelServiceIds: ['m1'],
        }),
      },
      model: (id) => (id === 'm1' ? ROUTE : undefined),
      targetCurrent: () => true,
      snapshot: () =>
        makeSnapshot(f.workspaceId, devSession, eventRef, {
          head,
          checks,
          changesRequested,
          eventKind,
          closed,
        }),
      result: () =>
        makeSnapshot(f.workspaceId, devSession, eventRef, {
          head,
          checks,
          changesRequested,
          eventKind,
          closed,
        }),
      restricted: adm,
    });

  const execution = makeExecution();
  store.ingest({
    workspaceId: f.workspaceId,
    source: { repository: 'github.com/org/repo', pr: 42 },
    event: eventRef,
    title: 'PR #42 failing CI',
    summary: 'CI failed on unit tests',
  });
  const initial = store.list().items[0]!;

  const runStep = async (
    signal: AbortSignal,
    reply: string | ((p: string) => string),
    exec = true,
  ) => {
    completeMock.mockImplementationOnce(async (_r, p) =>
      typeof reply === 'function' ? reply(p) : reply,
    );
    await execution.decide(execution.work()[0]!, 1, signal);
    if (exec) {
      await execution.execute(execution.work()[0]!, 1, signal, () => true);
    }
  };
  const runCreate = async (signal: AbortSignal) => {
    await runStep(signal, planReply({ action: 'create_session' }));
    return store.get(initial.id).case.sessionId!;
  };

  const commitWorkspace = async (content: string) => {
    await writeFile(join(f.ws, 'state.txt'), content);
    execFileSync('git', ['add', 'state.txt'], { cwd: f.ws, stdio: 'pipe' });
    execFileSync('git', ['commit', '--no-verify', '-m', content], {
      cwd: f.ws,
      stdio: 'pipe',
    });
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: f.ws,
      encoding: 'utf8',
    }).trim();
  };

  return {
    f,
    store,
    makeStore,
    admission,
    execution,
    makeExecution,
    initial,
    calls,
    workerPrompts,
    archiveCalls,
    settings,
    runStep,
    runCreate,
    headA,
    commitWorkspace,
    setClosed: () => {
      closed = true;
    },
    transitionEvent: (
      kind: 'pr_attention' | 'pr_ready_to_merge' | 'pr_merged_cleanup',
      version: string,
      summary: string,
    ) => {
      eventKind = kind;
      eventRef = { id: 'ev-1', version };
      store.ingest(
        {
          workspaceId: f.workspaceId,
          source: { repository: 'github.com/org/repo', pr: 42 },
          event: eventRef,
          title: summary,
          summary,
        },
        kind === 'pr_attention' ? false : kind,
      );
      return store.get(initial.id).case;
    },
    setChecks: (next: 'failed' | 'passed' | 'pending', changes = false) => {
      checks = next;
      changesRequested = changes;
    },
    setHead: (nextHead: string, nextVersion: string) => {
      head = nextHead;
      eventRef = { id: 'ev-1', version: nextVersion };
      store.ingest({
        workspaceId: f.workspaceId,
        source: { repository: 'github.com/org/repo', pr: 42 },
        event: eventRef,
        title: 'PR #42 failing CI',
        summary: `CI failed on ${nextHead.slice(0, 7)}`,
      });
    },
    setAssistantText: (next: string) => {
      assistantText = next;
    },
  };
}

describe('end-to-end read-only diagnosis execution, dedup, green completion & crash recovery', () => {
  it('completes full read-only diagnosis loop, records sanitized summary, deduplicates same head, and allows re-diagnosis on new head', async () => {
    const ctx = await setupExecution();
    const ac = new AbortController();
    expect(await ctx.runCreate(ac.signal)).toBeTruthy();

    await ctx.runStep(ac.signal, (p) => {
      expect(p).toContain('"playbookId":"diagnose_pr_readonly"');
      expect(p).not.toContain('"playbookId":"maintain_pr"');
      return planReply({
        action: 'dispatch_playbook',
        playbookId: RESTRICTED_READONLY_PLAYBOOK_ID,
      });
    });
    expect(ctx.calls).toEqual(['read-only-workspace']);
    expect(ctx.store.get(ctx.initial.id).case.state).toBe('running');

    await ctx.execution.reconcile(ctx.initial.id);
    const afterDiag = ctx.store.get(ctx.initial.id);
    expect(afterDiag.case.state).toBe('awaiting_user');
    expect(afterDiag.case.title).toBe('PR #42 failing CI');
    expect(afterDiag.case.summary).toContain('src/calc.ts divides by zero');
    expect(afterDiag.case.decision).toBeUndefined();
    expect(afterDiag.history.at(-1)?.reason).toBe('readonly_diagnosis_ready');
    expect(ctx.store.journal(ctx.initial.id).diagnosedHead).toBe(ctx.headA);
    expect(ctx.execution.work()).toEqual([]);

    // Same head retry must not offer diagnose_pr_readonly again
    ctx.store.retry(ctx.initial.id, afterDiag.case.revision);
    let retryPrompt = '';
    completeMock.mockImplementationOnce(async (_r, p) => {
      retryPrompt = p;
      return planReply({
        action: 'dispatch_playbook',
        playbookId: RESTRICTED_READONLY_PLAYBOOK_ID,
      });
    });
    await ctx.execution.decide(ctx.execution.work()[0]!, 1, ac.signal);
    expect(retryPrompt).not.toContain('diagnose_pr_readonly');
    expect(retryPrompt).not.toContain('maintain_pr');
    expect(ctx.execution.work()).toEqual([]);
    expect(ctx.store.get(ctx.initial.id).case.state).toBe('awaiting_user');
    expect(ctx.calls).toHaveLength(1);

    // New commit head allows a fresh read-only diagnosis
    ctx.setAssistantText(
      'Second diagnosis on HEAD_B: lint error in src/bar.ts.',
    );
    const headB = await ctx.commitWorkspace('B');
    ctx.setHead(headB, 'v2');
    await ctx.runStep(ac.signal, (p) => {
      expect(p).toContain('"playbookId":"diagnose_pr_readonly"');
      return planReply({
        action: 'dispatch_playbook',
        playbookId: 'diagnose_pr_readonly',
      });
    });
    await ctx.execution.reconcile(ctx.initial.id);
    expect(ctx.store.get(ctx.initial.id).case.summary).toContain(
      'Second diagnosis on HEAD_B',
    );
    expect(ctx.store.journal(ctx.initial.id).diagnosedHead).toBe(headB);
    expect(ctx.calls).toHaveLength(2);
  });

  it('preserves the prior diagnosis with its scope on same-head new events and clears it on a new head', async () => {
    const ctx = await setupExecution();
    const ac = new AbortController();
    expect(await ctx.runCreate(ac.signal)).toBeTruthy();
    await ctx.runStep(ac.signal, () =>
      planReply({
        action: 'dispatch_playbook',
        playbookId: RESTRICTED_READONLY_PLAYBOOK_ID,
      }),
    );
    await ctx.execution.reconcile(ctx.initial.id);
    expect(ctx.store.get(ctx.initial.id).case.summary).toContain(
      'src/calc.ts divides by zero',
    );
    expect(ctx.calls).toHaveLength(1);

    ctx.settings.limits.maxAttemptsPerCase = 2;
    ctx.transitionEvent('pr_attention', 'v2-lint', 'PR #42 needs attention');
    await ctx.execution.decide(ctx.execution.work()[0]!, 1, ac.signal);
    const afterLimit = ctx.store.get(ctx.initial.id);
    expect(afterLimit.case.state).toBe('awaiting_user');
    expect(afterLimit.history.at(-1)?.reason).toBe('attempt_limit');
    expect(afterLimit.case.summary).toContain('src/calc.ts divides by zero');
    expect(afterLimit.case.summary).toContain('failingCi');
    expect(afterLimit.case.summary).toContain(ctx.headA.slice(0, 12));
    let reloaded = ctx.makeStore();
    expect(reloaded.get(ctx.initial.id).case.summary).toBe(
      afterLimit.case.summary,
    );
    expect(reloaded.journal(ctx.initial.id).diagnosedHead).toBe(ctx.headA);
    expect(reloaded.journal(ctx.initial.id).diagnosedScope).toEqual([
      'failingCi',
    ]);
    expect(ctx.calls).toHaveLength(1);

    ctx.settings.limits.maxAttemptsPerCase = 4;
    ctx.store.retry(ctx.initial.id, afterLimit.case.revision);
    await ctx.runStep(
      ac.signal,
      (p) => {
        expect(p).not.toContain('"playbookId":"diagnose_pr_readonly"');
        return planReply({ action: 'escalate_human' });
      },
      false,
    );
    reloaded = ctx.makeStore();
    expect(reloaded.get(ctx.initial.id).case.summary).toContain(
      'src/calc.ts divides by zero',
    );
    expect(reloaded.journal(ctx.initial.id).diagnosedHead).toBe(ctx.headA);
    expect(ctx.calls).toHaveLength(1);

    const headB = await ctx.commitWorkspace('B');
    ctx.setHead(headB, 'v3');
    await ctx.runStep(
      ac.signal,
      (p) => {
        expect(p).toContain('"playbookId":"diagnose_pr_readonly"');
        return planReply({ action: 'escalate_human' });
      },
      false,
    );
    reloaded = ctx.makeStore();
    expect(reloaded.get(ctx.initial.id).case.summary).toBe(
      `CI failed on ${headB.slice(0, 7)}`,
    );
    expect(reloaded.get(ctx.initial.id).case.summary).not.toContain(
      'src/calc.ts divides by zero',
    );
    expect(reloaded.journal(ctx.initial.id).diagnosedHead).toBeUndefined();
    expect(reloaded.journal(ctx.initial.id).diagnosedSummary).toBeUndefined();
    expect(reloaded.journal(ctx.initial.id).diagnosedScope).toBeUndefined();
    expect(ctx.calls).toHaveLength(1);
  });

  it('labels diagnosis scope from dispatch evidence when acceptance signals change', async () => {
    const ctx = await setupExecution();
    const ac = new AbortController();
    expect(await ctx.runCreate(ac.signal)).toBeTruthy();
    await ctx.runStep(ac.signal, () =>
      planReply({
        action: 'dispatch_playbook',
        playbookId: RESTRICTED_READONLY_PLAYBOOK_ID,
      }),
    );
    ctx.setChecks('passed', true);
    await ctx.execution.reconcile(ctx.initial.id);
    expect(ctx.store.journal(ctx.initial.id).diagnosedScope).toEqual([
      'failingCi',
    ]);
    expect(ctx.store.get(ctx.initial.id).case.summary).toContain(
      'src/calc.ts divides by zero',
    );

    ctx.transitionEvent('pr_attention', 'v2-ci', 'PR #42 needs attention');
    const recalled = ctx.store.get(ctx.initial.id).case;
    expect(recalled.summary).toContain('src/calc.ts divides by zero');
    expect(recalled.summary).toContain('scope: failingCi');
    expect(recalled.summary).not.toContain('changesRequested');
    expect(ctx.makeStore().journal(ctx.initial.id).diagnosedScope).toEqual([
      'failingCi',
    ]);
  });

  it('transitions to completed when PR coincidentally passes after read-only diagnosis', async () => {
    const ctx = await setupExecution();
    const ac = new AbortController();
    await ctx.runCreate(ac.signal);
    await ctx.runStep(
      ac.signal,
      planReply({
        action: 'dispatch_playbook',
        playbookId: 'diagnose_pr_readonly',
      }),
    );
    ctx.setChecks('passed');
    await ctx.execution.reconcile(ctx.initial.id);
    expect(ctx.store.get(ctx.initial.id).case.state).toBe('completed');
  });

  it('recovers completed receipt after crash, holds error/in_flight without retries, and rejects non-readonly ceiling proofs', async () => {
    const ac = new AbortController();
    const diagReply = planReply({
      action: 'dispatch_playbook',
      playbookId: 'diagnose_pr_readonly',
    });

    // A: completed turn persisted before crash -> restart recovers without redispatch
    const ctx = await setupExecution();
    const sid = await ctx.runCreate(ac.signal);
    await ctx.runStep(ac.signal, diagReply, false);
    const ready = ctx.store.get(ctx.initial.id).case;
    const { key } = ctx.store.reserve(
      ready.id,
      ready.revision,
      ready.decision!.id,
      sid,
    );
    await ctx.admission.admit({
      action: 'dispatch_playbook',
      workspaceId: ctx.f.workspaceId,
      sessionId: sid,
      caseId: ready.id,
      decisionId: ready.decision!.id,
      key,
      head: ctx.headA,
      prNumber: 42,
      playbookId: 'diagnose_pr_readonly',
      prompt: 'Diagnose PR #42',
      assertCurrent: () => {},
    });
    await ctx.f.runtime.closeThread(sid);
    const restartedStore = ctx.makeStore();
    restartedStore.recoverInterrupted(ready.id);
    const restartedExec = ctx.makeExecution(
      restartedStore,
      createInboxRestrictedAdmission({
        registry: ctx.f.registry,
        stateDir: ctx.f.stateDir,
      }),
    );
    await restartedExec.reconcile(ready.id);
    expect(restartedStore.get(ready.id).case.state).toBe('running');
    await restartedExec.reconcile(ready.id);
    expect(restartedStore.get(ready.id).case.state).toBe('awaiting_user');
    expect(restartedStore.get(ready.id).history.at(-1)?.reason).toBe(
      'readonly_diagnosis_ready',
    );
    expect(ctx.calls).toHaveLength(1);

    // B: terminal='error' -> verified failure recorded, zero retries, slot released
    const errCtx = await setupExecution({ terminal: 'error' });
    await errCtx.runCreate(ac.signal);
    await errCtx.runStep(ac.signal, diagReply);
    expect(errCtx.store.get(errCtx.initial.id).case.state).toBe(
      'awaiting_user',
    );
    expect(errCtx.store.get(errCtx.initial.id).history.at(-1)?.reason).toBe(
      'dispatch_failed',
    );
    expect(
      errCtx.store.journal(errCtx.initial.id).intents.at(-1)?.failure,
    ).toEqual({
      id: expect.any(String),
      sessionId: expect.any(String),
      terminal: 'error',
    });
    expect([...errCtx.store.scheduling()]).toEqual([]);
    expect(errCtx.execution.work()).toEqual([]);
    const errRestarted = errCtx.makeStore();
    await errCtx
      .makeExecution(
        errRestarted,
        createInboxRestrictedAdmission({
          registry: errCtx.f.registry,
          stateDir: errCtx.f.stateDir,
        }),
      )
      .reconcile(errCtx.initial.id);
    expect(errRestarted.get(errCtx.initial.id).case.state).toBe(
      'awaiting_user',
    );
    expect(errCtx.calls).toHaveLength(1);
    expect(
      await readFile(join(errCtx.f.stateDir, 'cases.json'), 'utf8'),
    ).not.toContain('readonly_diagnosis_ready');
    const failed = errRestarted.get(errCtx.initial.id).case;
    expect(errRestarted.retry(errCtx.initial.id, failed.revision).state).toBe(
      'pending',
    );

    // C: in_flight placeholder after crash -> awaiting_user, zero redispatch
    const gate = deferred<void>();
    const ifCtx = await setupExecution({ hangBeforeReply: gate });
    const ifSid = await ifCtx.runCreate(ac.signal);
    await ifCtx.runStep(ac.signal, diagReply, false);
    const ifReady = ifCtx.store.get(ifCtx.initial.id).case;
    const { key: ifKey } = ifCtx.store.reserve(
      ifReady.id,
      ifReady.revision,
      ifReady.decision!.id,
      ifSid,
    );
    const pendingTurn = ifCtx.admission.admit({
      action: 'dispatch_playbook',
      workspaceId: ifCtx.f.workspaceId,
      sessionId: ifSid,
      caseId: ifReady.id,
      decisionId: ifReady.decision!.id,
      key: ifKey,
      head: ifCtx.headA,
      prNumber: 42,
      playbookId: 'diagnose_pr_readonly',
      prompt: 'Diagnose PR #42',
      assertCurrent: () => {},
    });
    await vi.waitFor(() => expect(ifCtx.calls).toHaveLength(1));
    const ifRestarted = ifCtx.makeStore();
    ifRestarted.recoverInterrupted(ifReady.id);
    await ifCtx
      .makeExecution(
        ifRestarted,
        createInboxRestrictedAdmission({
          registry: ifCtx.f.registry,
          stateDir: ifCtx.f.stateDir,
        }),
      )
      .reconcile(ifReady.id);
    expect(ifRestarted.get(ifReady.id).case.state).toBe('awaiting_user');
    expect(ifRestarted.get(ifReady.id).history.at(-1)?.reason).toBe(
      'receipt_unknown',
    );
    expect([...ifRestarted.scheduling()].map((c) => c.id)).toContain(
      ifReady.id,
    );
    gate.resolve();
    await pendingTurn.catch(() => undefined);

    // D: reconcile refuses non-read-only-workspace ceiling proofs
    const badCtx = await setupExecution();
    await badCtx.runCreate(ac.signal);
    await badCtx.runStep(ac.signal, diagReply);
    await badCtx
      .makeExecution(badCtx.store, {
        ...badCtx.admission,
        lookup: async (ws, k) => {
          const found = await badCtx.admission.lookup(ws, k);
          return found ? { ...found, ceiling: 'deny-all-tools' } : undefined;
        },
      })
      .reconcile(badCtx.initial.id);
    expect(badCtx.store.get(badCtx.initial.id).case.state).toBe('running');
    expect(
      badCtx.store.journal(badCtx.initial.id).diagnosedHead,
    ).toBeUndefined();
    await badCtx
      .makeExecution(badCtx.store, {
        ...badCtx.admission,
        lookup: async (ws, k) => {
          const found = await badCtx.admission.lookup(ws, k);
          return found ? { ...found, caseId: randomUUID() } : undefined;
        },
      })
      .reconcile(badCtx.initial.id);
    expect(badCtx.store.get(badCtx.initial.id).case.state).toBe('running');
    expect(
      badCtx.store.journal(badCtx.initial.id).diagnosedHead,
    ).toBeUndefined();
  });

  it('records a verified cancelled terminal as a failure and frees the slot', async () => {
    const ctx = await setupExecution({ terminal: 'cancelled' });
    const ac = new AbortController();
    await ctx.runCreate(ac.signal);
    await ctx.runStep(
      ac.signal,
      planReply({
        action: 'dispatch_playbook',
        playbookId: RESTRICTED_READONLY_PLAYBOOK_ID,
      }),
    );
    expect(ctx.store.get(ctx.initial.id).case.state).toBe('awaiting_user');
    expect(ctx.store.get(ctx.initial.id).history.at(-1)?.reason).toBe(
      'dispatch_failed',
    );
    expect(
      ctx.store.journal(ctx.initial.id).intents.at(-1)?.failure?.terminal,
    ).toBe('cancelled');
    expect(ctx.execution.work()).toEqual([]);
  });

  it('records a verified failure even when cancelled during dispatch and frees the slot', async () => {
    const gate = deferred<void>();
    const ctx = await setupExecution({
      terminal: 'error',
      hangBeforeReply: gate,
    });
    const ac = new AbortController();
    await ctx.runCreate(ac.signal);
    await ctx.runStep(
      ac.signal,
      planReply({
        action: 'dispatch_playbook',
        playbookId: RESTRICTED_READONLY_PLAYBOOK_ID,
      }),
      false,
    );
    const running = ctx.execution.execute(
      ctx.execution.work()[0]!,
      1,
      ac.signal,
      () => true,
    );
    await vi.waitFor(() => expect(ctx.calls).toHaveLength(1));
    const dispatching = ctx.store.get(ctx.initial.id).case;
    ctx.store.decide(ctx.initial.id, {
      revision: dispatching.revision,
      decisionId: dispatching.decision!.id,
      choice: 'cancel',
    });
    expect(ctx.store.get(ctx.initial.id).case.state).toBe('cancelled');
    gate.resolve();
    await running;
    expect(ctx.store.get(ctx.initial.id).case.state).toBe('cancelled');
    expect(ctx.store.get(ctx.initial.id).history.at(-1)?.reason).toBe(
      'dispatch_failed',
    );
    expect(
      ctx.store.journal(ctx.initial.id).intents.at(-1)?.failure?.terminal,
    ).toBe('error');
    expect(ctx.execution.work()).toEqual([]);
  });

  it('replans a new head after an old diagnosis failure without retrying the failed head', async () => {
    const gate = deferred<void>();
    const ctx = await setupExecution({
      terminal: 'error',
      hangBeforeReply: gate,
    });
    const ac = new AbortController();
    await ctx.runCreate(ac.signal);
    const diag = planReply({
      action: 'dispatch_playbook',
      playbookId: RESTRICTED_READONLY_PLAYBOOK_ID,
    });
    await ctx.runStep(ac.signal, diag, false);
    const running = ctx.execution.execute(
      ctx.execution.work()[0]!,
      1,
      ac.signal,
      () => true,
    );
    await vi.waitFor(() => expect(ctx.calls).toHaveLength(1));
    const headB = await ctx.commitWorkspace('B');
    ctx.setHead(headB, 'v-b');
    gate.resolve();
    await running;
    const after = ctx.store.get(ctx.initial.id);
    expect(after.case.state).toBe('pending');
    expect(after.history.at(-1)?.reason).toBe('dispatch_failed');
    expect(after.case.decision).toBeUndefined();
    ctx.transitionEvent('pr_attention', 'v-b-interposed', 'CI update');
    await ctx.runStep(ac.signal, diag, false);
    expect(ctx.workerPrompts).toHaveLength(1);
    await ctx.execution.execute(
      ctx.execution.work()[0]!,
      1,
      ac.signal,
      () => true,
    );
    expect(ctx.calls).toHaveLength(2);
    expect(ctx.workerPrompts[1]).toContain(headB);
  });

  it('keeps a failed head protected across an interposed same-head event', async () => {
    const gate = deferred<void>();
    const ctx = await setupExecution({
      terminal: 'error',
      hangBeforeReply: gate,
    });
    const ac = new AbortController();
    await ctx.runCreate(ac.signal);
    const diag = planReply({
      action: 'dispatch_playbook',
      playbookId: RESTRICTED_READONLY_PLAYBOOK_ID,
    });
    await ctx.runStep(ac.signal, diag, false);
    const running = ctx.execution.execute(
      ctx.execution.work()[0]!,
      1,
      ac.signal,
      () => true,
    );
    await vi.waitFor(() => expect(ctx.calls).toHaveLength(1));
    ctx.setHead(ctx.headA, 'v-a2');
    gate.resolve();
    await running;
    ctx.transitionEvent('pr_attention', 'v-a3', 'CI update');
    await ctx.runStep(ac.signal, diag, false);
    const after = ctx.store.get(ctx.initial.id);
    expect(after.case.state).toBe('awaiting_user');
    expect(after.history.at(-1)?.reason).toBe('dispatch_failed');
    expect(ctx.calls).toHaveLength(1);
    expect(ctx.execution.work()).toEqual([]);
  });

  it('keeps manual review protection when an old dispatch fails after a ready event', async () => {
    const gate = deferred<void>();
    const ctx = await setupExecution({
      terminal: 'error',
      hangBeforeReply: gate,
    });
    const ac = new AbortController();
    await ctx.runCreate(ac.signal);
    await ctx.runStep(
      ac.signal,
      planReply({
        action: 'dispatch_playbook',
        playbookId: RESTRICTED_READONLY_PLAYBOOK_ID,
      }),
      false,
    );
    const running = ctx.execution.execute(
      ctx.execution.work()[0]!,
      1,
      ac.signal,
      () => true,
    );
    await vi.waitFor(() => expect(ctx.calls).toHaveLength(1));
    ctx.transitionEvent('pr_ready_to_merge', 'v-ready', 'PR ready');
    gate.resolve();
    await running;
    const after = ctx.store.get(ctx.initial.id);
    expect(after.case.state).toBe('awaiting_user');
    expect(after.case).not.toHaveProperty('manual');
    expect(after.case.decision).toBeUndefined();
    expect(after.history.at(-2)?.reason).toBe('pr_ready_to_merge');
    expect(after.history.at(-1)?.reason).toBe('dispatch_failed');
    expect(() =>
      ctx.store.decide(after.case.id, {
        revision: after.case.revision,
        choice: 'retry',
      }),
    ).toThrow('409');
    expect(() =>
      ctx.store.decide(after.case.id, {
        revision: after.case.revision,
        decisionId: 'stale-decision',
        choice: 'redirect',
        sessionId: randomUUID(),
      }),
    ).toThrow('409');
  });

  it('settles a pending-checks PR when an actionable review signal remains and the proof is valid', async () => {
    const ctx = await setupExecution();
    const ac = new AbortController();
    await ctx.runCreate(ac.signal);
    ctx.setChecks('pending', true);
    await ctx.runStep(
      ac.signal,
      planReply({
        action: 'dispatch_playbook',
        playbookId: RESTRICTED_READONLY_PLAYBOOK_ID,
      }),
    );
    await ctx.execution.reconcile(ctx.initial.id);
    const after = ctx.store.get(ctx.initial.id);
    expect(after.case.state).toBe('awaiting_user');
    expect(after.history.at(-1)?.reason).toBe('readonly_diagnosis_ready');
    expect(after.case.summary).toContain('src/calc.ts divides by zero');
    expect(ctx.workerPrompts[0]).toContain('changesRequested');
    expect(ctx.workerPrompts[0]).not.toContain('failingCi');

    const quiet = await setupExecution();
    await quiet.runCreate(ac.signal);
    await quiet.runStep(
      ac.signal,
      planReply({
        action: 'dispatch_playbook',
        playbookId: RESTRICTED_READONLY_PLAYBOOK_ID,
      }),
    );
    quiet.setChecks('pending', false);
    await quiet.execution.reconcile(quiet.initial.id);
    expect(quiet.store.get(quiet.initial.id).case.state).toBe('running');
    expect(quiet.store.journal(quiet.initial.id).diagnosedHead).toBeUndefined();
  });

  it('refuses read-only dispatch unless the workspace checkout matches the PR head', async () => {
    const ac = new AbortController();
    const diag = planReply({
      action: 'dispatch_playbook',
      playbookId: RESTRICTED_READONLY_PLAYBOOK_ID,
    });
    const mismatched = await setupExecution();
    await mismatched.runCreate(ac.signal);
    await mismatched.commitWorkspace('B');
    await mismatched.runStep(ac.signal, diag, false);
    await mismatched.execution.execute(
      mismatched.execution.work()[0]!,
      1,
      ac.signal,
      () => true,
    );
    expect(mismatched.calls).toHaveLength(0);
    expect(mismatched.store.get(mismatched.initial.id).case.state).toBe(
      'awaiting_user',
    );
    expect(
      mismatched.store.get(mismatched.initial.id).history.at(-1)?.reason,
    ).toBe('workspace_head_mismatch');
    expect(
      mismatched.store.journal(mismatched.initial.id).diagnosedHead,
    ).toBeUndefined();
    expect(mismatched.execution.work()).toEqual([]);

    const unavailable = await setupExecution();
    await unavailable.runCreate(ac.signal);
    await unavailable.runStep(ac.signal, diag, false);
    const branch = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], {
      cwd: unavailable.f.ws,
      encoding: 'utf8',
    }).trim();
    await rm(join(unavailable.f.ws, '.git', 'refs', 'heads', branch));
    await unavailable.execution.execute(
      unavailable.execution.work()[0]!,
      1,
      ac.signal,
      () => true,
    );
    expect(unavailable.calls).toHaveLength(0);
    expect(
      unavailable.store.get(unavailable.initial.id).history.at(-1)?.reason,
    ).toBe('workspace_head_unavailable');
  });

  it('refuses read-only dispatch for staged or unstaged tracked changes', async () => {
    const ac = new AbortController();
    const diag = planReply({
      action: 'dispatch_playbook',
      playbookId: RESTRICTED_READONLY_PLAYBOOK_ID,
    });
    for (const mode of ['unstaged', 'staged', 'cancelled', 'added'] as const) {
      const ctx = await setupExecution();
      await ctx.runCreate(ac.signal);
      await ctx.runStep(ac.signal, diag, false);
      if (mode === 'unstaged')
        await writeFile(join(ctx.f.ws, 'state.txt'), 'LOCAL_ONLY');
      else {
        const file = mode === 'added' ? 'staged.txt' : 'state.txt';
        await writeFile(join(ctx.f.ws, file), 'LOCAL_ONLY');
        execFileSync('git', ['add', file], { cwd: ctx.f.ws, stdio: 'pipe' });
        if (mode === 'cancelled')
          await writeFile(join(ctx.f.ws, 'state.txt'), 'A');
        if (mode === 'added') await rm(join(ctx.f.ws, file), { force: true });
      }
      await ctx.execution.execute(
        ctx.execution.work()[0]!,
        1,
        ac.signal,
        () => true,
      );
      expect(ctx.calls).toHaveLength(0);
      const after = ctx.store.get(ctx.initial.id);
      expect(after.case.state).toBe('awaiting_user');
      expect(after.history.at(-1)?.reason).toBe('workspace_dirty');
      expect(ctx.store.journal(ctx.initial.id).diagnosedHead).toBeUndefined();
      expect(ctx.execution.work()).toEqual([]);
    }
  });

  it('refuses to record a diagnosis if tracked files change during the turn', async () => {
    const ctx = await setupExecution();
    const ac = new AbortController();
    await ctx.runCreate(ac.signal);
    await ctx.runStep(
      ac.signal,
      planReply({
        action: 'dispatch_playbook',
        playbookId: RESTRICTED_READONLY_PLAYBOOK_ID,
      }),
    );
    await writeFile(join(ctx.f.ws, 'state.txt'), 'LOCAL_ONLY');
    await ctx.execution.reconcile(ctx.initial.id);
    const after = ctx.store.get(ctx.initial.id);
    expect(after.case.state).toBe('awaiting_user');
    expect(after.history.at(-1)?.reason).toBe('workspace_dirty');
    expect(after.case.summary).toBe('CI failed on unit tests');
    expect(ctx.store.journal(ctx.initial.id).diagnosedHead).toBeUndefined();
    expect(ctx.calls).toHaveLength(1);
  });

  it('refuses to record a diagnosis if the workspace head changes during the turn', async () => {
    const ctx = await setupExecution();
    const ac = new AbortController();
    await ctx.runCreate(ac.signal);
    await ctx.runStep(
      ac.signal,
      planReply({
        action: 'dispatch_playbook',
        playbookId: RESTRICTED_READONLY_PLAYBOOK_ID,
      }),
    );
    expect(ctx.workerPrompts[0]).toContain(`at verified commit ${ctx.headA}`);
    expect(ctx.workerPrompts[0]).toContain('failingCi');
    await ctx.commitWorkspace('B');
    await ctx.execution.reconcile(ctx.initial.id);
    const after = ctx.store.get(ctx.initial.id);
    expect(after.case.state).toBe('awaiting_user');
    expect(after.history.at(-1)?.reason).toBe('workspace_head_mismatch');
    expect(after.case.summary).toBe('CI failed on unit tests');
    expect(ctx.store.journal(ctx.initial.id).diagnosedHead).toBeUndefined();
    expect(ctx.calls).toHaveLength(1);
  });

  it('marks an A diagnosis stale when head B arrives before settlement and replans B', async () => {
    const ctx = await setupExecution();
    const ac = new AbortController();
    await ctx.runCreate(ac.signal);
    await ctx.runStep(
      ac.signal,
      planReply({
        action: 'dispatch_playbook',
        playbookId: RESTRICTED_READONLY_PLAYBOOK_ID,
      }),
    );
    const headB = await ctx.commitWorkspace('B');
    ctx.setHead(headB, 'v2');
    const summaryB = ctx.store.get(ctx.initial.id).case.summary;
    expect(summaryB).toBe(`CI failed on ${headB.slice(0, 7)}`);
    expect(ctx.store.journal(ctx.initial.id).review).toBe(true);
    await ctx.execution.reconcile(ctx.initial.id);
    const stale = ctx.store.get(ctx.initial.id);
    expect(stale.case.state).toBe('pending');
    expect(stale.case.summary).toBe(summaryB);
    expect(stale.history.at(-1)?.reason).toBe('readonly_diagnosis_stale');
    expect(ctx.store.journal(ctx.initial.id).review).toBe(true);
    expect(ctx.store.journal(ctx.initial.id).diagnosedHead).toBeUndefined();
    expect(ctx.calls).toHaveLength(1);

    ctx.setAssistantText(
      'Second diagnosis on HEAD_B: lint error in src/bar.ts.',
    );
    await ctx.runStep(
      ac.signal,
      planReply({
        action: 'dispatch_playbook',
        playbookId: RESTRICTED_READONLY_PLAYBOOK_ID,
      }),
    );
    await ctx.execution.reconcile(ctx.initial.id);
    const settled = ctx.store.get(ctx.initial.id);
    expect(settled.case.state).toBe('awaiting_user');
    expect(settled.case.summary).toContain('Second diagnosis on HEAD_B');
    expect(ctx.store.journal(ctx.initial.id).diagnosedHead).toBe(headB);
    expect(ctx.workerPrompts[1]).toContain(`at verified commit ${headB}`);
    expect(ctx.calls).toHaveLength(2);
  });

  it('keeps a ready-updated diagnosis reviewable until the new head passes checks', async () => {
    const ctx = await setupExecution();
    const ac = new AbortController();
    await ctx.runCreate(ac.signal);
    await ctx.runStep(
      ac.signal,
      planReply({
        action: 'dispatch_playbook',
        playbookId: RESTRICTED_READONLY_PLAYBOOK_ID,
      }),
    );
    const headB = await ctx.commitWorkspace('B');
    ctx.setHead(headB, 'v2');
    ctx.transitionEvent('pr_ready_to_merge', 'v3', 'PR #42 ready');
    ctx.setChecks('pending', false);
    await ctx.execution.reconcile(ctx.initial.id);
    expect(ctx.store.get(ctx.initial.id).case.state).toBe('running');
    expect(ctx.store.journal(ctx.initial.id).diagnosedHead).toBeUndefined();

    ctx.setChecks('passed', false);
    ctx.transitionEvent('pr_ready_to_merge', 'v3', 'PR #42 ready');
    await ctx.execution.reconcile(ctx.initial.id);
    expect(ctx.store.get(ctx.initial.id).case.state).toBe('completed');
    expect(ctx.store.journal(ctx.initial.id).diagnosedHead).toBeUndefined();
    expect(ctx.calls).toHaveLength(1);
  });

  it('moves a read-only diagnosis to manual handling when the PR merges before settlement', async () => {
    const ctx = await setupExecution();
    const ac = new AbortController();
    await ctx.runCreate(ac.signal);
    await ctx.runStep(
      ac.signal,
      planReply({
        action: 'dispatch_playbook',
        playbookId: RESTRICTED_READONLY_PLAYBOOK_ID,
      }),
    );
    ctx.transitionEvent('pr_merged_cleanup', 'v-merged', 'PR #42 merged');
    await ctx.execution.reconcile(ctx.initial.id);
    const after = ctx.store.get(ctx.initial.id);
    expect(after.case.state).toBe('awaiting_user');
    expect(after.case).not.toHaveProperty('manual');
    expect(after.case.decision).toBeUndefined();
    expect(after.history.at(-1)?.reason).toBe('pr_merged_before_verification');
    expect(() =>
      ctx.store.decide(after.case.id, {
        revision: after.case.revision,
        choice: 'retry',
      }),
    ).toThrow('409');
    expect(after.case.summary).toBe('PR #42 merged');
    expect(ctx.store.journal(ctx.initial.id).diagnosedHead).toBeUndefined();
    expect(ctx.execution.work()).toEqual([]);
    const restarted = ctx.makeStore();
    await ctx
      .makeExecution(
        restarted,
        createInboxRestrictedAdmission({
          registry: ctx.f.registry,
          stateDir: ctx.f.stateDir,
        }),
      )
      .reconcile(ctx.initial.id);
    expect(restarted.get(ctx.initial.id).case.state).toBe('awaiting_user');
    expect(ctx.calls).toHaveLength(1);
  });

  it('moves a read-only diagnosis to manual handling when the PR is confirmed closed', async () => {
    const ctx = await setupExecution();
    const ac = new AbortController();
    await ctx.runCreate(ac.signal);
    await ctx.runStep(
      ac.signal,
      planReply({
        action: 'dispatch_playbook',
        playbookId: RESTRICTED_READONLY_PLAYBOOK_ID,
      }),
    );
    ctx.setClosed();
    await ctx.execution.reconcile(ctx.initial.id);
    const after = ctx.store.get(ctx.initial.id);
    expect(after.case.state).toBe('awaiting_user');
    expect(after.case).not.toHaveProperty('manual');
    expect(after.case.decision).toBeUndefined();
    expect(after.history.at(-1)?.reason).toBe('pr_closed_before_verification');
    expect(() =>
      ctx.store.decide(after.case.id, {
        revision: after.case.revision,
        choice: 'retry',
      }),
    ).toThrow('409');
    expect(after.case.summary).toBe('CI failed on unit tests');
    expect(ctx.store.journal(ctx.initial.id).diagnosedHead).toBeUndefined();
    expect(ctx.execution.work()).toEqual([]);
    expect(ctx.calls).toHaveLength(1);
    const closedRef = after.case.eventRefs.at(-1)!;
    expect(
      ctx.store.resolveByEventRefs(
        new Map([[closedRef.id, closedRef.version]]),
        'pr_attention_resolved',
      ),
    ).toEqual([]);
    expect(ctx.store.get(ctx.initial.id).case.state).toBe('awaiting_user');
    const restarted = ctx.makeStore();
    await ctx
      .makeExecution(
        restarted,
        createInboxRestrictedAdmission({
          registry: ctx.f.registry,
          stateDir: ctx.f.stateDir,
        }),
      )
      .reconcile(ctx.initial.id);
    expect(restarted.get(ctx.initial.id).case.state).toBe('awaiting_user');
    expect(
      restarted.resolveByEventRefs(
        new Map([[closedRef.id, closedRef.version]]),
        'pr_attention_resolved',
      ),
    ).toEqual([]);
    expect(restarted.get(ctx.initial.id).case.state).toBe('awaiting_user');
    expect(restarted.get(ctx.initial.id).history.at(-1)?.reason).toBe(
      'pr_closed_before_verification',
    );
  });

  it('completes a ready case directly when no policy authorizes archive', async () => {
    const ctx = await setupExecution();
    const ac = new AbortController();
    Object.assign(ctx.settings.session, {
      archive: 'on_completion',
      archiveDelayMinutes: 0,
    });
    await ctx.runCreate(ac.signal);
    await ctx.runStep(
      ac.signal,
      planReply({
        action: 'dispatch_playbook',
        playbookId: RESTRICTED_READONLY_PLAYBOOK_ID,
      }),
    );
    ctx.transitionEvent('pr_ready_to_merge', 'v-ready', 'PR #42 ready');
    ctx.setChecks('passed', false);
    await ctx.execution.reconcile(ctx.initial.id);
    expect(ctx.store.get(ctx.initial.id).case.state).toBe('completed');
    expect(ctx.store.journal(ctx.initial.id).verified).toBeUndefined();
  });

  it('keeps the real PR binding and completes a verified archive-review case when archive is ineligible', async () => {
    const ctx = await setupExecution();
    const ac = new AbortController();
    Object.assign(ctx.settings.session, {
      archive: 'on_completion',
      archiveDelayMinutes: 0,
    });
    const policy = ctx.settings.policies[0]!;
    policy.eventKinds = ['pr_attention', 'pr_ready_to_merge'];
    policy.allowedActions = [...policy.allowedActions, 'archive_session'];
    const createdSession = await ctx.runCreate(ac.signal);
    const createdRow = ctx.f.sessions.find(
      (session) => session.sessionId === createdSession,
    );
    expect(createdRow).toBeTruthy();
    expect(createdRow!.prs ?? []).toEqual([]);
    expect(
      ctx.f.sessions.some(
        (session) =>
          session.sessionId !== createdSession &&
          session.prs?.some((pr) => pr.url === gh(42)),
      ),
    ).toBe(true);
    await ctx.runStep(
      ac.signal,
      planReply({
        action: 'dispatch_playbook',
        playbookId: RESTRICTED_READONLY_PLAYBOOK_ID,
      }),
    );
    ctx.transitionEvent('pr_ready_to_merge', 'v-ready', 'PR #42 ready');
    ctx.setChecks('passed', false);
    await ctx.execution.reconcile(ctx.initial.id);
    const pendingDetail = ctx.store.get(ctx.initial.id);
    expect(pendingDetail.case.state).toBe('pending');
    expect(pendingDetail.history.at(-1)?.reason).toBe('archive_review');
    expect(ctx.store.journal(ctx.initial.id).verified?.head).toBe(ctx.headA);

    let completePrompt = '';
    await ctx.runStep(ac.signal, (prompt) => {
      completePrompt = prompt;
      return planReply({ action: 'complete_case' });
    });
    expect(completePrompt).toContain('"action":"complete_case"');
    expect(completePrompt).not.toContain('"action":"archive_session"');
    expect(ctx.archiveCalls).toHaveLength(0);
    expect(ctx.store.get(ctx.initial.id).case.state).toBe('completed');
  });
});
