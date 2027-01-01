/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { SessionPrInfo } from '@qwen-code/acp-bridge/bridgeTypes';
import { createInboxCaseExecution } from './case-execution.js';
import { createInboxCaseStore } from './case-store.js';
import { startInbox } from './collector.js';
import * as model from './conversation-model.js';
import { startDaemonInboxAgent } from './daemon-agent.js';
import { createInboxActionExecutor } from './executor.js';
import { gh, listenForInboxTest, mkSum } from './inbox-fixtures.test-helper.js';
import type { InboxRestrictedRuntimeDeps } from './restricted-runtime.js';
import {
  createRuntimeFixture,
  validAgentSettings,
  validUserSettings,
} from './restricted-runtime.test-helper.js';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function createReconcileFixture() {
  const f = await createRuntimeFixture();
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: f.ws, stdio: 'pipe' });
  git('init');
  git('remote', 'add', 'origin', 'https://github.com/org/repo.git');
  const store = createInboxCaseStore({
    file: join(f.base, 'cases.json'),
    settingsRevision: () => 1,
    visible: () => true,
    canRedirect: () => false,
  });
  const settings = validAgentSettings(f.workspaceId, {
    policies: [
      {
        id: 'p',
        name: 'PR',
        enabled: true,
        workspaceIds: [f.workspaceId],
        eventKinds: ['pr_attention'],
        instructions: '',
        mode: 'automatic',
        allowedActions: ['create_session', 'defer', 'escalate_human'],
        allowedPlaybooks: [],
      },
    ],
  });
  f.setAgentSettings(settings);
  store.ingest({
    workspaceId: f.workspaceId,
    source: { repository: 'github.com/org/repo', pr: 7 },
    title: 'PR #7',
    summary: 'failing CI',
    event: { id: 'ev-1', version: '1' },
  });
  const c0 = store.list().items[0]!;
  const analyzing = store.analyze(c0.id, c0.revision);
  const ready = store.propose(
    c0.id,
    analyzing.revision,
    {
      settingsRevision: 1,
      action: 'create_session',
      reason: 'create',
      expectedOutcome: 'bound',
    },
    ['p'],
    'automatic',
    { head: 'a'.repeat(40), threads: [], signals: ['failingCi'] },
  );
  const sessionId = randomUUID();
  const reserved = store.reserve(
    c0.id,
    ready.revision,
    ready.decision!.id,
    sessionId,
    false,
  );
  store.recoverInterrupted(c0.id);
  const executor = createInboxActionExecutor({
    auditFilePath: join(f.base, 'audit.json'),
    getTrustedRuntime: () => f.rt,
    isEventVersionCurrent: () => true,
    isSessionIdle: () => true,
    hasActivePrWatch: async () => false,
    archiveSession: async () => ({ ok: true }),
    unarchiveSession: async () => ({ ok: true }),
    dispatchPrompt: async () => ({ ok: true }),
  });
  const execution = createInboxCaseExecution({
    registry: f.registry,
    executor,
    store,
    service: {
      current: () => ({
        revision: 1,
        settings,
        workspaceIds: [f.workspaceId],
        modelServiceIds: [settings.modelServiceId!],
      }),
    },
    model: () => undefined,
    restricted: f.admission,
    targetCurrent: () => true,
    snapshot: () => undefined,
    result: () => undefined,
  });
  return { f, store, execution, caseId: c0.id, sessionId, reserved, ready };
}

