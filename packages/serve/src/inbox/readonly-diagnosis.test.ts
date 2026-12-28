/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import {
  link,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createWorkspaceRuntimeSessionService,
  runWithWorkspaceRuntimeStorage,
} from '../workspace-runtime-storage.js';
import { supportsInboxPlaybook } from './case-plan.js';
import { CaseError, createInboxCaseStore } from './case-store.js';
import { deferred, mkEv, mkSum, prEv } from './inbox-fixtures.test-helper.js';
import { MANUAL_INBOX_PLAYBOOK_IDS } from './plan.js';
import {
  MAX_READONLY_DIAGNOSIS_SUMMARY_CHARS,
  READONLY_DIAGNOSIS_FALLBACK_SUMMARY,
  readVerifiedReadOnlyDiagnosisSummary,
  sanitizeReadOnlyDiagnosisSummary,
} from './readonly-diagnosis.js';
import { createInboxRestrictedAdmission } from './restricted-admission.js';
import type { RestrictedThreadConnection } from './restricted-thread.js';
import { createRuntimeFixture } from './restricted-runtime.test-helper.js';

const HEAD_A = 'a'.repeat(40);
const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function writeTurnTranscript(
  rt: Parameters<typeof createWorkspaceRuntimeSessionService>[0],
  sessionId: string,
  entry: {
    promptId: string;
    turnId: string;
    assistantText?: string;
    thoughtText?: string;
    resultText?: string;
    terminal?: 'completed' | 'error' | 'cancelled';
  },
) {
  const transcriptPath = runWithWorkspaceRuntimeStorage(rt, () =>
    createWorkspaceRuntimeSessionService(rt).getSessionTranscriptPath(
      sessionId,
    ),
  );
  const userUuid = randomUUID();
  const assistantUuid = randomUUID();
  const lines: string[] = [];
  if (entry.assistantText !== undefined) {
    lines.push(
      JSON.stringify({
        uuid: userUuid,
        parentUuid: null,
        sessionId,
        cwd: rt.workspaceCwd,
        type: 'user',
        promptId: entry.turnId,
        message: { role: 'user', parts: [{ text: 'Diagnose PR #42' }] },
      }),
    );
    const parts: Array<{ text: string; thought?: boolean }> = [];
    if (entry.thoughtText)
      parts.push({ text: entry.thoughtText, thought: true });
    parts.push({ text: entry.assistantText });
    lines.push(
      JSON.stringify({
        uuid: assistantUuid,
        parentUuid: userUuid,
        sessionId,
        cwd: rt.workspaceCwd,
        type: 'assistant',
        message: { role: 'model', parts },
      }),
    );
  }
  const state = entry.terminal ?? 'completed';
  lines.push(
    JSON.stringify({
      uuid: randomUUID(),
      parentUuid: entry.assistantText !== undefined ? assistantUuid : null,
      sessionId,
      cwd: rt.workspaceCwd,
      type: 'system',
      subtype: 'turn_result',
      promptId: entry.turnId,
      systemPayload: {
        promptId: entry.promptId,
        state,
        ...(state === 'completed' ? { stopReason: 'end_turn' } : {}),
        ...(entry.resultText !== undefined
          ? { resultText: entry.resultText }
          : {}),
        endedAt: Date.now(),
      },
    }),
  );
  await writeFile(transcriptPath, `${lines.join('\n')}\n`, { flag: 'a' });
}

