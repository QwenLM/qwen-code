/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  SESSION_MODEL_PERSIST_DEFAULT_META_KEY,
  type SessionPrInfo,
} from '@qwen-code/acp-bridge/bridgeTypes';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SessionNotFoundError,
  type AcpSessionBridge,
} from '../acp-session-bridge.js';
import { PathMutexRegistry } from '../fs/path-mutex-registry.js';
import type { DaemonInbox } from '../inbox/collector.js';
import * as inboxModel from '../inbox/conversation-model.js';
import { computePrEventId } from '../inbox/runtime-adapter.js';
import { createServeApp } from '../server.js';
import { ServeAppLifecycleController } from '../serve-app-lifecycle.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { AutofixConcurrencyGate } from './autofix-concurrency-gate.js';
import { PrRepairModelRouter } from './pr-repair-model-router.js';
import {
  DEFAULT_AUTOFIX_PR_REPAIR_CONFIG,
  resolveAutofixPrConfig,
  resolvePrWatchSubscription,
  resolveSessionPrWatchConfig,
} from './pr-watch-config.js';
import { createPrWatchDeps } from './pr-watch-deps.js';
import { SessionArchiveCoordinator } from './session-archive.js';

const SESSION_A = '11111111-1111-4111-8111-111111111111';
const SESSION_B = '22222222-2222-4222-8222-222222222222';
const TOKEN = 'daemon-wiring-test-token';

