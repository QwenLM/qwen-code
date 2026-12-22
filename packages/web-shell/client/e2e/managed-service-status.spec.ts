import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from './utils/test';

const SHOTS_DIR = process.env['CAPTURE_STATUS_SHOTS_DIR'];

async function maybeShot(page: Page, name: string) {
  if (!SHOTS_DIR) return;
  fs.mkdirSync(SHOTS_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS_DIR, `${name}.png`) });
}

function buildJavaWireFixtures(role: 'OPERATOR' | 'READER') {
  const now = 1_766_100_000_000;
  const session = {
    sessionId: 'sess-op-1',
    agentId: 'agent-a',
    title: 'Nightly ETL lineage check',
    status: 'active',
    createdAt: now - 600_000,
    updatedAt: now - 10_000,
    lastSequence: 2,
    activeTurn: {
      sessionId: 'sess-op-1',
      turnId: 'turn-op-1',
      status: 'running',
      submittedAt: now - 120_000,
    },
    capabilities: {
      tasks: true,
      actions: true,
      artifacts: false,
      diagnostics: true,
      workspaceTurns: true,
      canSend: true,
      canCancel: true,
    },
  };

  const summary = {
    tenantId: 'acme-data',
    actorId: role === 'OPERATOR' ? 'alice-op' : 'bob-reader',
    generatedAt: now,
    controlPlane: {
      status: 'degraded',
      serverVersion: '0.31.0-managed',
      contractGeneration: 14,
    },
    quota: {
      activeSessions: { used: 4, limit: 100, state: 'ok' },
      concurrentTurns: { used: 28, limit: 32, state: 'near_limit' },
      workspaces: { used: 2, limit: 50, state: 'ok' },
      storageBytes: { used: 1_520_000_000, limit: 2_000_000_000, state: 'ok' },
    },
    attention: {
      pendingApprovals: 2,
      queuedMessages: 3,
      recoveryBlocked: 1,
      failedDeliveries: 3,
      failedSchedules: 1,
    },
    sessions: {
      total: 4,
      active: 3,
      runningTurns: 2,
      idle: 1,
      attentionRequired: 2,
    },
    workspaces: [
      {
        workspaceId: 'ws-etl',
        displayName: 'etl-pipelines',
        role,
        storageKind: 'MANAGED',
        runtimeState: 'DEGRADED',
        activeSessions: 2,
        runningTurns: 1,
        pendingApprovals: 1,
        failedDeliveries: 3,
        failedSchedules: 1,
        lastActiveAt: now - 15_000,
        recoverySessionId: 'sess-op-1',
        recoveryTurnId: 'turn-op-1',
      },
      {
        workspaceId: 'ws-docs',
        displayName: 'shared-docs',
        role: 'READER',
        storageKind: 'MANAGED',
        runtimeState: 'IDLE',
        activeSessions: 1,
        runningTurns: 0,
        pendingApprovals: 0,
        failedDeliveries: 0,
        failedSchedules: 0,
      },
    ],
    channels: [
      {
        channelId: 'ch-feishu-etl',
        platform: 'feishu',
        workspaceId: 'ws-etl',
        state: 'degraded',
        pendingDeliveries: 1,
        failedDeliveries: 3,
        updatedAt: now - 30_000,
      },
    ],
    automations: [
      {
        scheduleId: 'sched-nightly',
        workspaceId: 'ws-etl',
        sessionId: 'sess-op-1',
        state: 'blocked',
        enabled: true,
        lastOutcome: 'failed',
        recentFailures: 2,
        updatedAt: now - 60_000,
      },
    ],
    clientFiles: [
      {
        sessionId: 'sess-op-1',
        workspaceId: 'ws-etl',
        connected: true,
        expiresAt: now + 3_600_000,
      },
    ],
  };

  const usage = {
    schemaVersion: '1',
    range: '7d',
    fromMs: now - 7 * 86_400_000,
    toMs: now,
    utcOffsetMinutes: 0,
    workspaceScope: 'authorized_all',
    authorizedWorkspaceCount: 2,
    totals: {
      requestsTotal: 120,
      requestsSuccess: 117,
      requestsError: 3,
      promptTokens: 100_000,
      outputTokens: 20_000,
      totalTokens: 120_000,
      cachedTokens: 42_000,
      cacheKnownPromptTokens: 60_000,
      unknownCachePromptTokens: 40_000,
      cacheKnownRequests: 80,
      cacheHitUnknown: false,
      cacheHitRate: 0.7,
    },
    models: [
      {
        modelKey: 'm-qwen3',
        modelDisplayName: 'qwen3-coder-plus',
        requestsTotal: 80,
        requestsSuccess: 79,
        requestsError: 1,
        promptTokens: 60_000,
        outputTokens: 12_000,
        totalTokens: 72_000,
        cachedTokens: 42_000,
        cacheKnownPromptTokens: 60_000,
        unknownCachePromptTokens: 0,
        cacheKnownRequests: 80,
        cacheHitUnknown: false,
        cacheHitRate: 0.7,
        tokenShare: 0.6,
      },
      {
        modelKey: 'm-unknown-cache',
        modelDisplayName: 'third-party-reasoning',
        requestsTotal: 40,
        requestsSuccess: 38,
        requestsError: 2,
        promptTokens: 40_000,
        outputTokens: 8_000,
        totalTokens: 48_000,
        cachedTokens: 0,
        cacheKnownPromptTokens: 0,
        unknownCachePromptTokens: 40_000,
        cacheKnownRequests: 0,
        cacheHitUnknown: true,
        cacheHitRate: null,
        tokenShare: 0.4,
      },
    ],
    bySource: [
      {
        sourceKind: 'main',
        requestsTotal: 100,
        requestsSuccess: 98,
        requestsError: 2,
        promptTokens: 85_000,
        outputTokens: 17_000,
        totalTokens: 102_000,
        cachedTokens: 42_000,
        cacheKnownPromptTokens: 60_000,
        unknownCachePromptTokens: 25_000,
        cacheKnownRequests: 80,
        cacheHitUnknown: false,
        cacheHitRate: 0.7,
      },
      {
        sourceKind: 'schedule',
        requestsTotal: 20,
        requestsSuccess: 19,
        requestsError: 1,
        promptTokens: 15_000,
        outputTokens: 3_000,
        totalTokens: 18_000,
        cachedTokens: 0,
        cacheKnownPromptTokens: 0,
        unknownCachePromptTokens: 15_000,
        cacheKnownRequests: 0,
        cacheHitUnknown: true,
        cacheHitRate: null,
      },
    ],
    byWorkspace: [
      {
        workspaceId: 'ws-etl',
        displayName: 'etl-pipelines',
        requestsTotal: 120,
        requestsSuccess: 117,
        requestsError: 3,
        promptTokens: 100_000,
        outputTokens: 20_000,
        totalTokens: 120_000,
        cachedTokens: 42_000,
        cacheKnownPromptTokens: 60_000,
        unknownCachePromptTokens: 40_000,
        cacheKnownRequests: 80,
        cacheHitUnknown: false,
        cacheHitRate: 0.7,
      },
    ],
    hourlySeries: [],
    dailySeries: [
      {
        date: '2026-12-18',
        requestsTotal: 55,
        requestsError: 1,
        promptTokens: 45_000,
        outputTokens: 9_000,
        totalTokens: 54_000,
        cachedTokens: 20_000,
        cacheKnownPromptTokens: 30_000,
        unknownCachePromptTokens: 15_000,
        cacheKnownRequests: 38,
        cacheHitUnknown: false,
        cacheHitRate: 0.6667,
      },
      {
        date: '2026-12-19',
        requestsTotal: 65,
        requestsError: 2,
        promptTokens: 55_000,
        outputTokens: 11_000,
        totalTokens: 66_000,
        cachedTokens: 22_000,
        cacheKnownPromptTokens: 30_000,
        unknownCachePromptTokens: 25_000,
        cacheKnownRequests: 42,
        cacheHitUnknown: false,
        cacheHitRate: 0.7333,
      },
    ],
  };

  const performance = {
    schemaVersion: '1',
    range: '6h',
    toMs: now,
    summary: {
      avgTtftMs: 920,
      effectiveOutputTokensPerSec: 61.5,
      retryRate: 0.032,
    },
    failures: {
      rateLimit429: 2,
      provider5xx: 1,
      timeout: 0,
      other: 0,
      backoffRetries: 3,
    },
    queueAndProvision: {
      avgRuntimeProvisionMs: 1_850,
      avgClaimWaitMs: 320,
    },
    asyncWorkloads: {
      activeSideQueries: 1,
      activeWorktrees: 3,
      activeOutputCaptures: 2,
    },
    hourlySeries: [
      {
        bucketHourMs: now - 7_200_000,
        avgRuntimeProvisionMs: 1_100,
        avgClaimWaitMs: 210,
        avgTtftMs: 850,
      },
      {
        bucketHourMs: now - 3_600_000,
        avgRuntimeProvisionMs: 1_850,
        avgClaimWaitMs: 320,
        avgTtftMs: 920,
      },
    ],
  };

  const sessions = {
    items: [
      {
        sessionId: 'sess-op-1',
        workspaceId: 'ws-etl',
        role,
        title: 'Nightly ETL lineage check',
        status: 'ACTIVE',
        activeTurnId: 'turn-op-1',
        activeTurnStatus: 'RUNNING',
        queuedMessages: 2,
        queuePaused: true,
        pendingApprovals: 1,
        recoveryBlocked: true,
        ownerOnly: false,
        ownedByCaller: false,
        updatedAt: now - 10_000,
      },
      {
        sessionId: 'sess-own-2',
        workspaceId: 'ws-docs',
        role: 'READER',
        title: 'Personal design notes',
        status: 'ACTIVE',
        activeTurnId: 'turn-own-2',
        activeTurnStatus: 'RUNNING',
        queuedMessages: 1,
        queuePaused: true,
        pendingApprovals: 0,
        recoveryBlocked: false,
        ownerOnly: true,
        ownedByCaller: true,
        updatedAt: now - 20_000,
      },
    ],
    hasMore: false,
  };

  const incidents = {
    items: [
      {
        incidentId: 'inc-1',
        kind: 'failed_delivery',
        severity: 'warning',
        workspaceId: 'ws-etl',
        channelId: 'ch-feishu-etl',
        summaryCode: 'provider_rate_limited',
        retryable: role === 'OPERATOR',
        occurredAt: now - 45_000,
      },
    ],
    hasMore: false,
  };

  return { session, summary, usage, performance, sessions, incidents };
}

