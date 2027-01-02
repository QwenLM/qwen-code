/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { createHash, createHmac } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import express from 'express';
import type { Express, Request } from 'express';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLoopbackRequest } from '../__tests__/loopback-request.js';
import { SessionNotFoundError } from '@qwen-code/acp-bridge/bridgeErrors';
import type { Config } from '@qwen-code/qwen-code-core';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { CronScheduler } from '@qwen-code/qwen-code-core/services/cronScheduler.js';
import {
  getCronFilePaths,
  updateCronTasks,
} from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import { SessionOrganizationService } from '@qwen-code/qwen-code-core/services/session-organization-service.js';
import { CronDeleteTool } from '@qwen-code/qwen-code-core/tools/cron-delete.js';
import { removeTasksForSessions } from '../scheduled-task-session-lifecycle.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { createServeApp } from '../server.js';
import {
  registerScheduledTasksRoutes,
  registerWorkspaceQualifiedScheduledTasksRoutes,
  type ScheduledTasksSessionBridge,
} from './scheduled-tasks.js';
import {
  registerScheduledTaskWebhookTriggerRoutes,
  registerWorkspaceQualifiedScheduledTaskWebhookTriggerRoutes,
} from './scheduled-task-webhooks.js';
import {
  ScheduledTaskWebhookGuard,
  appendScheduledTaskWebhookDelivery,
  createWebhookDeliveryRecord,
  getScheduledTaskWebhookDeliveriesFilePath,
  getScheduledTaskWebhookRecord,
  getScheduledTaskWebhooksFilePath,
  listScheduledTaskWebhookDeliveryRecords,
  reconcileScheduledTaskWebhooks,
  upsertScheduledTaskWebhookRecord,
  withScheduledTaskWebhookTaskLock,
} from '../scheduled-task-webhooks.js';
import { createRateLimiter } from '../rate-limit.js';
import { scheduledTaskRunSessionName } from '../support/runtime/scheduled-task-run.js';
const request = createLoopbackRequest();

const AUTH = { Authorization: 'Bearer daemon-operator-token' };
function postTask(app: Express, body: Record<string, unknown>) {
  return request(app)
    .post('/scheduled-tasks')
    .set(AUTH)
    .send({ cron: '0 9 * * *', recurring: true, ...body })
    .then((res) => {
      expect(res.status).toBe(201);
      return res;
    });
}
const getDel = (app: Express, id: string) =>
  request(app).get(`/scheduled-tasks/${id}/webhook/deliveries`).set(AUTH);
const rotWh = (app: Express, id: string) =>
  request(app).post(`/scheduled-tasks/${id}/webhook/rotate-secret`).set(AUTH);
const patchT = (app: Express, id: string, body: string | object) =>
  request(app)
    .patch(`/scheduled-tasks/${id}`)
    .set(AUTH)
    .send(body)
    .then((r) => r);
const delT = (app: Express, id: string) =>
  request(app).delete(`/scheduled-tasks/${id}`).set(AUTH);
const getWebhook = (app: Express, id: string) =>
  request(app).get(`/scheduled-tasks/${id}/webhook`).set(AUTH);
const putWebhook = (
  app: Express,
  id: string,
  body: string | object = { enabled: true, authMode: 'bearer' },
) => request(app).put(`/scheduled-tasks/${id}/webhook`).set(AUTH).send(body);
const delWebhook = (app: Express, id: string) =>
  request(app)
    .delete(`/scheduled-tasks/${id}/webhook`)
    .set(AUTH)
    .then((r) => r);
const pushDeliveryRow = () =>
  createWebhookDeliveryRecord({
    eventType: 'push',
    matched: true,
    status: 'triggered',
    payloadPreview: '{}',
  });
