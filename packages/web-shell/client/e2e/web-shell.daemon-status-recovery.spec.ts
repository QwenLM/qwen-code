/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

// Real-browser surface for recovery arbitration between the cached full
// rollup and the fresher summary: a resolving runtime issue must clear its row
// and the badge, while a full-only issue the summary cannot report is retained.

const CWD = '/tmp/qwen-daemon-recovery-e2e';

function baseReport() {
  return {
    v: 1,
    detail: 'summary',
    generatedAt: '2026-12-01T09:20:00.000Z',
    status: 'ok',
    issues: [] as Array<Record<string, unknown>>,
    daemon: {
      pid: 1,
      uptimeMs: 1000,
      mode: 'http-bridge',
      workspaceCwd: CWD,
      qwenCodeVersion: '0.0.0-e2e',
    },
    security: {
      tokenConfigured: false,
      requireAuth: false,
      loopbackBind: true,
      allowOriginConfigured: false,
      allowOriginMode: 'loopback',
      sessionShellCommandEnabled: true,
    },
    limits: {
      maxSessions: null,
      maxTotalSessions: null,
      maxPendingPromptsPerSession: null,
      listenerMaxConnections: null,
      eventRingSize: 1000,
      promptDeadlineMs: null,
      writerIdleTimeoutMs: null,
      channelIdleTimeoutMs: 60000,
      sessionIdleTimeoutMs: 60000,
      acpConnectionCap: null,
      compactedReplayMaxBytes: 1000000,
      maxJournalEvents: 1000,
      maxJournalBytes: 1000000,
    },
    capabilities: {
      features: [],
      workspaces: [{ id: 'project', cwd: CWD, primary: true, trusted: true }],
    },
    runtime: {
      process: { rss: 1000000, heapTotal: 500000, heapUsed: 300000 },
      sessions: { active: 0 },
      permissions: { pending: 0, policy: 'default' },
      channel: { live: false },
      channelWorker: { state: 'idle', enabled: false },
      transport: {
        restSseActive: 0,
        acp: {
          enabled: true,
          connections: 1,
          connectionStreams: 1,
          sessionStreams: 0,
          sseStreams: 0,
          wsStreams: 0,
          pendingClientRequests: 0,
        },
      },
      rateLimit: { enabled: false, rejectedSinceStart: {} },
      loadAdmission: {
        enabled: true,
        overloaded: false,
        reason: null,
        loadRatio: 0.2,
        eventLoopLagP99Ms: 10,
        sampledAtMs: 1000,
      },
    },
  };
}

// Only `detail=full` carries the detail sections; a summary never does.
function fullSections() {
  return {
    full: {
      sessions: [],
      acpConnections: [],
      auth: { supportedDeviceFlowProviders: [], pendingDeviceFlowCount: 0 },
      workspace: {},
    },
  };
}

const permission = (n: number) => ({
  code: 'pending_permissions',
  severity: 'warning',
  message: `${n} permission request(s) are pending.`,
});

async function openStatusPanel(page: import('@playwright/test').Page) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/?language=en');
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  await page.getByRole('button', { name: 'More', exact: true }).click();
  const statusButton = page.getByRole('button', { name: 'Daemon Status' });
  await expect(statusButton).toBeVisible({ timeout: 15_000 });
  await statusButton.click();
  const panel = page.getByRole('region', { name: 'Daemon Status' });
  await expect(panel).toBeVisible({ timeout: 20_000 });
  return panel;
}

test('collapsed resource warnings stay above the footer with the pinned strip off', async ({
  page,
  baseURL,
}) => {
  await installMockDaemon(page, createWebShellDaemonScenario(), { baseURL });
  const report = baseReport();
  report.runtime.loadAdmission.loadRatio = 1.8;
  await page.route('**/daemon/status*', (route) =>
    route.fulfill({ json: report }),
  );
  await page.goto('/?language=en');
  const warning = page.locator('[data-web-shell-resource-headroom-strip]');
  await expect(warning).toBeVisible();
  await page.locator('[data-web-shell-sidebar-collapse]').click();
  const rail = page.locator('[data-web-shell-navigation-rail]');
  const alert = rail.locator('[data-web-shell-resource-headroom-strip]');
  const activity = rail.locator('[data-web-shell-resource-trigger]');
  await expect(activity).toBeVisible();
  await alert.focus();
  await page.keyboard.press('Tab');
  await expect(activity).toBeFocused();
  await expect(page.getByRole('tooltip')).toContainText(
    'Resources elevated · Load 1.8x',
  );
  await activity.press('Enter');
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(activity).toBeFocused();
  for (const height of [900, 360]) {
    await page.setViewportSize({ width: 1440, height });
    await expect(alert).toBeInViewport({ ratio: 1 });
    await expect
      .poll(() =>
        alert.evaluate((button) => {
          const footer = button
            .closest('aside')!
            .querySelector('[data-web-shell-resource-trigger]')!;
          const gap =
            footer.getBoundingClientRect().top -
            button.getBoundingClientRect().bottom;
          return gap >= 0 && gap < 16;
        }),
      )
      .toBe(true);
  }
});

