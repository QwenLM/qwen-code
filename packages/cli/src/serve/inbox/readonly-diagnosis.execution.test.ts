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
const HEAD_B = 'b'.repeat(40);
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
  opts: { head?: string; checks?: 'failed' | 'passed' } = {},
): InboxPrSnapshot {
  const head = opts.head ?? HEAD_A;
  const checks = opts.checks ?? 'failed';
  return {
    workspaceId,
    repository: 'github.com/org/repo',
    number: 42,
    head,
    checksHead: head,
    checks,
    conflict: false,
    behind: false,
    changesRequested: false,
    threads: [],
    complete: true,
    coveredRefs: [event],
    facts: [
      {
        event: {
          id: event.id,
          version: event.version,
          kind: 'pr_attention',
          workspaceId,
          sessionId: devSessionId,
          summary: 'PR #42 needs attention',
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
            signal: checks === 'failed' ? 'failingCi' : undefined,
          },
          { workspaceId },
        ),
      },
    ],
  };
}

async function setupExecution(
  opts: {
    terminal?: 'completed' | 'error';
    hangBeforeReply?: ReturnType<typeof deferred<void>>;
  } = {},
) {
  const devSession = randomUUID();
  let assistantText =
    'Root cause: src/calc.ts divides by zero when count=0. Minimal fix: guard count === 0 before dividing.';
  const terminal: 'completed' | 'error' = opts.terminal ?? 'completed';
  let checks: 'failed' | 'passed' = 'failed';
  let head = HEAD_A;
  let eventRef = { id: 'ev-1', version: 'v1' };
  const calls: string[] = [];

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
    effectiveEnv: { HOME: f.base, QWEN_HOME: f.base },
  });
  execFileSync('git', ['init'], { cwd: f.ws, stdio: 'pipe' });
  execFileSync(
    'git',
    ['remote', 'add', 'origin', 'https://github.com/org/repo.git'],
    { cwd: f.ws, stdio: 'pipe' },
  );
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
  const executorPartial: Pick<
    InboxExecutionDeps['executor'],
    'withTargetLock' | 'archiveProof'
  > = {
    withTargetLock: async (_w, _t, _d, fn) => {
      await fn(vi.fn());
      return true;
    },
    archiveProof: () => undefined,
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
        makeSnapshot(f.workspaceId, devSession, eventRef, { head, checks }),
      result: () =>
        makeSnapshot(f.workspaceId, devSession, eventRef, { head, checks }),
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

  return {
    f,
    store,
    makeStore,
    admission,
    execution,
    makeExecution,
    initial,
    calls,
    runStep,
    runCreate,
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
    setChecks: (next: 'failed' | 'passed') => {
      checks = next;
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
    expect(ctx.store.journal(ctx.initial.id).diagnosedHead).toBe(HEAD_A);
    expect(ctx.execution.work()).toEqual([]);

    // Same head retry must not offer diagnose_pr_readonly again
    ctx.store.retry(ctx.initial.id, afterDiag.case.revision);
    await ctx.runStep(
      ac.signal,
      (p) => {
        expect(p).not.toContain('diagnose_pr_readonly');
        expect(p).not.toContain('maintain_pr');
        return planReply({ action: 'escalate_human' });
      },
      false,
    );
    expect(ctx.store.get(ctx.initial.id).case.state).toBe('awaiting_user');
    expect(ctx.calls).toHaveLength(1);

    // New commit head (HEAD_B) allows a fresh read-only diagnosis
    ctx.setAssistantText(
      'Second diagnosis on HEAD_B: lint error in src/bar.ts.',
    );
    ctx.setHead(HEAD_B, 'v2');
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
    expect(ctx.store.journal(ctx.initial.id).diagnosedHead).toBe(HEAD_B);
    expect(ctx.calls).toHaveLength(2);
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
      head: HEAD_A,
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

    // B: terminal='error' -> awaiting_user, zero retries, no readonly_diagnosis_ready
    const errCtx = await setupExecution({ terminal: 'error' });
    await errCtx.runCreate(ac.signal);
    await errCtx.runStep(ac.signal, diagReply);
    expect(errCtx.store.get(errCtx.initial.id).case.state).toBe(
      'awaiting_user',
    );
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
      head: HEAD_A,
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
  });
});