function safeBody(req: Request): Record<string, unknown> {
  return req.body && typeof req.body === 'object'
    ? (req.body as Record<string, unknown>)
    : {};
}
function triggerBearer(
  app: Express,
  taskId: string,
  secret: string,
  body: string | object = { event: 'push' },
) {
  return request(app)
    .post(`/scheduled-tasks/${taskId}/webhook/trigger`)
    .set('Authorization', `Bearer ${secret}`)
    .send(body)
    .then((res) => res);
}
function signedPullRequest(
  app: Express,
  id: string,
  secret: string,
  body: object,
) {
  const raw = JSON.stringify(body);
  const sig = createHmac('sha256', secret).update(raw).digest('hex');
  return request(app)
    .post(`/scheduled-tasks/${id}/webhook/trigger`)
    .set('Content-Type', 'application/json')
    .set('X-GitHub-Event', 'pull_request')
    .set('X-Hub-Signature-256', `sha256=${sig}`)
    .send(raw);
}
function makeGenerationGuard() {
  let open = true;
  let closeAfter: number | null = null;
  let checks = 0;
  const reset = (after: number | null) => {
    checks = 0;
    open = true;
    closeAfter = after;
  };
  return {
    guard: {
      get closed() {
        return !open;
      },
      assertOpen() {
        checks += 1;
        if (!open) {
          throw Object.assign(new Error('closed'), {
            code: 'workspace_generation_closed',
          });
        }
        if (closeAfter !== null && checks >= closeAfter) open = false;
      },
    } as WorkspaceRuntime['generationGuard'],
    close: () => void (open = false),
    reopen: () => reset(null),
    arm: () => reset(1),
  };
}
type Blocker = (() => Promise<void>) | null;
function createFakeBridge(workspaceCwd: string) {
  let seq = 0;
  const prompts: Array<{ sessionId: string; text: string }> = [];
  const titles: string[] = [];
  const resumed: Array<{ sessionId: string; workspaceCwd: string }> = [];
  const activeSessions = new Set<string>();
  const busySessions = new Set<string>();
  const pendingInteractionSessions = new Set<string>();
  const workspaceOverrides = new Map<string, string>();
  let promptBlocker: Blocker = null;
  let spawnBlocker: Blocker = null;
  let resumeBlocker: Blocker = null;
  const bridge: ScheduledTasksSessionBridge = {
    async spawnOrAttach() {
      if (spawnBlocker) await spawnBlocker();
      seq += 1;
      const sessionId = `10000000-0000-4000-8000-${String(seq).padStart(12, '0')}`;
      activeSessions.add(sessionId);
      return { sessionId, modelApplied: true };
    },
    async resumeSession(req) {
      // Mirror the real bridge contract: restoreSession resolves the workspace
      // key from req.workspaceCwd and rejects a missing value.
      if (!req.workspaceCwd || typeof req.workspaceCwd !== 'string') {
        throw new Error(
          `workspaceCwd must be an absolute path; got "${String(req.workspaceCwd)}"`,
        );
      }
      if (resumeBlocker) await resumeBlocker();
      resumed.push({
        sessionId: req.sessionId,
        workspaceCwd: req.workspaceCwd,
      });
      activeSessions.add(req.sessionId);
    },
    async sendPrompt(sessionId, req, _signal, context) {
      const text = req.prompt.map((part) => part.text).join('\n');
      prompts.push({ sessionId, text });
      if (promptBlocker) await promptBlocker();
      context?.onPromptAdmitted?.();
      return {};
    },
    async closeSession(sessionId) {
      activeSessions.delete(sessionId);
    },
    updateSessionMetadata(_sessionId, metadata) {
      if (metadata.displayName) titles.push(metadata.displayName);
    },
    getSessionSummary(sessionId) {
      if (!activeSessions.has(sessionId)) {
        throw new SessionNotFoundError(sessionId);
      }
      return {
        workspaceCwd: workspaceOverrides.get(sessionId) ?? workspaceCwd,
        hasActivePrompt: busySessions.has(sessionId),
        pendingInteractionCount: Number(
          pendingInteractionSessions.has(sessionId),
        ),
      };
    },
  };
  return {
    bridge,
    prompts,
    titles,
    resumed,
    activeSessions,
    busySessions,
    pendingInteractionSessions,
    workspaceOverrides,
    setPromptBlocker: (fn: Blocker) => void (promptBlocker = fn),
    setSpawnBlocker: (fn: Blocker) => void (spawnBlocker = fn),
    setResumeBlocker: (fn: Blocker) => void (resumeBlocker = fn),
  };
}
describe('scheduled-tasks webhook management and trigger routes', () => {
  let tmpRoot: string;
  let primaryWorkspace: string;
  let secondaryWorkspace: string;
  let primaryRuntimeDir: string;
  let secondaryRuntimeDir: string;
  beforeEach(async () => {
    tmpRoot = await fsp.realpath(
      await fsp.mkdtemp(path.join(os.tmpdir(), 'qwen-sched-wh-')),
    );
    primaryWorkspace = path.join(tmpRoot, 'primary');
    secondaryWorkspace = path.join(tmpRoot, 'secondary');
    primaryRuntimeDir = path.join(tmpRoot, 'runtime-primary');
    secondaryRuntimeDir = path.join(tmpRoot, 'runtime-secondary');
    await Promise.all([
      fsp.mkdir(primaryWorkspace, { recursive: true }),
      fsp.mkdir(secondaryWorkspace, { recursive: true }),
      fsp.mkdir(primaryRuntimeDir, { recursive: true }),
      fsp.mkdir(secondaryRuntimeDir, { recursive: true }),
    ]);
  });
  afterEach(async () => {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  });
  function buildApp(options?: {
    guard?: ScheduledTaskWebhookGuard;
    secondaryTrusted?: boolean;
    secondaryDraining?: boolean;
    rateLimiter?: ReturnType<typeof createRateLimiter>;
    hidePrimaryBridge?: boolean;
    generationGuard?: WorkspaceRuntime['generationGuard'];
  }) {
    const primaryBridgeHarness = createFakeBridge(primaryWorkspace);
    const secondaryBridgeHarness = createFakeBridge(secondaryWorkspace);
    const primaryRuntime = {
      workspaceId: 'ws-primary',
      workspaceCwd: primaryWorkspace,
      sessionRuntimeBaseDir: primaryRuntimeDir,
      trusted: true,
      bridge: primaryBridgeHarness.bridge,
      provenance: 'primary',
      ...(options?.generationGuard
        ? { generationGuard: options.generationGuard }
        : {}),
    } as unknown as WorkspaceRuntime;
    const secondaryRuntime = {
      workspaceId: 'ws-secondary',
      workspaceCwd: secondaryWorkspace,
      sessionRuntimeBaseDir: secondaryRuntimeDir,
      trusted: options?.secondaryTrusted ?? true,
      bridge: secondaryBridgeHarness.bridge,
      provenance: 'registered',
      ...(options?.generationGuard
        ? { generationGuard: options.generationGuard }
        : {}),
    } as unknown as WorkspaceRuntime;
    const registry = {
      primaryEntry: { state: 'active', current: { runtime: primaryRuntime } },
      getEntryByWorkspaceId(id: string) {
        if (id === 'ws-primary') {
          return { state: 'active', current: { runtime: primaryRuntime } };
        }
        if (id === 'ws-secondary') {
          if (options?.secondaryDraining) {
            return { state: 'draining', current: undefined };
          }
          return { state: 'active', current: { runtime: secondaryRuntime } };
        }
        return undefined;
      },
      getEntryByWorkspaceCwd() {
        return undefined;
      },
      resolveLiveSessionOwner: () => undefined,
    } as unknown as WorkspaceRegistry;
    const app = express();
    const guard = options?.guard ?? new ScheduledTaskWebhookGuard();
    // External trigger routes sit BEFORE daemon bearerAuth.
    registerScheduledTaskWebhookTriggerRoutes(app, {
      boundWorkspace: primaryWorkspace,
      bridge: primaryBridgeHarness.bridge,
      getRuntime: () => primaryRuntime,
      rateLimiter: options?.rateLimiter,
      guard,
    });
    registerWorkspaceQualifiedScheduledTaskWebhookTriggerRoutes(app, {
      workspaceRegistry: registry,
      manageScheduledTaskSessions: true,
      rateLimiter: options?.rateLimiter,
      guard,
    });
    // Simulated daemon bearer gate for management routes only.
    app.use((req, res, next) => {
      if (req.get('authorization') !== 'Bearer daemon-operator-token') {
        res.status(401).json({ error: 'Daemon bearer required' });
        return;
      }
      next();
    });
    app.use(express.json());
    const mutate =
      () =>
      (_req: Request, _res: express.Response, next: express.NextFunction) =>
        next();
    registerScheduledTasksRoutes(app, {
      boundWorkspace: primaryWorkspace,
      mutate,
      safeBody,
      bridge: options?.hidePrimaryBridge
        ? undefined
        : primaryBridgeHarness.bridge,
      getRuntime: () => primaryRuntime,
    });
    registerWorkspaceQualifiedScheduledTasksRoutes(app, {
      workspaceRegistry: registry,
      mutate,
      safeBody,
      manageScheduledTaskSessions: true,
    });
    return { app, primaryBridgeHarness, secondaryBridgeHarness };
  }
  const inPrimary = <T>(fn: () => T) =>
    Storage.runWithResolvedRuntimeBaseDir(primaryRuntimeDir, fn);
  const listAll = (app: Express) =>
    request(app).get('/scheduled-tasks').set(AUTH);
  it('supports webhook CRUD, exposes secret only on initial create and rotate, redacts list/get, and cascades task delete', async () => {
    const { app } = buildApp();
    const createdTask = await postTask(app, {
      name: 'PR Patrol',
      prompt: 'Check PR queue.',
    });
    const taskId = createdTask.body.id as string;
    const missing = await getWebhook(app, taskId);
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('webhook_not_configured');
    const putInitial = await putWebhook(app, taskId, {
      enabled: true,
      authMode: 'bearer',
      filter: {
        eventTypes: ['pull_request'],
        mode: 'all',
        conditions: [{ path: 'action', operator: 'equals', value: 'opened' }],
      },
    });
    expect(putInitial.status).toBe(200);
    const firstSecret = putInitial.body.webhook.secret as string;
    expect(firstSecret).toMatch(/^qwh_/);
    expect(putInitial.body.webhook.secretPreview).toContain('…');
    expect(putInitial.body.webhook.triggerPath).toBe(
      `/scheduled-tasks/${taskId}/webhook/trigger`,
    );
    // Subsequent GET and list must NEVER return plaintext secret.
    const getConfig = await getWebhook(app, taskId);
    expect(getConfig.status).toBe(200);
    expect(getConfig.body.webhook.secret).toBeUndefined();
    expect(getConfig.body.webhook.secretPreview).toBe(
      putInitial.body.webhook.secretPreview,
    );
    const listTasks = await listAll(app);
    expect(listTasks.status).toBe(200);
    expect(listTasks.body.tasks[0].webhook.enabled).toBe(true);
    expect(listTasks.body.tasks[0].webhook.secret).toBeUndefined();
    // Plain update does not return plaintext secret.
    const putUpdate = await putWebhook(app, taskId, {
      enabled: true,
      authMode: 'hmac_sha256',
    });
    expect(putUpdate.status).toBe(200);
    expect(putUpdate.body.webhook.secret).toBeUndefined();
    // Rotate returns a brand new secret once.
    const rotated = await rotWh(app, taskId);
    expect(rotated.status).toBe(200);
    expect(rotated.body.webhook.secret).toMatch(/^qwh_/);
    expect(rotated.body.webhook.secret).not.toBe(firstSecret);
    // Deleting the task cascades webhook deletion.
    const deletedTask = await delT(app, taskId);
    expect(deletedTask.status).toBe(200);
    // Old secret now returns 401 with an HMAC signature that would succeed if
    // the record still existed (auth mode is hmac_sha256 after putUpdate).
    const afterDeleteTrigger = await signedPullRequest(
      app,
      taskId,
      rotated.body.webhook.secret,
      { action: 'opened' },
    );
    expect(afterDeleteTrigger.status).toBe(401);
  });
  it('triggers persistent and per_run tasks via Bearer and HMAC-SHA256 without daemon bearer auth, filters events, redacts deliveries, and rejects bad credentials without polluting logs', async () => {
    const { app, primaryBridgeHarness } = buildApp();
    // Create a persistent task.
    const persistentTask = await postTask(app, {
      name: 'Deploy Watcher',
      prompt: 'Inspect the incoming webhook event.',
      sessionMode: 'persistent',
    });
    const persistentId = persistentTask.body.id as string;
    const boundSessionId = persistentTask.body.sessionId as string;
    const whPut = await putWebhook(app, persistentId, {
      enabled: true,
      authMode: 'hmac_sha256',
      filter: {
        eventTypes: ['pull_request'],
        mode: 'all',
        conditions: [
          { path: 'action', operator: 'in', value: 'opened, synchronize' },
        ],
      },
    });
    const secret = whPut.body.webhook.secret as string;
    // 1. Invalid signature -> 401 and must NOT record a delivery entry.
    const unauth = await request(app)
      .post(`/scheduled-tasks/${persistentId}/webhook/trigger`)
      .set('X-Hub-Signature-256', 'sha256=' + '0'.repeat(64))
      .set('X-GitHub-Event', 'pull_request')
      .send({ action: 'opened' });
    expect(unauth.status).toBe(401);
    const deliveriesAfterUnauth = await getDel(app, persistentId);
    expect(deliveriesAfterUnauth.body.total).toBe(0);
    // 2. Valid HMAC but non-matching filter -> 202 filtered, no prompt dispatched.
    const filteredRes = await signedPullRequest(app, persistentId, secret, {
      action: 'closed',
      api_token: 'secret-1',
    });
    expect(filteredRes.status).toBe(202);
    expect(filteredRes.body.triggered).toBe(false);
    expect(filteredRes.body.status).toBe('filtered');
    expect(primaryBridgeHarness.prompts).toHaveLength(0);
    // 3. Simulate dormant bound session -> resumeSession revives and dispatches prompt.
    primaryBridgeHarness.activeSessions.delete(boundSessionId);
    const triggeredRes = await signedPullRequest(app, persistentId, secret, {
      action: 'opened',
      pull_request: { number: 99 },
      client_secret: 'top-secret-value',
    }).set('Cookie', 'sid=must-not-appear');
    expect(triggeredRes.status).toBe(202);
    expect(triggeredRes.body.triggered).toBe(true);
    expect(triggeredRes.body.runSessionId).toBe(boundSessionId);
    expect(primaryBridgeHarness.resumed).toContainEqual({
      sessionId: boundSessionId,
      workspaceCwd: primaryWorkspace,
    });
    expect(primaryBridgeHarness.prompts).toHaveLength(1);
    expect(primaryBridgeHarness.prompts[0]?.text).not.toContain(
      'top-secret-value',
    );
    expect(primaryBridgeHarness.prompts[0]?.text).toContain('[REDACTED]');
    expect(primaryBridgeHarness.prompts[0]?.text).toContain(
      'Do not create or modify a schedule',
    );
    // Deliveries log shows newest first with sensitive fields/headers redacted.
    const deliveriesRes = await getDel(app, persistentId);
    expect(deliveriesRes.status).toBe(200);
    expect(deliveriesRes.body.total).toBe(2);
    expect(deliveriesRes.body.deliveries[0].status).toBe('triggered');
    expect(deliveriesRes.body.deliveries[0].payloadPreview).not.toContain(
      'top-secret-value',
    );
    expect(deliveriesRes.body.deliveries[0].headers?.cookie).toBeUndefined();
    expect(deliveriesRes.body.deliveries[1].status).toBe('filtered');
    // 4. Create a per_run task and trigger via Bearer.
    const perRun = await createWebhookTask(app, {
      name: 'Per-run Audit',
      cron: '0 10 * * *',
      prompt: 'Run per-run check.',
      sessionMode: 'per_run',
    });
    const perRunTrigger = await triggerBearer(app, perRun.id, perRun.secret, {
      event: 'release',
      tag: 'v1.2.3',
    });
    expect(perRunTrigger.status).toBe(202);
    expect(perRunTrigger.body.triggered).toBe(true);
    expect(perRunTrigger.body.runSessionId).toBeTruthy();
    expect(perRunTrigger.body.runSessionId).not.toBe(perRun.sessionId);
  });
  it('enforces per-task rate limit, concurrency cap, payload size limit, and disabled guard', async () => {
    const guard = new ScheduledTaskWebhookGuard({
      rateLimitWindowMs: 60_000,
      maxRequestsPerWindow: 2,
      maxConcurrentPerTask: 1,
    });
    const { app, primaryBridgeHarness } = buildApp({ guard });
    const { id: taskId, secret } = await createWebhookTask(app, {
      name: 'Rate-limited task',
      prompt: 'Check alerts.',
    });
    // Oversized body (>256 KiB) -> 413 before auth/dispatch.
    const oversized = await request(app)
      .post(`/scheduled-tasks/${taskId}/webhook/trigger`)
      .set('Authorization', `Bearer ${secret}`)
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ blob: 'a'.repeat(300 * 1024) }));
    expect(oversized.status).toBe(413);
    expect(oversized.body.code).toBe('webhook_payload_too_large');
    // Concurrency protection: hold first trigger in-flight while second arrives.
    const first = makeBlocker();
    primaryBridgeHarness.setPromptBlocker(first.fn);
    const req1 = triggerBearer(app, taskId, secret, { seq: 1 });
    await first.startedP;
    const req2 = await triggerBearer(app, taskId, secret, { seq: 2 });
    expect(req2.status).toBe(429);
    expect(req2.body.code).toBe('webhook_concurrency_limited');
    first.release();
    const res1 = await req1;
    expect(res1.status).toBe(202);
    primaryBridgeHarness.setPromptBlocker(null);
    // Third request within same minute hits per-task rate limit (max 2/window).
    const req3 = await triggerBearer(app, taskId, secret, { seq: 3 });
    expect(req3.status).toBe(429);
    expect(req3.body.code).toBe('webhook_rate_limited');
    expect(req3.headers['retry-after']).toBeDefined();
    // Separate task verifies disabled webhook guard (409 webhook_disabled).
    const disabled = await createWebhookTask(
      app,
      { name: 'Disabled webhook task', prompt: 'No-op.' },
      { enabled: false },
    );
    const disabledTrigger = await triggerBearer(
      app,
      disabled.id,
      disabled.secret,
      {},
    );
    expect(disabledTrigger.status).toBe(409);
    expect(disabledTrigger.body.code).toBe('webhook_disabled');
    // Busy persistent session (hasActivePrompt === true) returns 429 webhook_concurrency_limited.
    const busy = await createWebhookTask(app, {
      name: 'Busy persistent task',
      prompt: 'Check.',
    });
    primaryBridgeHarness.busySessions.add(busy.sessionId);
    const busyRes = await triggerBearer(app, busy.id, busy.secret);
    expect(busyRes.status).toBe(429);
    expect(busyRes.body.code).toBe('webhook_concurrency_limited');
    expect(busyRes.headers['retry-after']).toBe('5');
    // Pending interaction on the bound session also blocks dispatch.
    primaryBridgeHarness.busySessions.delete(busy.sessionId);
    primaryBridgeHarness.pendingInteractionSessions.add(busy.sessionId);
    const pendingRes = await triggerBearer(app, busy.id, busy.secret);
    expect(pendingRes.status).toBe(429);
    expect(pendingRes.body.code).toBe('webhook_concurrency_limited');
    expect(pendingRes.body.error).toContain('pending interaction');
  });
  it('rejects a mismatched persistent session workspace and throttles pre-auth IP floods', async () => {
    const { app, primaryBridgeHarness } = buildApp();
    const task = await createWebhookTask(app, {
      name: 'Workspace mismatch task',
      prompt: 'Check.',
    });
    primaryBridgeHarness.workspaceOverrides.set(
      task.sessionId,
      '/some/other/workspace',
    );
    const mismatch = await triggerBearer(app, task.id, task.secret, {
      event: 'release',
    });
    expect(mismatch.status).toBe(409);
    expect(mismatch.body.code).toBe('session_workspace_mismatch');
    expect(mismatch.body.error).toContain('workspace mismatch');
    const limiter = createRateLimiter({
      tiers: {
        prompt: { windowMs: 60_000, max: 100 },
        mutation: { windowMs: 60_000, max: 1 },
        read: { windowMs: 60_000, max: 100 },
      },
      hostname: '127.0.0.1',
    });
    try {
      const limitedApp = buildApp({ rateLimiter: limiter }).app;
      const first = await request(limitedApp)
        .post('/scheduled-tasks/unknown-task/webhook/trigger')
        .send({});
      expect(first.status).toBe(401);
      const second = await request(limitedApp)
        .post('/scheduled-tasks/unknown-task/webhook/trigger')
        .send({});
      expect(second.status).toBe(429);
      expect(second.body.code).toBe('rate_limit_exceeded');
      expect(second.body.tier).toBe('mutation');
    } finally {
      limiter.dispose();
    }
  });
  it('keeps gate instructions in webhook-triggered prompts, rejects one-shot webhooks, and counts malformed JSON against the per-task rate limit', async () => {
    // Gated per_run task keeps the existing manual-run gate instructions.
    const { app, primaryBridgeHarness } = buildApp();
    const gatedTask = await createWebhookTask(app, {
      name: 'Gated Webhook Task',
      prompt: 'Run gated checks.',
      sessionMode: 'per_run',
      gate: 'test -f ready.txt',
    });
    const gatedTrigger = await triggerBearer(
      app,
      gatedTask.id,
      gatedTask.secret,
      { event: 'release' },
    );
    expect(gatedTrigger.status).toBe(202);
    expect(primaryBridgeHarness.prompts).toHaveLength(1);
    expect(primaryBridgeHarness.prompts[0]?.text).toContain(
      'Manual run of a gated scheduled task',
    );
    expect(primaryBridgeHarness.prompts[0]?.text).toContain(
      'test -f ready.txt',
    );
    expect(primaryBridgeHarness.prompts[0]?.text).toContain(
      'Run gated checks.',
    );
    // One-shot tasks cannot configure a webhook, and an existing webhook on a
    // task later converted to one-shot refuses to trigger.
    const oneShotTask = await postTask(app, {
      name: 'One-shot Task',
      prompt: 'Run once.',
      recurring: false,
    });
    const oneShotPut = await putWebhook(app, oneShotTask.body.id);
    expect(oneShotPut.status).toBe(409);
    expect(oneShotPut.body.code).toBe('webhook_requires_recurring');
    const convertedTask = await postTask(app, {
      name: 'Converted To One-shot',
      prompt: 'Run converted.',
    });
    const convertedPatch = await patchT(app, convertedTask.body.id, {
      recurring: false,
    });
    expect(convertedPatch.status).toBe(200);
    const seededWebhook = await inPrimary(() =>
      upsertScheduledTaskWebhookRecord(primaryWorkspace, {
        taskId: convertedTask.body.id,
        sessionId: convertedTask.body.sessionId ?? null,
        enabled: true,
        authMode: 'bearer',
      }),
    );
    const convertedTrigger = await triggerBearer(
      app,
      convertedTask.body.id,
      seededWebhook.record.secret,
      { event: 'release' },
    );
    expect(convertedTrigger.status).toBe(409);
    expect(convertedTrigger.body.code).toBe('webhook_requires_recurring');
    // Malformed JSON with valid credentials consumes the per-task rate limit.
    const rateGuard = new ScheduledTaskWebhookGuard({
      rateLimitWindowMs: 60_000,
      maxRequestsPerWindow: 1,
      maxConcurrentPerTask: 1,
    });
    const limitedApp = buildApp({ guard: rateGuard }).app;
    const rateTask = await createWebhookTask(limitedApp, {
      name: 'Malformed JSON Rate Task',
      prompt: 'Rate check.',
    });
    const malformed = await request(limitedApp)
      .post(`/scheduled-tasks/${rateTask.id}/webhook/trigger`)
      .set('Authorization', `Bearer ${rateTask.secret}`)
      .set('Content-Type', 'application/json')
      .send('{not-json');
    expect(malformed.status).toBe(400);
    expect(malformed.body.code).toBe('invalid_json');
    const overLimit = await triggerBearer(
      limitedApp,
      rateTask.id,
      rateTask.secret,
      { seq: 1 },
    );
    expect(overLimit.status).toBe(429);
    expect(overLimit.body.code).toBe('webhook_rate_limited');
  });
  it('keeps workspace-scoped webhook routes strictly inside the resolved runtime and never falls back to primary', async () => {
    const { app, primaryBridgeHarness, secondaryBridgeHarness } = buildApp();
    // Create tasks in BOTH primary and secondary workspaces.
    const primaryTask = await postTask(app, {
      name: 'Primary Task',
      prompt: 'Primary prompt.',
    });
    const secondaryTask = await request(app)
      .post('/workspaces/ws-secondary/scheduled-tasks')
      .set(AUTH)
      .send({
        name: 'Secondary Task',
        cron: '0 9 * * *',
        prompt: 'Secondary prompt.',
        recurring: true,
      });
    const primaryWh = await putWebhook(app, primaryTask.body.id);
    const secondaryWh = await request(app)
      .put(
        `/workspaces/ws-secondary/scheduled-tasks/${secondaryTask.body.id}/webhook`,
      )
      .set(AUTH)
      .send({ enabled: true, authMode: 'bearer' });
    expect(secondaryWh.body.webhook.triggerPath).toBe(
      `/workspaces/ws-secondary/scheduled-tasks/${secondaryTask.body.id}/webhook/trigger`,
    );
    // Secondary webhook triggers ONLY secondary runtime, never primary.
    const secTrigger = await request(app)
      .post(secondaryWh.body.webhook.triggerPath)
      .set('Authorization', `Bearer ${secondaryWh.body.webhook.secret}`)
      .send({ event: 'deploy' });
    expect(secTrigger.status).toBe(202);
    expect(secondaryBridgeHarness.prompts).toHaveLength(1);
    expect(primaryBridgeHarness.prompts).toHaveLength(0);
    // Unknown workspace must fail closed (400 workspace_mismatch), never fall back to primary!
    const unknownWs = await request(app)
      .post(
        `/workspaces/ws-unknown/scheduled-tasks/${primaryTask.body.id}/webhook/trigger`,
      )
      .set('Authorization', `Bearer ${primaryWh.body.webhook.secret}`)
      .send({});
    expect(unknownWs.status).toBe(400);
    expect(unknownWs.body.code).toBe('workspace_mismatch');
    expect(primaryBridgeHarness.prompts).toHaveLength(0);
    for (const [options, status] of [
      [{ secondaryTrusted: false }, 403],
      [{ secondaryDraining: true }, 503],
    ] as const) {
      const blocked = buildApp(options);
      const result = await request(blocked.app)
        .post(secondaryWh.body.webhook.triggerPath)
        .set('Authorization', `Bearer ${secondaryWh.body.webhook.secret}`)
        .send({});
      expect(result.status).toBe(status);
      expect(blocked.primaryBridgeHarness.prompts).toEqual([]);
      expect(blocked.secondaryBridgeHarness.prompts).toEqual([]);
    }
    const secondaryFile = Storage.runWithResolvedRuntimeBaseDir(
      secondaryRuntimeDir,
      () => getScheduledTaskWebhooksFilePath(secondaryWorkspace),
    );
    expect(await fsp.readFile(secondaryFile, 'utf8')).toContain(
      secondaryTask.body.id,
    );
    expect(
      await fsp.readFile(webhookPaths().webhookPath, 'utf8'),
    ).not.toContain(secondaryTask.body.id);
  });
  it('rejects configuring a webhook before the task has a bound session', async () => {
    const { app } = buildApp({ hidePrimaryBridge: true });
    const created = await postTask(app, {
      name: 'Unbound webhook task',
      prompt: 'Run later.',
    });
    expect(created.body.sessionId ?? null).toBeNull();
    const put = await putWebhook(app, created.body.id);
    expect(put.status).toBe(409);
    expect(put.body.code).toBe('webhook_session_unbound');
  });
  it('drops stale in-flight deliveries after webhook delete and recreate', async () => {
    const { app, primaryBridgeHarness } = buildApp();
    const task = await createWebhookTask(app, { sessionMode: 'per_run' });
    const blocker = makeBlocker();
    primaryBridgeHarness.setSpawnBlocker(blocker.fn);
    const oldTriggerP = triggerBearer(app, task.id, task.secret, {
      event: 'release',
    });
    await blocker.startedP;
    expect((await delWebhook(app, task.id)).status).toBe(200);
    const recreated = await putWebhook(app, task.id);
    expect(recreated.status).toBe(200);
    expect(recreated.body.webhook.secret).not.toBe(task.secret);
    blocker.release();
    const oldTrigger = await oldTriggerP;
    primaryBridgeHarness.setSpawnBlocker(null);
    expect(oldTrigger.status).toBe(202);
    expect(oldTrigger.body.triggered).toBe(true);
    const deliveries = await getDel(app, task.id);
    expect(deliveries.body.total).toBe(0);
  });
  it('keeps corrupt webhook and delivery stores intact and surfaces diagnostic errors', async () => {
    const { app } = buildApp();
    const taskA = await createWebhookTask(app);
    const taskB = await postTask(app, { name: 'B', prompt: 'B.' });
    expect((await triggerBearer(app, taskA.id, taskA.secret)).status).toBe(202);
    const { webhookPath, deliveriesPath } = webhookPaths();
    const validConfig = await fsp.readFile(webhookPath, 'utf8');
    const corruptConfig = validConfig.trimEnd().slice(0, -1);
    await fsp.writeFile(webhookPath, corruptConfig, 'utf8');
    const g1 = await getWebhook(app, taskA.id);
    expect([g1.status, g1.body.code]).toEqual([500, 'webhook_store_corrupt']);
    const p1 = await putWebhook(app, taskB.body.id);
    expect([p1.status, p1.body.code]).toEqual([500, 'webhook_store_corrupt']);
    expect(await fsp.readFile(webhookPath, 'utf8')).toBe(corruptConfig);
    const listRes = await listAll(app);
    expect([listRes.status, listRes.body.tasks.length]).toEqual([200, 2]);
    expect(await fsp.readFile(webhookPath, 'utf8')).toBe(corruptConfig);
    await fsp.writeFile(webhookPath, validConfig, 'utf8');
    const validDeliveries = await fsp.readFile(deliveriesPath, 'utf8');
    const corruptDeliveries = validDeliveries.trimEnd().slice(0, -1);
    await fsp.writeFile(deliveriesPath, corruptDeliveries, 'utf8');
    const { enabled, secret, lastDeliveryAt } = (
      await getWebhook(app, taskA.id)
    ).body.webhook;
    expect([enabled, secret, lastDeliveryAt]).toEqual([true, undefined, null]);
    const putB = await putWebhook(app, taskB.body.id);
    expect(putB.body.webhook.secret).toMatch(/^qwh_/);
    const rotated = await rotWh(app, taskA.id);
    expect(rotated.status).toBe(200);
    expect(rotated.body.webhook.secret).not.toBe(taskA.secret);
    const d2 = await getDel(app, taskA.id);
    expect([d2.status, d2.body.code]).toEqual([500, 'webhook_store_corrupt']);
    expect(await fsp.readFile(deliveriesPath, 'utf8')).toBe(corruptDeliveries);
    const raw =
      '{"version":1,"byTask":{"x":[{"id":"d1","receivedAt":1,"eventType":{},"matched":true,"status":"triggered","payloadPreview":"{}"}]}}';
    await fsp.writeFile(deliveriesPath, raw, 'utf8');
    const g = await getDel(app, taskA.id);
    expect([g.status, g.body.code]).toEqual([500, 'webhook_store_corrupt']);
    const d = await delWebhook(app, taskA.id);
    expect([d.status, d.body.code]).toEqual([500, 'webhook_store_corrupt']);
    expect((await getWebhook(app, taskA.id)).body.webhook.enabled).toBe(true);
    expect(await fsp.readFile(deliveriesPath, 'utf8')).toBe(raw);
  });
  it('blocks converting a webhook-configured task to one-shot and preserves another session during PATCH -> run', async () => {
    const { app } = buildApp();
    const {
      id: taskId,
      sessionId,
      secret,
    } = await createWebhookTask(app, {
      name: 'Webhook conversion task',
      prompt: 'Run webhook task.',
    });
    const ownerQuery = `?expectedSessionId=${encodeURIComponent(sessionId)}`;
    const triggered = await triggerBearer(app, taskId, secret);
    expect(triggered.status).toBe(202);
    await inPrimary(async () => {
      await updateCronTasks(primaryWorkspace, (tasks) => [
        ...tasks,
        { ...tasks[0]!, sessionId: 'other-session', sessionOwnedByTask: true },
      ]);
      await upsertScheduledTaskWebhookRecord(primaryWorkspace, {
        taskId,
        sessionId: 'other-session',
        enabled: true,
        authMode: 'bearer',
      });
      await appendScheduledTaskWebhookDelivery(
        primaryWorkspace,
        taskId,
        'other-session',
        pushDeliveryRow(),
      );
    });
    const blocked = await request(app)
      .patch(`/scheduled-tasks/${taskId}${ownerQuery}`)
      .set(AUTH)
      .send({ recurring: false });
    expect(blocked.status).toBe(409);
    expect(blocked.body.code).toBe('task_has_webhook');
    expect(blocked.body.error).toContain('Remove the webhook');
    const blockedTask = await taskView(app, taskId);
    expect(blockedTask?.recurring).toBe(true);
    expect(blockedTask?.webhook?.enabled).toBe(true);
    const removed = await request(app)
      .delete(`/scheduled-tasks/${taskId}/webhook${ownerQuery}`)
      .set(AUTH);
    expect(removed.status).toBe(200);
    const converted = await request(app)
      .patch(`/scheduled-tasks/${taskId}${ownerQuery}`)
      .set(AUTH)
      .send({ recurring: false });
    expect(converted.status).toBe(200);
    expect(converted.body.recurring).toBe(false);
    const run = await request(app)
      .post(`/scheduled-tasks/${taskId}/run${ownerQuery}`)
      .set(AUTH)
      .send({});
    expect(run.status).toBe(200);
    await inPrimary(async () => {
      expect(
        await getScheduledTaskWebhookRecord(
          primaryWorkspace,
          taskId,
          'other-session',
        ),
      ).toBeDefined();
      expect(
        (
          await listScheduledTaskWebhookDeliveryRecords(
            primaryWorkspace,
            taskId,
            'other-session',
          )
        ).total,
      ).toBe(1);
    });
  });
  it('wires pre-auth raw HMAC trigger and bearer-gated management routes end-to-end in createServeApp and suppresses both under executionSandbox', async () => {
    const fakeBridge = createFakeBridge(primaryWorkspace);
    const fullBridge = {
      ...fakeBridge.bridge,
      listSessions: () => [],
      getEventBus: () => ({ on: () => () => {} }),
      shutdown: async () => {},
      hasSession: (id: string) => fakeBridge.activeSessions.has(id),
      getSessionStatus: () => ({}),
    } as unknown as AcpSessionBridge;
    const hostHeader = '127.0.0.1:4180';
    const auth = {
      Host: hostHeader,
      Authorization: 'Bearer daemon-secret-token',
    };
    const serverOptions = {
      hostname: '127.0.0.1',
      port: 4180,
      mode: 'http-bridge' as const,
      workspace: primaryWorkspace,
      token: 'daemon-secret-token',
    };
    const app = createServeApp(serverOptions, undefined, {
      bridge: fullBridge,
      primaryWorkspaceTrusted: true,
      manageScheduledTaskSessions: true,
    });
    const caps = await request(app).get('/capabilities').set(auth);
    expect(caps.status).toBe(200);
    expect(caps.body.features).toContain('scheduled_task_webhooks');
    // Create task with operator bearer token.
    const created = await request(app).post('/scheduled-tasks').set(auth).send({
      name: 'Serve E2E Webhook',
      cron: '0 9 * * *',
      prompt: 'Process release.',
      recurring: true,
      sessionMode: 'persistent',
    });
    expect(created.status).toBe(201);
    const taskId = created.body.id as string;
    // Management route without daemon bearer is rejected (401).
    const mgmtUnauth = await request(app)
      .put(`/scheduled-tasks/${taskId}/webhook`)
      .set('Host', hostHeader)
      .send({ enabled: true, authMode: 'hmac_sha256' });
    expect(mgmtUnauth.status).toBe(401);
    // Configure HMAC-SHA256 webhook with operator bearer.
    const whRes = await request(app)
      .put(`/scheduled-tasks/${taskId}/webhook`)
      .set(auth)
      .send({ enabled: true, authMode: 'hmac_sha256' });
    expect(whRes.status).toBe(200);
    const secret = whRes.body.webhook.secret as string;
    // External caller sends raw JSON + HMAC without daemon bearer token -> 202 triggered.
    const rawPayload = '{"event":"release","version":"2.0.0"}';
    const sig = createHmac('sha256', secret).update(rawPayload).digest('hex');
    const triggerRes = await request(app)
      .post(`/scheduled-tasks/${taskId}/webhook/trigger`)
      .set('Host', hostHeader)
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', `sha256=${sig}`)
      .send(rawPayload);
    expect(triggerRes.status).toBe(202);
    expect(triggerRes.body.triggered).toBe(true);
    expect(fakeBridge.prompts).toHaveLength(1);
    // Under executionSandbox, capability is suppressed and webhook trigger is blocked.
    const sandboxedApp = createServeApp(serverOptions, undefined, {
      bridge: fullBridge,
      primaryWorkspaceTrusted: true,
      executionSandbox: {
        backend: 'bwrap',
        filesystem: 'workspace-write',
        network: 'closed',
      },
    });
    const sandboxCaps = await request(sandboxedApp)
      .get('/capabilities')
      .set(auth);
    expect(sandboxCaps.status).toBe(200);
    expect(sandboxCaps.body.features).not.toContain('scheduled_task_webhooks');
    // Pre-auth trigger route is not mounted under sandbox -> falls through to bearerAuth (401).
    const sandboxTriggerUnauth = await request(sandboxedApp)
      .post(`/scheduled-tasks/${taskId}/webhook/trigger`)
      .set('Host', hostHeader)
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', `sha256=${sig}`)
      .send(rawPayload);
    expect(sandboxTriggerUnauth.status).toBe(401);
    // Even with operator bearer token, sandbox HTTP route allowlist blocks it (400 unsupported_operation).
    const sandboxTriggerAuthed = await request(sandboxedApp)
      .post(`/scheduled-tasks/${taskId}/webhook/trigger`)
      .set(auth)
      .set('Content-Type', 'application/json')
      .send(rawPayload);
    expect(sandboxTriggerAuthed.status).toBe(400);
    expect(sandboxTriggerAuthed.body.code).toBe('unsupported_operation');
    expect(fakeBridge.prompts).toHaveLength(1);
  });
  it('serializes concurrent one-shot conversion and webhook creation', async () => {
    const { app } = buildApp();
    for (let i = 0; i < 10; i += 1) {
      const created = await postTask(app, {
        name: `Race task ${i}`,
        prompt: 'Run race task.',
        sessionMode: 'persistent',
      });
      const id = created.body.id as string;
      const [patchRes, putRes] = await Promise.all([
        patchT(app, id, { recurring: false }),
        putWebhook(app, id),
      ]);
      expect([patchRes.status, putRes.status].sort()).toEqual([200, 409]);
      if (patchRes.status === 409) {
        expect(patchRes.body.code).toBe('task_has_webhook');
        expect(putRes.status).toBe(200);
      } else {
        expect(putRes.status).toBe(409);
        expect(putRes.body.code).toBe('webhook_requires_recurring');
      }
      const task = await taskView(app, id);
      if (patchRes.status === 200) {
        expect(task.recurring).toBe(false);
        expect(task.webhook).toBeUndefined();
      } else {
        expect(task.recurring).toBe(true);
        expect(task.webhook?.enabled).toBe(true);
      }
    }
  });
  it('surfaces webhook delete cleanup failure and isolates recreated instance history', async () => {
    const { app } = buildApp();
    const first = await createWebhookTask(app);
    const trigger1 = await triggerBearer(app, first.id, first.secret);
    expect(trigger1.status).toBe(202);
    const firstDeliveryId = trigger1.body.deliveryId as string;
    const { webhookPath, deliveriesPath } = webhookPaths();
    const validConfig = await fsp.readFile(webhookPath, 'utf8');
    const validDeliveries = await fsp.readFile(deliveriesPath, 'utf8');
    const corrupt = validDeliveries.trimEnd().slice(0, -1);
    await fsp.writeFile(deliveriesPath, corrupt, 'utf8');
    const failedDelete = await delWebhook(app, first.id);
    expect(failedDelete.status).toBe(500);
    expect(failedDelete.body.code).toBe('webhook_store_corrupt');
    expect(await fsp.readFile(deliveriesPath, 'utf8')).toBe(corrupt);
    expect(await fsp.readFile(webhookPath, 'utf8')).toBe(validConfig);
    await fsp.writeFile(deliveriesPath, validDeliveries, 'utf8');
    expect((await delWebhook(app, first.id)).status).toBe(200);
    const second = await putWebhook(app, first.id);
    expect(second.status).toBe(200);
    expect(second.body.webhook.secret).not.toBe(first.secret);
    await fsp.writeFile(deliveriesPath, validDeliveries, 'utf8');
    const recreatedConfig = await getWebhook(app, first.id);
    expect(recreatedConfig.body.webhook.lastDeliveryAt).toBeNull();
    expect(recreatedConfig.body.webhook.lastDeliveryStatus).toBeNull();
    expect((await getDel(app, first.id)).body.total).toBe(0);
    const trigger2 = await triggerBearer(
      app,
      first.id,
      second.body.webhook.secret,
      { event: 'push' },
    );
    expect(trigger2.status).toBe(202);
    const after = await getDel(app, first.id);
    expect(after.body.total).toBe(1);
    expect(after.body.deliveries[0].id).not.toBe(firstDeliveryId);
  });
  it('cascades webhook cleanup after task and session deletion even when delivery history is corrupt', async () => {
    const { app } = buildApp();
    const taskA = await createWebhookTaskWithDelivery(app, { name: 'A' });
    const taskB = await createWebhookTaskWithDelivery(app, { name: 'B' });
    const taskC = await createWebhookTaskWithDelivery(app, { name: 'C' });
    const { webhookPath, deliveriesPath } = webhookPaths();
    const validDeliveries = await fsp.readFile(deliveriesPath, 'utf8');
    const corrupt = validDeliveries.trimEnd().slice(0, -1);
    await fsp.writeFile(deliveriesPath, corrupt, 'utf8');
    expect((await delT(app, taskA.id)).status).toBe(200);
    await inPrimary(() =>
      removeTasksForSessions(primaryWorkspace, [taskB.sessionId]),
    );
    const config = JSON.parse(await fsp.readFile(webhookPath, 'utf8')) as {
      webhooks: Array<{ taskId: string }>;
    };
    expect(config.webhooks.map((entry) => entry.taskId)).toEqual([taskC.id]);
    expect(await fsp.readFile(deliveriesPath, 'utf8')).toBe(corrupt);
    await fsp.writeFile(deliveriesPath, validDeliveries, 'utf8');
    const retryA = await delWebhook(app, taskA.id);
    expect(retryA.status).toBe(404);
    expect(retryA.body.code).toBe('task_not_found');
    const deliveries = JSON.parse(
      await fsp.readFile(deliveriesPath, 'utf8'),
    ) as { byTask: Record<string, unknown[]> };
    const remainingKeys = Object.keys(deliveries.byTask);
    expect(remainingKeys).toHaveLength(1);
    expect(remainingKeys[0]).toContain(taskC.id);
    expect(
      (await getWebhook(app, taskC.id)).body.webhook.lastDeliveryAt,
    ).not.toBeNull();
    const list = await listAll(app);
    expect(list.body.tasks.map((entry: { id: string }) => entry.id)).toEqual([
      taskC.id,
    ]);
  });
  it('cleans up webhook config and deliveries after CronDeleteTool removes a durable task', async () => {
    const { app } = buildApp();
    const taskA = await createWebhookTaskWithDelivery(app, { name: 'A' });
    const taskC = await createWebhookTaskWithDelivery(app, { name: 'C' });
    const { webhookPath, deliveriesPath } = webhookPaths();
    const scheduler = new CronScheduler(primaryWorkspace);
    try {
      const result = await inPrimary(() =>
        new CronDeleteTool({
          getProjectRoot: () => primaryWorkspace,
          getCronScheduler: () => scheduler,
        } as Config)
          .build({ id: taskA.id })
          .execute(new AbortController().signal),
      );
      expect(result.error).toBeUndefined();
      expect(result.returnDisplay).toBe(`Cancelled ${taskA.id}`);
    } finally {
      scheduler.destroy();
    }
    const list = await listAll(app);
    expect(list.body.tasks.map((entry: { id: string }) => entry.id)).toEqual([
      taskC.id,
    ]);
    const config = JSON.parse(await fsp.readFile(webhookPath, 'utf8')) as {
      webhooks: Array<{ taskId: string }>;
    };
    expect(config.webhooks.map((entry) => entry.taskId)).toEqual([taskC.id]);
    const deliveries = JSON.parse(
      await fsp.readFile(deliveriesPath, 'utf8'),
    ) as { byTask: Record<string, unknown[]> };
    expect(Object.keys(deliveries.byTask)).toHaveLength(1);
    expect(Object.keys(deliveries.byTask)[0]).toContain(taskC.id);
    expect((await getWebhook(app, taskA.id)).status).toBe(404);
  });
  it('preserves recoverable webhook state when task or config file is temporarily missing', async () => {
    const { app } = buildApp();
    const task = await createWebhookTaskWithDelivery(app, {
      name: 'Missing file',
    });
    const bare = await request(app).post('/scheduled-tasks').set(AUTH).send({
      name: 'Bare',
      cron: '0 9 * * *',
      prompt: 'Bare.',
    });
    const bareDelete = await delWebhook(app, bare.body.id);
    expect(bareDelete.status).toBe(200);
    expect(bareDelete.body.deleted).toBe(false);
    const { cronPath, webhookPath, deliveriesPath } = webhookPaths();
    await fsp.rename(cronPath, `${cronPath}.bak`);
    const missingTasks = await listAll(app);
    expect(missingTasks.body.tasks).toEqual([]);
    await fsp.rename(`${cronPath}.bak`, cronPath);
    const afterTasks = await getWebhook(app, task.id);
    expect(afterTasks.body.webhook.lastDeliveryAt).not.toBeNull();
    const deliveriesBefore = await fsp.readFile(deliveriesPath, 'utf8');
    await fsp.rename(webhookPath, `${webhookPath}.bak`);
    const missingGet = await getWebhook(app, task.id);
    expect(missingGet.status).toBe(500);
    expect(missingGet.body.code).toBe('webhook_store_unreadable');
    const missingDelete = await delWebhook(app, task.id);
    expect(missingDelete.status).toBe(500);
    expect(missingDelete.body.code).toBe('webhook_store_unreadable');
    const missingRotate = await rotWh(app, task.id);
    expect(missingRotate.status).toBe(500);
    expect(missingRotate.body.code).toBe('webhook_store_unreadable');
    const putMissing = await putWebhook(app, task.id, { enabled: true });
    expect(putMissing.status).toBe(500);
    expect(putMissing.body.code).toBe('webhook_store_unreadable');
    expect(await fsp.readFile(deliveriesPath, 'utf8')).toBe(deliveriesBefore);
    expect((await listAll(app)).status).toBe(200);
    await fsp.rename(`${webhookPath}.bak`, webhookPath);
    expect((await getDel(app, task.id)).body.total).toBe(1);
    await fsp.writeFile(cronPath, '[]', 'utf8');
    expect((await listAll(app)).status).toBe(200);
    const webhooks = JSON.parse(await fsp.readFile(webhookPath, 'utf8')) as {
      webhooks: unknown[];
    };
    expect(webhooks.webhooks).toEqual([]);
    const deliveries = JSON.parse(
      await fsp.readFile(deliveriesPath, 'utf8'),
    ) as { byTask: Record<string, unknown> };
    expect(Object.keys(deliveries.byTask)).toEqual([]);
  });
  it('serializes task deletion against concurrent webhook creation without leaving orphan records', async () => {
    const { app } = buildApp();
    const { webhookPath } = webhookPaths();
    for (let i = 0; i < 5; i += 1) {
      const created = await postTask(app, {
        name: `Delete race ${i}`,
        prompt: 'Delete race prompt.',
        sessionMode: 'persistent',
      });
      const id = created.body.id as string;
      const [deleteRes, putRes] = await Promise.all([
        delT(app, id),
        putWebhook(app, id),
      ]);
      expect(deleteRes.status).toBe(200);
      expect(putRes.status).toBe(404);
      expect(putRes.body.code).toBe('task_not_found');
      const config = await fsp.readFile(webhookPath, 'utf8').then(
        (raw) => JSON.parse(raw) as { webhooks: Array<{ taskId: string }> },
        () => ({ webhooks: [] as Array<{ taskId: string }> }),
      );
      expect(config.webhooks.some((entry) => entry.taskId === id)).toBe(false);
    }
  });
  async function createWebhookTask(
    app: Express,
    taskOverrides: Record<string, unknown> = {},
    webhookOverrides: Record<string, unknown> = {},
  ) {
    const created = await postTask(app, {
      name: 'Webhook test',
      prompt: 'Test prompt.',
      sessionMode: 'persistent',
      ...taskOverrides,
    });
    const id = created.body.id as string;
    const put = await putWebhook(app, id, {
      enabled: true,
      authMode: 'bearer',
      ...webhookOverrides,
    });
    expect(put.status).toBe(200);
    return {
      id,
      sessionId: created.body.sessionId as string,
      secret: put.body.webhook.secret as string,
    };
  }
  const webhookPaths = () =>
    inPrimary(() => {
      const { filePath: cronPath, updateLockPath } =
        getCronFilePaths(primaryWorkspace);
      return {
        cronPath,
        updateLockPath,
        webhookPath: getScheduledTaskWebhooksFilePath(primaryWorkspace),
        deliveriesPath:
          getScheduledTaskWebhookDeliveriesFilePath(primaryWorkspace),
      };
    });
  async function createWebhookTaskWithDelivery(
    app: Express,
    overrides: Record<string, unknown> = {},
  ) {
    const task = await createWebhookTask(app, overrides);
    await inPrimary(() =>
      appendScheduledTaskWebhookDelivery(
        primaryWorkspace,
        task.id,
        task.sessionId,
        pushDeliveryRow(),
      ),
    );
    return task;
  }
  async function taskView(app: Express, id: string) {
    const list = await listAll(app);
    return list.body.tasks.find((e: { id: string }) => e.id === id);
  }
  function makeBlocker() {
    let release!: () => void;
    let started!: () => void;
    const startedP = new Promise<void>((resolve) => (started = resolve));
    return {
      startedP,
      release: () => release(),
      fn: async () => {
        started();
        await new Promise<void>((resolve) => (release = resolve));
      },
    };
  }
  it('rejects webhook PUT, rotate, and DELETE with 503 when generation closes before commit', async () => {
    const { guard, arm, reopen } = makeGenerationGuard();
    const { app } = buildApp({ generationGuard: guard });
    const created = await request(app)
      .post('/scheduled-tasks')
      .set(AUTH)
      .send({ cron: '0 9 * * *', prompt: 'Guard prompt.' });
    expect(created.status).toBe(201);
    const id = created.body.id as string;
    arm();
    const putFail = await putWebhook(app, id, { enabled: true });
    expect(putFail.status).toBe(503);
    expect(putFail.body.code).toBe('workspace_runtime_unavailable');
    reopen();
    expect((await getWebhook(app, id)).body.code).toBe(
      'webhook_not_configured',
    );
    const init = await putWebhook(app, id);
    expect(init.status).toBe(200);
    const preview = init.body.webhook.secretPreview as string;
    arm();
    expect((await rotWh(app, id)).status).toBe(503);
    reopen();
    const afterRotate = await getWebhook(app, id);
    expect(afterRotate.body.webhook.secretPreview).toBe(preview);
    arm();
    expect((await delWebhook(app, id)).status).toBe(503);
    reopen();
    expect((await getWebhook(app, id)).status).toBe(200);
  });
  it.each(['per_run', 'persistent'])(
    'returns 503 and cleans up when runtime closes during %s session startup',
    async (sessionMode) => {
      const { guard, close, reopen } = makeGenerationGuard();
      const { app, primaryBridgeHarness: bridge } = buildApp({
        generationGuard: guard,
      });
      const task = await createWebhookTask(app, { sessionMode });
      const blocker = makeBlocker();
      if (sessionMode === 'per_run') bridge.setSpawnBlocker(blocker.fn);
      else {
        bridge.activeSessions.delete(task.sessionId);
        bridge.setResumeBlocker(blocker.fn);
      }
      const pending = triggerBearer(app, task.id, task.secret);
      await blocker.startedP;
      close();
      blocker.release();
      const response = await pending;
      expect(response.status).toBe(503);
      expect(response.body.code).toBe('workspace_runtime_unavailable');
      expect(bridge.prompts).toEqual([]);
      reopen();
      expect((await taskView(app, task.id)).runs ?? []).toEqual([]);
      expect((await getDel(app, task.id)).body.total).toBe(0);
    },
  );
  it('rechecks the latest task after awaiting resume, both for prompt edits and pause', async () => {
    const { app, primaryBridgeHarness } = buildApp();
    const task = await createWebhookTask(app, { prompt: 'Old prompt.' });
    const triggerBlocked = async (patch: Record<string, unknown>) => {
      primaryBridgeHarness.activeSessions.delete(task.sessionId);
      const blocker = makeBlocker();
      primaryBridgeHarness.setResumeBlocker(blocker.fn);
      const triggerP = triggerBearer(app, task.id, task.secret);
      await blocker.startedP;
      expect((await patchT(app, task.id, patch)).status).toBe(200);
      blocker.release();
      return triggerP;
    };
    const edited = await triggerBlocked({ prompt: 'Fresh prompt.' });
    expect(edited.status).toBe(202);
    expect(primaryBridgeHarness.prompts).toHaveLength(1);
    expect(primaryBridgeHarness.prompts[0]!.text).toContain('Fresh prompt.');
    expect(primaryBridgeHarness.prompts[0]!.text).not.toContain('Old prompt.');
    const paused = await triggerBlocked({ enabled: false });
    expect(paused.status).toBe(409);
    expect(paused.body.code).toBe('task_disabled');
    expect(primaryBridgeHarness.prompts).toHaveLength(1);
    expect((await taskView(app, task.id)).runs).toHaveLength(1);
  });
  it.each(['per_run', 'persistent'])(
    'rejects queued %s triggers after an earlier pause commits',
    async (sessionMode) => {
      const { app, primaryBridgeHarness } = buildApp();
      const task = await createWebhookTask(app, {
        sessionMode,
        prompt: 'Old prompt.',
      });
      const lock = webhookPaths().updateLockPath;
      await fsp.writeFile(lock, String(process.pid), 'utf8');
      const patchP = patchT(app, task.id, {
        enabled: false,
        prompt: 'Paused prompt.',
      });
      await delay(50);
      const triggerP = triggerBearer(app, task.id, task.secret);
      await delay(50);
      await fsp.unlink(lock);
      const [patch, trigger] = await Promise.all([patchP, triggerP]);
      expect(patch.status).toBe(200);
      expect(trigger.status).toBe(409);
      expect(trigger.body.code).toBe('task_disabled');
      expect(primaryBridgeHarness.prompts).toEqual([]);
      expect((await taskView(app, task.id)).runs ?? []).toEqual([]);
    },
  );
  it('orders deliveries by receivedAt and keeps lastFiredAt monotonic across delayed triggers', async () => {
    const { app, primaryBridgeHarness } = buildApp();
    const perRun = await createWebhookTask(
      app,
      { sessionMode: 'per_run' },
      { filter: { eventTypes: ['push'] } },
    );
    const spawn = makeBlocker();
    primaryBridgeHarness.setSpawnBlocker(spawn.fn);
    const firstP = request(app)
      .post(`/scheduled-tasks/${perRun.id}/webhook/trigger`)
      .set('Authorization', `Bearer ${perRun.secret}`)
      .set('X-Qwen-Event', 'push')
      .send({ event: 'push' })
      .then((res) => res);
    await spawn.startedP;
    await delay(10);
    const filtered = await request(app)
      .post(`/scheduled-tasks/${perRun.id}/webhook/trigger`)
      .set('Authorization', `Bearer ${perRun.secret}`)
      .set('X-Qwen-Event', 'release')
      .send({ event: 'release' });
    expect(filtered.body.status).toBe('filtered');
    await delay(10);
    spawn.release();
    expect((await firstP).body.status).toBe('triggered');
    const deliveries = await getDel(app, perRun.id);
    expect(
      deliveries.body.deliveries.map((d: { status: string }) => d.status),
    ).toEqual(['filtered', 'triggered']);
    expect(deliveries.body.deliveries[0].receivedAt).toBeGreaterThan(
      deliveries.body.deliveries[1].receivedAt,
    );
    const cfg = await getWebhook(app, perRun.id);
    expect(cfg.body.webhook.lastDeliveryStatus).toBe('filtered');
    expect(cfg.body.webhook.lastDeliveryAt).toBe(
      deliveries.body.deliveries[0].receivedAt,
    );
    primaryBridgeHarness.setSpawnBlocker(null);
    const persistent = await createWebhookTask(app);
    primaryBridgeHarness.activeSessions.delete(persistent.sessionId);
    const resume = makeBlocker();
    primaryBridgeHarness.setResumeBlocker(resume.fn);
    const triggerP = triggerBearer(app, persistent.id, persistent.secret);
    await resume.startedP;
    await delay(10);
    const manual = await request(app)
      .post(`/scheduled-tasks/${persistent.id}/run`)
      .set(AUTH)
      .send({});
    expect(manual.status).toBe(200);
    await delay(10);
    resume.release();
    expect((await triggerP).status).toBe(202);
    const view = await taskView(app, persistent.id);
    expect(view.lastFiredAt).toBeGreaterThanOrEqual(manual.body.lastFiredAt);
    expect(view.lastFiredAt).toBeGreaterThanOrEqual(
      Math.max(...(view.runs as Array<{ at: number }>).map((run) => run.at)),
    );
  });
  it('settles per_run run history atomically and survives runtime close after admission', async () => {
    const { guard, close, reopen } = makeGenerationGuard();
    const { app, primaryBridgeHarness } = buildApp({
      generationGuard: guard,
    });
    const task = await createWebhookTask(app, { sessionMode: 'per_run' });
    await inPrimary(() =>
      updateCronTasks(primaryWorkspace, (tasks) =>
        tasks.map((entry) =>
          entry.id === task.id
            ? {
                ...entry,
                lastFiredAt: 1000,
                runs: Array.from({ length: 20 }, (_, i) => ({
                  at: 1000 + i,
                  kind: 'manual' as const,
                  runId: `old-${i}`,
                })),
              }
            : entry,
        ),
      ),
    );
    const gates = [makeBlocker(), makeBlocker()];
    let spawnCall = 0;
    primaryBridgeHarness.setSpawnBlocker(async () => {
      const index = spawnCall++;
      await gates[index]!.fn();
      if (index === 1) throw new Error('spawn B failed');
    });
    const firstTrigger = triggerBearer(app, task.id, task.secret);
    const secondTrigger = triggerBearer(app, task.id, task.secret);
    await Promise.all([gates[0]!.startedP, gates[1]!.startedP]);
    gates[0]!.release();
    const firstSettled = await Promise.race([
      firstTrigger.then((res) => ({ res, other: secondTrigger })),
      secondTrigger.then((res) => ({ res, other: firstTrigger })),
    ]);
    expect(firstSettled.res.status).toBe(202);
    gates[1]!.release();
    expect((await firstSettled.other).status).toBe(500);
    primaryBridgeHarness.setSpawnBlocker(null);
    const afterA = await taskView(app, task.id);
    expect(afterA.runs).toHaveLength(20);
    expect(afterA.runs[0].runId).toBe('old-1');
    expect(afterA.runs[19].sessionId).toBeTruthy();
    expect(afterA.lastFiredAt).toBeGreaterThan(1000);
    expect(afterA.runs[19].at).toBe(afterA.lastFiredAt);
    expect(primaryBridgeHarness.titles).toContain(
      scheduledTaskRunSessionName('Webhook test', afterA.runs[19].at),
    );
    primaryBridgeHarness.setPromptBlocker(async () => {
      close();
    });
    const settled = await triggerBearer(app, task.id, task.secret);
    primaryBridgeHarness.setPromptBlocker(null);
    expect(settled.status).toBe(202);
    reopen();
    const finalView = await taskView(app, task.id);
    expect(finalView.runs).toHaveLength(20);
    expect(finalView.runs[19].sessionId).toBeTruthy();
    expect(finalView.runs[19].runId).not.toBe(afterA.runs[19].runId);
    expect(finalView.lastFiredAt).toBeGreaterThanOrEqual(afterA.lastFiredAt);
    const persistentTask = await createWebhookTask(app);
    primaryBridgeHarness.setPromptBlocker(async () => close());
    expect(
      (await triggerBearer(app, persistentTask.id, persistentTask.secret))
        .status,
    ).toBe(202);
    primaryBridgeHarness.setPromptBlocker(null);
    reopen();
    const persistentView = await taskView(app, persistentTask.id);
    expect([
      persistentView.runs.length,
      persistentView.lastFiredAt > 0,
    ]).toEqual([1, true]);
  });
  it('uses the new group and prompt as title when the name is cleared during spawn', async () => {
    const { app, primaryBridgeHarness } = buildApp();
    const org = () => new SessionOrganizationService(primaryWorkspace);
    const group = await inPrimary(() =>
      org().createGroup({ name: 'New group', color: 'blue' }),
    );
    const task = await createWebhookTask(app, { sessionMode: 'per_run' });
    const spawn = makeBlocker();
    primaryBridgeHarness.setSpawnBlocker(spawn.fn);
    const pending = triggerBearer(app, task.id, task.secret);
    await spawn.startedP;
    const changed = await patchT(app, task.id, {
      groupId: group.id,
      name: null,
      prompt: 'Updated prompt',
    });
    spawn.release();
    const result = await pending;
    expect(changed.status).toBe(200);
    expect(result.status).toBe(202);
    const snapshot = await inPrimary(() => org().readSnapshot());
    expect(snapshot.sessions.get(result.body.runSessionId)?.groupId).toBe(
      group.id,
    );
    expect(primaryBridgeHarness.titles.at(-1)).toContain('Updated prompt');
    expect(primaryBridgeHarness.prompts.at(-1)?.text).toContain(
      'Updated prompt',
    );
  });
  it('aborts a per_run trigger when the task pauses or changes model after spawn starts', async () => {
    const { app, primaryBridgeHarness } = buildApp();
    const task = await createWebhookTask(app, { sessionMode: 'per_run' });
    const spawn = makeBlocker();
    primaryBridgeHarness.setSpawnBlocker(spawn.fn);
    const triggerP = triggerBearer(app, task.id, task.secret);
    await spawn.startedP;
    expect(
      (await patchT(app, task.id, { enabled: false, prompt: 'Paused.' }))
        .status,
    ).toBe(200);
    spawn.release();
    const res = await triggerP;
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('task_disabled');
    expect(primaryBridgeHarness.prompts).toEqual([]);
    expect((await taskView(app, task.id)).runs ?? []).toEqual([]);
    primaryBridgeHarness.setSpawnBlocker(null);
    const modelTask = await createWebhookTask(app, {
      sessionMode: 'per_run',
      modelServiceId: 'model-a',
    });
    const modelSpawn = makeBlocker();
    primaryBridgeHarness.setSpawnBlocker(modelSpawn.fn);
    const modelTriggerP = triggerBearer(app, modelTask.id, modelTask.secret);
    await modelSpawn.startedP;
    const switchModel = await patchT(app, modelTask.id, {
      modelServiceId: 'model-b',
      prompt: 'Switch model.',
    });
    expect(switchModel.status).toBe(200);
    modelSpawn.release();
    const modelRes = await modelTriggerP;
    expect([modelRes.status, modelRes.body.code]).toEqual([
      409,
      'webhook_task_changed',
    ]);
    expect(primaryBridgeHarness.prompts).toEqual([]);
  });
  it('maps transition lock I/O errors to structured 500 on task PATCH and DELETE', async () => {
    const { app } = buildApp();
    const task = (await postTask(app, { prompt: 'Lock io' })).body;
    const blocker = makeBlocker();
    const holding = inPrimary(() =>
      withScheduledTaskWebhookTaskLock(primaryWorkspace, task.id, blocker.fn),
    );
    await blocker.startedP;
    const waiting = delWebhook(app, task.id);
    const raced = await Promise.race([
      waiting.then(() => 'settled'),
      new Promise((r) => setTimeout(() => r('pending'), 30)),
    ]);
    expect(raced).toBe('pending');
    blocker.release();
    await holding;
    expect((await waiting).body.deleted).toBe(false);
    const key = `${path.resolve(primaryWorkspace)}\0${task.id}`;
    const hash = createHash('sha256').update(key).digest('hex').slice(0, 32);
    const { webhookPath } = webhookPaths();
    const lockPath = path.join(
      path.dirname(path.dirname(webhookPath)),
      'webhook-task-locks',
      `${hash}.lock`,
    );
    await fsp.mkdir(lockPath, { recursive: true });
    try {
      const p1 = await patchT(app, task.id, { recurring: false });
      const d1 = await delT(app, task.id);
      const w1 = await putWebhook(app, task.id, { enabled: true });
      const errs = [p1, d1, w1].map((r) => `${r.status}:${r.body.code}`);
      expect(errs).toEqual(Array(3).fill('500:webhook_store_unreadable'));
      expect((await taskView(app, task.id))?.recurring).toBe(true);
    } finally {
      await fsp.rm(lockPath, { recursive: true, force: true });
    }
    const rotateTask = await createWebhookTask(app);
    const initial = await getWebhook(app, rotateTask.id);
    const configLock = `${webhookPaths().webhookPath}.lock`;
    await fsp.writeFile(configLock, `${process.pid}:test`, 'utf8');
    try {
      const reconcileStart = Date.now();
      await inPrimary(() => reconcileScheduledTaskWebhooks(primaryWorkspace));
      expect(Date.now() - reconcileStart).toBeLessThan(2000);
      const realNow = Date.now.bind(Date);
      let offset = 0;
      const nowSpy = vi
        .spyOn(Date, 'now')
        .mockImplementation(() => realNow() + offset);
      try {
        const rotateP = rotWh(app, rotateTask.id).then((res) => res);
        await delay(50);
        offset = 25_000;
        await delay(50);
        offset = 50_000;
        const raced = await Promise.race([
          rotateP.then((res) => [res.status, res.body.code] as const),
          new Promise<readonly [string, string]>((resolve) =>
            setTimeout(() => resolve(['pending', 'pending'] as const), 1000),
          ),
        ]);
        expect(raced).toEqual([500, 'webhook_store_unreadable']);
      } finally {
        nowSpy.mockRestore();
      }
    } finally {
      await fsp.unlink(configLock).catch(() => {});
    }
    expect(
      (await getWebhook(app, rotateTask.id)).body.webhook.secretPreview,
    ).toBe(initial.body.webhook.secretPreview);
    expect((await rotWh(app, rotateTask.id)).status).toBe(200);
  });
  it('reads raw HMAC bodies and enforces size cap without a Content-Type header', async () => {
    const { app, primaryBridgeHarness } = buildApp();
    const cond = [{ path: 'action', operator: 'equals', value: 'opened' }];
    const task = await createWebhookTask(
      app,
      { sessionMode: 'per_run' },
      {
        authMode: 'hmac_sha256',
        filter: { mode: 'all', conditions: cond },
      },
    );
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    try {
      const port = (server.address() as { port: number }).port;
      const base = `http://127.0.0.1:${port}/scheduled-tasks/${task.id}/webhook/trigger`;
      const raw = Buffer.from(JSON.stringify({ action: 'opened' }));
      const sig = createHmac('sha256', task.secret).update(raw).digest('hex');
      const res = await fetch(base, {
        method: 'POST',
        headers: { 'X-Qwen-Signature-256': `sha256=${sig}` },
        body: raw,
      });
      expect(res.status).toBe(202);
      expect(((await res.json()) as { triggered?: boolean }).triggered).toBe(
        true,
      );
      expect(primaryBridgeHarness.prompts).toHaveLength(1);
      const big = await fetch(base, {
        method: 'POST',
        body: Buffer.alloc(300 * 1024, 'x'),
      });
      const bigBody = (await big.json()) as { code?: string };
      expect([big.status, bigBody.code]).toEqual([
        413,
        'webhook_payload_too_large',
      ]);
    } finally {
      await new Promise((resolve) => server.close(() => resolve(undefined)));
    }
  });
  it('waits for queued task writes before final persistent validation', async () => {
    const { app, primaryBridgeHarness } = buildApp();
    const { updateLockPath } = webhookPaths();
    const busyTask = await createWebhookTask(app);
    await fsp.writeFile(updateLockPath, String(process.pid), 'utf8');
    const firstP = triggerBearer(app, busyTask.id, busyTask.secret);
    await delay(50);
    const secondP = triggerBearer(app, busyTask.id, busyTask.secret);
    await delay(50);
    primaryBridgeHarness.pendingInteractionSessions.add(busyTask.sessionId);
    await fsp.unlink(updateLockPath);
    const [firstRes, secondRes] = await Promise.all([firstP, secondP]);
    expect(
      [firstRes, secondRes].map((res) => [res.status, res.body.code]),
    ).toEqual([
      [429, 'webhook_concurrency_limited'],
      [429, 'webhook_concurrency_limited'],
    ]);
    expect(primaryBridgeHarness.prompts).toEqual([]);
  });
});
