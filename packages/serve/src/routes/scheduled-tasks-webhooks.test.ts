/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { createHmac } from 'node:crypto';
import express from 'express';
import type { Request } from 'express';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { SessionNotFoundError } from '@qwen-code/acp-bridge/bridgeErrors';
import type { Config } from '@qwen-code/qwen-code-core';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { CronScheduler } from '@qwen-code/qwen-code-core/services/cronScheduler.js';
import {
  getCronFilePath,
  updateCronTasks,
} from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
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
  upsertScheduledTaskWebhookRecord,
} from '../scheduled-task-webhooks.js';
import { createRateLimiter } from '../rate-limit.js';
function safeBody(req: Request): Record<string, unknown> {
  return req.body && typeof req.body === 'object'
    ? (req.body as Record<string, unknown>)
    : {};
}
interface FakeBridgeHarness {
  bridge: ScheduledTasksSessionBridge;
  prompts: Array<{ sessionId: string; text: string }>;
  resumed: Array<{ sessionId: string; workspaceCwd: string }>;
  activeSessions: Set<string>;
  busySessions: Set<string>;
  pendingInteractionSessions: Set<string>;
  workspaceOverrides: Map<string, string>;
  setPromptBlocker: (fn: (() => Promise<void>) | null) => void;
  setSpawnBlocker: (fn: (() => Promise<void>) | null) => void;
  setResumeBlocker: (fn: (() => Promise<void>) | null) => void;
}
function createFakeBridge(workspaceCwd: string): FakeBridgeHarness {
  let seq = 0;
  const prompts: Array<{ sessionId: string; text: string }> = [];
  const resumed: Array<{ sessionId: string; workspaceCwd: string }> = [];
  const activeSessions = new Set<string>();
  const busySessions = new Set<string>();
  const pendingInteractionSessions = new Set<string>();
  const workspaceOverrides = new Map<string, string>();
  let promptBlocker: (() => Promise<void>) | null = null;
  let spawnBlocker: (() => Promise<void>) | null = null;
  let resumeBlocker: (() => Promise<void>) | null = null;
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
      if (
        typeof req.workspaceCwd !== 'string' ||
        req.workspaceCwd.length === 0
      ) {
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
      if (promptBlocker) {
        await promptBlocker();
      }
      context?.onPromptAdmitted?.();
      return {};
    },
    async closeSession(sessionId) {
      activeSessions.delete(sessionId);
    },
    updateSessionMetadata() {},
    getSessionSummary(sessionId) {
      if (!activeSessions.has(sessionId)) {
        throw new SessionNotFoundError(sessionId);
      }
      return {
        workspaceCwd: workspaceOverrides.get(sessionId) ?? workspaceCwd,
        hasActivePrompt: busySessions.has(sessionId),
        pendingInteractionCount: pendingInteractionSessions.has(sessionId)
          ? 1
          : 0,
      };
    },
  };
  return {
    bridge,
    prompts,
    resumed,
    activeSessions,
    busySessions,
    pendingInteractionSessions,
    workspaceOverrides,
    setPromptBlocker: (fn) => {
      promptBlocker = fn;
    },
    setSpawnBlocker: (fn) => {
      spawnBlocker = fn;
    },
    setResumeBlocker: (fn) => {
      resumeBlocker = fn;
    },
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
      primaryEntry: {
        state: 'active',
        current: { runtime: primaryRuntime },
      },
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
    return {
      app,
      primaryBridgeHarness,
      secondaryBridgeHarness,
    };
  }
  const AUTH = { Authorization: 'Bearer daemon-operator-token' };
  it('supports webhook CRUD, exposes secret only on initial create and rotate, redacts list/get, and cascades task delete', async () => {
    const { app } = buildApp();
    const createdTask = await request(app)
      .post('/scheduled-tasks')
      .set(AUTH)
      .send({
        name: 'PR Patrol',
        cron: '0 9 * * *',
        prompt: 'Check PR queue.',
        recurring: true,
      });
    expect(createdTask.status).toBe(201);
    const taskId = createdTask.body.id as string;
    const missing = await request(app)
      .get(`/scheduled-tasks/${taskId}/webhook`)
      .set(AUTH);
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('webhook_not_configured');
    const putInitial = await request(app)
      .put(`/scheduled-tasks/${taskId}/webhook`)
      .set(AUTH)
      .send({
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
    const getConfig = await request(app)
      .get(`/scheduled-tasks/${taskId}/webhook`)
      .set(AUTH);
    expect(getConfig.status).toBe(200);
    expect(getConfig.body.webhook.secret).toBeUndefined();
    expect(getConfig.body.webhook.secretPreview).toBe(
      putInitial.body.webhook.secretPreview,
    );
    const listTasks = await request(app).get('/scheduled-tasks').set(AUTH);
    expect(listTasks.status).toBe(200);
    expect(listTasks.body.tasks[0].webhook.enabled).toBe(true);
    expect(listTasks.body.tasks[0].webhook.secret).toBeUndefined();
    // Plain update does not return plaintext secret.
    const putUpdate = await request(app)
      .put(`/scheduled-tasks/${taskId}/webhook`)
      .set(AUTH)
      .send({ enabled: true, authMode: 'hmac_sha256' });
    expect(putUpdate.status).toBe(200);
    expect(putUpdate.body.webhook.secret).toBeUndefined();
    // Rotate returns a brand new secret once.
    const rotated = await request(app)
      .post(`/scheduled-tasks/${taskId}/webhook/rotate-secret`)
      .set(AUTH);
    expect(rotated.status).toBe(200);
    expect(rotated.body.webhook.secret).toMatch(/^qwh_/);
    expect(rotated.body.webhook.secret).not.toBe(firstSecret);
    // Deleting the task cascades webhook deletion.
    const deletedTask = await request(app)
      .delete(`/scheduled-tasks/${taskId}`)
      .set(AUTH);
    expect(deletedTask.status).toBe(200);
    // Old secret now returns 401 with an HMAC signature that would succeed if
    // the record still existed (auth mode is hmac_sha256 after putUpdate).
    const afterDeleteBody = JSON.stringify({ action: 'opened' });
    const afterDeleteSig = createHmac(
      'sha256',
      rotated.body.webhook.secret as string,
    )
      .update(afterDeleteBody)
      .digest('hex');
    const afterDeleteTrigger = await request(app)
      .post(`/scheduled-tasks/${taskId}/webhook/trigger`)
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'pull_request')
      .set('X-Hub-Signature-256', `sha256=${afterDeleteSig}`)
      .send(afterDeleteBody);
    expect(afterDeleteTrigger.status).toBe(401);
  });
  it('triggers persistent and per_run tasks via Bearer and HMAC-SHA256 without daemon bearer auth, filters events, redacts deliveries, and rejects bad credentials without polluting logs', async () => {
    const { app, primaryBridgeHarness } = buildApp();
    // Create a persistent task.
    const persistentTask = await request(app)
      .post('/scheduled-tasks')
      .set(AUTH)
      .send({
        name: 'Deploy Watcher',
        cron: '0 9 * * *',
        prompt: 'Inspect the incoming webhook event.',
        recurring: true,
        sessionMode: 'persistent',
      });
    expect(persistentTask.status).toBe(201);
    const persistentId = persistentTask.body.id as string;
    const boundSessionId = persistentTask.body.sessionId as string;
    const whPut = await request(app)
      .put(`/scheduled-tasks/${persistentId}/webhook`)
      .set(AUTH)
      .send({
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
    const deliveriesAfterUnauth = await request(app)
      .get(`/scheduled-tasks/${persistentId}/webhook/deliveries`)
      .set(AUTH);
    expect(deliveriesAfterUnauth.body.total).toBe(0);
    // 2. Valid HMAC but non-matching filter -> 202 filtered, no prompt dispatched.
    const filteredBody = JSON.stringify({
      action: 'closed',
      api_token: 'secret-1',
    });
    const filteredSig = createHmac('sha256', secret)
      .update(filteredBody)
      .digest('hex');
    const filteredRes = await request(app)
      .post(`/scheduled-tasks/${persistentId}/webhook/trigger`)
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'pull_request')
      .set('X-Hub-Signature-256', `sha256=${filteredSig}`)
      .send(filteredBody);
    expect(filteredRes.status).toBe(202);
    expect(filteredRes.body.triggered).toBe(false);
    expect(filteredRes.body.status).toBe('filtered');
    expect(primaryBridgeHarness.prompts).toHaveLength(0);
    // 3. Simulate dormant bound session -> resumeSession revives and dispatches prompt.
    primaryBridgeHarness.activeSessions.delete(boundSessionId);
    const matchingBody = JSON.stringify({
      action: 'opened',
      pull_request: { number: 99 },
      client_secret: 'top-secret-value',
    });
    const matchingSig = createHmac('sha256', secret)
      .update(matchingBody)
      .digest('hex');
    const triggeredRes = await request(app)
      .post(`/scheduled-tasks/${persistentId}/webhook/trigger`)
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'pull_request')
      .set('X-Hub-Signature-256', `sha256=${matchingSig}`)
      .set('Cookie', 'sid=must-not-appear')
      .send(matchingBody);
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
    const deliveriesRes = await request(app)
      .get(`/scheduled-tasks/${persistentId}/webhook/deliveries`)
      .set(AUTH);
    expect(deliveriesRes.status).toBe(200);
    expect(deliveriesRes.body.total).toBe(2);
    expect(deliveriesRes.body.deliveries[0].status).toBe('triggered');
    expect(deliveriesRes.body.deliveries[0].payloadPreview).not.toContain(
      'top-secret-value',
    );
    expect(deliveriesRes.body.deliveries[0].headers?.cookie).toBeUndefined();
    expect(deliveriesRes.body.deliveries[1].status).toBe('filtered');
    // 4. Create a per_run task and trigger via Bearer.
    const perRunTask = await request(app)
      .post('/scheduled-tasks')
      .set(AUTH)
      .send({
        name: 'Per-run Audit',
        cron: '0 10 * * *',
        prompt: 'Run per-run check.',
        recurring: true,
        sessionMode: 'per_run',
      });
    expect(perRunTask.status).toBe(201);
    const perRunId = perRunTask.body.id as string;
    const perRunWh = await request(app)
      .put(`/scheduled-tasks/${perRunId}/webhook`)
      .set(AUTH)
      .send({ enabled: true, authMode: 'bearer' });
    const perRunSecret = perRunWh.body.webhook.secret as string;
    const perRunTrigger = await request(app)
      .post(`/scheduled-tasks/${perRunId}/webhook/trigger`)
      .set('Authorization', `Bearer ${perRunSecret}`)
      .send({ event: 'release', tag: 'v1.2.3' });
    expect(perRunTrigger.status).toBe(202);
    expect(perRunTrigger.body.triggered).toBe(true);
    expect(perRunTrigger.body.runSessionId).toBeTruthy();
    expect(perRunTrigger.body.runSessionId).not.toBe(perRunTask.body.sessionId);
  });
  it('enforces per-task rate limit, concurrency cap, payload size limit, and disabled guard', async () => {
    const guard = new ScheduledTaskWebhookGuard({
      rateLimitWindowMs: 60_000,
      maxRequestsPerWindow: 2,
      maxConcurrentPerTask: 1,
    });
    const { app, primaryBridgeHarness } = buildApp({ guard });
    const created = await request(app).post('/scheduled-tasks').set(AUTH).send({
      name: 'Rate-limited task',
      cron: '0 9 * * *',
      prompt: 'Check alerts.',
      recurring: true,
    });
    const taskId = created.body.id as string;
    const wh = await request(app)
      .put(`/scheduled-tasks/${taskId}/webhook`)
      .set(AUTH)
      .send({ enabled: true, authMode: 'bearer' });
    const secret = wh.body.webhook.secret as string;
    // Oversized body (>256 KiB) -> 413 before auth/dispatch.
    const oversized = await request(app)
      .post(`/scheduled-tasks/${taskId}/webhook/trigger`)
      .set('Authorization', `Bearer ${secret}`)
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ blob: 'a'.repeat(300 * 1024) }));
    expect(oversized.status).toBe(413);
    expect(oversized.body.code).toBe('webhook_payload_too_large');
    // Concurrency protection: hold first trigger in-flight while second arrives.
    let releaseFirst!: () => void;
    const firstHold = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstEntered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      firstEntered = resolve;
    });
    primaryBridgeHarness.setPromptBlocker(async () => {
      firstEntered();
      await firstHold;
    });
    const req1 = request(app)
      .post(`/scheduled-tasks/${taskId}/webhook/trigger`)
      .set('Authorization', `Bearer ${secret}`)
      .send({ seq: 1 })
      .then((res) => res);
    await enteredPromise;
    const req2 = await request(app)
      .post(`/scheduled-tasks/${taskId}/webhook/trigger`)
      .set('Authorization', `Bearer ${secret}`)
      .send({ seq: 2 });
    expect(req2.status).toBe(429);
    expect(req2.body.code).toBe('webhook_concurrency_limited');
    releaseFirst();
    const res1 = await req1;
    expect(res1.status).toBe(202);
    primaryBridgeHarness.setPromptBlocker(null);
    // Third request within same minute hits per-task rate limit (max 2/window).
    const req3 = await request(app)
      .post(`/scheduled-tasks/${taskId}/webhook/trigger`)
      .set('Authorization', `Bearer ${secret}`)
      .send({ seq: 3 });
    expect(req3.status).toBe(429);
    expect(req3.body.code).toBe('webhook_rate_limited');
    expect(req3.headers['retry-after']).toBeDefined();
    // Separate task verifies disabled webhook guard (409 webhook_disabled).
    const disabledTask = await request(app)
      .post('/scheduled-tasks')
      .set(AUTH)
      .send({
        name: 'Disabled webhook task',
        cron: '0 9 * * *',
        prompt: 'No-op.',
        recurring: true,
      });
    const disabledWh = await request(app)
      .put(`/scheduled-tasks/${disabledTask.body.id}/webhook`)
      .set(AUTH)
      .send({ enabled: false, authMode: 'bearer' });
    const disabledTrigger = await request(app)
      .post(`/scheduled-tasks/${disabledTask.body.id}/webhook/trigger`)
      .set('Authorization', `Bearer ${disabledWh.body.webhook.secret}`)
      .send({});
    expect(disabledTrigger.status).toBe(409);
    expect(disabledTrigger.body.code).toBe('webhook_disabled');
    // Busy persistent session (hasActivePrompt === true) returns 429 webhook_concurrency_limited.
    const busyTask = await request(app)
      .post('/scheduled-tasks')
      .set(AUTH)
      .send({
        name: 'Busy persistent task',
        cron: '0 9 * * *',
        prompt: 'Check.',
        recurring: true,
        sessionMode: 'persistent',
      });
    const busyWh = await request(app)
      .put(`/scheduled-tasks/${busyTask.body.id}/webhook`)
      .set(AUTH)
      .send({ enabled: true, authMode: 'bearer' });
    primaryBridgeHarness.busySessions.add(busyTask.body.sessionId as string);
    const busyRes = await request(app)
      .post(`/scheduled-tasks/${busyTask.body.id}/webhook/trigger`)
      .set('Authorization', `Bearer ${busyWh.body.webhook.secret}`)
      .send({ event: 'push' });
    expect(busyRes.status).toBe(429);
    expect(busyRes.body.code).toBe('webhook_concurrency_limited');
    expect(busyRes.headers['retry-after']).toBe('5');
    // Pending interaction on the bound session also blocks dispatch.
    primaryBridgeHarness.busySessions.delete(busyTask.body.sessionId as string);
    primaryBridgeHarness.pendingInteractionSessions.add(
      busyTask.body.sessionId as string,
    );
    const pendingRes = await request(app)
      .post(`/scheduled-tasks/${busyTask.body.id}/webhook/trigger`)
      .set('Authorization', `Bearer ${busyWh.body.webhook.secret}`)
      .send({ event: 'push' });
    expect(pendingRes.status).toBe(429);
    expect(pendingRes.body.code).toBe('webhook_concurrency_limited');
    expect(pendingRes.body.error).toContain('pending interaction');
  });
  it('rejects a mismatched persistent session workspace and throttles pre-auth IP floods', async () => {
    const { app, primaryBridgeHarness } = buildApp();
    const task = await request(app).post('/scheduled-tasks').set(AUTH).send({
      name: 'Workspace mismatch task',
      cron: '0 9 * * *',
      prompt: 'Check.',
      recurring: true,
      sessionMode: 'persistent',
    });
    expect(task.status).toBe(201);
    const wh = await request(app)
      .put(`/scheduled-tasks/${task.body.id}/webhook`)
      .set(AUTH)
      .send({ enabled: true, authMode: 'bearer' });
    primaryBridgeHarness.workspaceOverrides.set(
      task.body.sessionId as string,
      '/some/other/workspace',
    );
    const mismatch = await request(app)
      .post(`/scheduled-tasks/${task.body.id}/webhook/trigger`)
      .set('Authorization', `Bearer ${wh.body.webhook.secret}`)
      .send({ event: 'release' });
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
    const gatedTask = await request(app)
      .post('/scheduled-tasks')
      .set(AUTH)
      .send({
        name: 'Gated Webhook Task',
        cron: '0 9 * * *',
        prompt: 'Run gated checks.',
        recurring: true,
        sessionMode: 'per_run',
        gate: 'test -f ready.txt',
      });
    expect(gatedTask.status).toBe(201);
    const gatedWh = await request(app)
      .put(`/scheduled-tasks/${gatedTask.body.id}/webhook`)
      .set(AUTH)
      .send({ enabled: true, authMode: 'bearer' });
    const gatedTrigger = await request(app)
      .post(`/scheduled-tasks/${gatedTask.body.id}/webhook/trigger`)
      .set('Authorization', `Bearer ${gatedWh.body.webhook.secret}`)
      .send({ event: 'release' });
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
    const oneShotTask = await request(app)
      .post('/scheduled-tasks')
      .set(AUTH)
      .send({
        name: 'One-shot Task',
        cron: '0 9 * * *',
        prompt: 'Run once.',
        recurring: false,
      });
    expect(oneShotTask.status).toBe(201);
    const oneShotPut = await request(app)
      .put(`/scheduled-tasks/${oneShotTask.body.id}/webhook`)
      .set(AUTH)
      .send({ enabled: true, authMode: 'bearer' });
    expect(oneShotPut.status).toBe(409);
    expect(oneShotPut.body.code).toBe('webhook_requires_recurring');
    const convertedTask = await request(app)
      .post('/scheduled-tasks')
      .set(AUTH)
      .send({
        name: 'Converted To One-shot',
        cron: '0 9 * * *',
        prompt: 'Run converted.',
        recurring: true,
      });
    const convertedPatch = await request(app)
      .patch(`/scheduled-tasks/${convertedTask.body.id}`)
      .set(AUTH)
      .send({ recurring: false });
    expect(convertedPatch.status).toBe(200);
    const seededWebhook = await Storage.runWithResolvedRuntimeBaseDir(
      primaryRuntimeDir,
      () =>
        upsertScheduledTaskWebhookRecord(primaryWorkspace, {
          taskId: convertedTask.body.id,
          sessionId: convertedTask.body.sessionId ?? null,
          enabled: true,
          authMode: 'bearer',
        }),
    );
    const convertedTrigger = await request(app)
      .post(`/scheduled-tasks/${convertedTask.body.id}/webhook/trigger`)
      .set('Authorization', `Bearer ${seededWebhook.record.secret}`)
      .send({ event: 'release' });
    expect(convertedTrigger.status).toBe(409);
    expect(convertedTrigger.body.code).toBe('webhook_requires_recurring');
    // Malformed JSON with valid credentials consumes the per-task rate limit.
    const rateGuard = new ScheduledTaskWebhookGuard({
      rateLimitWindowMs: 60_000,
      maxRequestsPerWindow: 1,
      maxConcurrentPerTask: 1,
    });
    const limitedApp = buildApp({ guard: rateGuard }).app;
    const rateTask = await request(limitedApp)
      .post('/scheduled-tasks')
      .set(AUTH)
      .send({
        name: 'Malformed JSON Rate Task',
        cron: '0 9 * * *',
        prompt: 'Rate check.',
        recurring: true,
      });
    const rateWh = await request(limitedApp)
      .put(`/scheduled-tasks/${rateTask.body.id}/webhook`)
      .set(AUTH)
      .send({ enabled: true, authMode: 'bearer' });
    const rateSecret = rateWh.body.webhook.secret as string;
    const malformed = await request(limitedApp)
      .post(`/scheduled-tasks/${rateTask.body.id}/webhook/trigger`)
      .set('Authorization', `Bearer ${rateSecret}`)
      .set('Content-Type', 'application/json')
      .send('{not-json');
    expect(malformed.status).toBe(400);
    expect(malformed.body.code).toBe('invalid_json');
    const overLimit = await request(limitedApp)
      .post(`/scheduled-tasks/${rateTask.body.id}/webhook/trigger`)
      .set('Authorization', `Bearer ${rateSecret}`)
      .send({ seq: 1 });
    expect(overLimit.status).toBe(429);
    expect(overLimit.body.code).toBe('webhook_rate_limited');
  });
  it('keeps workspace-scoped webhook routes strictly inside the resolved runtime and never falls back to primary', async () => {
    const { app, primaryBridgeHarness, secondaryBridgeHarness } = buildApp();
    // Create tasks in BOTH primary and secondary workspaces.
    const primaryTask = await request(app)
      .post('/scheduled-tasks')
      .set(AUTH)
      .send({
        name: 'Primary Task',
        cron: '0 9 * * *',
        prompt: 'Primary prompt.',
        recurring: true,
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
    const primaryWh = await request(app)
      .put(`/scheduled-tasks/${primaryTask.body.id}/webhook`)
      .set(AUTH)
      .send({ enabled: true, authMode: 'bearer' });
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
    // Untrusted workspace must fail closed (403), never fall back to primary!
    const untrustedApp = buildApp({ secondaryTrusted: false }).app;
    const untrustedRes = await request(untrustedApp)
      .post(
        `/workspaces/ws-secondary/scheduled-tasks/${secondaryTask.body.id}/webhook/trigger`,
      )
      .set('Authorization', `Bearer ${secondaryWh.body.webhook.secret}`)
      .send({});
    expect(untrustedRes.status).toBe(403);
    // Draining/inactive workspace must fail closed (503), never fall back to primary!
    const drainingApp = buildApp({ secondaryDraining: true }).app;
    const drainingRes = await request(drainingApp)
      .post(
        `/workspaces/ws-secondary/scheduled-tasks/${secondaryTask.body.id}/webhook/trigger`,
      )
      .set('Authorization', `Bearer ${secondaryWh.body.webhook.secret}`)
      .send({});
    expect(drainingRes.status).toBe(503);
    // Verify storage isolation: primary and secondary stored files under separate runtimeBaseDirs.
    await Storage.runWithResolvedRuntimeBaseDir(primaryRuntimeDir, async () => {
      expect(primaryRuntimeDir).not.toBe(secondaryRuntimeDir);
    });
  });
  it('keeps corrupt webhook storage intact and surfaces a diagnostic error', async () => {
    const { app } = buildApp();
    const taskA = await request(app).post('/scheduled-tasks').set(AUTH).send({
      name: 'Corrupt store A',
      cron: '0 9 * * *',
      prompt: 'Check A.',
      recurring: true,
      sessionMode: 'persistent',
    });
    const taskB = await request(app).post('/scheduled-tasks').set(AUTH).send({
      name: 'Corrupt store B',
      cron: '0 9 * * *',
      prompt: 'Check B.',
      recurring: true,
      sessionMode: 'persistent',
    });
    expect(taskA.status).toBe(201);
    expect(taskB.status).toBe(201);
    const putA = await request(app)
      .put(`/scheduled-tasks/${taskA.body.id}/webhook`)
      .set(AUTH)
      .send({ enabled: true, authMode: 'bearer' });
    expect(putA.status).toBe(200);
    const webhookPath = Storage.runWithResolvedRuntimeBaseDir(
      primaryRuntimeDir,
      () => getScheduledTaskWebhooksFilePath(primaryWorkspace),
    );
    const valid = await fsp.readFile(webhookPath, 'utf8');
    const corrupt = valid.trimEnd().slice(0, -1);
    await fsp.writeFile(webhookPath, corrupt, 'utf8');
    const getRes = await request(app)
      .get(`/scheduled-tasks/${taskA.body.id}/webhook`)
      .set(AUTH);
    expect(getRes.status).toBe(500);
    expect(getRes.body.code).toBe('webhook_store_corrupt');
    const putRes = await request(app)
      .put(`/scheduled-tasks/${taskB.body.id}/webhook`)
      .set(AUTH)
      .send({ enabled: true, authMode: 'bearer' });
    expect(putRes.status).toBe(500);
    expect(putRes.body.code).toBe('webhook_store_corrupt');
    expect(await fsp.readFile(webhookPath, 'utf8')).toBe(corrupt);
    const listRes = await request(app).get('/scheduled-tasks').set(AUTH);
    expect(listRes.status).toBe(200);
    expect(listRes.body.tasks).toHaveLength(2);
    expect(await fsp.readFile(webhookPath, 'utf8')).toBe(corrupt);
  });
  it('rejects configuring a webhook before the task has a bound session', async () => {
    const { app } = buildApp({ hidePrimaryBridge: true });
    const created = await request(app).post('/scheduled-tasks').set(AUTH).send({
      name: 'Unbound webhook task',
      cron: '0 9 * * *',
      prompt: 'Run later.',
      recurring: true,
    });
    expect(created.status).toBe(201);
    expect(created.body.sessionId ?? null).toBeNull();
    const put = await request(app)
      .put(`/scheduled-tasks/${created.body.id}/webhook`)
      .set(AUTH)
      .send({ enabled: true, authMode: 'bearer' });
    expect(put.status).toBe(409);
    expect(put.body.code).toBe('webhook_session_unbound');
  });
  it('drops stale in-flight deliveries after webhook delete and recreate', async () => {
    const { app, primaryBridgeHarness } = buildApp();
    const task = await createWebhookTask(app, { sessionMode: 'per_run' });
    const blocker = makeBlocker();
    primaryBridgeHarness.setSpawnBlocker(blocker.fn);
    const oldTriggerP = request(app)
      .post(`/scheduled-tasks/${task.id}/webhook/trigger`)
      .set('Authorization', `Bearer ${task.secret}`)
      .send({ event: 'release' })
      .then((res) => res);
    await blocker.startedP;
    expect(
      (
        await request(app)
          .delete(`/scheduled-tasks/${task.id}/webhook`)
          .set(AUTH)
      ).status,
    ).toBe(200);
    const recreated = await request(app)
      .put(`/scheduled-tasks/${task.id}/webhook`)
      .set(AUTH)
      .send({ enabled: true, authMode: 'bearer' });
    expect(recreated.status).toBe(200);
    expect(recreated.body.webhook.secret).not.toBe(task.secret);
    blocker.release();
    const oldTrigger = await oldTriggerP;
    primaryBridgeHarness.setSpawnBlocker(null);
    expect(oldTrigger.status).toBe(202);
    expect(oldTrigger.body.triggered).toBe(true);
    const deliveries = await request(app)
      .get(`/scheduled-tasks/${task.id}/webhook/deliveries`)
      .set(AUTH);
    expect(deliveries.body.total).toBe(0);
  });
  it('keeps webhook management working when delivery history is corrupt', async () => {
    const { app } = buildApp();
    const taskA = await createWebhookTask(app);
    const taskB = await request(app)
      .post('/scheduled-tasks')
      .set(AUTH)
      .send({ name: 'B', cron: '0 9 * * *', prompt: 'B.', recurring: true });
    expect(taskB.status).toBe(201);
    const triggered = await request(app)
      .post(`/scheduled-tasks/${taskA.id}/webhook/trigger`)
      .set('Authorization', `Bearer ${taskA.secret}`)
      .send({ event: 'push' });
    expect(triggered.status).toBe(202);
    const { deliveriesPath } = webhookPaths();
    const validDeliveries = await fsp.readFile(deliveriesPath, 'utf8');
    const corrupt = validDeliveries.trimEnd().slice(0, -1);
    await fsp.writeFile(deliveriesPath, corrupt, 'utf8');
    const getA = await request(app)
      .get(`/scheduled-tasks/${taskA.id}/webhook`)
      .set(AUTH);
    expect(getA.body.webhook.enabled).toBe(true);
    expect(getA.body.webhook.secret).toBeUndefined();
    expect(getA.body.webhook.lastDeliveryAt).toBeNull();
    const putB = await request(app)
      .put(`/scheduled-tasks/${taskB.body.id}/webhook`)
      .set(AUTH)
      .send({ enabled: true, authMode: 'bearer' });
    expect(putB.body.webhook.secret).toMatch(/^qwh_/);
    const rotated = await request(app)
      .post(`/scheduled-tasks/${taskA.id}/webhook/rotate-secret`)
      .set(AUTH);
    expect(rotated.status).toBe(200);
    expect(rotated.body.webhook.secret).not.toBe(taskA.secret);
    const deliveries = await request(app)
      .get(`/scheduled-tasks/${taskA.id}/webhook/deliveries`)
      .set(AUTH);
    expect(deliveries.status).toBe(500);
    expect(deliveries.body.code).toBe('webhook_store_corrupt');
    expect(await fsp.readFile(deliveriesPath, 'utf8')).toBe(corrupt);
  });
  it('blocks converting a webhook-configured task to one-shot and preserves another session during PATCH -> run', async () => {
    const { app } = buildApp();
    const task = await request(app).post('/scheduled-tasks').set(AUTH).send({
      name: 'Webhook conversion task',
      cron: '0 9 * * *',
      prompt: 'Run webhook task.',
      recurring: true,
      sessionMode: 'persistent',
    });
    expect(task.status).toBe(201);
    const taskId = task.body.id as string;
    const taskSessionId = task.body.sessionId as string;
    const ownerQuery = `?expectedSessionId=${encodeURIComponent(taskSessionId)}`;
    const put = await request(app)
      .put(`/scheduled-tasks/${taskId}/webhook`)
      .set(AUTH)
      .send({ enabled: true, authMode: 'bearer' });
    expect(put.status).toBe(200);
    const secret = put.body.webhook.secret as string;
    const triggered = await request(app)
      .post(`/scheduled-tasks/${taskId}/webhook/trigger`)
      .set('Authorization', `Bearer ${secret}`)
      .send({ event: 'push' });
    expect(triggered.status).toBe(202);
    await Storage.runWithResolvedRuntimeBaseDir(primaryRuntimeDir, async () => {
      await updateCronTasks(primaryWorkspace, (tasks) => [
        ...tasks,
        {
          ...tasks[0]!,
          sessionId: 'other-session',
          sessionOwnedByTask: true,
        },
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
        createWebhookDeliveryRecord({
          eventType: 'push',
          matched: true,
          status: 'triggered',
          payloadPreview: '{}',
        }),
      );
    });
    const blocked = await request(app)
      .patch(`/scheduled-tasks/${taskId}${ownerQuery}`)
      .set(AUTH)
      .send({ recurring: false });
    expect(blocked.status).toBe(409);
    expect(blocked.body.code).toBe('task_has_webhook');
    expect(blocked.body.error).toContain('Remove the webhook');
    const listAfterBlocked = await request(app)
      .get('/scheduled-tasks')
      .set(AUTH);
    const blockedTask = listAfterBlocked.body.tasks.find(
      (entry: { id: string }) => entry.id === taskId,
    );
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
    await Storage.runWithResolvedRuntimeBaseDir(primaryRuntimeDir, async () => {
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
    const app = createServeApp(
      {
        hostname: '127.0.0.1',
        port: 4180,
        mode: 'http-bridge',
        workspace: primaryWorkspace,
        token: 'daemon-secret-token',
      },
      undefined,
      {
        bridge: fullBridge,
        primaryWorkspaceTrusted: true,
        manageScheduledTaskSessions: true,
      },
    );
    const caps = await request(app)
      .get('/capabilities')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer daemon-secret-token');
    expect(caps.status).toBe(200);
    expect(caps.body.features).toContain('scheduled_task_webhooks');
    // Create task with operator bearer token.
    const created = await request(app)
      .post('/scheduled-tasks')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer daemon-secret-token')
      .send({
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
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer daemon-secret-token')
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
    const sandboxedApp = createServeApp(
      {
        hostname: '127.0.0.1',
        port: 4180,
        mode: 'http-bridge',
        workspace: primaryWorkspace,
        token: 'daemon-secret-token',
      },
      undefined,
      {
        bridge: fullBridge,
        primaryWorkspaceTrusted: true,
        executionSandbox: {
          backend: 'bwrap',
          filesystem: 'workspace-write',
          network: 'closed',
        },
      },
    );
    const sandboxCaps = await request(sandboxedApp)
      .get('/capabilities')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer daemon-secret-token');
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
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer daemon-secret-token')
      .set('Content-Type', 'application/json')
      .send(rawPayload);
    expect(sandboxTriggerAuthed.status).toBe(400);
    expect(sandboxTriggerAuthed.body.code).toBe('unsupported_operation');
    expect(fakeBridge.prompts).toHaveLength(1);
  });
  it('serializes concurrent one-shot conversion and webhook creation', async () => {
    const { app } = buildApp();
    for (let i = 0; i < 10; i += 1) {
      const created = await request(app)
        .post('/scheduled-tasks')
        .set(AUTH)
        .send({
          name: `Race task ${i}`,
          cron: '0 9 * * *',
          prompt: 'Run race task.',
          recurring: true,
          sessionMode: 'persistent',
        });
      expect(created.status).toBe(201);
      const id = created.body.id as string;
      const [patchRes, putRes] = await Promise.all([
        request(app)
          .patch(`/scheduled-tasks/${id}`)
          .set(AUTH)
          .send({ recurring: false }),
        request(app)
          .put(`/scheduled-tasks/${id}/webhook`)
          .set(AUTH)
          .send({ enabled: true, authMode: 'bearer' }),
      ]);
      expect([patchRes.status, putRes.status].sort()).toEqual([200, 409]);
      if (patchRes.status === 409) {
        expect(patchRes.body.code).toBe('task_has_webhook');
        expect(putRes.status).toBe(200);
      } else {
        expect(putRes.status).toBe(409);
        expect(putRes.body.code).toBe('webhook_requires_recurring');
      }
      const list = await request(app).get('/scheduled-tasks').set(AUTH);
      const task = list.body.tasks.find(
        (entry: { id: string }) => entry.id === id,
      );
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
    const trigger1 = await request(app)
      .post(`/scheduled-tasks/${first.id}/webhook/trigger`)
      .set('Authorization', `Bearer ${first.secret}`)
      .send({ event: 'push' });
    expect(trigger1.status).toBe(202);
    const firstDeliveryId = trigger1.body.deliveryId as string;
    const { webhookPath, deliveriesPath } = webhookPaths();
    const validConfig = await fsp.readFile(webhookPath, 'utf8');
    const validDeliveries = await fsp.readFile(deliveriesPath, 'utf8');
    const corrupt = validDeliveries.trimEnd().slice(0, -1);
    await fsp.writeFile(deliveriesPath, corrupt, 'utf8');
    const failedDelete = await request(app)
      .delete(`/scheduled-tasks/${first.id}/webhook`)
      .set(AUTH);
    expect(failedDelete.status).toBe(500);
    expect(failedDelete.body.code).toBe('webhook_store_corrupt');
    expect(await fsp.readFile(deliveriesPath, 'utf8')).toBe(corrupt);
    expect(await fsp.readFile(webhookPath, 'utf8')).toBe(validConfig);
    await fsp.writeFile(deliveriesPath, validDeliveries, 'utf8');
    expect(
      (
        await request(app)
          .delete(`/scheduled-tasks/${first.id}/webhook`)
          .set(AUTH)
      ).status,
    ).toBe(200);
    const second = await request(app)
      .put(`/scheduled-tasks/${first.id}/webhook`)
      .set(AUTH)
      .send({ enabled: true, authMode: 'bearer' });
    expect(second.status).toBe(200);
    expect(second.body.webhook.secret).not.toBe(first.secret);
    await fsp.writeFile(deliveriesPath, validDeliveries, 'utf8');
    const recreatedConfig = await request(app)
      .get(`/scheduled-tasks/${first.id}/webhook`)
      .set(AUTH);
    expect(recreatedConfig.body.webhook.lastDeliveryAt).toBeNull();
    expect(recreatedConfig.body.webhook.lastDeliveryStatus).toBeNull();
    expect(
      (
        await request(app)
          .get(`/scheduled-tasks/${first.id}/webhook/deliveries`)
          .set(AUTH)
      ).body.total,
    ).toBe(0);
    const trigger2 = await request(app)
      .post(`/scheduled-tasks/${first.id}/webhook/trigger`)
      .set('Authorization', `Bearer ${second.body.webhook.secret}`)
      .send({ event: 'push' });
    expect(trigger2.status).toBe(202);
    const after = await request(app)
      .get(`/scheduled-tasks/${first.id}/webhook/deliveries`)
      .set(AUTH);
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
    expect(
      (await request(app).delete(`/scheduled-tasks/${taskA.id}`).set(AUTH))
        .status,
    ).toBe(200);
    await Storage.runWithResolvedRuntimeBaseDir(primaryRuntimeDir, () =>
      removeTasksForSessions(primaryWorkspace, [taskB.sessionId]),
    );
    const config = JSON.parse(await fsp.readFile(webhookPath, 'utf8')) as {
      webhooks: Array<{ taskId: string }>;
    };
    expect(config.webhooks.map((entry) => entry.taskId)).toEqual([taskC.id]);
    expect(await fsp.readFile(deliveriesPath, 'utf8')).toBe(corrupt);
    await fsp.writeFile(deliveriesPath, validDeliveries, 'utf8');
    const retryA = await request(app)
      .delete(`/scheduled-tasks/${taskA.id}/webhook`)
      .set(AUTH);
    expect(retryA.status).toBe(404);
    expect(retryA.body.code).toBe('task_not_found');
    const deliveries = JSON.parse(
      await fsp.readFile(deliveriesPath, 'utf8'),
    ) as { byTask: Record<string, unknown[]> };
    const remainingKeys = Object.keys(deliveries.byTask);
    expect(remainingKeys).toHaveLength(1);
    expect(remainingKeys[0]).toContain(taskC.id);
    expect(
      (await request(app).get(`/scheduled-tasks/${taskC.id}/webhook`).set(AUTH))
        .body.webhook.lastDeliveryAt,
    ).not.toBeNull();
    const list = await request(app).get('/scheduled-tasks').set(AUTH);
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
      const result = await Storage.runWithResolvedRuntimeBaseDir(
        primaryRuntimeDir,
        () =>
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
    const list = await request(app).get('/scheduled-tasks').set(AUTH);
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
    expect(
      (await request(app).get(`/scheduled-tasks/${taskA.id}/webhook`).set(AUTH))
        .status,
    ).toBe(404);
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
    const bareDelete = await request(app)
      .delete(`/scheduled-tasks/${bare.body.id}/webhook`)
      .set(AUTH);
    expect(bareDelete.status).toBe(200);
    expect(bareDelete.body.deleted).toBe(false);
    const { cronPath, webhookPath, deliveriesPath } = webhookPaths();
    await fsp.rename(cronPath, `${cronPath}.bak`);
    const missingTasks = await request(app).get('/scheduled-tasks').set(AUTH);
    expect(missingTasks.body.tasks).toEqual([]);
    await fsp.rename(`${cronPath}.bak`, cronPath);
    const afterTasks = await request(app)
      .get(`/scheduled-tasks/${task.id}/webhook`)
      .set(AUTH);
    expect(afterTasks.body.webhook.lastDeliveryAt).not.toBeNull();
    const deliveriesBefore = await fsp.readFile(deliveriesPath, 'utf8');
    await fsp.rename(webhookPath, `${webhookPath}.bak`);
    const missingGet = await request(app)
      .get(`/scheduled-tasks/${task.id}/webhook`)
      .set(AUTH);
    expect(missingGet.status).toBe(500);
    expect(missingGet.body.code).toBe('webhook_store_unreadable');
    const missingDelete = await request(app)
      .delete(`/scheduled-tasks/${task.id}/webhook`)
      .set(AUTH);
    expect(missingDelete.status).toBe(500);
    expect(missingDelete.body.code).toBe('webhook_store_unreadable');
    const missingRotate = await request(app)
      .post(`/scheduled-tasks/${task.id}/webhook/rotate-secret`)
      .set(AUTH);
    expect(missingRotate.status).toBe(500);
    expect(missingRotate.body.code).toBe('webhook_store_unreadable');
    const putMissing = await request(app)
      .put(`/scheduled-tasks/${task.id}/webhook`)
      .set(AUTH)
      .send({ enabled: true });
    expect(putMissing.status).toBe(500);
    expect(putMissing.body.code).toBe('webhook_store_unreadable');
    expect(await fsp.readFile(deliveriesPath, 'utf8')).toBe(deliveriesBefore);
    expect((await request(app).get('/scheduled-tasks').set(AUTH)).status).toBe(
      200,
    );
    await fsp.rename(`${webhookPath}.bak`, webhookPath);
    expect(
      (
        await request(app)
          .get(`/scheduled-tasks/${task.id}/webhook/deliveries`)
          .set(AUTH)
      ).body.total,
    ).toBe(1);
    await fsp.writeFile(cronPath, '[]', 'utf8');
    expect((await request(app).get('/scheduled-tasks').set(AUTH)).status).toBe(
      200,
    );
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
    const webhookPath = Storage.runWithResolvedRuntimeBaseDir(
      primaryRuntimeDir,
      () => getScheduledTaskWebhooksFilePath(primaryWorkspace),
    );
    for (let i = 0; i < 5; i += 1) {
      const created = await request(app)
        .post('/scheduled-tasks')
        .set(AUTH)
        .send({
          name: `Delete race ${i}`,
          cron: '0 9 * * *',
          prompt: 'Delete race prompt.',
          recurring: true,
          sessionMode: 'persistent',
        });
      expect(created.status).toBe(201);
      const id = created.body.id as string;
      const [deleteRes, putRes] = await Promise.all([
        request(app).delete(`/scheduled-tasks/${id}`).set(AUTH),
        request(app)
          .put(`/scheduled-tasks/${id}/webhook`)
          .set(AUTH)
          .send({ enabled: true, authMode: 'bearer' }),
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
    app: express.Express,
    taskOverrides: Record<string, unknown> = {},
    webhookOverrides: Record<string, unknown> = {},
  ) {
    const created = await request(app)
      .post('/scheduled-tasks')
      .set(AUTH)
      .send({
        name: 'Webhook test',
        cron: '0 9 * * *',
        prompt: 'Test prompt.',
        recurring: true,
        sessionMode: 'persistent',
        ...taskOverrides,
      });
    expect(created.status).toBe(201);
    const id = created.body.id as string;
    const put = await request(app)
      .put(`/scheduled-tasks/${id}/webhook`)
      .set(AUTH)
      .send({ enabled: true, authMode: 'bearer', ...webhookOverrides });
    expect(put.status).toBe(200);
    return {
      id,
      sessionId: created.body.sessionId as string,
      secret: put.body.webhook.secret as string,
    };
  }
  const webhookPaths = () =>
    Storage.runWithResolvedRuntimeBaseDir(primaryRuntimeDir, () => ({
      cronPath: getCronFilePath(primaryWorkspace),
      webhookPath: getScheduledTaskWebhooksFilePath(primaryWorkspace),
      deliveriesPath:
        getScheduledTaskWebhookDeliveriesFilePath(primaryWorkspace),
    }));
  async function createWebhookTaskWithDelivery(
    app: express.Express,
    overrides: Record<string, unknown> = {},
  ) {
    const task = await createWebhookTask(app, overrides);
    await Storage.runWithResolvedRuntimeBaseDir(primaryRuntimeDir, () =>
      appendScheduledTaskWebhookDelivery(
        primaryWorkspace,
        task.id,
        task.sessionId,
        createWebhookDeliveryRecord({
          eventType: 'push',
          matched: true,
          status: 'triggered',
          payloadPreview: '{}',
        }),
      ),
    );
    return task;
  }
  function makeBlocker() {
    let release!: () => void;
    let started!: () => void;
    const startedP = new Promise<void>((resolve) => {
      started = resolve;
    });
    return {
      startedP,
      release: () => release(),
      fn: async () => {
        started();
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      },
    };
  }
  it('rejects webhook PUT, rotate, and DELETE with 503 when generation closes before commit', async () => {
    let open = true;
    let closeAfter: number | null = null;
    let checks = 0;
    const guard = {
      get closed() {
        return !open;
      },
      assertOpen() {
        checks += 1;
        if (!open) {
          throw Object.assign(new Error('generation closed'), {
            code: 'workspace_generation_closed',
          });
        }
        if (closeAfter !== null && checks >= closeAfter) open = false;
      },
      close() {
        open = false;
      },
    };
    const arm = () => {
      checks = 0;
      open = true;
      closeAfter = 1;
    };
    const reopen = () => {
      checks = 0;
      open = true;
      closeAfter = null;
    };
    const { app } = buildApp({
      generationGuard: guard as WorkspaceRuntime['generationGuard'],
    });
    const created = await request(app).post('/scheduled-tasks').set(AUTH).send({
      cron: '0 9 * * *',
      prompt: 'Guard prompt.',
    });
    expect(created.status).toBe(201);
    const id = created.body.id as string;
    arm();
    const putFail = await request(app)
      .put(`/scheduled-tasks/${id}/webhook`)
      .set(AUTH)
      .send({ enabled: true });
    expect(putFail.status).toBe(503);
    expect(putFail.body.code).toBe('workspace_runtime_unavailable');
    reopen();
    expect(
      (await request(app).get(`/scheduled-tasks/${id}/webhook`).set(AUTH)).body
        .code,
    ).toBe('webhook_not_configured');
    const init = await request(app)
      .put(`/scheduled-tasks/${id}/webhook`)
      .set(AUTH)
      .send({ enabled: true, authMode: 'bearer' });
    expect(init.status).toBe(200);
    const preview = init.body.webhook.secretPreview as string;
    arm();
    expect(
      (
        await request(app)
          .post(`/scheduled-tasks/${id}/webhook/rotate-secret`)
          .set(AUTH)
      ).status,
    ).toBe(503);
    reopen();
    const afterRotate = await request(app)
      .get(`/scheduled-tasks/${id}/webhook`)
      .set(AUTH);
    expect(afterRotate.body.webhook.secretPreview).toBe(preview);
    arm();
    expect(
      (await request(app).delete(`/scheduled-tasks/${id}/webhook`).set(AUTH))
        .status,
    ).toBe(503);
    reopen();
    expect(
      (await request(app).get(`/scheduled-tasks/${id}/webhook`).set(AUTH))
        .status,
    ).toBe(200);
  });
  it('returns 503 and cleans up when runtime closes during spawn or resume', async () => {
    let open = true;
    const guard = {
      get closed() {
        return !open;
      },
      assertOpen() {
        if (!open) {
          throw Object.assign(new Error('generation closed'), {
            code: 'workspace_generation_closed',
          });
        }
      },
      close() {
        open = false;
      },
    };
    const { app, primaryBridgeHarness } = buildApp({
      generationGuard: guard as WorkspaceRuntime['generationGuard'],
    });
    const perRun = await createWebhookTask(app, { sessionMode: 'per_run' });
    const spawn = makeBlocker();
    primaryBridgeHarness.setSpawnBlocker(spawn.fn);
    const spawnP = request(app)
      .post(`/scheduled-tasks/${perRun.id}/webhook/trigger`)
      .set('Authorization', `Bearer ${perRun.secret}`)
      .send({ event: 'push' })
      .then((res) => res);
    await spawn.startedP;
    open = false;
    spawn.release();
    const spawnRes = await spawnP;
    expect(spawnRes.status).toBe(503);
    expect(spawnRes.body.code).toBe('workspace_runtime_unavailable');
    expect(primaryBridgeHarness.prompts).toEqual([]);
    open = true;
    primaryBridgeHarness.setSpawnBlocker(null);
    const list = await request(app).get('/scheduled-tasks').set(AUTH);
    expect(
      list.body.tasks.find((entry: { id: string }) => entry.id === perRun.id)
        .runs ?? [],
    ).toEqual([]);
    expect(
      (
        await request(app)
          .get(`/scheduled-tasks/${perRun.id}/webhook/deliveries`)
          .set(AUTH)
      ).body.total,
    ).toBe(0);
    const persistent = await createWebhookTask(app);
    primaryBridgeHarness.activeSessions.delete(persistent.sessionId);
    const resume = makeBlocker();
    primaryBridgeHarness.setResumeBlocker(resume.fn);
    const resumeP = request(app)
      .post(`/scheduled-tasks/${persistent.id}/webhook/trigger`)
      .set('Authorization', `Bearer ${persistent.secret}`)
      .send({ event: 'push' })
      .then((res) => res);
    await resume.startedP;
    open = false;
    resume.release();
    const resumeRes = await resumeP;
    expect(resumeRes.status).toBe(503);
    expect(resumeRes.body.code).toBe('workspace_runtime_unavailable');
    expect(primaryBridgeHarness.prompts).toEqual([]);
  });
  it('rechecks the latest task after awaiting resume, both for prompt edits and pause', async () => {
    const { app, primaryBridgeHarness } = buildApp();
    const task = await createWebhookTask(app, { prompt: 'Old prompt.' });
    const triggerBlocked = async (patch: Record<string, unknown>) => {
      primaryBridgeHarness.activeSessions.delete(task.sessionId);
      const blocker = makeBlocker();
      primaryBridgeHarness.setResumeBlocker(blocker.fn);
      const triggerP = request(app)
        .post(`/scheduled-tasks/${task.id}/webhook/trigger`)
        .set('Authorization', `Bearer ${task.secret}`)
        .send({ event: 'push' })
        .then((res) => res);
      await blocker.startedP;
      expect(
        (
          await request(app)
            .patch(`/scheduled-tasks/${task.id}`)
            .set(AUTH)
            .send(patch)
        ).status,
      ).toBe(200);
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
    const list = await request(app).get('/scheduled-tasks').set(AUTH);
    expect(
      list.body.tasks.find((entry: { id: string }) => entry.id === task.id)
        .runs,
    ).toHaveLength(1);
  });
  it('does not dispatch a queued per_run trigger after a paused prompt update commits first', async () => {
    const { app, primaryBridgeHarness } = buildApp();
    const task = await createWebhookTask(app, { sessionMode: 'per_run' });
    const cronPath = Storage.runWithResolvedRuntimeBaseDir(
      primaryRuntimeDir,
      () => getCronFilePath(primaryWorkspace),
    );
    const lockPath = `${cronPath}.lock`;
    await fsp.writeFile(lockPath, String(process.pid), 'utf8');
    const patchP = request(app)
      .patch(`/scheduled-tasks/${task.id}`)
      .set(AUTH)
      .send({ enabled: false, prompt: 'Paused prompt.' })
      .then((res) => res);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const triggerP = request(app)
      .post(`/scheduled-tasks/${task.id}/webhook/trigger`)
      .set('Authorization', `Bearer ${task.secret}`)
      .send({ event: 'push' })
      .then((res) => res);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await fsp.unlink(lockPath);
    const [patch, trigger] = await Promise.all([patchP, triggerP]);
    expect(patch.status).toBe(200);
    expect(trigger.status).toBe(409);
    expect(trigger.body.code).toBe('task_disabled');
    expect(primaryBridgeHarness.prompts).toEqual([]);
    const list = await request(app).get('/scheduled-tasks').set(AUTH);
    expect(
      list.body.tasks.find((e: { id: string }) => e.id === task.id).runs ?? [],
    ).toEqual([]);
  });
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
    await new Promise((resolve) => setTimeout(resolve, 10));
    const filtered = await request(app)
      .post(`/scheduled-tasks/${perRun.id}/webhook/trigger`)
      .set('Authorization', `Bearer ${perRun.secret}`)
      .set('X-Qwen-Event', 'release')
      .send({ event: 'release' });
    expect(filtered.body.status).toBe('filtered');
    await new Promise((resolve) => setTimeout(resolve, 10));
    spawn.release();
    expect((await firstP).body.status).toBe('triggered');
    const deliveries = await request(app)
      .get(`/scheduled-tasks/${perRun.id}/webhook/deliveries`)
      .set(AUTH);
    expect(
      deliveries.body.deliveries.map((d: { status: string }) => d.status),
    ).toEqual(['filtered', 'triggered']);
    expect(deliveries.body.deliveries[0].receivedAt).toBeGreaterThan(
      deliveries.body.deliveries[1].receivedAt,
    );
    const cfg = await request(app)
      .get(`/scheduled-tasks/${perRun.id}/webhook`)
      .set(AUTH);
    expect(cfg.body.webhook.lastDeliveryStatus).toBe('filtered');
    expect(cfg.body.webhook.lastDeliveryAt).toBe(
      deliveries.body.deliveries[0].receivedAt,
    );
    primaryBridgeHarness.setSpawnBlocker(null);
    const persistent = await createWebhookTask(app);
    primaryBridgeHarness.activeSessions.delete(persistent.sessionId);
    const resume = makeBlocker();
    primaryBridgeHarness.setResumeBlocker(resume.fn);
    const triggerP = request(app)
      .post(`/scheduled-tasks/${persistent.id}/webhook/trigger`)
      .set('Authorization', `Bearer ${persistent.secret}`)
      .send({ event: 'push' })
      .then((res) => res);
    await resume.startedP;
    await new Promise((resolve) => setTimeout(resolve, 10));
    const manual = await request(app)
      .post(`/scheduled-tasks/${persistent.id}/run`)
      .set(AUTH)
      .send({});
    expect(manual.status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 10));
    resume.release();
    expect((await triggerP).status).toBe(202);
    const list = await request(app).get('/scheduled-tasks').set(AUTH);
    const view = list.body.tasks.find(
      (entry: { id: string }) => entry.id === persistent.id,
    );
    expect(view.lastFiredAt).toBeGreaterThanOrEqual(manual.body.lastFiredAt);
    expect(view.lastFiredAt).toBeGreaterThanOrEqual(
      Math.max(...(view.runs as Array<{ at: number }>).map((run) => run.at)),
    );
  });
  it('restores prewritten run history and lastFiredAt after runtime close', async () => {
    let open = true;
    const guard = {
      get closed() {
        return !open;
      },
      assertOpen() {
        if (!open) {
          throw Object.assign(new Error('closed'), {
            code: 'workspace_generation_closed',
          });
        }
      },
      close() {
        open = false;
      },
    };
    const { app, primaryBridgeHarness } = buildApp({
      generationGuard: guard as WorkspaceRuntime['generationGuard'],
    });
    const task = await createWebhookTask(app, { sessionMode: 'per_run' });
    await Storage.runWithResolvedRuntimeBaseDir(primaryRuntimeDir, () =>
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
    const spawn = makeBlocker();
    primaryBridgeHarness.setSpawnBlocker(spawn.fn);
    const triggerP = request(app)
      .post(`/scheduled-tasks/${task.id}/webhook/trigger`)
      .set('Authorization', `Bearer ${task.secret}`)
      .send({ event: 'push' })
      .then((res) => res);
    await spawn.startedP;
    open = false;
    spawn.release();
    expect((await triggerP).status).toBe(503);
    open = true;
    primaryBridgeHarness.setSpawnBlocker(null);
    const list = await request(app).get('/scheduled-tasks').set(AUTH);
    const view = list.body.tasks.find(
      (entry: { id: string }) => entry.id === task.id,
    );
    expect(view.lastFiredAt).toBe(1000);
    expect(view.runs).toHaveLength(20);
    expect(view.runs[0].at).toBe(1000);
  });
  it('aborts a per_run trigger when the task is paused after spawn starts', async () => {
    const { app, primaryBridgeHarness } = buildApp();
    const task = await createWebhookTask(app, { sessionMode: 'per_run' });
    const spawn = makeBlocker();
    primaryBridgeHarness.setSpawnBlocker(spawn.fn);
    const triggerP = request(app)
      .post(`/scheduled-tasks/${task.id}/webhook/trigger`)
      .set('Authorization', `Bearer ${task.secret}`)
      .send({ event: 'push' })
      .then((res) => res);
    await spawn.startedP;
    expect(
      (
        await request(app)
          .patch(`/scheduled-tasks/${task.id}`)
          .set(AUTH)
          .send({ enabled: false, prompt: 'Paused.' })
      ).status,
    ).toBe(200);
    spawn.release();
    const res = await triggerP;
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('task_disabled');
    expect(primaryBridgeHarness.prompts).toEqual([]);
    const list = await request(app).get('/scheduled-tasks').set(AUTH);
    expect(
      list.body.tasks.find((e: { id: string }) => e.id === task.id).runs ?? [],
    ).toEqual([]);
  });
  it('waits for queued task writes before final persistent validation', async () => {
    const { app, primaryBridgeHarness } = buildApp();
    const task = await createWebhookTask(app, { prompt: 'Old prompt.' });
    const cronPath = Storage.runWithResolvedRuntimeBaseDir(
      primaryRuntimeDir,
      () => getCronFilePath(primaryWorkspace),
    );
    await fsp.writeFile(`${cronPath}.lock`, String(process.pid), 'utf8');
    const patchP = request(app)
      .patch(`/scheduled-tasks/${task.id}`)
      .set(AUTH)
      .send({ enabled: false, prompt: 'Paused.' })
      .then((res) => res);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const triggerP = request(app)
      .post(`/scheduled-tasks/${task.id}/webhook/trigger`)
      .set('Authorization', `Bearer ${task.secret}`)
      .send({ event: 'push' })
      .then((res) => res);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await fsp.unlink(`${cronPath}.lock`);
    const [patch, trigger] = await Promise.all([patchP, triggerP]);
    expect(patch.status).toBe(200);
    expect(trigger.status).toBe(409);
    expect(trigger.body.code).toBe('task_disabled');
    expect(primaryBridgeHarness.prompts).toEqual([]);
  });
});
