/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as acpBridge from '@qwen-code/acp-bridge/bridge';
import {
  SESSION_MODEL_PERSIST_DEFAULT_META_KEY,
  type HttpAcpBridge,
  type SessionPrInfo,
} from '@qwen-code/acp-bridge/bridgeTypes';
import * as telemetryConfig from '@qwen-code/qwen-code-core/telemetry/config.js';
import * as settingsRuntime from '@qwen-code/settings/config/settings.js';
import * as trustedFoldersRuntime from '@qwen-code/settings/config/trustedFolders.js';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SessionNotFoundError,
  type AcpSessionBridge,
} from '../acp-session-bridge.js';
import { resetServeFastPathHomeEnvBootstrapForTesting } from '../fast-path-settings.js';
import { PathMutexRegistry } from '../fs/path-mutex-registry.js';
import type { DaemonInbox } from '../inbox/collector.js';
import * as inboxModel from '../inbox/conversation-model.js';
import { computePrEventId } from '../inbox/runtime-adapter.js';
import { runQwenServe } from '../run-qwen-serve.js';
import * as serverModule from '../server.js';
import { createServeApp } from '../server.js';
import { ServeAppLifecycleController } from '../serve-app-lifecycle.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { AutofixConcurrencyGate } from './autofix-concurrency-gate.js';
import { withAutofixWatchIdentityLock } from './autofix-watch-ownership.js';
import { PrRepairModelRouter } from './pr-repair-model-router.js';
import {
  DEFAULT_AUTOFIX_PR_REPAIR_CONFIG,
  resolveAutofixPrConfig,
  resolvePrWatchSubscription,
  resolveSessionPrWatchConfig,
} from './pr-watch-config.js';
import * as prWatchDepsModule from './pr-watch-deps.js';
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
    const mkRow = (sessionId: string, prs: SessionPrInfo[]) => ({
      sessionId,
      workspaceCwd,
      hasActivePrompt: false,
      pendingPromptCount: 0,
      activeWorkState: 'idle' as const,
      prs,
    });
    const summaries = new Map([
      [SESSION_A, mkRow(SESSION_A, [])],
      [SESSION_B, mkRow(SESSION_B, [conflictPr])],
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

  function makeServeOpts(workspace: string, port: number) {
    return {
      hostname: '127.0.0.1',
      port,
      mode: 'http-bridge' as const,
      workspace,
      requireAuth: true,
      token: TOKEN,
    };
  }

  function writeQwenSettings(qwenHome: string, data: Record<string, unknown>) {
    mkdirSync(qwenHome, { recursive: true });
    writeFileSync(path.join(qwenHome, 'settings.json'), JSON.stringify(data));
    process.env['QWEN_HOME'] = qwenHome;
    resetServeFastPathHomeEnvBootstrapForTesting();
    settingsRuntime.resetHomeEnvBootstrapForTesting();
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

    writeQwenSettings(path.join(fakeHome, '.qwen'), {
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
    });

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

    const app = createServeApp(makeServeOpts(ws, 4189), undefined, {
      workspaceRegistry: registry,
      bridge: runtime.bridge,
      serveAppLifecycle,
      autofixFleet: gate,
      repairModelRouter: router,
      modelSelectionBaseEnv: { TEST_WIRING_KEY: 'sk-test-wiring' },
    });

    const postJson = (
      targetApp: ReturnType<typeof createServeApp>,
      port: number,
      urlPath: string,
      body: Record<string, unknown>,
    ) =>
      request(targetApp)
        .post(urlPath)
        .set('Host', `127.0.0.1:${port}`)
        .set('Authorization', `Bearer ${TOKEN}`)
        .send(body);

    try {
      // 1. Watch-start route with omitted modelServiceId uses the shared repair pool,
      // fails over 429 ch-a -> ch-b, and places ch-a into cooldown.
      const startRes = await postJson(
        app,
        4189,
        `/workspaces/ws-primary/sessions/${SESSION_A}/autofix-pr/start`,
        { prUrl: 'https://github.com/org/repo/pull/78' },
      );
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

      const analyzeRes = await postJson(app, 4189, '/daemon/inbox/agent', {
        modelServiceId: plannerModelId,
        question: 'triage conflicts',
      });
      expect(analyzeRes.status).toBe(200);
      expect(analyzeRes.body.actions).toEqual([
        expect.objectContaining({
          kind: 'dispatch_playbook',
          actionId: expect.any(String),
        }),
      ]);
      const actionId = analyzeRes.body.actions[0].actionId as string;

      const execRes = await postJson(app, 4189, '/daemon/inbox/agent/execute', {
        actionIds: [actionId],
        confirmed: true,
      });
      expect(execRes.status).toBe(200);
      expect(execRes.body.results).toEqual([
        expect.objectContaining({ actionId, status: 'succeeded' }),
      ]);
      expect(switchLog).toEqual([`${SESSION_B}:deepseek-flash(ch-b)`]);
      expect(sendPrompt).toHaveBeenCalledTimes(2);

      // 3. Control arm: createServeApp without repairModelRouter performs zero model switches.
      const controlRuntime = makeTestRuntime(ws, prUrl, async () => ({}));
      const controlApp = createServeApp(makeServeOpts(ws, 4190), undefined, {
        workspaceRegistry: createWorkspaceRegistry([controlRuntime.runtime]),
        bridge: controlRuntime.runtime.bridge,
      });
      const controlRes = await postJson(
        controlApp,
        4190,
        `/workspaces/ws-primary/sessions/${SESSION_A}/autofix-pr/start`,
        { prUrl: 'https://github.com/org/repo/pull/79' },
      );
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
      const watchBase = {
        workspaceRegistry: registry,
        subscription,
        wakeDormant: false,
        hostedGithubChannels: () => [],
        archiveCoordinator: () => new SessionArchiveCoordinator(),
        restore: async () => ({
          kind: 'restored' as const,
          clientId: 'c1',
          session: { sessionId: SESSION_A } as never,
        }),
        autofixPr,
        repairModelRouter: router,
      };
      const deps1 = createPrWatchDeps({
        ...watchBase,
        locks: new PathMutexRegistry(),
      });
      const deps2 = createPrWatchDeps({
        ...watchBase,
        locks: deps1.watch.locks,
        autofixCentralDriver: deps1.autofixCentralDriver,
      });
      expect([deps1.repairModelRouter, deps2.repairModelRouter]).toEqual([
        router,
        router,
      ]);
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

  it('holds switchingPrKeys across Phase-2 pidfile lock and pins runQwenServe boot wiring', async () => {
    const ws = makeTmpDir('repair-p2-ws-');
    const fakeHome = makeTmpDir('repair-p2-home-');
    const fakeQwenHome = path.join(fakeHome, '.qwen');
    writeQwenSettings(fakeQwenHome, {});

    // Part A: Phase-2 guard blocks concurrent start with different model while req1 waits on pidfile lock.
    const switches: string[] = [];
    let markSwitched!: () => void;
    const switched = new Promise<void>((r) => (markSwitched = r));
    const { runtime, sendPrompt } = makeTestRuntime(
      ws,
      'https://github.com/o/r/pull/81',
      async (_s, req) => {
        switches.push(req.modelId);
        markSwitched();
        return {};
      },
    );
    const app = createServeApp(makeServeOpts(ws, 4191), undefined, {
      workspaceRegistry: createWorkspaceRegistry([runtime]),
      bridge: runtime.bridge,
    });
    const pr = { host: 'github.com', repo: 'o/r', number: 81 };
    let releaseLock!: () => void;
    const lockHeld = new Promise<void>((r) => (releaseLock = r));
    let markLocked!: () => void;
    const locked = new Promise<void>((r) => (markLocked = r));
    const holder = withAutofixWatchIdentityLock(pr, async () => {
      markLocked();
      await lockHeld;
    });
    await locked;
    const url = `/workspaces/ws-primary/sessions/${SESSION_A}/autofix-pr/start`;
    const sendStart = (modelServiceId: string) =>
      request(app)
        .post(url)
        .set('Host', '127.0.0.1:4191')
        .set('Authorization', `Bearer ${TOKEN}`)
        .send({ prUrl: 'https://github.com/o/r/pull/81', modelServiceId });
    const req1 = sendStart('model-a(ch1)').then((r) => r);
    await switched;
    const req2 = await sendStart('model-b(ch2)');
    expect([req2.status, req2.body.code]).toEqual([409, 'autofix_pr_busy']);
    expect(switches).toEqual(['model-a(ch1)']);
    releaseLock();
    await holder;
    expect((await req1).status).toBe(200);
    expect(sendPrompt).toHaveBeenCalledTimes(1);

    // Part B: runQwenServe boot wires the exact same PrRepairModelRouter into createServeApp and createPrWatchDeps.
    writeQwenSettings(fakeQwenHome, {
      serve: {
        autofixPr: {
          centralDriver: true,
          repair: { modelServiceId: 'deepseek-flash(boot-a)' },
        },
      },
    });
    vi.spyOn(telemetryConfig, 'resolveTelemetrySettings').mockResolvedValue({
      enabled: false,
      sensitiveSpanAttributeMaxLength: 1024 * 1024,
    });
    vi.spyOn(trustedFoldersRuntime, 'getWorkspaceTrustStatus').mockReturnValue({
      effective: { state: 'trusted' },
    } as ReturnType<typeof trustedFoldersRuntime.getWorkspaceTrustStatus>);
    vi.spyOn(acpBridge, 'createAcpSessionBridge').mockReturnValue({
      mandatoryLeaseAttested: true,
      shutdown: vi.fn().mockResolvedValue(undefined),
      killAllSync: vi.fn(),
      getAllSessions: vi.fn().mockReturnValue([]),
      publishWorkspaceEvent: vi.fn(),
      getEventRing: vi.fn().mockReturnValue({ getAll: () => [] }),
      preheat: vi.fn().mockResolvedValue(undefined),
      isChannelLive: vi.fn().mockReturnValue(true),
    } as unknown as HttpAcpBridge);
    const appSpy = vi.spyOn(serverModule, 'createServeApp');
    const watchSpy = vi.spyOn(prWatchDepsModule, 'createPrWatchDeps');
    const handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace: ws,
        token: TOKEN,
        serveWebShell: false,
      },
      { preheatBridge: false, daemonLogBaseDir: path.join(fakeHome, 'debug') },
    );
    try {
      const appRouter = appSpy.mock.calls[0]?.[2]?.repairModelRouter;
      expect(appRouter).toBeInstanceOf(PrRepairModelRouter);
      expect(appRouter?.isConfigured()).toBe(true);
      await vi.waitFor(async () => {
        await appSpy.mock.calls[0]?.[2]?.getPrWatchDiagnostics?.();
        expect(watchSpy).toHaveBeenCalled();
      });
      expect(watchSpy.mock.calls[0]?.[0]?.repairModelRouter).toBe(appRouter);
    } finally {
      await handle.close();
      resetServeFastPathHomeEnvBootstrapForTesting();
      settingsRuntime.resetHomeEnvBootstrapForTesting();
    }
  });
});
