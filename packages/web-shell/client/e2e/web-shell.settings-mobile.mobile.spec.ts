import { expect, test, type Page, type TestInfo } from './utils/test';
import type { DaemonSettingDescriptor } from '@qwen-code/web-shell/daemon-react-sdk';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

const SETTINGS_FIXTURE: DaemonSettingDescriptor[] = [
  {
    key: 'general.language',
    type: 'enum',
    label: 'Language: UI',
    category: 'General',
    requiresRestart: true,
    default: 'auto',
    options: [
      { value: 'en', label: 'English' },
      { value: 'zh-CN', label: '中文' },
    ],
    values: { effective: 'en' },
  },
  {
    key: 'general.enableAutoUpdate',
    type: 'boolean',
    label: 'Enable Auto Update',
    category: 'General',
    requiresRestart: false,
    default: true,
    values: { effective: true },
  },
  {
    key: 'general.showSessionRecap',
    type: 'boolean',
    label: 'Show Session Recap',
    category: 'General',
    requiresRestart: false,
    default: false,
    values: { effective: false },
  },
  {
    key: 'general.outputLanguage',
    type: 'string',
    label: 'Language: Model',
    category: 'General',
    requiresRestart: true,
    default: 'auto',
    options: [
      { value: 'English', label: 'English' },
      { value: 'Chinese', label: '中文 (Chinese)' },
      { value: 'Japanese', label: '日本語 (Japanese)' },
      { value: 'Spanish', label: 'Español (Spanish)' },
    ],
    values: { effective: 'French' },
  },
  {
    key: 'review.attribution.enabled',
    type: 'boolean',
    label: 'Review Attribution',
    category: 'General',
    requiresRestart: false,
    default: true,
    values: { effective: true },
  },
  {
    key: 'review.strictness',
    type: 'enum',
    label: 'Review Strictness',
    category: 'General',
    requiresRestart: false,
    default: 'standard',
    options: [
      { value: 'standard', label: 'Standard' },
      { value: 'strict', label: 'Strict' },
    ],
    values: { effective: 'standard' },
  },
  {
    key: 'privacy.usageStatisticsEnabled',
    type: 'boolean',
    label: 'Usage Statistics',
    category: 'Privacy',
    requiresRestart: false,
    default: true,
    values: { effective: true },
  },
  {
    key: 'model.defaultTemperature',
    type: 'number',
    label: 'Default Temperature',
    category: 'Model',
    requiresRestart: false,
    default: 0.7,
    values: { effective: 0.7 },
  },
  {
    key: 'context.fileFiltering.respectGitIgnore',
    type: 'boolean',
    label: 'Respect .gitignore',
    category: 'Context',
    requiresRestart: false,
    default: true,
    values: { effective: true },
  },
  {
    key: 'tools.sandbox',
    type: 'boolean',
    label: 'Enable Sandbox',
    category: 'Tools',
    requiresRestart: true,
    default: false,
    values: { effective: false },
  },
  {
    key: 'serve.maxSessions',
    type: 'integer',
    label: 'Max Sessions',
    category: 'Daemon',
    requiresRestart: true,
    default: 50,
    values: { effective: 50 },
  },
  {
    key: 'experimental.streamingToolDispatch',
    type: 'boolean',
    label: 'Streaming Tool Dispatch',
    category: 'Experimental',
    requiresRestart: false,
    default: false,
    values: { effective: false },
  },
];