function pinnedReadingsScenario() {
  const scenario = createWebShellDaemonScenario();
  scenario.settings.settings.push({
    key: 'ui.sidebar.showResourceStrip',
    label: 'Show resource strip',
    category: 'UI',
    type: 'boolean',
    requiresRestart: false,
    default: false,
    values: { effective: true },
  });
  return scenario;
}

test('healthy desktop sessions reach the bottom without moving rail controls on collapse', async ({
  page,
  baseURL,
}) => {
  await installMockDaemon(page, createWebShellDaemonScenario(), { baseURL });
  await page.route('**/daemon/status*', (route) =>
    route.fulfill({ json: baseReport() }),
  );
  await page.goto('/?language=en');
  const body = page.locator('[data-web-shell-sidebar-body]');
  const activity = page.locator('[data-web-shell-resource-trigger]');
  await expect(activity).toBeVisible();
  await expect
    .poll(() => body.evaluate((el) => el.getBoundingClientRect().bottom))
    .toBe(page.viewportSize()!.height);
  const controls = page.locator(
    '[data-web-shell-resource-trigger], [data-web-shell-rail-more-trigger]',
  );
  const positions = () =>
    controls.evaluateAll((buttons) =>
      buttons.map((button) => {
        const { x, y } = button.getBoundingClientRect();
        return [x, y];
      }),
    );
  const expanded = await positions();
  expect(expanded).toHaveLength(2);
  const mark = page
    .locator('[data-web-shell-rail-more-trigger]')
    .getByTestId('qwen-brand-mark');
  await expect(mark).toBeVisible();
  await expect(mark).toHaveCSS('stroke', 'none');
  await expect(mark).not.toHaveCSS('fill', 'none');
  await page.locator('[data-web-shell-sidebar-collapse]').click();
  await expect(body).toBeHidden();
  await expect.poll(positions).toEqual(expanded);
  await expect(mark).toBeVisible();
});

test('the hovered rail summary follows pressure changes without moving the pointer', async ({
  page,
  baseURL,
}) => {
  await page.clock.install();
  await installMockDaemon(page, pinnedReadingsScenario(), { baseURL });
  const report = baseReport();
  await page.route('**/daemon/status*', (route) =>
    route.fulfill({ json: report }),
  );
  await page.goto('/?language=en');
  await page.locator('[data-web-shell-sidebar-collapse]').click();
  const trigger = page.locator('[data-web-shell-resource-trigger]');
  const hint = page.getByRole('tooltip');
  await trigger.hover();
  await expect(hint).toContainText('Load 0.2x');
  for (const [ratio, summary] of [
    [1.8, 'Resources elevated · Load 1.8x'],
    [0.3, 'Load 0.3x'],
  ] as const) {
    report.runtime.loadAdmission.loadRatio = ratio;
    await page.clock.fastForward(5_000);
    const label = `Daemon resource headroom: ${summary}`;
    await expect(trigger).toHaveAccessibleName(label);
    expect(await hint.textContent()).toBe(label);
  }
});

function resourceReport() {
  const report = baseReport();
  const gib = 1024 ** 3;
  const runtime = {
    ...report.runtime,
    hostMemory: {
      enabled: true,
      level: 'ok',
      scope: 'host',
      source: 'meminfo',
      usedBytes: 32 * gib,
      availableBytes: 32 * gib,
      totalBytes: 64 * gib,
      usedRatio: 0.5,
      sampledAtMs: 1000,
    },
    diskSpace: {
      enabled: true,
      level: 'ok',
      sampledAtMs: 1000,
      mounts: [],
      headroom: {
        minFreeBytes: 250 * gib,
        minFreeTotalBytes: 1000 * gib,
        minFreeRatio: 0.25,
      },
    },
  };
  return { ...report, runtime };
}