async function createTurnFixture(
  hooks: {
    getTerminal?: () => 'completed' | 'error' | 'cancelled';
    getText?: () => string;
    onRpc?: (params: Record<string, unknown>) => Promise<void> | void;
  } = {},
) {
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
        `${JSON.stringify({
          uuid: randomUUID(),
          parentUuid: null,
          sessionId,
          cwd: runtime.workspaceCwd,
          type: 'system',
          subtype: 'session_source',
          systemPayload: { sourceType: 'inbox-agent', sourceId },
        })}\n`,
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
      const exited = new Promise<void>((resolve) => {
        resolveExit = resolve;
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
                _method: string,
                params: Record<string, unknown>,
              ) => {
                busy = true;
                await hooks.onRpc?.(params);
                const promptId = String(params['promptId']);
                const turnId = `turn-${randomUUID().slice(0, 8)}`;
                const terminal = hooks.getTerminal?.() ?? 'completed';
                await writeTurnTranscript(runtime, sessionId, {
                  promptId,
                  turnId,
                  terminal,
                  ...(terminal === 'completed'
                    ? { assistantText: hooks.getText?.() ?? 'Diagnosis ready.' }
                    : {}),
                });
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
  const admission = createInboxRestrictedAdmission({
    registry: f.registry,
    stateDir: f.stateDir,
    supportsCreate: f.runtime.canCreate,
    createThread: f.runtime.createThread,
    supportsReadOnlyDispatch: f.runtime.canRunReadOnly,
    dispatchReadOnly: f.runtime.runReadOnlyTurn,
    lookupReadOnly: f.runtime.lookupReadOnlyTurn,
  });
  return { f, admission };
}

describe('diagnose_pr_readonly playbook matching & legacy plan isolation', () => {
  it('matches all four actionable pr_attention signals and stays absent from legacy manual plan.ts', () => {
    expect(MANUAL_INBOX_PLAYBOOK_IDS).not.toContain('diagnose_pr_readonly');
    const prFact = (
      role: 'create' | 'review',
      signal:
        | 'failingCi'
        | 'conflict'
        | 'changesRequested'
        | 'unresolvedThreads'
        | 'behind',
    ) => ({
      event: {
        id: 'e1',
        version: 'v1',
        kind: 'pr_attention' as const,
        workspaceId: 'ws-a',
        sessionId: 'dev-1',
        summary: 'PR needs attention',
        occurredAt: 1,
      },
      evidence: prEv('dev-1', 'e1', { role, signal }, { workspaceId: 'ws-a' }),
    });
    for (const signal of [
      'failingCi',
      'conflict',
      'changesRequested',
      'unresolvedThreads',
    ] as const) {
      expect(
        supportsInboxPlaybook(prFact('create', signal), 'diagnose_pr_readonly'),
      ).toBe(true);
    }
    expect(
      supportsInboxPlaybook(prFact('create', 'behind'), 'diagnose_pr_readonly'),
    ).toBe(false);
    expect(
      supportsInboxPlaybook(
        prFact('review', 'failingCi'),
        'diagnose_pr_readonly',
      ),
    ).toBe(false);
    expect(
      supportsInboxPlaybook(
        {
          event: {
            id: 'e1',
            version: 'v1',
            kind: 'turn_errored',
            workspaceId: 'ws-a',
            sessionId: 'dev-1',
            summary: 'err',
            occurredAt: 1,
          },
          evidence: mkEv({ workspaceId: 'ws-a', sessionId: 'dev-1' }),
        },
        'diagnose_pr_readonly',
      ),
    ).toBe(false);
  });
});

describe('restricted supports matrix & admission/lookup boundaries', () => {
  it('enforces least-privilege supports matrix across playbooks, sessions, busy, revocation, model drift, and closing', async () => {
    const turnGate = deferred<void>();
    const turnEntered = deferred<void>();
    const { f, admission } = await createTurnFixture({
      getText: () => 'Root cause in src/app.ts: missing guard.',
      onRpc: async () => {
        turnEntered.resolve();
        await turnGate.promise;
      },
    });
    const checkSupport = (sid: string, pb?: string) =>
      admission.supports(f.workspaceId, 'dispatch_playbook', sid, pb);

    const devSession = randomUUID();
    f.sessions.push(mkSum({ sessionId: devSession, workspaceCwd: f.ws }));
    expect(checkSupport(devSession, 'diagnose_pr_readonly')).toBe(false);
    expect(
      admission.supports(f.workspaceId, 'resume_session', devSession),
    ).toBe(false);

    const { sessionId: sid } = await admission.admit(f.makeOp());
    expect(checkSupport(sid, 'diagnose_pr_readonly')).toBe(true);
    for (const pb of [
      undefined,
      'maintain_pr',
      'investigate_pr_ci',
      'address_pr_review',
      'resolve_pr_conflict',
      'post_merge_worktree_cleanup',
      'retry_transient_error',
      'summarize_sub_session',
      'unknown_playbook',
    ]) {
      expect(checkSupport(sid, pb)).toBe(false);
    }
    expect(admission.supports(f.workspaceId, 'resume_session', sid)).toBe(
      false,
    );

    const key = randomUUID();
    const runningTurn = admission.admit({
      action: 'dispatch_playbook',
      workspaceId: f.workspaceId,
      sessionId: sid,
      caseId: randomUUID(),
      decisionId: randomUUID(),
      key,
      head: HEAD_A,
      prNumber: 42,
      playbookId: 'diagnose_pr_readonly',
      prompt: 'Inspect repo read-only.',
      assertCurrent: () => {},
    });
    await turnEntered.promise;
    expect(checkSupport(sid, 'diagnose_pr_readonly')).toBe(false);
    expect(await admission.lookup(f.workspaceId, key)).toBeUndefined();

    turnGate.resolve();
    const proof = await runningTurn;
    expect(proof.ceiling).toBe('read-only-workspace');
    expect(proof.turnId).toBeTruthy();
    expect(proof.promptId).toBeTruthy();
    expect(proof.promptId).not.toBe(proof.turnId);
    expect(await admission.lookup(f.workspaceId, key)).toEqual(proof);
    expect(checkSupport(sid, 'diagnose_pr_readonly')).toBe(true);

    const baseSettings = f.getAgentSettings();
    for (const revoked of [
      { ...baseSettings, mode: 'off' as const },
      { ...baseSettings, workspaceIds: [] },
      {
        ...baseSettings,
        session: { ...baseSettings.session, useWorktree: true },
      },
      { ...baseSettings, executionModelServiceId: 'other' },
    ]) {
      f.setAgentSettings(revoked);
      expect(checkSupport(sid, 'diagnose_pr_readonly')).toBe(false);
    }
    f.setAgentSettings(baseSettings);
    expect(checkSupport(sid, 'diagnose_pr_readonly')).toBe(true);

    f.setEnv({ INBOX_KEY: 'sk-drifted' });
    expect(checkSupport(sid, 'diagnose_pr_readonly')).toBe(false);
    f.setEnv({ INBOX_KEY: 'sk-user-only' });
    expect(checkSupport(sid, 'diagnose_pr_readonly')).toBe(true);

    f.setClosing(true);
    expect(checkSupport(sid, 'diagnose_pr_readonly')).toBe(false);
    f.setClosing(false);

    await f.runtime.closeThread(sid);
    expect(checkSupport(sid, 'diagnose_pr_readonly')).toBe(false);
    expect(await admission.lookup(f.workspaceId, key)).toEqual(proof);
  });

  it('rechecks authorization after the read-only RPC before issuing a receipt', async () => {
    const turnGate = deferred<void>();
    const turnEntered = deferred<void>();
    const { f, admission } = await createTurnFixture({
      onRpc: async () => {
        turnEntered.resolve();
        await turnGate.promise;
      },
    });
    const { sessionId } = await admission.admit(f.makeOp());
    const caseId = randomUUID();
    const decisionId = randomUUID();
    const key = randomUUID();
    const pending = admission.admit({
      action: 'dispatch_playbook',
      workspaceId: f.workspaceId,
      sessionId,
      caseId,
      decisionId,
      key,
      head: HEAD_A,
      prNumber: 42,
      playbookId: 'diagnose_pr_readonly',
      prompt: 'Inspect repo read-only.',
      assertCurrent: () => {},
    });
    await turnEntered.promise;
    f.setClosing(true);
    turnGate.resolve();
    await expect(pending).rejects.toThrow(
      'Restricted Inbox admission unavailable',
    );
    expect(await admission.lookup(f.workspaceId, key)).toMatchObject({
      caseId,
      decisionId,
    });
  });

  it('rejects non-readonly playbooks in admit and returns undefined for error/cancelled/deny-all-tools turns in lookup', async () => {
    let nextTerminal: 'completed' | 'error' | 'cancelled' = 'error';
    const { f, admission } = await createTurnFixture({
      getTerminal: () => nextTerminal,
    });
    const { sessionId: sid } = await admission.admit(f.makeOp());

    await expect(
      admission.admit({
        action: 'dispatch_playbook',
        workspaceId: f.workspaceId,
        sessionId: sid,
        caseId: randomUUID(),
        decisionId: randomUUID(),
        key: randomUUID(),
        head: HEAD_A,
        prNumber: 42,
        playbookId: 'maintain_pr',
        prompt: 'Maintain PR',
        assertCurrent: () => {},
      }),
    ).rejects.toThrow();

    for (const terminal of ['error', 'cancelled'] as const) {
      nextTerminal = terminal;
      const key = randomUUID();
      await expect(
        admission.admit({
          action: 'dispatch_playbook',
          workspaceId: f.workspaceId,
          sessionId: sid,
          caseId: randomUUID(),
          decisionId: randomUUID(),
          key,
          head: HEAD_A,
          prNumber: 42,
          playbookId: 'diagnose_pr_readonly',
          prompt: 'Diagnose PR #42',
          assertCurrent: () => {},
        }),
      ).rejects.toThrow();
      expect(await admission.lookup(f.workspaceId, key)).toBeUndefined();
    }

    const denyKey = randomUUID();
    nextTerminal = 'completed';
    await f.runtime.runToolFreeTurn(
      {
        workspaceId: f.workspaceId,
        sessionId: sid,
        key: denyKey,
        caseId: randomUUID(),
        decisionId: randomUUID(),
        action: 'dispatch_playbook',
      },
      'tool-free prompt',
      () => {},
    );
    expect(await admission.lookup(f.workspaceId, denyKey)).toBeUndefined();
  });
});

describe('transcript summary reader & case-store backward compatibility', () => {
  it('sanitizes control characters, truncates safely at 512 code points, and falls back on tampered/missing transcripts', async () => {
    const f = await createRuntimeFixture();
    dirs.push(f.base);

    expect(sanitizeReadOnlyDiagnosisSummary(' \x00\x07line1\n\tline2\r ')).toBe(
      'line1 line2',
    );
    expect(sanitizeReadOnlyDiagnosisSummary('a\u202eb\u200b')).toBe('a b');
    expect(sanitizeReadOnlyDiagnosisSummary('\u2066\u2069')).toBe(
      READONLY_DIAGNOSIS_FALLBACK_SUMMARY,
    );
    expect(sanitizeReadOnlyDiagnosisSummary('   \n\t  ')).toBe(
      READONLY_DIAGNOSIS_FALLBACK_SUMMARY,
    );
    const truncated = sanitizeReadOnlyDiagnosisSummary('😀'.repeat(520));
    expect(Array.from(truncated)).toHaveLength(
      MAX_READONLY_DIAGNOSIS_SUMMARY_CHARS,
    );
    expect(truncated.endsWith('…')).toBe(true);

    const sid = randomUUID();
    const promptId = randomUUID();
    const turnId = `turn-${randomUUID().slice(0, 8)}`;
    await writeTurnTranscript(f.rt, sid, {
      promptId,
      turnId,
      thoughtText: 'secret chain of thought',
      assistantText: 'Root cause:\tmissing null check\nin src/foo.ts:12',
    });
    expect(
      readVerifiedReadOnlyDiagnosisSummary(f.rt, {
        sessionId: sid,
        promptId,
        turnId,
      }),
    ).toBe('Root cause: missing null check in src/foo.ts:12');
    expect(
      readVerifiedReadOnlyDiagnosisSummary(f.rt, {
        sessionId: sid,
        promptId: randomUUID(),
        turnId,
      }),
    ).toBe(READONLY_DIAGNOSIS_FALLBACK_SUMMARY);

    const fallbackSid = randomUUID();
    const fallbackPromptId = randomUUID();
    const fallbackTurnId = `turn-${randomUUID().slice(0, 8)}`;
    await writeTurnTranscript(f.rt, fallbackSid, {
      promptId: fallbackPromptId,
      turnId: fallbackTurnId,
      resultText: 'Fallback\tresult\u202e\u200b text',
    });
    expect(
      readVerifiedReadOnlyDiagnosisSummary(f.rt, {
        sessionId: fallbackSid,
        promptId: fallbackPromptId,
        turnId: fallbackTurnId,
      }),
    ).toBe('Fallback result text');

    if (process.platform !== 'win32') {
      const linkSid = randomUUID();
      const linkPath = runWithWorkspaceRuntimeStorage(f.rt, () =>
        createWorkspaceRuntimeSessionService(f.rt).getSessionTranscriptPath(
          linkSid,
        ),
      );
      const targetPath = join(f.base, 'outside.jsonl');
      await writeFile(targetPath, '{"type":"system"}\n');
      await symlink(targetPath, linkPath);
      await writeTurnTranscript(f.rt, linkSid, {
        promptId,
        turnId,
        assistantText: 'must not follow symlink',
      });
      expect(
        readVerifiedReadOnlyDiagnosisSummary(f.rt, {
          sessionId: linkSid,
          promptId,
          turnId,
        }),
      ).toBe(READONLY_DIAGNOSIS_FALLBACK_SUMMARY);

      const hardSid = randomUUID();
      const hardPromptId = randomUUID();
      const hardTurnId = `turn-${randomUUID().slice(0, 8)}`;
      await writeTurnTranscript(f.rt, hardSid, {
        promptId: hardPromptId,
        turnId: hardTurnId,
        assistantText: 'must not read hardlinked transcript',
      });
      const hardPath = runWithWorkspaceRuntimeStorage(f.rt, () =>
        createWorkspaceRuntimeSessionService(f.rt).getSessionTranscriptPath(
          hardSid,
        ),
      );
      await link(hardPath, join(f.base, 'hardlink.jsonl'));
      expect(
        readVerifiedReadOnlyDiagnosisSummary(f.rt, {
          sessionId: hardSid,
          promptId: hardPromptId,
          turnId: hardTurnId,
        }),
      ).toBe(READONLY_DIAGNOSIS_FALLBACK_SUMMARY);
    }

    const overSid = randomUUID();
    const overPromptId = randomUUID();
    const overTurnId = `turn-${randomUUID().slice(0, 8)}`;
    await writeTurnTranscript(f.rt, overSid, {
      promptId: overPromptId,
      turnId: overTurnId,
      assistantText: 'must not read oversized transcript',
    });
    const overPath = runWithWorkspaceRuntimeStorage(f.rt, () =>
      createWorkspaceRuntimeSessionService(f.rt).getSessionTranscriptPath(
        overSid,
      ),
    );
    const validOver = await readFile(overPath, 'utf8');
    await writeFile(overPath, `${' '.repeat(4 * 1024 * 1024)}${validOver}`);
    expect(
      readVerifiedReadOnlyDiagnosisSummary(f.rt, {
        sessionId: overSid,
        promptId: overPromptId,
        turnId: overTurnId,
      }),
    ).toBe(READONLY_DIAGNOSIS_FALLBACK_SUMMARY);

    const nulSid = randomUUID();
    const nulPromptId = randomUUID();
    const nulTurnId = `turn-${randomUUID().slice(0, 8)}`;
    await writeTurnTranscript(f.rt, nulSid, {
      promptId: nulPromptId,
      turnId: nulTurnId,
      assistantText: 'must not read transcript with NUL',
    });
    const nulPath = runWithWorkspaceRuntimeStorage(f.rt, () =>
      createWorkspaceRuntimeSessionService(f.rt).getSessionTranscriptPath(
        nulSid,
      ),
    );
    const validNul = await readFile(nulPath, 'utf8');
    await writeFile(nulPath, `${validNul}\0`);
    expect(
      readVerifiedReadOnlyDiagnosisSummary(f.rt, {
        sessionId: nulSid,
        promptId: nulPromptId,
        turnId: nulTurnId,
      }),
    ).toBe(READONLY_DIAGNOSIS_FALLBACK_SUMMARY);
  });

  it('loads legacy cases.json without playbookId/head/diagnosedHead and enforces recordReadOnlyDiagnosis invariants', async () => {
    const f = await createRuntimeFixture();
    dirs.push(f.base);
    const storeFile = join(f.stateDir, 'legacy.cases');
    await mkdir(f.stateDir, { recursive: true });
    const caseId = randomUUID();
    const legacy = [
      {
        evidence: { head: HEAD_A, threads: [], signals: ['failingCi'] },
        case: {
          id: caseId,
          correlationKey: JSON.stringify([
            f.workspaceId,
            'pr',
            'github.com/org/repo',
            42,
          ]),
          workspaceId: f.workspaceId,
          eventRefs: [{ id: 'ev-1', version: 'v1' }],
          sessionId: randomUUID(),
          policyIds: ['p1'],
          state: 'verifying',
          title: 'PR #42 CI failed',
          summary: 'initial summary',
          revision: 5,
          attempts: 1,
          createdAt: 100,
          updatedAt: 200,
        },
        seen: [{ id: 'ev-1', version: 'v1' }],
        history: [{ at: 100, state: 'pending', reason: 'created' }],
        feedback: [],
        intents: [
          {
            key: randomUUID(),
            decisionId: randomUUID(),
            action: 'dispatch_playbook',
            target: randomUUID(),
            receipt: {
              id: randomUUID(),
              sessionId: randomUUID(),
              turnId: 'turn-legacy',
            },
          },
        ],
        review: false,
      },
    ];
    await writeFile(storeFile, JSON.stringify(legacy), { mode: 0o600 });

    const store = createInboxCaseStore({
      file: storeFile,
      visible: () => true,
      settingsRevision: () => 1,
      canRedirect: () => true,
    });
    expect(store.get(caseId).case.title).toBe('PR #42 CI failed');
    expect(store.journal(caseId).diagnosedHead).toBeUndefined();
    expect(() =>
      store.recordReadOnlyDiagnosis(caseId, 5, HEAD_A, 'summary'),
    ).toThrow(CaseError);
  });
});