describe('restart reconciliation and default daemon-agent integration', () => {
  it('safely reconciles a committed create_session receipt after daemon restart without live owner and avoids duplicate creation', async () => {
    const { f, store, execution, caseId, sessionId, reserved, ready } =
      await createReconcileFixture();
    await f.admission.admit({
      workspaceId: f.workspaceId,
      key: reserved.key,
      runtime: f.rt,
      cwd: f.ws,
      sessionScope: 'thread',
      action: 'create_session',
      sessionId,
      caseId,
      decisionId: ready.decision!.id,
      head: 'a'.repeat(40),
      prNumber: 7,
      assertCurrent: () => {},
    });
    await f.runtime.closeAll();
    expect(f.registry.resolveLiveSessionOwner(sessionId).kind).toBe(
      'not_found',
    );
    expect(store.get(caseId).case.state).toBe('awaiting_user');

    await execution.reconcile(caseId);
    const reconciled = store.get(caseId).case;
    expect(reconciled.state).toBe('pending');
    expect(reconciled.sessionId).toBe(sessionId);
    expect(store.journal(caseId).intents[0]?.receipt?.sessionId).toBe(
      sessionId,
    );
  });

  it('rejects cold creates with conflicting sources, mismatched transcript identity, or late parent records', async () => {
    const admitted = async () => {
      const fixture = await createReconcileFixture();
      await fixture.f.admission.admit({
        workspaceId: fixture.f.workspaceId,
        key: fixture.reserved.key,
        runtime: fixture.f.rt,
        cwd: fixture.f.ws,
        sessionScope: 'thread',
        action: 'create_session',
        sessionId: fixture.sessionId,
        caseId: fixture.caseId,
        decisionId: fixture.ready.decision!.id,
        head: 'a'.repeat(40),
        prNumber: 7,
        assertCurrent: () => {},
      });
      await fixture.f.runtime.closeAll();
      const transcript = join(fixture.f.chatsDir, `${fixture.sessionId}.jsonl`);
      const first = JSON.parse((await readFile(transcript, 'utf8')).trim()) as {
        systemPayload: { sourceId: string };
      };
      return { ...fixture, transcript, sourceId: first.systemPayload.sourceId };
    };
    const recordLine = (
      fixture: Awaited<ReturnType<typeof admitted>>,
      fields: {
        sessionId?: string;
        cwd?: string;
        sourceId?: string;
        subtype?: string;
        systemPayload?: unknown;
      } = {},
    ) =>
      JSON.stringify({
        sessionId: fields.sessionId ?? fixture.sessionId,
        cwd: fields.cwd ?? fixture.f.ws,
        type: 'system',
        subtype: fields.subtype ?? 'session_source',
        systemPayload: fields.systemPayload ?? {
          sourceType: 'inbox-agent',
          sourceId: fields.sourceId ?? fixture.sourceId,
        },
      }) + '\n';
    const reject = async (fixture: Awaited<ReturnType<typeof admitted>>) => {
      await expect(
        fixture.execution.reconcile(fixture.caseId),
      ).rejects.toThrow();
      expect(fixture.store.get(fixture.caseId).case.state).toBe(
        'awaiting_user',
      );
      expect(fixture.store.get(fixture.caseId).case.sessionId).toBeUndefined();
    };

    const duplicate = await admitted();
    await writeFile(
      duplicate.transcript,
      (await readFile(duplicate.transcript, 'utf8')) + recordLine(duplicate),
    );
    await duplicate.execution.reconcile(duplicate.caseId);
    expect(duplicate.store.get(duplicate.caseId).case.state).toBe('pending');

    for (const fields of [
      { sourceId: randomUUID() },
      { sessionId: randomUUID() },
      { cwd: join(duplicate.f.ws, 'elsewhere') },
    ]) {
      const fixture = await admitted();
      await writeFile(
        fixture.transcript,
        (await readFile(fixture.transcript, 'utf8')) +
          recordLine(fixture, fields),
      );
      await reject(fixture);
    }

    const lateParent = await admitted();
    await writeFile(
      lateParent.transcript,
      (await readFile(lateParent.transcript, 'utf8')) +
        recordLine(lateParent).repeat(9) +
        recordLine(lateParent, {
          subtype: 'parent_session',
          systemPayload: { parentSessionId: randomUUID() },
        }),
    );
    await reject(lateParent);

    const oversized = await admitted();
    const line = recordLine(oversized);
    await writeFile(
      oversized.transcript,
      line.repeat(Math.ceil((4 * 1024 * 1024) / Buffer.byteLength(line))),
    );
    await reject(oversized);

    const garbage = await admitted();
    await writeFile(
      garbage.transcript,
      (await readFile(garbage.transcript, 'utf8')) + 'not-json\n',
    );
    await reject(garbage);

    const nonObject = await admitted();
    await writeFile(
      nonObject.transcript,
      (await readFile(nonObject.transcript, 'utf8')) + '[]\n',
    );
    await reject(nonObject);

    const noNewline = await admitted();
    await writeFile(
      noNewline.transcript,
      (await readFile(noNewline.transcript, 'utf8')) +
        recordLine(noNewline).trimEnd(),
    );
    await reject(noNewline);
  });

  it('holds dangling in_flight claim, foreign owner, ambiguous owner, or tampered cold transcript conservatively in awaiting_user', async () => {
    const a = await createReconcileFixture();
    mkdirSync(join(a.f.stateDir, 'restricted-admission'), {
      recursive: true,
      mode: 0o700,
    });
    await writeFile(
      join(a.f.stateDir, 'restricted-admission', a.reserved.key),
      JSON.stringify({
        workspaceId: a.f.workspaceId,
        storage: '0'.repeat(64),
        key: a.reserved.key,
        sessionId: a.sessionId,
        request: '0'.repeat(64),
        caseId: a.caseId,
      }),
      { mode: 0o600 },
    );
    await a.execution.reconcile(a.caseId);
    expect(a.store.get(a.caseId).case.state).toBe('awaiting_user');
    expect(a.store.get(a.caseId).case.sessionId).toBeUndefined();

    const b = await createReconcileFixture();
    await b.f.admission.admit({
      workspaceId: b.f.workspaceId,
      key: b.reserved.key,
      runtime: b.f.rt,
      cwd: b.f.ws,
      sessionScope: 'thread',
      action: 'create_session',
      sessionId: b.sessionId,
      caseId: b.caseId,
      decisionId: b.ready.decision!.id,
      head: 'a'.repeat(40),
      prNumber: 7,
      assertCurrent: () => {},
    });
    await b.f.runtime.closeAll();
    await b.f.write(
      `${b.sessionId}.jsonl`,
      JSON.stringify({
        sessionId: b.sessionId,
        cwd: b.f.ws,
        type: 'system',
        subtype: 'session_source',
        systemPayload: { sourceType: 'inbox-agent', sourceId: randomUUID() },
      }) + '\n',
    );
    await expect(b.execution.reconcile(b.caseId)).rejects.toThrow();
    expect(b.store.get(b.caseId).case.state).toBe('awaiting_user');
    expect(b.store.get(b.caseId).case.sessionId).toBeUndefined();

    const c = await createReconcileFixture();
    await c.f.admission.admit({
      workspaceId: c.f.workspaceId,
      key: c.reserved.key,
      runtime: c.f.rt,
      cwd: c.f.ws,
      sessionScope: 'thread',
      action: 'create_session',
      sessionId: c.sessionId,
      caseId: c.caseId,
      decisionId: c.ready.decision!.id,
      head: 'a'.repeat(40),
      prNumber: 7,
      assertCurrent: () => {},
    });
    await c.f.runtime.closeAll();
    c.f.registry.resolveLiveSessionOwner = () => ({
      kind: 'ambiguous',
      runtimes: [c.f.rt],
    });
    await expect(c.execution.reconcile(c.caseId)).rejects.toThrow();
    expect(c.store.get(c.caseId).case.state).toBe('awaiting_user');
    c.f.registry.resolveLiveSessionOwner = () => ({
      kind: 'found',
      runtime: { ...c.f.rt, workspaceId: 'foreign-ws' },
    });
    await expect(c.execution.reconcile(c.caseId)).rejects.toThrow();
    expect(c.store.get(c.caseId).case.state).toBe('awaiting_user');

    const d = await createReconcileFixture();
    await d.f.admission.admit({
      workspaceId: d.f.workspaceId,
      key: d.reserved.key,
      runtime: d.f.rt,
      cwd: d.f.ws,
      sessionScope: 'thread',
      action: 'create_session',
      sessionId: d.sessionId,
      caseId: d.caseId,
      decisionId: d.ready.decision!.id,
      head: 'a'.repeat(40),
      prNumber: 7,
      assertCurrent: () => {},
    });
    await d.f.runtime.closeAll();
    await mkdir(join(d.f.chatsDir, 'archive'), { recursive: true });
    await writeFile(
      join(d.f.chatsDir, 'archive', `${d.sessionId}.jsonl`),
      await readFile(join(d.f.chatsDir, `${d.sessionId}.jsonl`), 'utf8'),
    );
    await expect(d.execution.reconcile(d.caseId)).rejects.toThrow();
    expect(d.store.get(d.caseId).case.state).toBe('awaiting_user');
    expect(d.store.get(d.caseId).case.sessionId).toBeUndefined();
  });

  it('wires production default create_session through daemon-agent, keeps manual/autopilot APIs intact, and does not recreate after pause & restart', async () => {
    const f = await createRuntimeFixture();
    vi.stubEnv('QWEN_HOME', f.base);
    Object.assign(f.rt.env, {
      effectiveEnv: {
        HOME: f.base,
        QWEN_HOME: f.base,
        PATH: `${f.base}:/usr/bin:/bin`,
      },
    });
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: f.ws, stdio: 'pipe' });
    git('init');
    git('remote', 'add', 'origin', 'https://github.com/org/repo.git');

    const head = 'a'.repeat(40);
    const devSession = randomUUID();
    const binding: SessionPrInfo = {
      number: 7,
      url: gh(7),
      state: 'open',
      source: 'create',
      activity: {
        headSha: head,
        observedAt: new Date().toISOString(),
        checks: 'failing',
        reviewDecision: 'changes_requested',
        unresolvedReviewThreads: 1,
        mergeable: 'mergeable',
        mergeStateStatus: 'unstable',
      },
    };
    f.sessions.push(
      mkSum({ sessionId: devSession, workspaceCwd: f.ws, prs: [binding] }),
    );
    await f.writeRec(devSession);
    await writeFile(
      join(f.base, 'gh'),
      `#!/bin/sh
[ "$1 $2 $3 $4" = "api graphql --hostname github.com" ] || exit 1
case " $* " in
  *" number=8 "*) /bin/cat "${join(f.ws, 'response-8.json')}" ;;
  *) /bin/cat "${join(f.ws, 'response.json')}" ;;
esac
`,
      { mode: 0o700 },
    );
    const prResponse = (n: number) =>
      JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              url: gh(n),
              number: n,
              state: 'OPEN',
              isDraft: false,
              headRefOid: head,
              mergeable: 'MERGEABLE',
              mergeStateStatus: 'UNSTABLE',
              reviewDecision: 'CHANGES_REQUESTED',
              commits: {
                nodes: [
                  {
                    commit: {
                      oid: head,
                      statusCheckRollup: {
                        state: 'FAILURE',
                        contexts: {
                          totalCount: 1,
                          pageInfo: { hasNextPage: false },
                          nodes: [
                            {
                              __typename: 'CheckRun',
                              id: 'ci',
                              status: 'COMPLETED',
                              conclusion: 'FAILURE',
                            },
                          ],
                        },
                      },
                    },
                  },
                ],
              },
              reviewThreads: {
                totalCount: 1,
                pageInfo: { hasNextPage: false },
                nodes: [{ id: 'thread-1', isResolved: false }],
              },
            },
          },
        },
      });
    await writeFile(join(f.ws, 'response.json'), prResponse(7));
    await writeFile(join(f.ws, 'response-8.json'), prResponse(8));

    const userSettings = validUserSettings();
    const modelConfig = () => ({
      modelProviders: userSettings.modelProviders,
      providerProtocol: userSettings.providerProtocol,
      env: { INBOX_KEY: 'sk-user-only' },
    });
    const routeId = model.inboxRoutes(modelConfig())[0]!.id;
    const inboxSettings = validAgentSettings(f.workspaceId, {
      modelServiceId: routeId,
      policies: [
        {
          id: 'pr-create',
          name: 'PR Create',
          enabled: true,
          workspaceIds: [f.workspaceId],
          eventKinds: ['pr_attention'],
          instructions: '',
          mode: 'automatic',
          allowedActions: [
            'create_session',
            'dispatch_playbook',
            'resume_session',
            'defer',
            'escalate_human',
          ],
          allowedPlaybooks: ['maintain_pr'],
        },
      ],
    });
    await writeFile(
      join(f.base, 'settings.json'),
      JSON.stringify({ ...userSettings, serve: { inboxAgent: inboxSettings } }),
    );

    const promptsSeen: string[] = [];
    vi.spyOn(model, 'completeInboxDecision').mockImplementation(
      async (_route, prompt) => {
        promptsSeen.push(prompt);
        if (prompt.includes('"action":"create_session"')) {
          return JSON.stringify({
            choice: { action: 'create_session' },
            reason: 'create restricted thread',
            expectedOutcome: 'bind new thread',
          });
        }
        return JSON.stringify({
          choice: { action: 'escalate_human' },
          reason: 'no tool-bearing playbook available',
          expectedOutcome: 'await user',
        });
      },
    );

    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    const inbox = startInbox(f.registry, f.base, 0, async () => [], vi.fn());
    onTestFinished(() => inbox.stop());

    const auditFilePath = join(f.stateDir, 'agent.audit.json');
    const executor = createInboxActionExecutor({
      auditFilePath,
      getTrustedRuntime: () => f.rt,
      isEventVersionCurrent: () => true,
      isSessionIdle: () => true,
      hasActivePrWatch: async () => false,
      archiveSession: async () => ({ ok: true }),
      unarchiveSession: async () => ({ ok: true }),
      dispatchPrompt: async () => ({ ok: true }),
    });

    const connectSpy = vi.fn(
      async (
        options: Parameters<
          NonNullable<InboxRestrictedRuntimeDeps['connect']>
        >[0],
        runtime: Parameters<
          NonNullable<InboxRestrictedRuntimeDeps['connect']>
        >[1],
        sessionId: string,
        sourceId: string,
        _restore: boolean,
        guardFn: () => void,
      ) => {
        guardFn();
        options.inheritedModel(runtime);
        await f.write(
          `${sessionId}.jsonl`,
          JSON.stringify({
            sessionId,
            cwd: f.ws,
            type: 'system',
            subtype: 'session_source',
            systemPayload: { sourceType: 'inbox-agent', sourceId },
          }) + '\n',
        );
        f.sessions.push(
          mkSum({
            sessionId,
            workspaceCwd: f.ws,
            sourceType: 'inbox-agent',
            sourceId,
          }),
        );
        let closed = false;
        let resolveExit!: () => void;
        const exited = new Promise<void>((resolve) => {
          resolveExit = resolve;
        });
        const close = vi.fn(async () => {
          if (closed) return;
          closed = true;
          const idx = f.sessions.findIndex((s) => s.sessionId === sessionId);
          if (idx >= 0) f.sessions.splice(idx, 1);
          resolveExit();
        });
        return {
          close,
          exited,
          isBusy: () => false,
          isClosed: () => closed,
          run: async () => {
            throw new Error('unused');
          },
        };
      },
    );

    const startAgent = async () => {
      const app = express();
      app.use(express.json());
      const agent = startDaemonInboxAgent(app, {
        registry: f.registry,
        executor,
        config: modelConfig,
        inbox,
        runtimeToken: 'test',
        strictGate: (_req, _res, next) => next(),
        isClosing: () => false,
        auditFilePath,
        requestedSessionIdAdmission: f.ids,
        userSettings: () => userSettings,
        restrictedRuntimeOptions: {
          maxConcurrentThreads: 1,
          findCliEntryPath: () => f.bundle,
          isAotMode: () => false,
          connect: connectSpy,
        },
      });
      return { agent, api: request(await listenForInboxTest(app)) };
    };

    const auth = { Authorization: 'Bearer test' };
    const first = await startAgent();
    onTestFinished(() => first.agent.stop());

    await executor.execute({
      actionIds: ['unrelated-manual'],
      confirmed: true,
    });
    expect(executor.listAudit()[0]?.actionId).toBe('unrelated-manual');

    inbox.observePrs(f.rt, devSession, [
      {
        ...binding,
        activity: { ...binding.activity!, mergeable: 'conflicting' },
      },
    ]);

    await vi.advanceTimersByTimeAsync(6000);
    await vi.waitFor(
      async () => {
        const res = await first.api
          .get('/daemon/inbox/agent/cases')
          .set(auth)
          .expect(200);
        expect(res.body.items[0]?.decision?.action).toBe('create_session');
      },
      { timeout: 5000 },
    );
    await vi.advanceTimersByTimeAsync(6000);
    await vi.waitFor(
      async () => {
        const res = await first.api
          .get('/daemon/inbox/agent/cases')
          .set(auth)
          .expect(200);
        expect(res.body.items[0]?.sessionId).toBeTruthy();
      },
      { timeout: 5000 },
    );

    await vi.advanceTimersByTimeAsync(6000);
    await vi.waitFor(
      async () => {
        const res = await first.api
          .get('/daemon/inbox/agent/cases')
          .set(auth)
          .expect(200);
        expect(res.body.items[0]?.decision?.action).toBe('escalate_human');
      },
      { timeout: 5000 },
    );

    expect(connectSpy).toHaveBeenCalledTimes(1);
    const createdSessionId = (
      await first.api.get('/daemon/inbox/agent/cases').set(auth).expect(200)
    ).body.items[0].sessionId as string;
    expect(createdSessionId).not.toBe(devSession);
    const secondPrompt = promptsSeen.at(-1)!;
    expect(secondPrompt).not.toMatch(
      /"action":"(create_session|dispatch_playbook|resume_session)"/,
    );
    expect(secondPrompt).toContain('"action":"defer"');
    expect(secondPrompt).toContain('"action":"escalate_human"');

    const devSession8 = randomUUID();
    const binding8: SessionPrInfo = {
      ...binding,
      number: 8,
      url: gh(8),
      activity: { ...binding.activity!, mergeable: 'conflicting' },
    };
    f.sessions.push(
      mkSum({ sessionId: devSession8, workspaceCwd: f.ws, prs: [binding8] }),
    );
    await f.writeRec(devSession8);
    inbox.observePrs(f.rt, devSession8, [binding8]);
    await vi.advanceTimersByTimeAsync(12000);
    await vi.waitFor(
      async () => {
        const res = await first.api
          .get('/daemon/inbox/agent/cases')
          .set(auth)
          .expect(200);
        const item = res.body.items.find((c: { title?: string }) =>
          String(c.title).includes('#8'),
        );
        expect(item?.decision?.action).toBe('escalate_human');
      },
      { timeout: 5000 },
    );
    expect(connectSpy).toHaveBeenCalledTimes(1);
    expect(promptsSeen.at(-1)).not.toContain('"action":"create_session"');

    const currentSettings = await first.api
      .get('/daemon/inbox/agent/settings')
      .set(auth)
      .expect(200);
    await first.api
      .patch('/daemon/inbox/agent/settings')
      .set(auth)
      .send({
        revision: currentSettings.body.revision,
        settings: { ...inboxSettings, mode: 'off' },
      })
      .expect(200);
    const createdConn = await connectSpy.mock.results[0]!.value;
    await vi.waitFor(() => expect(createdConn.close).toHaveBeenCalledOnce());
    expect(f.sessions.some((s) => s.sessionId === createdSessionId)).toBe(
      false,
    );

    await first.agent.stop();

    await writeFile(
      join(f.base, 'settings.json'),
      JSON.stringify({ ...userSettings, serve: { inboxAgent: inboxSettings } }),
    );
    const second = await startAgent();
    onTestFinished(() => second.agent.stop());
    await vi.advanceTimersByTimeAsync(6000);
    const afterRestart = await second.api
      .get('/daemon/inbox/agent/cases')
      .set(auth)
      .expect(200);
    expect(afterRestart.body.items[0]?.sessionId).toBe(createdSessionId);
    expect(connectSpy).toHaveBeenCalledTimes(1);
    await second.api.get('/daemon/inbox/agent/status').set(auth).expect(200);
  });
});