test('Managed Service Status desktop & mobile E2E through Java wire JSON adapter', async ({
  page,
}) => {
  const errors: string[] = [];
  const calledPaths: string[] = [];
  const recordedActions: Array<{ path: string; body: unknown }> = [];
  const usageRequests: Array<Record<string, unknown>> = [];
  page.on('pageerror', (err) => errors.push(err.message));

  const fixtures = buildJavaWireFixtures('OPERATOR');

  await page.route('**/api/agent/web-shell/v1/**', async (route) => {
    const urlPath = new URL(route.request().url()).pathname;
    const body = route.request().postDataJSON();
    calledPaths.push(urlPath);

    if (urlPath.endsWith('/status/summary')) {
      return route.fulfill({ json: fixtures.summary });
    }
    if (urlPath.endsWith('/status/usage/query')) {
      usageRequests.push(body as Record<string, unknown>);
      return route.fulfill({ json: fixtures.usage });
    }
    if (urlPath.endsWith('/status/performance/query')) {
      return route.fulfill({ json: fixtures.performance });
    }
    if (urlPath.endsWith('/status/sessions/query')) {
      return route.fulfill({ json: fixtures.sessions });
    }
    if (urlPath.endsWith('/status/incidents/query')) {
      return route.fulfill({ json: fixtures.incidents });
    }
    if (urlPath.endsWith('/status/channel-deliveries/retry')) {
      recordedActions.push({ path: urlPath, body });
      return route.fulfill({
        json: {
          channelId: 'ch-feishu-etl',
          acceptedCount: 3,
          skippedCount: 0,
          replayed: false,
        },
      });
    }
    if (urlPath.endsWith('/session-recovery/recheck')) {
      recordedActions.push({ path: urlPath, body });
      return route.fulfill({ json: { status: 'rechecked' } });
    }
    if (urlPath.endsWith('/turns/cancel')) {
      recordedActions.push({ path: urlPath, body });
      const req = body as { sessionId?: string; turnId?: string };
      return route.fulfill({
        json: {
          sessionId: req.sessionId ?? 'sess-op-1',
          turnId: req.turnId ?? 'turn-op-1',
          operationId: 'op-cancel-1',
          status: 'cancelling',
        },
      });
    }
    if (urlPath.endsWith('/user-messages/command')) {
      recordedActions.push({ path: urlPath, body });
      return route.fulfill({ json: { paused: false, messages: [] } });
    }
    if (urlPath.endsWith('/sessions/query')) {
      return route.fulfill({
        json: { data: [fixtures.session], hasMore: false },
      });
    }
    if (urlPath.endsWith('/sessions/get')) {
      return route.fulfill({ json: fixtures.session });
    }
    if (urlPath.endsWith('/workspaces/query')) {
      return route.fulfill({ json: { data: [], hasMore: false } });
    }
    if (urlPath.endsWith('/runtime-nodes/query')) {
      return route.fulfill({ json: { supported: false, data: [] } });
    }
    if (urlPath.endsWith('/user-messages/query')) {
      return route.fulfill({ json: { paused: false, messages: [] } });
    }
    if (urlPath.endsWith('/transcript/query')) {
      return route.fulfill({
        json: {
          items: [],
          events: [],
          lastSequence: 0,
          coveredSequence: 0,
          hasMore: false,
        },
      });
    }
    if (urlPath.endsWith('/deliverables/query')) {
      return route.fulfill({
        json: { data: [], nextCursor: null, hasMore: false },
      });
    }
    if (urlPath.endsWith('/session-stats/query')) {
      return route.fulfill({ json: {} });
    }
    if (urlPath.endsWith('/events/stream')) {
      return route.fulfill({ contentType: 'text/event-stream', body: '' });
    }
    return route.fulfill({ json: {} });
  });

  // 1. Desktop (1280x800, zh-CN)
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(
    '/e2e/fixtures/managed-usability.html?session=sess-op-1&language=zh-CN&status=1',
  );

  const sidebarTrigger = page.locator('[data-managed-status-trigger]');
  await expect(sidebarTrigger).toBeVisible();
  await expect(sidebarTrigger).toContainText('运行状态');
  const alertBar = page.locator('[data-managed-status-alert-bar]');
  await expect(alertBar).toBeVisible();
  await maybeShot(page, 'desktop-sidebar-alert');

  await sidebarTrigger.click();
  const dialog = page.locator('[data-managed-status-dialog]');
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('acme-data');
  await expect(dialog).toContainText('etl-pipelines');
  await expect(dialog).toContainText('RECOVERY_BLOCKED');
  await maybeShot(page, 'desktop-overview');

  // Verify Overview actions wire through to Java endpoints.
  await dialog
    .locator('[data-managed-status-workspace="ws-etl"] button')
    .click();
  await dialog
    .locator('[data-managed-status-channel="ch-feishu-etl"] button')
    .click();
  expect(
    recordedActions.some((a) => a.path.endsWith('/session-recovery/recheck')),
  ).toBe(true);
  expect(
    recordedActions.some((a) =>
      a.path.endsWith('/status/channel-deliveries/retry'),
    ),
  ).toBe(true);

  // Usage tab: verify cacheHitUnknown honesty and dimension switch.
  await dialog.locator('[data-managed-status-tab="usage"]').click();
  await expect(dialog).toContainText('qwen3-coder-plus');
  await expect(dialog).toContainText('third-party-reasoning');
  expect(usageRequests.length).toBeGreaterThan(0);
  expect(usageRequests.at(-1)?.['heatmapDays']).toBe(365);
  expect(Number.isInteger(usageRequests.at(-1)?.['utcOffsetMinutes'])).toBe(
    true,
  );
  await maybeShot(page, 'desktop-usage');

  // Performance tab: verify KPI + inline SVG chart.
  await dialog.locator('[data-managed-status-tab="performance"]').click();
  await expect(dialog).toContainText('61.5');
  await expect(dialog.locator('svg')).not.toHaveCount(0);
  await maybeShot(page, 'desktop-performance');

  // Diagnostics tab: verify two-step cancel + resume queue + Support Bundle redaction.
  await dialog.locator('[data-managed-status-tab="diagnostics"]').click();
  const opRow = dialog.locator('[data-managed-status-session="sess-op-1"]');
  await expect(opRow).toBeVisible();
  await expect(opRow).toContainText('恢复队列');
  await opRow.getByRole('button', { name: '恢复队列' }).click();
  expect(
    recordedActions.some(
      (a) =>
        a.path.endsWith('/user-messages/command') &&
        (a.body as { command?: { action?: string } })?.command?.action ===
          'resume',
    ),
  ).toBe(true);

  await opRow.getByRole('button', { name: '取消 Turn' }).click();
  await opRow
    .locator('[data-session-cancel-confirm="sess-op-1"]')
    .getByRole('button', { name: '确认取消' })
    .click();
  expect(recordedActions.some((a) => a.path.endsWith('/turns/cancel'))).toBe(
    true,
  );
  await expect(dialog.locator('[role="alert"]')).toHaveCount(0);
  await maybeShot(page, 'desktop-diagnostics');

  // Support Bundle export redaction check (parse JSON keys recursively).
  await dialog.getByRole('button', { name: '支持诊断包' }).click();
  const bundleJsonRaw = await dialog
    .locator('[data-managed-support-bundle] pre')
    .innerText();
  const bundleObj = JSON.parse(bundleJsonRaw) as Record<string, unknown>;
  expect(bundleObj['tenantId']).toBe('acme-data');
  const collectKeys = (node: unknown): string[] => {
    if (!node || typeof node !== 'object') return [];
    if (Array.isArray(node)) return node.flatMap(collectKeys);
    return Object.entries(node as Record<string, unknown>).flatMap(([k, v]) => [
      k,
      ...collectKeys(v),
    ]);
  };
  const allKeys = new Set(collectKeys(bundleObj));
  for (const forbidden of [
    'pid',
    'runtime_endpoint',
    'runtimeEndpoint',
    'binding_id',
    'bindingId',
    'boot_id',
    'bootId',
    'hostPath',
    'workspaceCwd',
  ]) {
    expect(allKeys.has(forbidden)).toBe(false);
  }
  await dialog.getByRole('button', { name: '收起诊断包' }).click();

  // Zero horizontal overflow on desktop dialog.
  const desktopOverflow = await dialog.evaluate(
    (el) => el.scrollWidth > el.clientWidth + 1,
  );
  expect(desktopOverflow).toBe(false);

  // 2. Mobile viewport (390x844) layout & no horizontal overflow check.
  await page.setViewportSize({ width: 390, height: 844 });
  await dialog.locator('[data-managed-status-tab="overview"]').click();
  await expect(dialog).toBeVisible();
  const mobileOverflow = await dialog.evaluate(
    (el) => el.scrollWidth > el.clientWidth + 1,
  );
  expect(mobileOverflow).toBe(false);
  await maybeShot(page, 'mobile-overview');

  await dialog.locator('[data-managed-status-tab="diagnostics"]').click();
  await expect(dialog).toContainText('Nightly ETL lineage check');
  await maybeShot(page, 'mobile-diagnostics');

  expect(errors).toEqual([]);
  expect(calledPaths.some((p) => p.endsWith('/status/summary'))).toBe(true);
});