test('all three Japanese readings fit the narrow expanded sidebar', async ({
  page,
  baseURL,
}) => {
  await installMockDaemon(page, pinnedReadingsScenario(), { baseURL });
  await page.route('**/daemon/status*', (route) =>
    route.fulfill({ json: resourceReport() }),
  );
  await page.addInitScript(() =>
    localStorage.setItem('qwen-code-web-shell-sidebar-width', '276'),
  );
  await page.goto('/?language=ja');
  const dock = page.locator('[data-web-shell-unified-footer]');
  const group = dock.locator('[data-daemon-resource-pills]');
  const pills = dock.locator('[data-daemon-resource-pill]');
  await expect(dock).toHaveCSS('width', '219px');
  await expect(pills).toHaveText(['負荷0.2x', 'メモリ50%', 'ディスク250G']);
  await page.evaluate(() => document.fonts.ready);
  expect(await group.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
    true,
  );
  expect(
    await pills.evaluateAll((buttons) =>
      buttons.every(
        (button) =>
          button.scrollWidth <= button.clientWidth &&
          Array.from(
            button.querySelectorAll('span:not([aria-hidden="true"])'),
          ).every((span) => span.scrollWidth <= span.clientWidth),
      ),
    ),
  ).toBe(true);
});

test('three Japanese readings stay untruncated at extra-large care text', async ({
  page,
  baseURL,
  browserName,
}) => {
  await installMockDaemon(page, pinnedReadingsScenario(), { baseURL });
  await page.route('**/daemon/status*', (route) =>
    route.fulfill({ json: resourceReport() }),
  );
  await page.addInitScript(() => {
    localStorage.setItem('qwen-code-web-shell-sidebar-width', '276');
    localStorage.setItem('qwen-code-web-shell-font-scale', 'xxlarge');
    localStorage.setItem('qwen-code-web-shell-care-mode', 'true');
  });
  await page.goto('/?language=ja');
  const group = page.locator(
    '[data-web-shell-unified-footer] [data-daemon-resource-pills]',
  );
  const pills = page.locator(
    '[data-web-shell-unified-footer] [data-daemon-resource-pill]',
  );
  await expect(pills).toHaveText(['負荷0.2x', 'メモリ50%', 'ディスク250G']);
  await page.evaluate(() => document.fonts.ready);
  expect(await group.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(
    true,
  );
  const tab =
    browserName === 'webkit' && process.platform === 'darwin'
      ? 'Alt+Tab'
      : 'Tab';
  await pills.first().focus();
  await page.keyboard.press(tab);
  await page.keyboard.press(tab);
  await expect(pills.last()).toBeFocused();
  await expect(pills.last()).toBeInViewport({ ratio: 1 });
  expect(
    await pills.evaluateAll((buttons) =>
      buttons.every(
        (button) =>
          button.scrollWidth <= button.clientWidth &&
          Array.from(
            button.querySelectorAll('span:not([aria-hidden="true"])'),
          ).every((span) => span.scrollWidth <= span.clientWidth),
      ),
    ),
  ).toBe(true);
});

test('short expanded sidebar keeps sessions and stacked alerts reachable', async ({
  page,
  baseURL,
}) => {
  const scenario = pinnedReadingsScenario();
  scenario.settings.fastModelDiagnostic = {
    state: 'invalid',
    issue: 'model_not_found',
  };
  await installMockDaemon(page, scenario, { baseURL });
  const report = resourceReport();
  report.runtime.loadAdmission.overloaded = true;
  report.runtime.hostMemory.level = 'critical';
  report.runtime.diskSpace.level = 'critical';
  await page.route('**/daemon/status*', (route) =>
    route.fulfill({ json: report }),
  );
  await page.setViewportSize({ width: 1280, height: 320 });
  await page.addInitScript(() =>
    localStorage.setItem('qwen-code-web-shell-care-mode', 'true'),
  );
  await page.goto('/?language=en');
  const dock = page.locator('[data-web-shell-unified-footer]');
  await expect(dock.locator(':scope > button')).toHaveCount(4);
  const readings = dock.locator('[data-daemon-resource-pills]');
  await expect(readings).toBeInViewport({ ratio: 1 });
  await dock.locator('[data-web-shell-overload-strip]').hover();
  const lastAlert = dock.locator('[data-web-shell-fast-model-strip]');
  for (const [delta, target] of [
    [500, lastAlert],
    [-500, readings],
  ] as const) {
    // Firefox caps each wheel event at less than one scrollport.
    await page.mouse.wheel(0, delta);
    await page.mouse.wheel(0, delta);
    await expect(target).toBeInViewport({ ratio: 1 });
  }

  const sessions = page.locator('[data-web-shell-sidebar-body]');
  await sessions.hover();
  await page.mouse.wheel(0, 500);
  await sessions.getByText('Previous Session', { exact: true }).click();
  await expect(page).toHaveURL(/\/session\/previous-session/);
});

test('short collapsed rail keeps warnings visible before the pinned readings', async ({
  page,
  baseURL,
}) => {
  await installMockDaemon(page, pinnedReadingsScenario(), { baseURL });
  const report = baseReport();
  report.runtime.loadAdmission.loadRatio = 1.8;
  await page.route('**/daemon/status*', (route) =>
    route.fulfill({ json: report }),
  );
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1280, height: 275 });
  await page.addInitScript(() => {
    localStorage.setItem('qwen-code-web-shell-care-mode', 'true');
    localStorage.setItem('qwen-code-web-shell-sidebar-collapsed', 'true');
  });
  await page.goto('/?language=en');
  const rail = page.locator('[data-web-shell-navigation-rail]');
  const alert = rail.locator('[data-web-shell-resource-headroom-strip]');
  const reading = rail.locator('[data-web-shell-resource-trigger]');
  await expect(reading.locator('[data-level="elevated"]')).toBeVisible();
  await expect(page.locator('[data-web-shell-status-ring]')).toHaveCount(1);
  await expect(reading).toBeAttached();
  await expect(alert).toBeInViewport({ ratio: 1 });
  await expect(
    rail.locator('[data-web-shell-rail-overflow-pill]'),
  ).toBeInViewport({ ratio: 1 });
  await alert.focus();
  await page.keyboard.press('Tab');
  await expect(reading).toBeFocused();
  await expect(reading).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole('tooltip')).toContainText('Load 1.8x');
  const more = page.locator('[data-web-shell-rail-more-trigger]');
  await page.keyboard.press('Tab');
  await expect(more).toBeFocused();
  await expect(more).toBeInViewport({ ratio: 1 });
  await reading.focus();
  await expect(reading).toBeFocused();
  await reading.press('Enter');
  const load = page.locator(
    '[role="dialog"] [data-daemon-resource-pill="load"]',
  );
  await expect(load).toBeFocused();
  await expect(page.getByRole('tooltip')).toHaveCount(0);
  await load.press('Enter');
  await expect(
    page.getByRole('region', { name: 'Daemon Status' }),
  ).toBeVisible();
  await expect(page.locator('[role="dialog"]')).toHaveCount(0);
  await expect(page.getByTestId('panel-back')).toBeFocused();
});

