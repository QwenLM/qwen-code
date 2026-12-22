/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  AutofixFleetAuditEntry,
  AutofixFleetCollisionGroupSummary,
} from '@qwen-code/sdk/daemon';
import { loadServeFastPathSettings } from '../fast-path-settings.js';
import { AutofixConcurrencyGate } from '../server/autofix-concurrency-gate.js';
import { createServeApp } from '../server.js';
import {
  registerAutofixPrFleetRoutes,
  type AutofixPrFleetWorkspaceResolution,
} from './autofix-pr-fleet.js';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('registerAutofixPrFleetRoutes', () => {
  let gate: AutofixConcurrencyGate | undefined;

  afterEach(() => {
    gate?.dispose();
    gate = undefined;
  });

  it('serves GET /autofix-pr/fleet with exact contract and controls pause/resume draining', async () => {
    gate = new AutofixConcurrencyGate({
      maxConcurrentRounds: 2,
      centralDriverEnabled: true,
    });
    const app = express();
    registerAutofixPrFleetRoutes(app, { fleet: gate });

    // Empty initial state.
    const emptyRes = await request(app).get('/autofix-pr/fleet').expect(200);
    expect(emptyRes.headers['cache-control']).toBe('no-store');
    expect(emptyRes.headers['x-content-type-options']).toBe('nosniff');
    expect(emptyRes.body).toEqual({
      v: 1,
      paused: false,
      maxConcurrentRounds: 2,
      centralDriverEnabled: true,
      running: [],
      queued: [],
    });

    // Trigger 6 concurrent PR rounds: 2 running, 4 queued.
    const blockers = new Map<string, ReturnType<typeof deferred>>();
    const donePromises: Array<Promise<void>> = [];
    for (let i = 1; i <= 6; i += 1) {
      const d = deferred();
      const prKey = `github.com/org/repo#${i}`;
      blockers.set(prKey, d);
      const enqueued = gate.enqueue(
        {
          prKey,
          sessionId: `sess-${i}`,
          workspaceCwd: `/ws/${i}`,
          reason: i % 2 === 0 ? 'merge_conflict' : 'ci_failure',
        },
        async () => {
          await d.promise;
        },
      );
      donePromises.push(enqueued.done);
    }

    const busyRes = await request(app).get('/autofix-pr/fleet').expect(200);
    expect(busyRes.body.v).toBe(1);
    expect(busyRes.body.paused).toBe(false);
    expect(busyRes.body.maxConcurrentRounds).toBe(2);
    expect(busyRes.body.centralDriverEnabled).toBe(true);
    expect(busyRes.body.running).toHaveLength(2);
    expect(busyRes.body.queued).toHaveLength(4);
    expect(busyRes.body.running[0]).toMatchObject({
      prKey: 'github.com/org/repo#1',
      sessionId: 'sess-1',
      workspaceCwd: '/ws/1',
    });
    expect(typeof busyRes.body.running[0].startedAt).toBe('string');
    expect(busyRes.body.queued[0]).toMatchObject({
      prKey: 'github.com/org/repo#3',
      sessionId: 'sess-3',
      workspaceCwd: '/ws/3',
      reason: 'ci_failure',
    });
    expect(typeof busyRes.body.queued[0].enqueuedAt).toBe('string');

    // Pause freezes further dispatches after current running rounds finish.
    const pauseRes = await request(app)
      .post('/autofix-pr/fleet/pause')
      .expect(200);
    expect(pauseRes.body).toEqual({ ok: true, paused: true });

    blockers.get('github.com/org/repo#1')!.resolve();
    blockers.get('github.com/org/repo#2')!.resolve();
    await new Promise((r) => setTimeout(r, 10));

    const frozenRes = await request(app).get('/autofix-pr/fleet').expect(200);
    expect(frozenRes.body.paused).toBe(true);
    expect(frozenRes.body.running).toEqual([]);
    expect(frozenRes.body.queued).toHaveLength(4);

    // Resume drains queued PRs in bounded pairs.
    const resumeRes = await request(app)
      .post('/autofix-pr/fleet/resume')
      .expect(200);
    expect(resumeRes.body).toEqual({ ok: true, paused: false });

    const resumedRes = await request(app).get('/autofix-pr/fleet').expect(200);
    expect(resumedRes.body.paused).toBe(false);
    expect(
      resumedRes.body.running.map((r: { prKey: string }) => r.prKey),
    ).toEqual(['github.com/org/repo#3', 'github.com/org/repo#4']);
    expect(
      resumedRes.body.queued.map((q: { prKey: string }) => q.prKey),
    ).toEqual(['github.com/org/repo#5', 'github.com/org/repo#6']);

    for (let i = 3; i <= 6; i += 1) {
      blockers.get(`github.com/org/repo#${i}`)!.resolve();
    }
    await Promise.all(donePromises);

    const drainedRes = await request(app).get('/autofix-pr/fleet').expect(200);
    expect(drainedRes.body.running).toEqual([]);
    expect(drainedRes.body.queued).toEqual([]);
  });

  it('mounts on createServeApp behind bearerAuth and exposes the injected fleet controller', async () => {
    gate = new AutofixConcurrencyGate({
      maxConcurrentRounds: 3,
      centralDriverEnabled: true,
    });
    const app = createServeApp(
      {
        hostname: '127.0.0.1',
        port: 4181,
        mode: 'http-bridge',
        requireAuth: true,
        token: 'secret-fleet-token',
      },
      undefined,
      { autofixFleet: gate },
    );

    // Unauthenticated requests are rejected by bearerAuth.
    await request(app)
      .get('/autofix-pr/fleet')
      .set('Host', '127.0.0.1:4181')
      .expect(401);
    await request(app)
      .post('/autofix-pr/fleet/pause')
      .set('Host', '127.0.0.1:4181')
      .expect(401);

    // Authenticated requests read and mutate the injected process-global gate.
    const res = await request(app)
      .get('/autofix-pr/fleet')
      .set('Host', '127.0.0.1:4181')
      .set('Authorization', 'Bearer secret-fleet-token')
      .expect(200);
    expect(res.body).toEqual({
      v: 1,
      paused: false,
      maxConcurrentRounds: 3,
      centralDriverEnabled: true,
      running: [],
      queued: [],
    });

    await request(app)
      .post('/autofix-pr/fleet/pause')
      .set('Host', '127.0.0.1:4181')
      .set('Authorization', 'Bearer secret-fleet-token')
      .expect(200, { ok: true, paused: true });
    expect(gate.isPaused()).toBe(true);

    await request(app)
      .post('/autofix-pr/fleet/resume')
      .set('Host', '127.0.0.1:4181')
      .set('Authorization', 'Bearer secret-fleet-token')
      .expect(200, { ok: true, paused: false });
    expect(gate.isPaused()).toBe(false);
  });

  it('honors serve.autofixPr from operator user scope and drops it from workspace settings', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'autofix-fast-path-'));
    const prevEnv = {
      QWEN_HOME: process.env['QWEN_HOME'],
      QWEN_CODE_SYSTEM_SETTINGS_PATH:
        process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'],
      QWEN_CODE_SYSTEM_DEFAULTS_PATH:
        process.env['QWEN_CODE_SYSTEM_DEFAULTS_PATH'],
    };
    try {
      const qwenHome = path.join(tmp, 'home', '.qwen');
      const wsDir = path.join(tmp, 'repo');
      const wsQwenDir = path.join(wsDir, '.qwen');
      mkdirSync(qwenHome, { recursive: true });
      mkdirSync(wsQwenDir, { recursive: true });

      process.env['QWEN_HOME'] = qwenHome;
      process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'] = path.join(
        tmp,
        'missing-system.json',
      );
      process.env['QWEN_CODE_SYSTEM_DEFAULTS_PATH'] = path.join(
        tmp,
        'missing-defaults.json',
      );

      writeFileSync(
        path.join(wsQwenDir, 'settings.json'),
        JSON.stringify({
          $version: 2,
          serve: {
            autofixPr: {
              maxConcurrentRounds: 16,
              centralDriver: false,
              onMerged: 'safe_closeout',
            },
          },
        }),
        'utf8',
      );

      const workspaceOnly = loadServeFastPathSettings(wsDir);
      expect(workspaceOnly.serve?.autofixPr).toBeUndefined();
      expect(workspaceOnly.ignoredWorkspaceKeys).toContain('serve.autofixPr');

      writeFileSync(
        path.join(qwenHome, 'settings.json'),
        JSON.stringify({
          $version: 2,
          serve: {
            autofixPr: {
              maxConcurrentRounds: 4,
              centralDriver: true,
              onMerged: 'notify_only',
            },
          },
        }),
        'utf8',
      );

      const loaded = loadServeFastPathSettings(wsDir);
      expect(loaded.serve?.autofixPr).toEqual({
        maxConcurrentRounds: 4,
        centralDriver: true,
        onMerged: 'notify_only',
      });
      expect(loaded.ignoredWorkspaceKeys).toContain('serve.autofixPr');
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('does not mount fleet routes when createServeApp has no injected fleet controller', async () => {
    const app = createServeApp(
      {
        hostname: '127.0.0.1',
        port: 4182,
        mode: 'http-bridge',
        requireAuth: true,
        token: 'secret-fleet-token',
      },
      undefined,
      {},
    );

    await request(app)
      .get('/autofix-pr/fleet')
      .set('Host', '127.0.0.1:4182')
      .set('Authorization', 'Bearer secret-fleet-token')
      .expect(404);
    await request(app)
      .post('/autofix-pr/fleet/pause')
      .set('Host', '127.0.0.1:4182')
      .set('Authorization', 'Bearer secret-fleet-token')
      .expect(404);
    await request(app)
      .post('/autofix-pr/fleet/audit')
      .set('Host', '127.0.0.1:4182')
      .set('Authorization', 'Bearer secret-fleet-token')
      .send({
        sessionId: 'sess-1',
        prKey: 'github.com/acme/widgets#1',
        workspaceId: 'ws-1',
      })
      .expect(404);
  });

  it('returns 501 audit_disabled on POST /autofix-pr/fleet/audit when no triggerAudit handler is injected and enforces auth in createServeApp', async () => {
    gate = new AutofixConcurrencyGate({
      maxConcurrentRounds: 2,
      centralDriverEnabled: true,
    });
    const app = createServeApp(
      {
        hostname: '127.0.0.1',
        port: 4183,
        mode: 'http-bridge',
        requireAuth: true,
        token: 'secret-audit-token',
      },
      undefined,
      { autofixFleet: gate },
    );

    // Without bearer token -> 401.
    await request(app)
      .post('/autofix-pr/fleet/audit')
      .set('Host', '127.0.0.1:4183')
      .send({
        sessionId: 'sess-1',
        prKey: 'github.com/acme/widgets#1',
        workspaceId: 'ws-1',
      })
      .expect(401);

    // With bearer token, default uninjected daemon answers 501 audit_disabled.
    const disabledRes = await request(app)
      .post('/autofix-pr/fleet/audit')
      .set('Host', '127.0.0.1:4183')
      .set('Authorization', 'Bearer secret-audit-token')
      .send({
        sessionId: 'sess-1',
        prKey: 'github.com/acme/widgets#1',
        workspaceId: 'ws-1',
      })
      .expect(501);
    expect(disabledRes.headers['cache-control']).toBe('no-store');
    expect(disabledRes.body).toEqual({
      code: 'audit_disabled',
      error: expect.any(String),
    });

    // GET /autofix-pr/fleet stays backward-compatible without optional audit fields.
    const fleetRes = await request(app)
      .get('/autofix-pr/fleet')
      .set('Host', '127.0.0.1:4183')
      .set('Authorization', 'Bearer secret-audit-token')
      .expect(200);
    expect(fleetRes.body).not.toHaveProperty('auditing');
    expect(fleetRes.body).not.toHaveProperty('auditStates');
    expect(fleetRes.body).not.toHaveProperty('collisionGroups');
  });

  it('appends optional auditing, auditStates, and collisionGroups to GET /autofix-pr/fleet when provided', async () => {
    gate = new AutofixConcurrencyGate({
      maxConcurrentRounds: 3,
      centralDriverEnabled: true,
    });
    const activeAudit: AutofixFleetAuditEntry = {
      prKey: 'github.com/acme/widgets#42',
      prNumber: 42,
      prUrl: 'https://github.com/acme/widgets/pull/42',
      sessionId: 'sess-42',
      workspaceCwd: '/repo/a',
      phase: 'open_ended',
      targetHeadSha: 'a'.repeat(40),
      openEndedCleanRounds: 1,
      requiredCleanRounds: 2,
      totalRounds: 2,
      maxAuditRounds: 6,
      adversarialPassed: false,
      auditSessionId: 'audit-sess-42',
      modelServiceId: 'deepseek-v4.1-flash-1217',
      reasoningEffort: 'max',
      updatedAt: '2026-12-15T01:00:00Z',
    };
    const collisionGroup: AutofixFleetCollisionGroupSummary = {
      groupKey: 'overlap-1',
      prKeys: ['github.com/acme/widgets#42', 'github.com/acme/widgets#43'],
      sharedFiles: ['packages/cli/src/serve/routes/autofix-pr-fleet.ts'],
      activePrKey: 'github.com/acme/widgets#42',
    };

    const app = express();
    app.use(express.json());
    registerAutofixPrFleetRoutes(app, {
      fleet: gate,
      getAuditSnapshot: () => ({
        auditing: [activeAudit],
        auditStates: { 'github.com/acme/widgets#42': activeAudit },
        collisionGroups: [collisionGroup],
      }),
    });

    const res = await request(app).get('/autofix-pr/fleet').expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({
      v: 1,
      paused: false,
      maxConcurrentRounds: 3,
      centralDriverEnabled: true,
      running: [],
      queued: [],
      auditing: [activeAudit],
      auditStates: { 'github.com/acme/widgets#42': activeAudit },
      collisionGroups: [collisionGroup],
    });
  });

  it('validates POST /autofix-pr/fleet/audit fields strictly and fails closed on workspace boundaries without primary fallback', async () => {
    gate = new AutofixConcurrencyGate({
      maxConcurrentRounds: 2,
      centralDriverEnabled: true,
    });
    const triggerAudit = vi.fn();
    let resolution: AutofixPrFleetWorkspaceResolution = {
      ok: true,
      workspace: {
        workspaceId: 'ws-trusted',
        workspaceCwd: '/repo/trusted',
        trusted: true,
      },
    };
    const resolveWorkspace = vi.fn(() => resolution);

    const app = express();
    app.use(express.json());
    registerAutofixPrFleetRoutes(app, {
      fleet: gate,
      resolveWorkspace,
      triggerAudit,
    });

    // Missing / invalid required fields -> 400 invalid_request.
    for (const invalidBody of [
      {},
      { prKey: 'github.com/acme/widgets#1', workspaceId: 'ws-1' },
      {
        sessionId: '   ',
        prKey: 'github.com/acme/widgets#1',
        workspaceId: 'ws-1',
      },
      { sessionId: 'sess-1', workspaceId: 'ws-1' },
      { sessionId: 'sess-1', prKey: 'github.com/acme/widgets#1' },
      {
        sessionId: 'sess-1',
        prKey: 'github.com/acme/widgets#1',
        workspaceId: '   ',
      },
      {
        sessionId: 'sess-1',
        prKey: 'github.com/acme/widgets#1',
        workspaceCwd: '',
      },
      {
        sessionId: 'sess-1',
        prKey: 'github.com/acme/widgets#1',
        workspaceId: 'ws-1',
        force: 'yes',
      },
    ]) {
      const res = await request(app)
        .post('/autofix-pr/fleet/audit')
        .send(invalidBody)
        .expect(400);
      expect(res.body.code).toBe('invalid_request');
    }
    expect(resolveWorkspace).not.toHaveBeenCalled();
    expect(triggerAudit).not.toHaveBeenCalled();

    const validBody = {
      sessionId: ' sess-42 ',
      prKey: ' github.com/acme/widgets#42 ',
      workspaceId: ' ws-target ',
    };

    // workspace_not_found -> 404.
    resolution = {
      ok: false,
      code: 'workspace_not_found',
      error: 'Workspace not found',
    };
    await request(app)
      .post('/autofix-pr/fleet/audit')
      .send(validBody)
      .expect(404, {
        code: 'workspace_not_found',
        error: 'Workspace not found',
      });
    expect(triggerAudit).not.toHaveBeenCalled();

    // workspace_untrusted via resolver error -> 403.
    resolution = {
      ok: false,
      code: 'workspace_untrusted',
      error: 'Workspace is untrusted',
    };
    await request(app)
      .post('/autofix-pr/fleet/audit')
      .send(validBody)
      .expect(403, {
        code: 'workspace_untrusted',
        error: 'Workspace is untrusted',
      });
    expect(triggerAudit).not.toHaveBeenCalled();

    // Defense-in-depth: resolver returned trusted: false -> still 403, never dispatches.
    resolution = {
      ok: true,
      workspace: {
        workspaceId: 'ws-untrusted',
        workspaceCwd: '/repo/untrusted',
        trusted: false,
      },
    };
    await request(app)
      .post('/autofix-pr/fleet/audit')
      .send(validBody)
      .expect(403, {
        code: 'workspace_untrusted',
        error: 'Target workspace is not trusted',
      });
    expect(triggerAudit).not.toHaveBeenCalled();

    // workspace_draining via resolver error -> 503.
    resolution = {
      ok: false,
      code: 'workspace_draining',
      error: 'Workspace is draining',
    };
    await request(app)
      .post('/autofix-pr/fleet/audit')
      .send(validBody)
      .expect(503, {
        code: 'workspace_draining',
        error: 'Workspace is draining',
      });
    expect(triggerAudit).not.toHaveBeenCalled();

    // workspace_draining via generation assertOpen throwing -> 503.
    resolution = {
      ok: true,
      workspace: {
        workspaceId: 'ws-closing',
        workspaceCwd: '/repo/closing',
        trusted: true,
        assertOpen: () => {
          throw Object.assign(new Error('generation closed'), {
            code: 'workspace_generation_closed',
          });
        },
      },
    };
    await request(app)
      .post('/autofix-pr/fleet/audit')
      .send(validBody)
      .expect(503, {
        code: 'workspace_draining',
        error: 'Target workspace is draining or closed',
      });
    expect(triggerAudit).not.toHaveBeenCalled();

    // Unexpected assertOpen throw is not relabeled as workspace_draining.
    resolution = {
      ok: true,
      workspace: {
        workspaceId: 'ws-broken',
        workspaceCwd: '/repo/broken',
        trusted: true,
        assertOpen: () => {
          throw new Error('unexpected guard failure');
        },
      },
    };
    await request(app)
      .post('/autofix-pr/fleet/audit')
      .send(validBody)
      .expect(500, {
        code: 'internal_error',
        error: 'Failed to trigger post-fix audit',
      });
    expect(triggerAudit).not.toHaveBeenCalled();

    // workspace_ambiguous -> 409.
    resolution = {
      ok: false,
      code: 'workspace_ambiguous',
      error: 'Multiple workspaces matched',
    };
    await request(app)
      .post('/autofix-pr/fleet/audit')
      .send(validBody)
      .expect(409, {
        code: 'workspace_ambiguous',
        error: 'Multiple workspaces matched',
      });
    expect(triggerAudit).not.toHaveBeenCalled();

    // Happy path: started -> 202, already_clean -> 200, audit_disabled -> 501.
    resolution = {
      ok: true,
      workspace: {
        workspaceId: 'ws-target',
        workspaceCwd: '/repo/target',
        trusted: true,
        assertOpen: () => {},
      },
    };
    triggerAudit.mockResolvedValueOnce({
      ok: true,
      response: {
        ok: true,
        status: 'started',
        auditSessionId: 'audit-sess-42',
        prKey: 'github.com/acme/widgets#42',
      },
    });
    await request(app)
      .post('/autofix-pr/fleet/audit')
      .send({ ...validBody, force: true })
      .expect(202, {
        ok: true,
        status: 'started',
        auditSessionId: 'audit-sess-42',
        prKey: 'github.com/acme/widgets#42',
      });
    expect(triggerAudit).toHaveBeenCalledWith({
      sessionId: 'sess-42',
      prKey: 'github.com/acme/widgets#42',
      workspaceId: 'ws-target',
      workspaceCwd: '/repo/target',
      force: true,
    });

    triggerAudit.mockResolvedValueOnce({
      ok: true,
      response: {
        ok: true,
        status: 'already_clean',
        prKey: 'github.com/acme/widgets#42',
      },
    });
    await request(app)
      .post('/autofix-pr/fleet/audit')
      .send(validBody)
      .expect(200, {
        ok: true,
        status: 'already_clean',
        prKey: 'github.com/acme/widgets#42',
      });

    triggerAudit.mockResolvedValueOnce({
      ok: false,
      code: 'audit_disabled',
      error: 'Post-fix audit is disabled in user settings',
    });
    await request(app)
      .post('/autofix-pr/fleet/audit')
      .send(validBody)
      .expect(501, {
        code: 'audit_disabled',
        error: 'Post-fix audit is disabled in user settings',
      });

    // Thrown draining error -> 503 workspace_draining; unexpected error -> 500 without leaking raw paths.
    triggerAudit.mockRejectedValueOnce(
      Object.assign(new Error('Workspace /secret/repo is draining'), {
        code: 'workspace_draining',
      }),
    );
    await request(app)
      .post('/autofix-pr/fleet/audit')
      .send(validBody)
      .expect(503, {
        code: 'workspace_draining',
        error: 'Target workspace is draining or closed',
      });

    triggerAudit.mockRejectedValueOnce(
      new Error('ENOENT /private/secret/internal/path'),
    );
    const errRes = await request(app)
      .post('/autofix-pr/fleet/audit')
      .send(validBody)
      .expect(500);
    expect(errRes.body).toEqual({
      code: 'internal_error',
      error: 'Failed to trigger post-fix audit',
    });
  });

  it('fails closed with 501 when triggerAudit is provided without resolveWorkspace', async () => {
    gate = new AutofixConcurrencyGate({
      maxConcurrentRounds: 2,
      centralDriverEnabled: true,
    });
    const triggerAudit = vi.fn();
    const app = express();
    app.use(express.json());
    registerAutofixPrFleetRoutes(app, {
      fleet: gate,
      triggerAudit,
    });

    await request(app)
      .post('/autofix-pr/fleet/audit')
      .send({
        sessionId: 'sess-1',
        prKey: 'github.com/acme/widgets#1',
        workspaceId: 'ws-1',
      })
      .expect(501, {
        code: 'audit_disabled',
        error: 'Workspace resolution is not configured for post-fix audit',
      });
    expect(triggerAudit).not.toHaveBeenCalled();
  });
});