async function installSettingsScenario(page: Page, testInfo: TestInfo) {
  const baseURL = testInfo.project.use.baseURL ?? 'http://127.0.0.1:5174';
  const scenario = createWebShellDaemonScenario({
    capabilities: {
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/qwen-web-shell-e2e',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/tmp/qwen-web-shell-docs',
          primary: false,
          trusted: true,
        },
      ],
    },
    settings: {
      v: 1,
      settings: SETTINGS_FIXTURE,
    },
  });
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  await page.route('**/daemon/status*', async (route) => {
    const url = new URL(route.request().url());
    const detail =
      url.searchParams.get('detail') === 'full' ? 'full' : 'summary';
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        v: 1,
        detail,
        generatedAt: '2026-12-10T10:00:00.000Z',
        status: 'ok',
        issues: [],
        daemon: {
          pid: 4242,
          uptimeMs: 120_000,
          mode: 'http-bridge',
          workspaceCwd: scenario.workspaceCwd,
          qwenCodeVersion: '0.29.8',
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
          maxSessions: 50,
          maxPendingPromptsPerSession: 5,
          listenerMaxConnections: null,
          eventRingSize: 8000,
          eventRingMaxBytes: 8 * 1024 * 1024,
          promptDeadlineMs: 120_000,
          writerIdleTimeoutMs: null,
          channelIdleTimeoutMs: 0,
          sessionIdleTimeoutMs: 1_800_000,
          acpConnectionCap: null,
        },
        capabilities: {
          protocolVersions: { serve: 1 },
          features: ['daemon_status', 'session_events'],
        },
        runtime: {
          sessions: { active: 1 },
          permissions: { pending: 0, policy: 'first-responder' },
          channel: { live: true },
          channelWorker: { enabled: false, state: 'disabled', channels: [] },
          transport: {
            restSseActive: 1,
            acp: {
              enabled: false,
              connections: 0,
              connectionStreams: 0,
              sessionStreams: 0,
              sseStreams: 0,
              wsStreams: 0,
              pendingClientRequests: 0,
            },
          },
          rateLimit: {
            enabled: false,
            rejectedSinceStart: { prompt: 0, mutation: 0, read: 0 },
          },
          process: {
            rss: 120 * 1024 * 1024,
            heapTotal: 64 * 1024 * 1024,
            heapUsed: 42 * 1024 * 1024,
          },
        },
        ...(detail === 'full'
          ? {
              full: {
                sessions: [],
                acpConnections: [],
                workspace: {},
                auth: {
                  supportedDeviceFlowProviders: ['qwen'],
                  pendingDeviceFlowCount: 0,
                },
              },
            }
          : {}),
      }),
    });
  });
  // Exact path: `**/local-control*` would also intercept the app's own
  // `/components/local-control-api.ts` ES module during boot and break it.
  await page.route('**/local-control', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        active: false,
        interfaces: [{ interfaceName: 'en0', address: '192.168.1.42' }],
      }),
    });
  });
  return daemon;
}

test('mobile settings deep-link, category reorg, scroll-into-view, and Daemon cross-links @smoke', async ({
  page,
}, testInfo) => {
  await installSettingsScenario(page, testInfo);
  await page.goto('/settings?category=Daemon&scope=user');

  const nav = page.getByRole('navigation', { name: 'Settings' });
  const daemonBtn = nav.getByRole('button', { name: /^Daemon/ });
  await expect(daemonBtn).toHaveAttribute('aria-current', 'page');
  await expect(
    page.getByRole('tab', { name: 'User', exact: true }),
  ).toHaveAttribute('aria-selected', 'true');

  // Category reorganization: Review is standalone, Privacy island is merged into General.
  await expect(nav.getByRole('button', { name: /^Review/ })).toBeAttached();
  await expect(nav.getByRole('button', { name: /^Privacy/ })).toHaveCount(0);

  // Active deep-linked Daemon button is scrolled into the horizontal nav viewport
  // and meets the 44px mobile touch target height with zero page overflow.
  const metrics = await page.evaluate(() => {
    const navEl = document.querySelector('nav[aria-label="Settings"]');
    const activeEl = navEl?.querySelector('button[aria-current="page"]');
    const navRect = navEl?.getBoundingClientRect();
    const activeRect = activeEl?.getBoundingClientRect();
    return {
      docOverflow:
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
      navScrollWidth: navEl?.scrollWidth ?? 0,
      navClientWidth: navEl?.clientWidth ?? 0,
      activeHeight: activeRect?.height ?? 0,
      inView:
        Boolean(navRect && activeRect) &&
        activeRect!.left >= navRect!.left - 2 &&
        activeRect!.right <= navRect!.right + 2,
    };
  });
  expect(metrics.docOverflow).toBeLessThanOrEqual(0);
  expect(metrics.activeHeight).toBeGreaterThanOrEqual(44);
  expect(metrics.inView).toBe(true);
  // Pin the horizontal scroller itself: a stacked (vertical) nav would still
  // satisfy the three assertions above, so assert the strip actually overflows.
  expect(metrics.navScrollWidth).toBeGreaterThan(metrics.navClientWidth);

  // Switch scope to Workspace and verify single-row top bar with multi-workspace select.
  const historyBefore = await page.evaluate(() => window.history.length);
  await page.getByRole('tab', { name: 'Workspace', exact: true }).click();
  await expect(page).toHaveURL(/\/settings\?category=Daemon&scope=workspace$/);
  expect(await page.evaluate(() => window.history.length)).toBe(historyBefore);

  const headerLayout = await page.evaluate(() => {
    const tablist = document.querySelector('[role="tablist"]');
    const workspaceBtn = document.querySelector(
      'button[aria-label="Workspace"]',
    );
    const tRect = tablist?.getBoundingClientRect();
    const wRect = workspaceBtn?.getBoundingClientRect();
    return {
      found: Boolean(tRect && wRect),
      sameRow:
        Boolean(tRect && wRect) &&
        Math.abs(tRect!.top - wRect!.top) < 12 &&
        wRect!.right <= window.innerWidth,
    };
  });
  expect(headerLayout.found).toBe(true);
  expect(headerLayout.sameRow).toBe(true);

  // Daemon -> Daemon Status -> Settings -> Daemon cross-link round trip.
  await page.getByRole('button', { name: 'Daemon status' }).click();
  const openLocalControl = page.getByRole('button', {
    name: 'Open Local Control in Settings',
  });
  await expect(openLocalControl).toBeVisible();
  await openLocalControl.click();
  // The scope chosen before leaving for Daemon Status survives the round trip.
  await expect(page).toHaveURL(/\/settings\?category=Daemon&scope=workspace$/);
  await expect(daemonBtn).toHaveAttribute('aria-current', 'page');
});