test('pinned readings fit the collapsed rail at extra-large text sizes', async ({
  page,
  baseURL,
}) => {
  await installMockDaemon(page, pinnedReadingsScenario(), { baseURL });
  const report = baseReport();
  const load = report.runtime.loadAdmission;
  await page.route('**/daemon/status*', (route) =>
    route.fulfill({
      json: {
        ...report,
        runtime: {
          ...report.runtime,
          loadAdmission: { ...load, loadRatio: null, eventLoopLagP99Ms: 123 },
        },
      },
    }),
  );
  await page.addInitScript(() =>
    localStorage.setItem('qwen-code-web-shell-font-scale', 'xxlarge'),
  );
  await page.goto('/?language=en');
  const dock = page.locator('[data-web-shell-unified-footer]');
  await expect(dock.locator('[data-daemon-resource-pill="load"]')).toHaveCSS(
    'border-top-color',
    'rgba(0, 0, 0, 0)',
  );
  await expect(
    page.locator('[data-web-shell-rail-more-trigger]'),
  ).toBeVisible();
  const height = (await dock.boundingBox())!.height;
  expect(height).toBeGreaterThanOrEqual(28);
  expect(height).toBeLessThanOrEqual(32);
  await page.locator('[data-web-shell-sidebar-collapse]').click();
  await expect(page.locator('[data-web-shell-status-ring]')).toHaveCount(0);
  const trigger = page.locator('[data-web-shell-resource-trigger]');
  await trigger.hover();
  await expect(page.getByRole('tooltip')).toContainText('123ms');
  await trigger.click();
  const pill = page.locator(
    '[role="dialog"] [data-daemon-resource-pill="load"]',
  );
  await expect(pill).toHaveText('Load123ms');
  await expect(pill).toHaveCSS('border-top-color', 'rgba(0, 0, 0, 0)');
  await page.mouse.move(600, 400);
  await trigger.hover();
  await expect(page.getByRole('tooltip')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  await trigger.click();
  expect(
    await pill.evaluate(
      (button) =>
        button.scrollWidth <= button.clientWidth &&
        button.scrollHeight <= button.clientHeight,
    ),
  ).toBe(true);
  await pill.hover();
  await expect(page.getByRole('tooltip')).toHaveCount(0);
  await pill.click();
  await expect(
    page.getByRole('region', { name: 'Daemon Status' }),
  ).toBeVisible();
  await trigger.click();
  await expect(pill).toHaveText('Load123ms');
  await pill.click();
  await expect(page.locator('[role="dialog"]')).toHaveCount(0);
  await expect(trigger).toBeFocused();
});

test('a resolving runtime issue clears its row and the badge @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    capabilities: {
      workspaces: [{ id: 'project', cwd: CWD, primary: true, trusted: true }],
    },
  });
  await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });

  // The cached full rollup stays overloaded with two pending permissions; the
  // summary advances 1 -> 0 while the host is healthy.
  let summaryPhase = 1;
  await page.route('**/daemon/status*', async (route) => {
    const detail =
      new URL(route.request().url()).searchParams.get('detail') ?? 'summary';
    if (detail === 'full') {
      const full = baseReport();
      await route.fulfill({
        json: {
          ...full,
          ...fullSections(),
          detail: 'full',
          generatedAt: '2026-12-01T09:10:00.000Z',
          status: 'warning',
          issues: [
            {
              code: 'system_overloaded',
              severity: 'warning',
              message: 'System overloaded (cpu_load)',
            },
            permission(2),
          ],
        },
      });
      return;
    }
    const summary = baseReport();
    await route.fulfill({
      json: {
        ...summary,
        generatedAt:
          summaryPhase === 1
            ? '2026-12-01T09:20:00.000Z'
            : '2026-12-01T09:30:00.000Z',
        status: summaryPhase === 1 ? 'warning' : 'ok',
        issues: summaryPhase === 1 ? [permission(1)] : [],
      },
    });
  });

  const panel = await openStatusPanel(page);
  await expect(
    panel.getByText('1 permission request(s) are pending.'),
  ).toBeVisible({
    timeout: 20_000,
  });
  await expect(
    panel.getByText('2 permission request(s) are pending.'),
  ).toHaveCount(0);

  summaryPhase = 2;
  // The panel refreshes on its own poll; the stale count must not come back.
  await expect(
    panel.getByText('permission request(s)', { exact: false }),
  ).toHaveCount(0, { timeout: 20_000 });
  await expect(panel.getByRole('status')).toHaveText('OK', { timeout: 20_000 });
  await page.screenshot({
    path: testInfo.outputPath('daemon-status-recovered.png'),
    fullPage: false,
  });
});

