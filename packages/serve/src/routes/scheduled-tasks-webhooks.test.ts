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

  it('drops stale in-flight deliveries after the webhook is deleted and recreated', async () => {
    const { app, primaryBridgeHarness } = buildApp();
    const created = await request(app).post('/scheduled-tasks').set(AUTH).send({
      name: 'Inflight webhook task',
      cron: '0 9 * * *',
      prompt: 'Process release.',
      recurring: true,
      sessionMode: 'per_run',
    });
    expect(created.status).toBe(201);
    const taskId = created.body.id as string;
    const put1 = await request(app)
      .put(`/scheduled-tasks/${taskId}/webhook`)
      .set(AUTH)
      .send({ enabled: true, authMode: 'bearer' });
    expect(put1.status).toBe(200);
    const secret1 = put1.body.webhook.secret as string;

    let enteredResolve!: () => void;
    let releaseResolve!: () => void;
    const entered = new Promise<void>((resolve) => {
      enteredResolve = resolve;
    });
    const hold = new Promise<void>((resolve) => {
      releaseResolve = resolve;
    });
    primaryBridgeHarness.setSpawnBlocker(async () => {
      enteredResolve();
      await hold;
    });

    const oldTriggerPromise = request(app)
      .post(`/scheduled-tasks/${taskId}/webhook/trigger`)
      .set('Authorization', `Bearer ${secret1}`)
      .send({ event: 'release' })
      .then((res) => res);
    await entered;

    const deleted = await request(app)
      .delete(`/scheduled-tasks/${taskId}/webhook`)
      .set(AUTH);
    expect(deleted.status).toBe(200);
    const recreated = await request(app)
      .put(`/scheduled-tasks/${taskId}/webhook`)
      .set(AUTH)
      .send({ enabled: true, authMode: 'bearer' });
    expect(recreated.status).toBe(200);
    expect(recreated.body.webhook.secret).not.toBe(secret1);

    releaseResolve();
    const oldTrigger = await oldTriggerPromise;
    primaryBridgeHarness.setSpawnBlocker(null);
    expect(oldTrigger.status).toBe(202);
    expect(oldTrigger.body.triggered).toBe(true);

    const deliveries = await request(app)
      .get(`/scheduled-tasks/${taskId}/webhook/deliveries`)
      .set(AUTH);
    expect(deliveries.status).toBe(200);
    expect(deliveries.body.total).toBe(0);
    expect(deliveries.body.deliveries).toEqual([]);
  });

  it('keeps webhook management working when delivery history is corrupt', async () => {
    const { app } = buildApp();
    const taskA = await request(app).post('/scheduled-tasks').set(AUTH).send({
      name: 'Corrupt deliveries A',
      cron: '0 9 * * *',
      prompt: 'Check A.',
      recurring: true,
      sessionMode: 'persistent',
    });
    const taskB = await request(app).post('/scheduled-tasks').set(AUTH).send({
      name: 'Corrupt deliveries B',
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
    const originalSecret = putA.body.webhook.secret as string;
    const triggered = await request(app)
      .post(`/scheduled-tasks/${taskA.body.id}/webhook/trigger`)
      .set('Authorization', `Bearer ${originalSecret}`)
      .send({ event: 'push' });
    expect(triggered.status).toBe(202);

    const deliveriesPath = Storage.runWithResolvedRuntimeBaseDir(
      primaryRuntimeDir,
      () => getScheduledTaskWebhookDeliveriesFilePath(primaryWorkspace),
    );
    const validDeliveries = await fsp.readFile(deliveriesPath, 'utf8');
    const corruptDeliveries = validDeliveries.trimEnd().slice(0, -1);
    await fsp.writeFile(deliveriesPath, corruptDeliveries, 'utf8');

    const getA = await request(app)
      .get(`/scheduled-tasks/${taskA.body.id}/webhook`)
      .set(AUTH);
    expect(getA.status).toBe(200);
    expect(getA.body.webhook.enabled).toBe(true);
    expect(getA.body.webhook.secret).toBeUndefined();
    expect(getA.body.webhook.lastDeliveryAt).toBeNull();

    const putB = await request(app)
      .put(`/scheduled-tasks/${taskB.body.id}/webhook`)
      .set(AUTH)
      .send({ enabled: true, authMode: 'bearer' });
    expect(putB.status).toBe(200);
    expect(typeof putB.body.webhook.secret).toBe('string');
    expect(putB.body.webhook.secret.startsWith('qwh_')).toBe(true);

    const rotated = await request(app)
      .post(`/scheduled-tasks/${taskA.body.id}/webhook/rotate-secret`)
      .set(AUTH);
    expect(rotated.status).toBe(200);
    expect(rotated.body.webhook.secret).not.toBe(originalSecret);

    const deliveries = await request(app)
      .get(`/scheduled-tasks/${taskA.body.id}/webhook/deliveries`)
      .set(AUTH);
    expect(deliveries.status).toBe(500);
    expect(deliveries.body.code).toBe('webhook_store_corrupt');
    expect(await fsp.readFile(deliveriesPath, 'utf8')).toBe(corruptDeliveries);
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
    const created = await request(app).post('/scheduled-tasks').set(AUTH).send({
      name: 'Delete retry task',
      cron: '0 9 * * *',
      prompt: 'Check cleanup.',
      recurring: true,
      sessionMode: 'persistent',
    });
    expect(created.status).toBe(201);
    const taskId = created.body.id as string;
    const put1 = await request(app)
      .put(`/scheduled-tasks/${taskId}/webhook`)
      .set(AUTH)
      .send({ enabled: true, authMode: 'bearer' });
    expect(put1.status).toBe(200);
    const secret1 = put1.body.webhook.secret as string;
    const trigger1 = await request(app)
      .post(`/scheduled-tasks/${taskId}/webhook/trigger`)
      .set('Authorization', `Bearer ${secret1}`)
      .send({ event: 'push' });
    expect(trigger1.status).toBe(202);
    const firstDeliveryId = trigger1.body.deliveryId as string;

    const webhookPath = Storage.runWithResolvedRuntimeBaseDir(
      primaryRuntimeDir,
      () => getScheduledTaskWebhooksFilePath(primaryWorkspace),
    );
    const deliveriesPath = Storage.runWithResolvedRuntimeBaseDir(
      primaryRuntimeDir,
      () => getScheduledTaskWebhookDeliveriesFilePath(primaryWorkspace),
    );
    const validConfig = await fsp.readFile(webhookPath, 'utf8');
    const validDeliveries = await fsp.readFile(deliveriesPath, 'utf8');
    const corruptDeliveries = validDeliveries.trimEnd().slice(0, -1);
    await fsp.writeFile(deliveriesPath, corruptDeliveries, 'utf8');

    const failedDelete = await request(app)
      .delete(`/scheduled-tasks/${taskId}/webhook`)
      .set(AUTH);
    expect(failedDelete.status).toBe(500);
    expect(failedDelete.body.code).toBe('webhook_store_corrupt');
    expect(await fsp.readFile(deliveriesPath, 'utf8')).toBe(corruptDeliveries);
    expect(await fsp.readFile(webhookPath, 'utf8')).toBe(validConfig);

    await fsp.writeFile(deliveriesPath, validDeliveries, 'utf8');
    const retriedDelete = await request(app)
      .delete(`/scheduled-tasks/${taskId}/webhook`)
      .set(AUTH);
    expect(retriedDelete.status).toBe(200);

    const put2 = await request(app)
      .put(`/scheduled-tasks/${taskId}/webhook`)
      .set(AUTH)
      .send({ enabled: true, authMode: 'bearer' });
    expect(put2.status).toBe(200);
    const secret2 = put2.body.webhook.secret as string;
    expect(secret2).not.toBe(secret1);

    // Simulate leftover delivery rows from the previous webhook instance after
    // its cleanup could not run: they must not attach to the new instance.
    await fsp.writeFile(deliveriesPath, validDeliveries, 'utf8');
    const recreatedConfig = await request(app)
      .get(`/scheduled-tasks/${taskId}/webhook`)
      .set(AUTH);
    expect(recreatedConfig.status).toBe(200);
    expect(recreatedConfig.body.webhook.lastDeliveryAt).toBeNull();
    expect(recreatedConfig.body.webhook.lastDeliveryStatus).toBeNull();
    const recreatedDeliveries = await request(app)
      .get(`/scheduled-tasks/${taskId}/webhook/deliveries`)
      .set(AUTH);
    expect(recreatedDeliveries.status).toBe(200);
    expect(recreatedDeliveries.body.total).toBe(0);
    expect(recreatedDeliveries.body.deliveries).toEqual([]);

    const trigger2 = await request(app)
      .post(`/scheduled-tasks/${taskId}/webhook/trigger`)
      .set('Authorization', `Bearer ${secret2}`)
      .send({ event: 'push' });
    expect(trigger2.status).toBe(202);
    const afterNewTrigger = await request(app)
      .get(`/scheduled-tasks/${taskId}/webhook/deliveries`)
      .set(AUTH);
    expect(afterNewTrigger.body.total).toBe(1);
    expect(afterNewTrigger.body.deliveries[0].id).not.toBe(firstDeliveryId);
  });

  it('cascades webhook cleanup after task and session deletion even when delivery history is corrupt', async () => {
    const { app } = buildApp();
    const createTask = async (name: string) => {
      const created = await request(app)
        .post('/scheduled-tasks')
        .set(AUTH)
        .send({
          name,
          cron: '0 9 * * *',
          prompt: `Prompt for ${name}.`,
          recurring: true,
          sessionMode: 'persistent',
        });
      expect(created.status).toBe(201);
      expect(typeof created.body.sessionId).toBe('string');
      const put = await request(app)
        .put(`/scheduled-tasks/${created.body.id}/webhook`)
        .set(AUTH)
        .send({ enabled: true, authMode: 'bearer' });
      expect(put.status).toBe(200);
      const id = created.body.id as string;
      await Storage.runWithResolvedRuntimeBaseDir(primaryRuntimeDir, () =>
        appendScheduledTaskWebhookDelivery(
          primaryWorkspace,
          id,
          created.body.sessionId as string,
          createWebhookDeliveryRecord({
            eventType: 'push',
            matched: true,
            status: 'triggered',
            payloadPreview: `{"task":"${id}"}`,
          }),
        ),
      );
      return {
        id,
        sessionId: created.body.sessionId as string,
      };
    };
    const taskA = await createTask('Cascade A');
    const taskB = await createTask('Cascade B');
    const taskC = await createTask('Cascade C');

    const webhookPath = Storage.runWithResolvedRuntimeBaseDir(
      primaryRuntimeDir,
      () => getScheduledTaskWebhooksFilePath(primaryWorkspace),
    );
    const deliveriesPath = Storage.runWithResolvedRuntimeBaseDir(
      primaryRuntimeDir,
      () => getScheduledTaskWebhookDeliveriesFilePath(primaryWorkspace),
    );
    const validDeliveries = await fsp.readFile(deliveriesPath, 'utf8');
    const corruptDeliveries = validDeliveries.trimEnd().slice(0, -1);
    await fsp.writeFile(deliveriesPath, corruptDeliveries, 'utf8');

    const deleteA = await request(app)
      .delete(`/scheduled-tasks/${taskA.id}`)
      .set(AUTH);
    expect(deleteA.status).toBe(200);
    await Storage.runWithResolvedRuntimeBaseDir(primaryRuntimeDir, () =>
      removeTasksForSessions(primaryWorkspace, [taskB.sessionId]),
    );

    const configAfterCascade = JSON.parse(
      await fsp.readFile(webhookPath, 'utf8'),
    ) as { webhooks: Array<{ taskId: string; webhookId: string }> };
    expect(configAfterCascade.webhooks.map((entry) => entry.taskId)).toEqual([
      taskC.id,
    ]);
    expect(await fsp.readFile(deliveriesPath, 'utf8')).toBe(corruptDeliveries);

    // Restoring the delivery file must let a later cleanup pass prune the
    // dead instances' rows while preserving the live task's row.
    await fsp.writeFile(deliveriesPath, validDeliveries, 'utf8');
    const retryA = await request(app)
      .delete(`/scheduled-tasks/${taskA.id}/webhook`)
      .set(AUTH);
    expect(retryA.status).toBe(404);
    expect(retryA.body.code).toBe('task_not_found');
    const deliveriesAfter = JSON.parse(
      await fsp.readFile(deliveriesPath, 'utf8'),
    ) as { byTask: Record<string, unknown[]> };
    const remainingKeys = Object.keys(deliveriesAfter.byTask);
    expect(remainingKeys).toHaveLength(1);
    expect(remainingKeys[0]).toContain(taskC.id);
    expect(deliveriesAfter.byTask[remainingKeys[0]]).toHaveLength(1);

    const configC = await request(app)
      .get(`/scheduled-tasks/${taskC.id}/webhook`)
      .set(AUTH);
    expect(configC.status).toBe(200);
    expect(configC.body.webhook.lastDeliveryAt).not.toBeNull();
    const list = await request(app).get('/scheduled-tasks').set(AUTH);
    expect(list.status).toBe(200);
    expect(list.body.tasks.map((entry: { id: string }) => entry.id)).toEqual([
      taskC.id,
    ]);
  });

  it('cleans up webhook config and deliveries after CronDeleteTool removes a durable task', async () => {
    const { app } = buildApp();
    const createTask = async (name: string) => {
      const created = await request(app)
        .post('/scheduled-tasks')
        .set(AUTH)
        .send({
          name,
          cron: '0 9 * * *',
          prompt: `Prompt for ${name}.`,
          recurring: true,
          sessionMode: 'persistent',
        });
      expect(created.status).toBe(201);
      const put = await request(app)
        .put(`/scheduled-tasks/${created.body.id}/webhook`)
        .set(AUTH)
        .send({ enabled: true, authMode: 'bearer' });
      expect(put.status).toBe(200);
      const id = created.body.id as string;
      await Storage.runWithResolvedRuntimeBaseDir(primaryRuntimeDir, () =>
        appendScheduledTaskWebhookDelivery(
          primaryWorkspace,
          id,
          created.body.sessionId as string,
          createWebhookDeliveryRecord({
            eventType: 'push',
            matched: true,
            status: 'triggered',
            payloadPreview: `{"task":"${id}"}`,
          }),
        ),
      );
      return { id };
    };
    const taskA = await createTask('CronDelete A');
    const taskC = await createTask('CronDelete C');
    const webhookPath = Storage.runWithResolvedRuntimeBaseDir(
      primaryRuntimeDir,
      () => getScheduledTaskWebhooksFilePath(primaryWorkspace),
    );
    const deliveriesPath = Storage.runWithResolvedRuntimeBaseDir(
      primaryRuntimeDir,
      () => getScheduledTaskWebhookDeliveriesFilePath(primaryWorkspace),
    );

    const scheduler = new CronScheduler(primaryWorkspace);
    try {
      const tool = new CronDeleteTool({
        getProjectRoot: () => primaryWorkspace,
        getCronScheduler: () => scheduler,
      } as Config);
      const result = await Storage.runWithResolvedRuntimeBaseDir(
        primaryRuntimeDir,
        () =>
          tool.build({ id: taskA.id }).execute(new AbortController().signal),
      );
      expect(result.error).toBeUndefined();
      expect(result.returnDisplay).toBe(`Cancelled ${taskA.id}`);
    } finally {
      scheduler.destroy();
    }

    const list = await request(app).get('/scheduled-tasks').set(AUTH);
    expect(list.status).toBe(200);
    expect(list.body.tasks.map((entry: { id: string }) => entry.id)).toEqual([
      taskC.id,
    ]);
    const configAfter = JSON.parse(await fsp.readFile(webhookPath, 'utf8')) as {
      webhooks: Array<{ taskId: string }>;
    };
    expect(configAfter.webhooks.map((entry) => entry.taskId)).toEqual([
      taskC.id,
    ]);
    const deliveriesAfter = JSON.parse(
      await fsp.readFile(deliveriesPath, 'utf8'),
    ) as { byTask: Record<string, unknown[]> };
    const remainingKeys = Object.keys(deliveriesAfter.byTask);
    expect(remainingKeys).toHaveLength(1);
    expect(remainingKeys[0]).toContain(taskC.id);

    const getC = await request(app)
      .get(`/scheduled-tasks/${taskC.id}/webhook`)
      .set(AUTH);
    expect(getC.status).toBe(200);
    expect(getC.body.webhook.lastDeliveryAt).not.toBeNull();
    const getA = await request(app)
      .get(`/scheduled-tasks/${taskA.id}/webhook`)
      .set(AUTH);
    expect(getA.status).toBe(404);
  });

  it('preserves recoverable webhook state when task or config file is temporarily missing', async () => {
    const { app } = buildApp();
    const created = await request(app).post('/scheduled-tasks').set(AUTH).send({
      name: 'Missing file recovery',
      cron: '0 9 * * *',
      prompt: 'Recoverable webhook prompt.',
      recurring: true,
      sessionMode: 'persistent',
    });
    expect(created.status).toBe(201);
    const id = created.body.id as string;
    const put = await request(app)
      .put(`/scheduled-tasks/${id}/webhook`)
      .set(AUTH)
      .send({ enabled: true, authMode: 'bearer' });
    expect(put.status).toBe(200);
    await Storage.runWithResolvedRuntimeBaseDir(primaryRuntimeDir, () =>
      appendScheduledTaskWebhookDelivery(
        primaryWorkspace,
        id,
        created.body.sessionId as string,
        createWebhookDeliveryRecord({
          eventType: 'push',
          matched: true,
          status: 'triggered',
          payloadPreview: '{}',
        }),
      ),
    );
    const cronPath = Storage.runWithResolvedRuntimeBaseDir(
      primaryRuntimeDir,
      () => getCronFilePath(primaryWorkspace),
    );
    const webhookPath = Storage.runWithResolvedRuntimeBaseDir(
      primaryRuntimeDir,
      () => getScheduledTaskWebhooksFilePath(primaryWorkspace),
    );
    const deliveriesPath = Storage.runWithResolvedRuntimeBaseDir(
      primaryRuntimeDir,
      () => getScheduledTaskWebhookDeliveriesFilePath(primaryWorkspace),
    );

    const tasksBackup = `${cronPath}.bak`;
    await fsp.rename(cronPath, tasksBackup);
    const listMissingTasks = await request(app)
      .get('/scheduled-tasks')
      .set(AUTH);
    expect(listMissingTasks.status).toBe(200);
    expect(listMissingTasks.body.tasks).toEqual([]);
    await fsp.rename(tasksBackup, cronPath);
    const configAfterTasksRestore = await request(app)
      .get(`/scheduled-tasks/${id}/webhook`)
      .set(AUTH);
    expect(configAfterTasksRestore.status).toBe(200);
    expect(configAfterTasksRestore.body.webhook.lastDeliveryAt).not.toBeNull();

    const webhookBackup = `${webhookPath}.bak`;
    await fsp.rename(webhookPath, webhookBackup);
    const listMissingConfig = await request(app)
      .get('/scheduled-tasks')
      .set(AUTH);
    expect(listMissingConfig.status).toBe(200);
    await fsp.rename(webhookBackup, webhookPath);
    const deliveriesAfterConfigRestore = await request(app)
      .get(`/scheduled-tasks/${id}/webhook/deliveries`)
      .set(AUTH);
    expect(deliveriesAfterConfigRestore.status).toBe(200);
    expect(deliveriesAfterConfigRestore.body.total).toBe(1);
    const configAfterConfigRestore = await request(app)
      .get(`/scheduled-tasks/${id}/webhook`)
      .set(AUTH);
    expect(configAfterConfigRestore.status).toBe(200);
    expect(configAfterConfigRestore.body.webhook.lastDeliveryAt).not.toBeNull();

    // Control: an existing empty task file still cleans orphaned webhook data.
    await fsp.writeFile(cronPath, '[]', 'utf8');
    const listEmptyTasks = await request(app).get('/scheduled-tasks').set(AUTH);
    expect(listEmptyTasks.status).toBe(200);
    const configAfterEmpty = JSON.parse(
      await fsp.readFile(webhookPath, 'utf8'),
    ) as { webhooks: unknown[] };
    expect(configAfterEmpty.webhooks).toEqual([]);
    const deliveriesAfterEmpty = JSON.parse(
      await fsp.readFile(deliveriesPath, 'utf8'),
    ) as { byTask: Record<string, unknown> };
    expect(Object.keys(deliveriesAfterEmpty.byTask)).toEqual([]);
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

  it('rejects webhook PUT, rotate, and DELETE with 503 when generation closes before commit', async () => {
    let open = true;
    let closeAfter: number | null = null;
    let checks = 0;
    const generationGuard = {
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
        if (closeAfter !== null && checks >= closeAfter) {
          open = false;
        }
      },
      close() {
        open = false;
      },
    };
    const arm = (after: number) => {
      checks = 0;
      open = true;
      closeAfter = after;
    };
    const reopen = () => {
      checks = 0;
      open = true;
      closeAfter = null;
    };
    const { app } = buildApp({
      generationGuard: generationGuard as WorkspaceRuntime['generationGuard'],
    });
    const created = await request(app).post('/scheduled-tasks').set(AUTH).send({
      name: 'Generation guard',
      cron: '0 9 * * *',
      prompt: 'Guard prompt.',
      recurring: true,
      sessionMode: 'persistent',
    });
    expect(created.status).toBe(201);
    const id = created.body.id as string;

    arm(1);
    const put = await request(app)
      .put(`/scheduled-tasks/${id}/webhook`)
      .set(AUTH)
      .send({ enabled: true, authMode: 'bearer' });
    expect(put.status).toBe(503);
    expect(put.body.code).toBe('workspace_runtime_unavailable');
    reopen();
    const getAfterPut = await request(app)
      .get(`/scheduled-tasks/${id}/webhook`)
      .set(AUTH);
    expect(getAfterPut.status).toBe(404);
    expect(getAfterPut.body.code).toBe('webhook_not_configured');

    const initialPut = await request(app)
      .put(`/scheduled-tasks/${id}/webhook`)
      .set(AUTH)
      .send({ enabled: true, authMode: 'bearer' });
    expect(initialPut.status).toBe(200);
    const initialPreview = initialPut.body.webhook.secretPreview as string;

    arm(1);
    const rotate = await request(app)
      .post(`/scheduled-tasks/${id}/webhook/rotate-secret`)
      .set(AUTH);
    expect(rotate.status).toBe(503);
    expect(rotate.body.code).toBe('workspace_runtime_unavailable');
    reopen();
    const getAfterRotate = await request(app)
      .get(`/scheduled-tasks/${id}/webhook`)
      .set(AUTH);
    expect(getAfterRotate.status).toBe(200);
    expect(getAfterRotate.body.webhook.secretPreview).toBe(initialPreview);

    arm(1);
    const remove = await request(app)
      .delete(`/scheduled-tasks/${id}/webhook`)
      .set(AUTH);
    expect(remove.status).toBe(503);
    expect(remove.body.code).toBe('workspace_runtime_unavailable');
    reopen();
    const getAfterRemove = await request(app)
      .get(`/scheduled-tasks/${id}/webhook`)
      .set(AUTH);
    expect(getAfterRemove.status).toBe(200);
  });

  it('returns 503 and cleans up when runtime closes while awaiting fresh-session spawn or resume', async () => {
    let open = true;
    const generationGuard = {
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
      generationGuard: generationGuard as WorkspaceRuntime['generationGuard'],
    });

    const perRunTask = await request(app)
      .post('/scheduled-tasks')
      .set(AUTH)
      .send({
        name: 'Close during spawn',
        cron: '0 9 * * *',
        prompt: 'Spawn prompt.',
        recurring: true,
        sessionMode: 'per_run',
      });
    expect(perRunTask.status).toBe(201);
    const perRunId = perRunTask.body.id as string;
    const perRunPut = await request(app)
      .put(`/scheduled-tasks/${perRunId}/webhook`)
      .set(AUTH)
      .send({ enabled: true, authMode: 'bearer' });
    expect(perRunPut.status).toBe(200);
    let releaseSpawn!: () => void;
    let spawnStarted!: () => void;
    const spawnStartedP = new Promise<void>((resolve) => {
      spawnStarted = resolve;
    });
    primaryBridgeHarness.setSpawnBlocker(async () => {
      spawnStarted();
      await new Promise<void>((resolve) => {
        releaseSpawn = resolve;
      });
    });
    const spawnTriggerP = request(app)
      .post(`/scheduled-tasks/${perRunId}/webhook/trigger`)
      .set('Authorization', `Bearer ${perRunPut.body.webhook.secret}`)
      .send({ event: 'push' })
      .then((res) => res);
    await spawnStartedP;
    open = false;
    releaseSpawn();
    const spawnTrigger = await spawnTriggerP;
    expect(spawnTrigger.status).toBe(503);
    expect(spawnTrigger.body.code).toBe('workspace_runtime_unavailable');
    expect(primaryBridgeHarness.prompts).toEqual([]);

    open = true;
    primaryBridgeHarness.setSpawnBlocker(null);
    const perRunList = await request(app).get('/scheduled-tasks').set(AUTH);
    const perRunView = perRunList.body.tasks.find(
      (entry: { id: string }) => entry.id === perRunId,
    );
    expect(perRunView.runs ?? []).toEqual([]);
    const perRunDeliveries = await request(app)
      .get(`/scheduled-tasks/${perRunId}/webhook/deliveries`)
      .set(AUTH);
    expect(perRunDeliveries.body.total).toBe(0);

    const persistentTask = await request(app)
      .post('/scheduled-tasks')
      .set(AUTH)
      .send({
        name: 'Close during resume',
        cron: '0 9 * * *',
        prompt: 'Resume prompt.',
        recurring: true,
        sessionMode: 'persistent',
      });
    expect(persistentTask.status).toBe(201);
    const persistentId = persistentTask.body.id as string;
    const persistentSessionId = persistentTask.body.sessionId as string;
    const persistentPut = await request(app)
      .put(`/scheduled-tasks/${persistentId}/webhook`)
      .set(AUTH)
      .send({ enabled: true, authMode: 'bearer' });
    expect(persistentPut.status).toBe(200);
    primaryBridgeHarness.activeSessions.delete(persistentSessionId);
    let releaseResume!: () => void;
    let resumeStarted!: () => void;
    const resumeStartedP = new Promise<void>((resolve) => {
      resumeStarted = resolve;
    });
    primaryBridgeHarness.setResumeBlocker(async () => {
      resumeStarted();
      await new Promise<void>((resolve) => {
        releaseResume = resolve;
      });
    });
    const resumeTriggerP = request(app)
      .post(`/scheduled-tasks/${persistentId}/webhook/trigger`)
      .set('Authorization', `Bearer ${persistentPut.body.webhook.secret}`)
      .send({ event: 'push' })
      .then((res) => res);
    await resumeStartedP;
    open = false;
    releaseResume();
    const resumeTrigger = await resumeTriggerP;
    expect(resumeTrigger.status).toBe(503);
    expect(resumeTrigger.body.code).toBe('workspace_runtime_unavailable');
    expect(primaryBridgeHarness.prompts).toEqual([]);
  });

  it('rechecks the latest task state after awaiting session resume before sending a prompt', async () => {
    const { app, primaryBridgeHarness } = buildApp();
    const created = await request(app).post('/scheduled-tasks').set(AUTH).send({
      name: 'Resume race',
      cron: '0 9 * * *',
      prompt: 'Old prompt.',
      recurring: true,
      sessionMode: 'persistent',
    });
    expect(created.status).toBe(201);
    const id = created.body.id as string;
    const sessionId = created.body.sessionId as string;
    const put = await request(app)
      .put(`/scheduled-tasks/${id}/webhook`)
      .set(AUTH)
      .send({ enabled: true, authMode: 'bearer' });
    expect(put.status).toBe(200);
    const secret = put.body.webhook.secret as string;

    primaryBridgeHarness.activeSessions.delete(sessionId);
    let releaseResume!: () => void;
    let resumeStarted!: () => void;
    const resumeStartedP = new Promise<void>((resolve) => {
      resumeStarted = resolve;
    });
    primaryBridgeHarness.setResumeBlocker(async () => {
      resumeStarted();
      await new Promise<void>((resolve) => {
        releaseResume = resolve;
      });
    });
    const triggerP = request(app)
      .post(`/scheduled-tasks/${id}/webhook/trigger`)
      .set('Authorization', `Bearer ${secret}`)
      .send({ event: 'push' })
      .then((res) => res);
    await resumeStartedP;
    const patchPrompt = await request(app)
      .patch(`/scheduled-tasks/${id}`)
      .set(AUTH)
      .send({ prompt: 'Fresh prompt.' });
    expect(patchPrompt.status).toBe(200);
    releaseResume();
    const trigger = await triggerP;
    expect(trigger.status).toBe(202);
    expect(primaryBridgeHarness.prompts).toHaveLength(1);
    expect(primaryBridgeHarness.prompts[0]!.text).toContain('Fresh prompt.');
    expect(primaryBridgeHarness.prompts[0]!.text).not.toContain('Old prompt.');

    primaryBridgeHarness.activeSessions.delete(sessionId);
    let releasePause!: () => void;
    let pauseStarted!: () => void;
    const pauseStartedP = new Promise<void>((resolve) => {
      pauseStarted = resolve;
    });
    primaryBridgeHarness.setResumeBlocker(async () => {
      pauseStarted();
      await new Promise<void>((resolve) => {
        releasePause = resolve;
      });
    });
    const pausedTriggerP = request(app)
      .post(`/scheduled-tasks/${id}/webhook/trigger`)
      .set('Authorization', `Bearer ${secret}`)
      .send({ event: 'push' })
      .then((res) => res);
    await pauseStartedP;
    const patchPause = await request(app)
      .patch(`/scheduled-tasks/${id}`)
      .set(AUTH)
      .send({ enabled: false });
    expect(patchPause.status).toBe(200);
    releasePause();
    const pausedTrigger = await pausedTriggerP;
    expect(pausedTrigger.status).toBe(409);
    expect(pausedTrigger.body.code).toBe('task_disabled');
    expect(primaryBridgeHarness.prompts).toHaveLength(1);
    const list = await request(app).get('/scheduled-tasks').set(AUTH);
    const taskView = list.body.tasks.find(
      (entry: { id: string }) => entry.id === id,
    );
    expect(taskView.runs).toHaveLength(1);
  });

  it('does not dispatch a queued per_run trigger after a paused prompt update commits first', async () => {
    const { app, primaryBridgeHarness } = buildApp();
    const created = await request(app).post('/scheduled-tasks').set(AUTH).send({
      name: 'Queued pause',
      cron: '0 9 * * *',
      prompt: 'Old queued prompt.',
      recurring: true,
      sessionMode: 'per_run',
    });
    expect(created.status).toBe(201);
    const id = created.body.id as string;
    const put = await request(app)
      .put(`/scheduled-tasks/${id}/webhook`)
      .set(AUTH)
      .send({ enabled: true, authMode: 'bearer' });
    expect(put.status).toBe(200);
    const secret = put.body.webhook.secret as string;

    const cronPath = Storage.runWithResolvedRuntimeBaseDir(
      primaryRuntimeDir,
      () => getCronFilePath(primaryWorkspace),
    );
    const lockPath = `${cronPath}.lock`;
    await fsp.writeFile(lockPath, String(process.pid), 'utf8');
    const patchP = request(app)
      .patch(`/scheduled-tasks/${id}`)
      .set(AUTH)
      .send({ enabled: false, prompt: 'Paused prompt.' })
      .then((res) => res);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const triggerP = request(app)
      .post(`/scheduled-tasks/${id}/webhook/trigger`)
      .set('Authorization', `Bearer ${secret}`)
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
    const taskView = list.body.tasks.find(
      (entry: { id: string }) => entry.id === id,
    );
    expect(taskView.runs ?? []).toEqual([]);
  });

  it('keeps delivery history and latest summary ordered by receivedAt when an earlier trigger finishes later', async () => {
    const { app, primaryBridgeHarness } = buildApp();
    const created = await request(app).post('/scheduled-tasks').set(AUTH).send({
      name: 'Delivery ordering',
      cron: '0 9 * * *',
      prompt: 'Ordering prompt.',
      recurring: true,
      sessionMode: 'per_run',
    });
    expect(created.status).toBe(201);
    const id = created.body.id as string;
    const put = await request(app)
      .put(`/scheduled-tasks/${id}/webhook`)
      .set(AUTH)
      .send({
        enabled: true,
        authMode: 'bearer',
        filter: { eventTypes: ['push'] },
      });
    expect(put.status).toBe(200);
    const secret = put.body.webhook.secret as string;
    let releaseSpawn!: () => void;
    let spawnStarted!: () => void;
    const spawnStartedP = new Promise<void>((resolve) => {
      spawnStarted = resolve;
    });
    primaryBridgeHarness.setSpawnBlocker(async () => {
      spawnStarted();
      await new Promise<void>((resolve) => {
        releaseSpawn = resolve;
      });
    });
    const firstTriggerP = request(app)
      .post(`/scheduled-tasks/${id}/webhook/trigger`)
      .set('Authorization', `Bearer ${secret}`)
      .set('X-Qwen-Event', 'push')
      .send({ event: 'push' })
      .then((res) => res);
    await spawnStartedP;
    await new Promise((resolve) => setTimeout(resolve, 10));
    const filtered = await request(app)
      .post(`/scheduled-tasks/${id}/webhook/trigger`)
      .set('Authorization', `Bearer ${secret}`)
      .set('X-Qwen-Event', 'release')
      .send({ event: 'release' });
    expect(filtered.status).toBe(202);
    expect(filtered.body.status).toBe('filtered');
    await new Promise((resolve) => setTimeout(resolve, 10));
    releaseSpawn();
    const firstTrigger = await firstTriggerP;
    expect(firstTrigger.status).toBe(202);
    expect(firstTrigger.body.status).toBe('triggered');

    const deliveries = await request(app)
      .get(`/scheduled-tasks/${id}/webhook/deliveries`)
      .set(AUTH);
    expect(deliveries.status).toBe(200);
    expect(
      deliveries.body.deliveries.map(
        (entry: { status: string }) => entry.status,
      ),
    ).toEqual(['filtered', 'triggered']);
    expect(deliveries.body.deliveries[0].receivedAt).toBeGreaterThan(
      deliveries.body.deliveries[1].receivedAt,
    );
    const config = await request(app)
      .get(`/scheduled-tasks/${id}/webhook`)
      .set(AUTH);
    expect(config.body.webhook.lastDeliveryStatus).toBe('filtered');
    expect(config.body.webhook.lastDeliveryAt).toBe(
      deliveries.body.deliveries[0].receivedAt,
    );
  });

  it('does not move lastFiredAt backwards when a delayed webhook finishes after a manual run', async () => {
    const { app, primaryBridgeHarness } = buildApp();
    const created = await request(app).post('/scheduled-tasks').set(AUTH).send({
      name: 'Monotonic fired time',
      cron: '0 9 * * *',
      prompt: 'Monotonic prompt.',
      recurring: true,
      sessionMode: 'persistent',
    });
    expect(created.status).toBe(201);
    const id = created.body.id as string;
    const sessionId = created.body.sessionId as string;
    const put = await request(app)
      .put(`/scheduled-tasks/${id}/webhook`)
      .set(AUTH)
      .send({ enabled: true, authMode: 'bearer' });
    expect(put.status).toBe(200);
    const secret = put.body.webhook.secret as string;
    primaryBridgeHarness.activeSessions.delete(sessionId);
    let releaseResume!: () => void;
    let resumeStarted!: () => void;
    const resumeStartedP = new Promise<void>((resolve) => {
      resumeStarted = resolve;
    });
    primaryBridgeHarness.setResumeBlocker(async () => {
      resumeStarted();
      await new Promise<void>((resolve) => {
        releaseResume = resolve;
      });
    });
    const triggerP = request(app)
      .post(`/scheduled-tasks/${id}/webhook/trigger`)
      .set('Authorization', `Bearer ${secret}`)
      .send({ event: 'push' })
      .then((res) => res);
    await resumeStartedP;
    await new Promise((resolve) => setTimeout(resolve, 10));
    const manual = await request(app)
      .post(`/scheduled-tasks/${id}/run`)
      .set(AUTH)
      .send({});
    expect(manual.status).toBe(200);
    const manualFiredAt = manual.body.lastFiredAt as number;
    await new Promise((resolve) => setTimeout(resolve, 10));
    releaseResume();
    const trigger = await triggerP;
    expect(trigger.status).toBe(202);
    const list = await request(app).get('/scheduled-tasks').set(AUTH);
    const taskView = list.body.tasks.find(
      (entry: { id: string }) => entry.id === id,
    );
    expect(taskView.lastFiredAt).toBeGreaterThanOrEqual(manualFiredAt);
    const maxRunAt = Math.max(
      ...(taskView.runs as Array<{ at: number }>).map((run) => run.at),
    );
    expect(taskView.lastFiredAt).toBeGreaterThanOrEqual(maxRunAt);
  });
});