test('READER role hides workspace mutations on other actors sessions', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));

  const fixtures = buildJavaWireFixtures('READER');
  await page.route('**/api/agent/web-shell/v1/**', async (route) => {
    const urlPath = new URL(route.request().url()).pathname;
    if (urlPath.endsWith('/status/summary'))
      return route.fulfill({ json: fixtures.summary });
    if (urlPath.endsWith('/status/sessions/query'))
      return route.fulfill({ json: fixtures.sessions });
    if (urlPath.endsWith('/status/incidents/query'))
      return route.fulfill({ json: fixtures.incidents });
    if (urlPath.endsWith('/sessions/query'))
      return route.fulfill({
        json: { data: [fixtures.session], hasMore: false },
      });
    if (urlPath.endsWith('/sessions/get'))
      return route.fulfill({ json: fixtures.session });
    if (urlPath.endsWith('/workspaces/query'))
      return route.fulfill({ json: { data: [], hasMore: false } });
    if (urlPath.endsWith('/runtime-nodes/query'))
      return route.fulfill({ json: { supported: false, data: [] } });
    if (urlPath.endsWith('/user-messages/query'))
      return route.fulfill({ json: { paused: false, messages: [] } });
    if (urlPath.endsWith('/transcript/query'))
      return route.fulfill({
        json: {
          items: [],
          events: [],
          lastSequence: 0,
          coveredSequence: 0,
          hasMore: false,
        },
      });
    if (urlPath.endsWith('/deliverables/query'))
      return route.fulfill({
        json: { data: [], nextCursor: null, hasMore: false },
      });
    if (urlPath.endsWith('/events/stream'))
      return route.fulfill({ contentType: 'text/event-stream', body: '' });
    return route.fulfill({ json: {} });
  });

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(
    '/e2e/fixtures/managed-usability.html?session=sess-op-1&language=zh-CN&status=1',
  );
  await page.locator('[data-managed-status-trigger]').click();
  const dialog = page.locator('[data-managed-status-dialog]');
  await expect(dialog).toBeVisible();

  // READER must not see recovery recheck or channel retry action buttons.
  await expect(
    dialog.locator('[data-managed-status-workspace="ws-etl"] button'),
  ).toHaveCount(0);
  await expect(
    dialog.locator('[data-managed-status-channel="ch-feishu-etl"] button'),
  ).toHaveCount(0);

  await dialog.locator('[data-managed-status-tab="diagnostics"]').click();
  const otherRow = dialog.locator('[data-managed-status-session="sess-op-1"]');
  await expect(otherRow).toBeVisible();
  await expect(otherRow.locator('input[type="checkbox"]')).toHaveCount(0);
  await expect(otherRow.getByRole('button', { name: '取消 Turn' })).toHaveCount(
    0,
  );
  await expect(otherRow.getByRole('button', { name: '恢复队列' })).toHaveCount(
    0,
  );

  // Workspace sessions stay read-only for READER even when the caller owns them.
  const ownRow = dialog.locator('[data-managed-status-session="sess-own-2"]');
  await expect(ownRow).toBeVisible();
  await expect(ownRow.locator('input[type="checkbox"]')).toHaveCount(0);
  await expect(ownRow.getByRole('button', { name: '恢复队列' })).toHaveCount(0);
  await expect(ownRow.getByRole('button', { name: '取消 Turn' })).toHaveCount(
    0,
  );
  expect(errors).toEqual([]);
});