describe('createServeApp & createPrWatchDeps repair model production wiring', () => {
  const dirs: string[] = [];
  const originalQwenHome = process.env['QWEN_HOME'];

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalQwenHome === undefined) {
      delete process.env['QWEN_HOME'];
    } else {
      process.env['QWEN_HOME'] = originalQwenHome;
    }
    while (dirs.length) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeTmpDir(prefix: string): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  function makeTestRuntime(
    workspaceCwd: string,
    prUrl: string,
    setSessionModelImpl: AcpSessionBridge['setSessionModel'],
  ) {
    const conflictPr: SessionPrInfo = {
      number: 77,
      url: prUrl,
      state: 'open',
      source: 'create',
      activity: {
        observedAt: '2026-12-19T00:00:00Z',
        mergeable: 'conflicting',
      },
    };
    const summaries = new Map([
      [
        SESSION_A,
        {
          sessionId: SESSION_A,
          workspaceCwd,
          hasActivePrompt: false,
          pendingPromptCount: 0,
          activeWorkState: 'idle' as const,
          prs: [],
        },
      ],
      [
        SESSION_B,
        {
          sessionId: SESSION_B,
          workspaceCwd,
          hasActivePrompt: false,
          pendingPromptCount: 0,
          activeWorkState: 'idle' as const,
          prs: [conflictPr],
        },
      ],
    ]);
    const sendPrompt = vi.fn(async (_sid, _req, _sig, callOpts) => {
      callOpts?.onPromptAdmitted?.();
      return { stopReason: 'end_turn' as const };
    });
    const setSessionModel = vi.fn(setSessionModelImpl);
    const bridge = {
      getSessionSummary: vi.fn((id: string) => {
        const s = summaries.get(id);
        if (!s) throw new SessionNotFoundError(id);
        return s;
      }),
      listSessions: vi.fn(() => [...summaries.values()]),
      listWorkspaceSessions: vi.fn(() => [...summaries.values()]),
      getSessionLastEventId: vi.fn(() => 1),
      getSessionEventEpoch: vi.fn(() => 'epoch-1'),
      sendPrompt,
      setSessionModel,
      permissionPolicy: { getSnapshot: () => ({ mode: 'default' }) },
    } as unknown as AcpSessionBridge;

    const runtime = {
      workspaceId: 'ws-primary',
      workspaceCwd,
      sessionRuntimeBaseDir: path.join(workspaceCwd, '.qwen-runtime'),
      primary: true,
      trusted: true,
      env: { mode: 'parent-process', overlayKeys: [], effectiveEnv: {} },
      bridge,
      routeFileSystemFactory: {},
      generationGuard: createWorkspaceGenerationGuard(),
    } as unknown as WorkspaceRuntime;

    return { runtime, conflictPr, sendPrompt, setSessionModel };
  }

  it('wires a shared PrRepairModelRouter into both /autofix-pr/start and Inbox /execute with cross-route cooldown sharing', async () => {
    const ws = makeTmpDir('repair-wiring-ws-');
    const fakeHome = makeTmpDir('repair-wiring-home-');
    const prUrl = 'https://github.com/org/repo/pull/77';
    const eventId = computePrEventId('ws-primary', SESSION_B, prUrl);

    vi.spyOn(inboxModel, 'complete').mockResolvedValue(
      JSON.stringify({
        answer: 'Fix conflict on PR #77',
        groups: [
          {
            title: 'Conflicts',
            reason: 'PR #77 has merge conflicts',
            disposition: 'human',
            eventIds: [eventId],
          },
        ],
        proposals: [
          {
            eventId,
            kind: 'dispatch_playbook',
            playbookId: 'resolve_pr_conflict',
            title: 'Resolve PR #77 conflicts',
            reason: 'Merge conflict detected',
          },
        ],
      }),
    );

    const fakeQwenHome = path.join(fakeHome, '.qwen');
    mkdirSync(fakeQwenHome, { recursive: true });
    writeFileSync(
      path.join(fakeQwenHome, 'settings.json'),
      JSON.stringify({
        modelProviders: {
          openai: [
            {
              id: 'planner-model',
              name: 'planner-model',
              baseUrl: 'https://example.invalid/v1',
              envKey: 'TEST_WIRING_KEY',
            },
          ],
        },
        model: { name: 'planner-model' },
      }),
    );
    process.env['QWEN_HOME'] = fakeQwenHome;

    const switchLog: string[] = [];
    const { runtime, conflictPr, sendPrompt, setSessionModel } =
      makeTestRuntime(ws, prUrl, async (sid, req) => {
        switchLog.push(`${sid}:${req.modelId}`);
        expect(req._meta?.[SESSION_MODEL_PERSIST_DEFAULT_META_KEY]).toBe(false);
        if (req.modelId === 'deepseek-flash(ch-a)') {
          throw Object.assign(new Error('429 rate limited'), { status: 429 });
        }
        return {};
      });

    const registry = createWorkspaceRegistry([runtime]);
    const router = new PrRepairModelRouter({
      ...DEFAULT_AUTOFIX_PR_REPAIR_CONFIG,
      modelServiceId: 'deepseek-flash(ch-a)',
      fallbackModelServiceIds: ['deepseek-flash(ch-b)'],
      cooldownMs: 60_000,
    });
    const gate = new AutofixConcurrencyGate({ maxConcurrentRounds: 4 });
    const serveAppLifecycle = new ServeAppLifecycleController();
    serveAppLifecycle.bindListenerless();

    const app = createServeApp(
      {
        hostname: '127.0.0.1',
        port: 4189,
        mode: 'http-bridge',
        workspace: ws,
        requireAuth: true,
        token: TOKEN,
      },
      undefined,
      {
        workspaceRegistry: registry,
        bridge: runtime.bridge,
        serveAppLifecycle,
        autofixFleet: gate,
        repairModelRouter: router,
        modelSelectionBaseEnv: { TEST_WIRING_KEY: 'sk-test-wiring' },
      },
    );

    try {
      // 1. Watch-start route with omitted modelServiceId uses the shared repair pool,
      // fails over 429 ch-a -> ch-b, and places ch-a into cooldown.
      const startRes = await request(app)
        .post(`/workspaces/ws-primary/sessions/${SESSION_A}/autofix-pr/start`)
        .set('Host', '127.0.0.1:4189')
        .set('Authorization', `Bearer ${TOKEN}`)
        .send({ prUrl: 'https://github.com/org/repo/pull/78' });
      expect(startRes.status).toBe(200);
      expect(startRes.body.modelServiceId).toBe('deepseek-flash(ch-b)');
      expect(switchLog).toEqual([
        `${SESSION_A}:deepseek-flash(ch-a)`,
        `${SESSION_A}:deepseek-flash(ch-b)`,
      ]);
      expect(router.isChannelInCooldown('deepseek-flash(ch-a)')).toBe(true);
      expect(sendPrompt).toHaveBeenCalledTimes(1);

      // 2. Inbox /execute with omitted modelServiceId shares the same router:
      // skips cooled ch-a and switches SESSION_B directly to ch-b before dispatch.
      switchLog.length = 0;
      const inbox = app.locals['daemonInbox'] as DaemonInbox;
      expect(inbox).toBeDefined();
      inbox.observePrs(runtime, SESSION_B, [conflictPr]);
      expect(inbox.current().map((e) => e.id)).toContain(eventId);

      const discoverRes = await request(app)
        .get('/daemon/inbox/agent')
        .set('Host', '127.0.0.1:4189')
        .set('Authorization', `Bearer ${TOKEN}`);
      expect(discoverRes.status).toBe(200);
      const plannerModelId = discoverRes.body.models?.[0]?.id as
        | string
        | undefined;
      expect(typeof plannerModelId).toBe('string');

      const analyzeRes = await request(app)
        .post('/daemon/inbox/agent')
        .set('Host', '127.0.0.1:4189')
        .set('Authorization', `Bearer ${TOKEN}`)
        .send({
          modelServiceId: plannerModelId,
          question: 'triage conflicts',
        });
      expect({
        status: analyzeRes.status,
        body: analyzeRes.body,
      }).toMatchObject({ status: 200 });
      expect(analyzeRes.body.actions).toEqual([
        expect.objectContaining({
          kind: 'dispatch_playbook',
          actionId: expect.any(String),
        }),
      ]);
      const actionId = analyzeRes.body.actions[0].actionId as string;

      const execRes = await request(app)
        .post('/daemon/inbox/agent/execute')
        .set('Host', '127.0.0.1:4189')
        .set('Authorization', `Bearer ${TOKEN}`)
        .send({ actionIds: [actionId], confirmed: true });
      expect(execRes.status).toBe(200);
      expect(execRes.body.results).toHaveLength(1);
      expect(execRes.body.results[0]).toMatchObject({
        actionId,
        status: 'succeeded',
      });
      expect(switchLog).toEqual([`${SESSION_B}:deepseek-flash(ch-b)`]);
      expect(sendPrompt).toHaveBeenCalledTimes(2);

      // 3. Control arm: createServeApp without repairModelRouter performs zero model switches.
      const controlRuntime = makeTestRuntime(ws, prUrl, async () => ({}));
      const controlRegistry = createWorkspaceRegistry([controlRuntime.runtime]);
      const controlApp = createServeApp(
        {
          hostname: '127.0.0.1',
          port: 4190,
          mode: 'http-bridge',
          workspace: ws,
          requireAuth: true,
          token: TOKEN,
        },
        undefined,
        {
          workspaceRegistry: controlRegistry,
          bridge: controlRuntime.runtime.bridge,
        },
      );
      const controlRes = await request(controlApp)
        .post(`/workspaces/ws-primary/sessions/${SESSION_A}/autofix-pr/start`)
        .set('Host', '127.0.0.1:4190')
        .set('Authorization', `Bearer ${TOKEN}`)
        .send({ prUrl: 'https://github.com/org/repo/pull/79' });
      expect(controlRes.status).toBe(200);
      expect(controlRes.body.modelServiceId).toBeUndefined();
      expect(controlRuntime.setSessionModel).not.toHaveBeenCalled();

      // 4. Preserving repairModelRouter across createPrWatchDeps channel rebuilds keeps cooldown & failure state.
      const subscription = resolvePrWatchSubscription(
        resolveSessionPrWatchConfig({ events: ['ci_failure'] }, {}),
        [],
      );
      const autofixPr = resolveAutofixPrConfig({
        centralDriver: true,
        repair: {
          modelServiceId: 'deepseek-flash(ch-a)',
          fallbackModelServiceIds: ['deepseek-flash(ch-b)'],
        },
      });
      router.recordPrOutcome('github.com/org/repo#77', 'failed');
      const deps1 = createPrWatchDeps({
        workspaceRegistry: registry,
        subscription,
        wakeDormant: false,
        hostedGithubChannels: () => [],
        archiveCoordinator: () => new SessionArchiveCoordinator(),
        restore: async () => ({
          kind: 'restored',
          clientId: 'c1',
          session: { sessionId: SESSION_A } as never,
        }),
        locks: new PathMutexRegistry(),
        autofixPr,
        repairModelRouter: router,
      });
      const deps2 = createPrWatchDeps({
        workspaceRegistry: registry,
        subscription,
        wakeDormant: false,
        hostedGithubChannels: () => [],
        archiveCoordinator: () => new SessionArchiveCoordinator(),
        restore: async () => ({
          kind: 'restored',
          clientId: 'c1',
          session: { sessionId: SESSION_A } as never,
        }),
        locks: deps1.watch.locks,
        autofixPr,
        autofixCentralDriver: deps1.autofixCentralDriver,
        repairModelRouter: router,
      });
      expect(deps1.repairModelRouter).toBe(router);
      expect(deps2.repairModelRouter).toBe(router);
      expect(
        deps2.repairModelRouter?.isChannelInCooldown('deepseek-flash(ch-a)'),
      ).toBe(true);
      expect(
        deps2.repairModelRouter?.getConsecutiveFailures(
          'github.com/org/repo#77',
        ),
      ).toBe(1);
      expect(setSessionModel).toHaveBeenCalledTimes(3);
    } finally {
      gate.dispose();
      await serveAppLifecycle.close();
    }
  });
});