test('mobile OutputLanguageCombobox portals outside scroll container and commits tapped option @smoke', async ({
  page,
}, testInfo) => {
  const daemon = await installSettingsScenario(page, testInfo);
  await page.goto('/settings?category=General&scope=user');

  // Privacy setting is merged into General; Review settings are excluded from General.
  await expect(
    page.getByText('Usage Statistics', { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText('Review Attribution', { exact: true }),
  ).toHaveCount(0);

  const combobox = page.locator('input[name="general.outputLanguage"]');
  await combobox.scrollIntoViewIfNeeded();
  await combobox.click();
  await combobox.fill('Chi');

  const listbox = page.getByRole('listbox');
  await expect(listbox).toBeVisible();

  // Verify the listbox is portaled outside the settings <section> scroll container,
  // fits within the viewport, and stays anchored flush against the input even after
  // filtering shrinks its height (guards WebKit flipped-popover detachment).
  await expect
    .poll(() =>
      page.evaluate(() => {
        const lb = document.querySelector('[role="listbox"]');
        const input = document.querySelector(
          'input[name="general.outputLanguage"]',
        );
        const section = document.querySelector('section');
        const rect = lb?.getBoundingClientRect();
        const inputRect = input?.getBoundingClientRect();
        const gap =
          rect && inputRect
            ? rect.top >= inputRect.bottom
              ? rect.top - inputRect.bottom
              : inputRect.top >= rect.bottom
                ? inputRect.top - rect.bottom
                : 0
            : Number.POSITIVE_INFINITY;
        return {
          insideSection: Boolean(lb && section && section.contains(lb)),
          inViewport:
            Boolean(rect) &&
            rect!.left >= 0 &&
            rect!.right <= window.innerWidth + 1 &&
            rect!.height > 20,
          anchoredFlush: gap <= 16,
        };
      }),
    )
    .toEqual({
      insideSection: false,
      inViewport: true,
      anchoredFlush: true,
    });

  await listbox.getByRole('option', { name: '中文 (Chinese)' }).click();
  await expect(combobox).toHaveValue('Chinese');
  await expect(listbox).toHaveCount(0);
  await expect
    .poll(() =>
      daemon
        .promptRequests()
        .some((req) =>
          JSON.stringify(req.body).includes('/language output Chinese'),
        ),
    )
    .toBe(true);

  // Switching to Review updates URL via replaceState and persists across reload.
  const nav = page.getByRole('navigation', { name: 'Settings' });
  const historyBefore = await page.evaluate(() => window.history.length);
  await nav.getByRole('button', { name: /^Review/ }).click();
  await expect(page).toHaveURL(/\/settings\?category=Review&scope=user$/);
  expect(await page.evaluate(() => window.history.length)).toBe(historyBefore);
  await expect(
    page.getByText('Review Attribution', { exact: true }),
  ).toBeVisible();

  await page.reload();
  await expect(page).toHaveURL(/\/settings\?category=Review&scope=user$/);
  await expect(nav.getByRole('button', { name: /^Review/ })).toHaveAttribute(
    'aria-current',
    'page',
  );
  await expect(
    page.getByText('Review Attribution', { exact: true }),
  ).toBeVisible();
});