test('later unsupported summary hides stale workspace actions until recovery', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));

  const fixtures = buildJavaWireFixtures('OPERATOR');
  let unsupported: { status: number; code: string } | null = null;
  await page.route('**/api/agent/web-shell/v1/**', async (route) => {
    const urlPath = new URL(route.request().url()).pathname;
    const body = route.request().postDataJSON() as {
      workspaceId?: string;
    } | null;
    if (urlPath.endsWith('/status/summary')) {
      if (body?.workspaceId === 'ws-etl' && unsupported) {
        return route.fulfill({
          status: unsupported.status,
          json: {
            error: {
              code: unsupported.code,
              message: 'Unsupported status endpoint.',
            },
          },
        });
      }
      return route.fulfill({ json: fixtures.summary });
    }
    if (urlPath.endsWith('/status/sessions/query'))
      return route.fulfill({ json: fixtures.sessions });
    if (urlPath.endsWith('/status/incidents/query'))
      return route.fulfill({ json: fixtures.incidents });
    if (urlPath.endsWith('/sessions/query'))
      return route.fulfill({
        json: { data: [fixtures.session], hasMore: false },
      });
    if (urlPath.endsWith('/sessions/get'))
      return route.fulfill({ json: fixtures.session });
    if (urlPath.endsWith('/workspaces/query'))
      return route.fulfill({ json: { data: [], hasMore: false } });
    if (urlPath.endsWith('/runtime-nodes/query'))
      return route.fulfill({ json: { supported: false, data: [] } });
    if (urlPath.endsWith('/user-messages/query'))
      return route.fulfill({ json: { paused: false, messages: [] } });
    if (urlPath.endsWith('/transcript/query'))
      return route.fulfill({
        json: {
          items: [],
          events: [],
          lastSequence: 0,
          coveredSequence: 0,
          hasMore: false,
        },
      });
    if (urlPath.endsWith('/deliverables/query'))
      return route.fulfill({
        json: { data: [], nextCursor: null, hasMore: false },
      });
    if (urlPath.endsWith('/events/stream'))
      return route.fulfill({ contentType: 'text/event-stream', body: '' });
    return route.fulfill({ json: {} });
  });

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(
    '/e2e/fixtures/managed-usability.html?session=sess-op-1&language=zh-CN&status=1',
  );
  await page.locator('[data-managed-status-trigger]').click();
  const dialog = page.locator('[data-managed-status-dialog]');
  await expect(dialog).toBeVisible();
  await dialog
    .locator('[data-managed-status-workspace-select]')
    .selectOption('ws-etl');
  const channel = dialog.locator(
    '[data-managed-status-channel="ch-feishu-etl"]',
  );
  await expect(channel).toBeVisible();
  await expect(channel.locator('button')).toHaveCount(1);

  const refresh = dialog.getByRole('button', { name: '刷新' });
  unsupported = { status: 404, code: 'not_found' };
  await refresh.click();
  await expect(dialog).toContainText('不可用');
  await expect(channel).toHaveCount(0);
  await expect(
    dialog.locator('[data-managed-status-workspace="ws-etl"]'),
  ).toHaveCount(0);

  unsupported = { status: 405, code: 'method_not_allowed' };
  await refresh.click();
  await expect(dialog).toContainText('不可用');
  await expect(channel).toHaveCount(0);

  unsupported = null;
  await refresh.click();
  await expect(channel).toBeVisible();
  await expect(channel.locator('button')).toHaveCount(1);
  expect(errors).toEqual([]);
});