test('a recovered error drops the badge but a full-only error holds it', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    capabilities: {
      workspaces: [{ id: 'project', cwd: CWD, primary: true, trusted: true }],
    },
  });
  await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });

  let retainFullOnlyError = false;
  await page.route('**/daemon/status*', async (route) => {
    const detail =
      new URL(route.request().url()).searchParams.get('detail') ?? 'summary';
    if (detail === 'full') {
      const full = baseReport();
      await route.fulfill({
        json: {
          ...full,
          ...fullSections(),
          detail: 'full',
          generatedAt: '2026-12-01T09:10:00.000Z',
          status: 'error',
          issues: [
            {
              code: 'acp_channel_down',
              severity: 'error',
              message: 'ACP channel down',
            },
            ...(retainFullOnlyError
              ? [
                  {
                    code: 'preflight_error',
                    severity: 'error',
                    section: 'preflight',
                    message: 'preflight checks failed.',
                  },
                ]
              : []),
          ],
        },
      });
      return;
    }
    const summary = baseReport();
    await route.fulfill({
      json: {
        ...summary,
        generatedAt: '2026-12-01T09:20:00.000Z',
        status: 'warning',
        issues: [permission(1)],
      },
    });
  });

  const panel = await openStatusPanel(page);
  await expect(panel.getByText('ACP channel down')).toHaveCount(0, {
    timeout: 20_000,
  });
  await expect(panel.getByRole('status')).toHaveText('Warning', {
    timeout: 20_000,
  });

  retainFullOnlyError = true;
  // The full report is only pulled on open and on manual refresh, so the
  // retained full-only error arrives via Refresh rather than the summary poll.
  // `exact` matters: the toolbar also carries "Pause refresh"/"Resume refresh",
  // which a substring name match would resolve alongside this button.
  await panel.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(panel.getByText('preflight checks failed.')).toBeVisible({
    timeout: 20_000,
  });
  await expect(panel.getByRole('status')).toHaveText('Error', {
    timeout: 20_000,
  });
  await page.screenshot({
    path: testInfo.outputPath('daemon-status-retained-error.png'),
    fullPage: false,
  });
});
