/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServeApp } from '../server.js';
import type {
  WorkspaceEntry,
  WorkspaceEntryState,
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import { AutofixConcurrencyGate } from './autofix-concurrency-gate.js';
import {
  AutofixCentralDriver,
  resolveStrictWorkspaceRuntime,
} from './autofix-central-driver.js';
import {
  createAutofixFleetAuditRouteDeps,
  resolveAutofixFleetWorkspace,
} from './autofix-fleet-audit-bridge.js';
import type {
  AuditSessionRunRequest,
  AuditSessionRunResult,
} from './autofix-post-fix-audit.js';
import { DEFAULT_AUTOFIX_PR_AUDIT_CONFIG } from './pr-watch-config.js';
import type { PrWatchState } from './pr-watch-store.js';

function makeRuntime(opts: {
  workspaceId: string;
  workspaceCwd: string;
  trusted: boolean;
  primary?: boolean;
  closed?: boolean;
}): WorkspaceRuntime {
  const closed = opts.closed === true;
  return {
    workspaceId: opts.workspaceId,
    workspaceCwd: opts.workspaceCwd,
    sessionRuntimeBaseDir: '/tmp/runtime',
    primary: opts.primary === true,
    trusted: opts.trusted,
    generationGuard: {
      closed,
      assertOpen: () => {
        if (closed) throw new Error('generation closed');
      },
      close: () => {},
    },
  } as unknown as WorkspaceRuntime;
}

function makeRegistry(
  entries: Array<{
    workspaceId: string;
    workspaceCwd: string;
    state: WorkspaceEntryState;
    runtime?: WorkspaceRuntime;
  }>,
): WorkspaceRegistry {
  const byId = new Map<string, WorkspaceEntry>();
  const byCwd = new Map<string, WorkspaceEntry>();
  for (const item of entries) {
    const entry: WorkspaceEntry = {
      workspaceId: item.workspaceId,
      workspaceCwd: item.workspaceCwd,
      state: item.state,
      ...(item.runtime
        ? {
            current: {
              runtime: item.runtime,
              guard: item.runtime.generationGuard!,
            },
          }
        : {}),
    } as WorkspaceEntry;
    byId.set(item.workspaceId, entry);
    byCwd.set(item.workspaceCwd, entry);
  }
  const primary =
    entries.find((e) => e.runtime?.primary)?.runtime ?? entries[0]?.runtime;
  return {
    primary: primary!,
    getEntryByWorkspaceId: (id: string) => byId.get(id),
    getEntryByWorkspaceCwd: (cwd: string) => byCwd.get(cwd),
    listAll: () =>
      entries
        .filter((e) => e.state === 'active' && e.runtime)
        .map((e) => e.runtime!),
  } as unknown as WorkspaceRegistry;
}

describe('autofix-fleet-audit-bridge (S5 + S7 integration)', () => {
  let driver: AutofixCentralDriver | undefined;
  let gate: AutofixConcurrencyGate | undefined;

  afterEach(async () => {
    driver?.dispose();
    await driver?.waitForAuditIdle();
    gate?.dispose();
    driver = undefined;
    gate = undefined;
  });

  it('wires S5 audit pipeline into S7 HTTP routes through createServeApp', async () => {
    const trustedRuntime = makeRuntime({
      workspaceId: 'ws-trusted',
      workspaceCwd: '/repo/trusted',
      trusted: true,
      primary: true,
    });
    const untrustedRuntime = makeRuntime({
      workspaceId: 'ws-untrusted',
      workspaceCwd: '/repo/untrusted',
      trusted: false,
    });
    const drainingRuntime = makeRuntime({
      workspaceId: 'ws-draining',
      workspaceCwd: '/repo/draining',
      trusted: true,
    });
    const registry = makeRegistry([
      {
        workspaceId: 'ws-trusted',
        workspaceCwd: '/repo/trusted',
        state: 'active',
        runtime: trustedRuntime,
      },
      {
        workspaceId: 'ws-untrusted',
        workspaceCwd: '/repo/untrusted',
        state: 'active',
        runtime: untrustedRuntime,
      },
      {
        workspaceId: 'ws-draining',
        workspaceCwd: '/repo/draining',
        state: 'draining',
        runtime: drainingRuntime,
      },
    ]);

    gate = new AutofixConcurrencyGate({
      maxConcurrentRounds: 3,
      centralDriverEnabled: true,
    });

    const headSha = 'a'.repeat(40);
    let releaseRound!: (res: AuditSessionRunResult) => void;
    const runReadOnlyAuditSession = vi.fn(
      () =>
        new Promise<AuditSessionRunResult>((resolve) => {
          releaseRound = resolve;
        }),
    );

    driver = new AutofixCentralDriver({
      config: {
        configured: true,
        centralDriver: true,
        maxConcurrentRounds: 3,
        onMerged: 'notify_only',
        deleteMergedBranch: false,
        audit: {
          ...DEFAULT_AUTOFIX_PR_AUDIT_CONFIG,
          enabled: true,
          openEndedCleanRounds: 1,
          adversarial: false,
          maxAuditRounds: 4,
          maxConcurrentAudits: 2,
        },
      },
      gate,
      resolveWorkspaceRuntime: (cwd) =>
        resolveStrictWorkspaceRuntime(registry, cwd),
      isSessionLive: () => true,
      wakeSession: vi.fn(),
      deliverPrompt: vi.fn().mockResolvedValue({ deduplicated: false }),
      runReadOnlyAuditSession,
    });

    const collisionGroup = {
      groupKey: 'overlap-1',
      prKeys: ['github.com/acme/widgets#42', 'github.com/acme/widgets#43'],
      sharedFiles: ['src/shared.ts'],
      activePrKey: null,
    };
    driver.updateHotspotCollisions(
      new Map([
        ['github.com/acme/widgets#42', 'overlap-1'],
        ['github.com/acme/widgets#43', 'overlap-1'],
      ]),
      [collisionGroup],
    );

    const hooks = createAutofixFleetAuditRouteDeps({
      workspaceRegistry: registry,
      getCentralDriver: () => driver,
    });

    const app = createServeApp(
      {
        hostname: '127.0.0.1',
        port: 4195,
        mode: 'http-bridge',
        requireAuth: true,
        token: 'bridge-test-token',
      },
      undefined,
      {
        autofixFleet: gate,
        getAutofixFleetAuditHooks: () => hooks,
      },
    );

    const headers = {
      Host: '127.0.0.1:4195',
      Authorization: 'Bearer bridge-test-token',
    };

    // Cold-start manual audit before any observation is rejected.
    await request(app)
      .post('/autofix-pr/fleet/audit')
      .set(headers)
      .send({
        sessionId: 'sess-42',
        prKey: 'github.com/acme/widgets#42',
        workspaceId: 'ws-trusted',
        force: true,
      })
      .expect(404);

    // Seed PR watch state.
    const watchState: PrWatchState = {
      pr: { host: 'github.com', repo: 'acme/widgets', number: 42 },
      state: 'open',
      title: 'Fix fleet audit wiring',
      headSha,
      checks: 'passing',
      mergeable: 'mergeable',
    };
    await driver.handlePrWatchState({
      state: watchState,
      recipient: {
        sessionId: 'sess-42',
        workspaceCwd: '/repo/trusted',
        url: 'https://github.com/acme/widgets/pull/42',
      },
      pending: [],
    });

    // Fail-closed workspace checks (never falls back to primary).
    await request(app)
      .post('/autofix-pr/fleet/audit')
      .set(headers)
      .send({
        sessionId: 'sess-42',
        prKey: 'github.com/acme/widgets#42',
        workspaceId: 'ws-untrusted',
      })
      .expect(403, {
        code: 'workspace_untrusted',
        error: 'Target workspace is not trusted',
      });

    await request(app)
      .post('/autofix-pr/fleet/audit')
      .set(headers)
      .send({
        sessionId: 'sess-42',
        prKey: 'github.com/acme/widgets#42',
        workspaceId: 'ws-draining',
      })
      .expect(503);

    await request(app)
      .post('/autofix-pr/fleet/audit')
      .set(headers)
      .send({
        sessionId: 'sess-42',
        prKey: 'github.com/acme/widgets#42',
        workspaceId: 'ws-trusted',
        workspaceCwd: '/repo/untrusted',
      })
      .expect(409);

    await request(app)
      .post('/autofix-pr/fleet/audit')
      .set(headers)
      .send({
        sessionId: 'other-session',
        prKey: 'github.com/acme/widgets#42',
        workspaceId: 'ws-trusted',
        force: true,
      })
      .expect(404);

    // Trigger manual audit on trusted workspace -> 202 started.
    const startRes = await request(app)
      .post('/autofix-pr/fleet/audit')
      .set(headers)
      .send({
        sessionId: 'sess-42',
        prKey: 'github.com/acme/widgets#42',
        workspaceId: 'ws-trusted',
        force: true,
      })
      .expect(202);
    expect(startRes.body).toMatchObject({
      ok: true,
      status: 'started',
      prKey: 'github.com/acme/widgets#42',
    });
    expect(startRes.body.auditSessionId).toBeUndefined();

    // Duplicate trigger while active -> 200 already_running without overwriting
    // the running audit's session/workspace metadata.
    await request(app)
      .post('/autofix-pr/fleet/audit')
      .set(headers)
      .send({
        sessionId: 'sess-overwrite-attempt',
        prKey: 'github.com/acme/widgets#42',
        workspaceId: 'ws-trusted',
      })
      .expect(200, {
        ok: true,
        status: 'already_running',
        prKey: 'github.com/acme/widgets#42',
      });

    // While running: GET /autofix-pr/fleet surfaces auditing[] + live collisionGroups.
    const inFlightRes = await request(app)
      .get('/autofix-pr/fleet')
      .set(headers)
      .expect(200);
    expect(inFlightRes.body.strictSupported).toBe(true);
    expect(inFlightRes.body.auditing).toHaveLength(1);
    expect(inFlightRes.body.auditing[0]).toMatchObject({
      prKey: 'github.com/acme/widgets#42',
      prNumber: 42,
      sessionId: 'sess-42',
      workspaceCwd: '/repo/trusted',
      phase: 'open_ended',
      requiredCleanRounds: 1,
      maxAuditRounds: 4,
    });
    expect(inFlightRes.body.collisionGroups).toEqual([collisionGroup]);

    // Complete audit round with CLEAN verdict + auditSessionId + model/effort.
    releaseRound({
      outputText: [
        'AUDIT_RESULT_BEGIN',
        'VERDICT: CLEAN',
        'PR: acme/widgets#42',
        `HEAD: ${headSha}`,
        'SEVERITY: NONE',
        'SUMMARY: No defects found.',
        'FINDINGS:',
        '- none',
        'AUDIT_RESULT_END',
      ].join('\n'),
      auditSessionId: 'audit-sess-42',
      appliedModelServiceId: 'deepseek-v4.1-flash-1217',
      appliedReasoningEffort: 'xhigh',
    });
    await driver.waitForAuditIdle();

    const cleanRes = await request(app)
      .get('/autofix-pr/fleet')
      .set(headers)
      .expect(200);
    expect(cleanRes.body.auditing).toEqual([]);
    expect(
      cleanRes.body.auditStates['github.com/acme/widgets#42'],
    ).toMatchObject({
      phase: 'clean',
      auditedHeadSha: headSha,
      adversarialPassed: true,
      auditSessionId: 'audit-sess-42',
      modelServiceId: 'deepseek-v4.1-flash-1217',
      reasoningEffort: 'max',
      lastVerdict: 'clean',
    });

    // Non-forced trigger on clean head -> 200 already_clean.
    await request(app)
      .post('/autofix-pr/fleet/audit')
      .set(headers)
      .send({
        sessionId: 'sess-42',
        prKey: 'github.com/acme/widgets#42',
        workspaceId: 'ws-trusted',
        force: false,
      })
      .expect(200, {
        ok: true,
        status: 'already_clean',
        auditSessionId: 'audit-sess-42',
        prKey: 'github.com/acme/widgets#42',
      });

    // Forced re-audit returning FINDINGS -> maps S5 findings_queued to SDK findings_dispatched.
    const reauditStartRes = await request(app)
      .post('/autofix-pr/fleet/audit')
      .set(headers)
      .send({
        sessionId: 'sess-42',
        prKey: 'github.com/acme/widgets#42',
        workspaceId: 'ws-trusted',
        force: true,
      })
      .expect(202);
    expect(reauditStartRes.body.auditSessionId).toBeUndefined();
    releaseRound({
      outputText: [
        'AUDIT_RESULT_BEGIN',
        'VERDICT: FINDINGS',
        'PR: acme/widgets#42',
        `HEAD: ${headSha}`,
        'SEVERITY: HIGH',
        'SUMMARY: Missing null guard in retry loop.',
        'FINDINGS:',
        '- [HIGH] routes/autofix-pr-fleet.ts:10 Guard against null response body.',
        'AUDIT_RESULT_END',
      ].join('\n'),
      auditSessionId: 'audit-sess-42b',
      appliedModelServiceId: 'deepseek-v4.1-flash-1217',
      appliedReasoningEffort: 'high',
    });
    await driver.waitForAuditIdle();

    const findingsRes = await request(app)
      .get('/autofix-pr/fleet')
      .set(headers)
      .expect(200);
    expect(
      findingsRes.body.auditStates['github.com/acme/widgets#42'],
    ).toMatchObject({
      phase: 'findings_dispatched',
      auditSessionId: 'audit-sess-42b',
      reasoningEffort: 'high',
      lastVerdict: 'findings',
      lastFindingsSummary: 'Missing null guard in retry loop.',
    });
  });

  it('rejects a cached watch owned by a different workspace before dispatching the audit', async () => {
    const trustedRuntime = makeRuntime({
      workspaceId: 'ws-trusted',
      workspaceCwd: '/repo/trusted',
      trusted: true,
      primary: true,
    });
    const untrustedRuntime = makeRuntime({
      workspaceId: 'ws-untrusted',
      workspaceCwd: '/repo/untrusted',
      trusted: false,
    });
    const registry = makeRegistry([
      {
        workspaceId: 'ws-trusted',
        workspaceCwd: '/repo/trusted',
        state: 'active',
        runtime: trustedRuntime,
      },
      {
        workspaceId: 'ws-untrusted',
        workspaceCwd: '/repo/untrusted',
        state: 'active',
        runtime: untrustedRuntime,
      },
    ]);
    gate = new AutofixConcurrencyGate({
      maxConcurrentRounds: 3,
      centralDriverEnabled: true,
    });
    const runReadOnlyAuditSession = vi.fn();
    driver = new AutofixCentralDriver({
      config: {
        configured: true,
        centralDriver: true,
        maxConcurrentRounds: 3,
        onMerged: 'notify_only',
        deleteMergedBranch: false,
        audit: {
          ...DEFAULT_AUTOFIX_PR_AUDIT_CONFIG,
          enabled: true,
          openEndedCleanRounds: 1,
          adversarial: false,
          maxAuditRounds: 4,
          maxConcurrentAudits: 2,
        },
      },
      gate,
      resolveWorkspaceRuntime: (cwd) =>
        resolveStrictWorkspaceRuntime(registry, cwd),
      isSessionLive: () => true,
      wakeSession: vi.fn(),
      deliverPrompt: vi.fn().mockResolvedValue({ deduplicated: false }),
      runReadOnlyAuditSession,
    });
    await driver.handlePrWatchState({
      state: {
        pr: { host: 'github.com', repo: 'acme/widgets', number: 42 },
        state: 'open',
        title: 'Owned by untrusted workspace',
        headSha: 'b'.repeat(40),
        checks: 'failing',
        mergeable: 'conflicting',
      },
      recipient: {
        sessionId: 'sess-untrusted',
        workspaceCwd: '/repo/untrusted',
        url: 'https://github.com/acme/widgets/pull/42',
        worktreePath: '/repo/untrusted/worktree',
      },
      pending: [],
    });

    const hooks = createAutofixFleetAuditRouteDeps({
      workspaceRegistry: registry,
      getCentralDriver: () => driver,
    });
    const app = createServeApp(
      {
        hostname: '127.0.0.1',
        port: 4196,
        mode: 'http-bridge',
        requireAuth: true,
        token: 'bridge-test-token',
      },
      undefined,
      {
        autofixFleet: gate,
        getAutofixFleetAuditHooks: () => hooks,
      },
    );
    const headers = {
      Host: '127.0.0.1:4196',
      Authorization: 'Bearer bridge-test-token',
    };

    const res = await request(app)
      .post('/autofix-pr/fleet/audit')
      .set(headers)
      .send({
        sessionId: 'sess-trusted-caller',
        prKey: 'github.com/acme/widgets#42',
        workspaceId: 'ws-trusted',
        force: true,
      })
      .expect(404);
    expect(res.body).toEqual({
      code: 'watch_not_found',
      error:
        'No active PR watch found for github.com/acme/widgets#42 in the selected workspace',
    });
    expect(runReadOnlyAuditSession).not.toHaveBeenCalled();
    expect(driver.getAuditSnapshot().activeCount).toBe(0);
  });

  it('keeps Strict policy on manual audit before any audit state was persisted', async () => {
    const trustedRuntime = makeRuntime({
      workspaceId: 'ws-trusted',
      workspaceCwd: '/repo/trusted',
      trusted: true,
      primary: true,
    });
    const registry = makeRegistry([
      {
        workspaceId: 'ws-trusted',
        workspaceCwd: '/repo/trusted',
        state: 'active',
        runtime: trustedRuntime,
      },
    ]);
    gate = new AutofixConcurrencyGate({
      maxConcurrentRounds: 3,
      centralDriverEnabled: true,
    });
    const headSha = 'c'.repeat(40);
    const prKey = 'github.com/acme/widgets#42';
    const stages: string[] = [];
    const runReadOnlyAuditSession = vi.fn(
      async (
        request: AuditSessionRunRequest,
      ): Promise<AuditSessionRunResult> => {
        stages.push(request.stage);
        return {
          auditSessionId: `audit-${stages.length}`,
          outputText: [
            'AUDIT_RESULT_BEGIN',
            'VERDICT: CLEAN',
            'PR: acme/widgets#42',
            `HEAD: ${headSha}`,
            'SEVERITY: NONE',
            'SUMMARY: No defects found.',
            'FINDINGS:',
            '- none',
            'AUDIT_RESULT_END',
          ].join('\n'),
          ...(request.stage === 'real_verification'
            ? {
                realVerification: {
                  prKey,
                  headSha,
                  status: 'passed' as const,
                  scenario: 'Local route probe',
                  evidence: 'GET returned 200',
                  ab: 'base 500 vs head 200',
                  mutation: 'removing guard restored 500',
                },
              }
            : {}),
        };
      },
    );
    driver = new AutofixCentralDriver({
      config: {
        configured: true,
        centralDriver: true,
        maxConcurrentRounds: 3,
        onMerged: 'notify_only',
        deleteMergedBranch: false,
        audit: {
          ...DEFAULT_AUTOFIX_PR_AUDIT_CONFIG,
          enabled: true,
          openEndedCleanRounds: 1,
          adversarial: false,
          maxAuditRounds: 4,
          maxConcurrentAudits: 2,
        },
      },
      gate,
      resolveWorkspaceRuntime: (cwd) =>
        resolveStrictWorkspaceRuntime(registry, cwd),
      isSessionLive: () => true,
      wakeSession: vi.fn(),
      deliverPrompt: vi.fn().mockResolvedValue({ deduplicated: false }),
      runReadOnlyAuditSession,
    });
    await driver.handlePrWatchState({
      strict: true,
      state: {
        pr: { host: 'github.com', repo: 'acme/widgets', number: 42 },
        state: 'open',
        title: 'Strict watch blocked by failing CI',
        headSha,
        checks: 'failing',
        mergeable: 'mergeable',
      },
      recipient: {
        sessionId: 'sess-42',
        workspaceCwd: '/repo/trusted',
        url: 'https://github.com/acme/widgets/pull/42',
      },
      pending: [],
    });
    expect(driver.getAuditSnapshot().states[prKey]).toBeUndefined();

    const hooks = createAutofixFleetAuditRouteDeps({
      workspaceRegistry: registry,
      getCentralDriver: () => driver,
    });
    const app = createServeApp(
      {
        hostname: '127.0.0.1',
        port: 4197,
        mode: 'http-bridge',
        requireAuth: true,
        token: 'bridge-test-token',
      },
      undefined,
      {
        autofixFleet: gate,
        getAutofixFleetAuditHooks: () => hooks,
      },
    );
    const startRes = await request(app)
      .post('/autofix-pr/fleet/audit')
      .set({
        Host: '127.0.0.1:4197',
        Authorization: 'Bearer bridge-test-token',
      })
      .send({
        sessionId: 'sess-42',
        prKey,
        workspaceId: 'ws-trusted',
        force: true,
      })
      .expect(202);
    expect(startRes.body).toMatchObject({ ok: true, status: 'started' });
    await driver.waitForAuditIdle();
    expect(stages).toEqual([
      'open_ended',
      'open_ended',
      'adversarial',
      'real_verification',
    ]);
    expect(driver.getAuditSnapshot().states[prKey]).toMatchObject({
      strict: true,
      phase: 'clean',
      realEnv: { status: 'passed' },
    });
  });

  it('rejects unknown and removed workspaces fail-closed without primary fallback', () => {
    const primary = makeRuntime({
      workspaceId: 'ws-primary',
      workspaceCwd: '/repo/primary',
      trusted: true,
      primary: true,
    });
    const registry = makeRegistry([
      {
        workspaceId: 'ws-primary',
        workspaceCwd: '/repo/primary',
        state: 'active',
        runtime: primary,
      },
      {
        workspaceId: 'ws-removed',
        workspaceCwd: '/repo/removed',
        state: 'removed',
      },
    ]);

    expect(
      resolveAutofixFleetWorkspace(registry, { workspaceId: 'ws-unknown' }),
    ).toMatchObject({ ok: false, code: 'workspace_not_found' });
    expect(
      resolveAutofixFleetWorkspace(registry, { workspaceId: 'ws-removed' }),
    ).toMatchObject({ ok: false, code: 'workspace_not_found' });
  });
});
