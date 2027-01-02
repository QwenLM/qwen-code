import { expect, test } from './utils/test';
import type { DaemonSessionPrInfo } from '@qwen-code/sdk/daemon';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

const workspaceCwd = '/tmp/pr-decision-e2e/project';
const sessionId = 'pr-decision-session';
const prUrl = 'https://github.com/QwenLM/qwen-code/pull/17417';
// WebKit may report a nominal 44px control edge a few micro-pixels short after
// rasterisation; tolerate that rounding without lowering the touch target.
const TOUCH_TARGET_EPS_PX = 0.05;

test('makes a self-contained mobile PR decision and refreshes through daemon @smoke', async ({
  page,
}, testInfo) => {
  const requests: string[] = [];
  page.on('request', (request) => {
    if (requests.length < 60) {
      const url = new URL(request.url());
      const entry = `${request.method()} ${url.pathname}`;
      requests.push(entry);
      console.log(`[mobile-request] ${entry}`);
    }
  });
  page.on('response', (response) => {
    const path = new URL(response.url()).pathname;
    if (/health|capabilities|session|daemon/.test(path)) {
      console.log(
        `[mobile-wire] ${response.request().method()} ${response.status()} ${path}`,
      );
    }
  });
  page.on('requestfailed', (request) => {
    console.log(
      `[mobile-wire] failed ${request.method()} ${new URL(request.url()).pathname}: ${request.failure()?.errorText}`,
    );
  });
  page.on('console', (message) => {
    if (message.type() === 'error')
      console.log(`[mobile-console] ${message.text()}`);
  });

  const observedAt = new Date().toISOString();
  let currentPr: DaemonSessionPrInfo = {
    number: 17417,
    url: prUrl,
    state: 'open',
    activity: {
      observedAt,
      commentsObservedAt: observedAt,
      headSha: 'a'.repeat(40),
      mergeable: 'mergeable',
      checks: 'failing',
      failingChecks: ['CI / unit'],
      failingChecksTotal: 2,
      pendingChecks: [
        'CI / browser-and-a-very-long-check-name-that-wraps-instead-of-clipping',
        'CI / e2e',
      ],
      pendingChecksTotal: 3,
      reviewDecision: 'approved',
    },
  };
  const scenario = createWebShellDaemonScenario({
    workspaceCwd,
    sessionId,
    displayName: 'Mobile PR decision fixture',
    capabilities: {
      features: [
        'session_events',
        'session_organization',
        'session_archive',
        'session_source_metadata',
        'workspace_session_live_state',
        'workspace_session_metadata',
        'workspace_qualified_rest_core',
        'session_pr_refresh',
      ],
    },
    sessions: [
      {
        sessionId,
        workspaceCwd,
        displayName: 'Mobile PR decision fixture',
        updatedAt: observedAt,
        clientCount: 0,
        hasActivePrompt: false,
        prs: [
          currentPr,
          {
            number: 44,
            url: 'https://github.com/QwenLM/qwen-code/pull/44',
            state: 'merged' as const,
          },
        ],
      },
    ],
  });
  await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.route('**/health', (route) =>
    route.fulfill({ status: 200, json: { status: 'ok' } }),
  );

  const terminalBinding = scenario.sessions[0]!.prs!.find(
    (entry) => entry.number === 44,
  )!;
  const initialObservedAt = currentPr.activity?.observedAt;

  let refreshCalls = 0;
  let failNextRefresh = false;
  let releaseFirstView = () => {};
  const firstView = new Promise<void>((resolve) => {
    releaseFirstView = resolve;
  });
  await page.route(
    `**/workspaces/*/session/${sessionId}/prs/17417/refresh`,
    async (route) => {
      refreshCalls += 1;
      expect(route.request().method()).toBe('POST');
      expect(route.request().postData()).toBeNull();
      if (refreshCalls === 1) await firstView;
      if (failNextRefresh) {
        const unrelatedBindings = scenario.sessions[0]!.prs!.filter(
          (entry) => entry.number !== currentPr.number,
        );
        scenario.sessions[0]!.prs = [currentPr, ...unrelatedBindings];
        await route.fulfill({
          status: 503,
          json: {
            error: 'Fake GitHub unavailable',
            code: 'pr_view_unavailable',
            retryable: true,
          },
        });
        return;
      }
      currentPr = {
        ...currentPr,
        activity: {
          observedAt: new Date().toISOString(),
          commentsObservedAt: observedAt,
          headSha: 'c'.repeat(40),
          mergeable: 'mergeable',
          checks: 'failing',
          failingChecks: ['CI / unit', 'CI / types'],
          failingChecksTotal: 3,
          pendingChecks: ['CI / e2e'],
          pendingChecksTotal: 2,
          reviewDecision: 'approved',
        },
      };
      scenario.sessions[0]!.prs = [
        currentPr,
        ...scenario.sessions[0]!.prs!.filter(
          (entry) => entry.number !== currentPr.number,
        ),
      ];
      await route.fulfill({ json: { pr: currentPr } });
    },
  );

  await page.goto('/');
  await page.getByRole('button', { name: 'Toggle menu', exact: true }).tap();
  const targetRow = page
    .locator('[class*="sessionRow"]')
    .filter({ hasText: 'Mobile PR decision fixture' })
    .first();
  await expect(targetRow).toBeVisible();
  await targetRow
    .getByRole('button', { name: 'More actions', exact: true })
    .tap();
  const sheet = page.locator('[data-web-shell-session-action-sheet]');
  await expect(sheet).toBeVisible();

  const primary = sheet.locator('[data-web-shell-session-pr-primary="ci"]');
  await expect(primary).toBeVisible();
  await expect(primary).toContainText('Checks failing (2)');
  await expect(primary.locator('a')).toHaveCount(0);
  const details = sheet.locator('[data-web-shell-pr-attention-details]');
  await expect(details.locator('[data-pr-signal="ci"]')).toHaveCount(0);
  await expect(details.locator('[data-pr-signal="ci_pending"]')).toContainText(
    'Checks pending (3)',
  );
  await expect(details.locator('[data-pr-signal="ci_pending"]')).toContainText(
    '(+1 more)',
  );
  await expect(sheet).toContainText('Remote head aaaaaaa');
  await expect(sheet).toContainText('Synced ');
  await expect(
    sheet.getByRole('button', { name: 'Refresh PR #44' }),
  ).toHaveCount(0);

  const geometry = await sheet.evaluate((element) => ({
    viewportWidth: window.innerWidth,
    pageWidth: document.documentElement.scrollWidth,
    clientWidth: element.clientWidth,
    scrollWidth: element.scrollWidth,
  }));
  expect(geometry.pageWidth).toBeLessThanOrEqual(geometry.viewportWidth);
  expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.clientWidth + 1);

  const refresh = sheet.getByRole('button', { name: 'Refresh PR #17417' });
  const refreshBox = await refresh.boundingBox();
  expect(refreshBox).not.toBeNull();
  expect(refreshBox!.height).toBeGreaterThanOrEqual(44 - TOUCH_TARGET_EPS_PX);

  await testInfo.attach(`pr-decision-${testInfo.project.name}-mixed`, {
    body: await sheet.screenshot(),
    contentType: 'image/png',
  });
  await refresh.tap();
  const busy = sheet.getByRole('button', { name: 'Refreshing PR #17417' });
  await expect(busy).toBeDisabled();
  await expect(busy).toHaveAttribute('aria-busy', 'true');
  await expect.poll(() => refreshCalls).toBe(1);
  releaseFirstView();
  await expect(
    sheet.getByRole('button', { name: 'Refresh PR #17417' }),
  ).toBeEnabled();
  await expect(sheet).toContainText('Checks pending (2)');
  await expect(
    sheet.locator('[data-web-shell-session-pr-refresh-error]'),
  ).toHaveCount(0);
  expect(Date.parse(currentPr.activity!.observedAt)).toBeGreaterThan(
    Date.parse(initialObservedAt!),
  );
  expect(scenario.sessions[0]!.prs).toHaveLength(2);
  expect(
    scenario.sessions[0]!.prs!.find((entry) => entry.number === 44),
  ).toEqual(terminalBinding);
  await expect(
    sheet.getByRole('link', { name: 'Pull Request #44 · Merged' }),
  ).toBeVisible();
  await expect(sheet).toContainText('Checks failing (3)');
  await expect(sheet).toContainText('CI / types');
  await expect(sheet).toContainText('Remote head ccccccc');
  await expect(sheet).not.toContainText('Remote head aaaaaaa');
  expect(refreshCalls).toBe(1);

  failNextRefresh = true;
  await sheet.getByRole('button', { name: 'Refresh PR #17417' }).tap();
  await expect(
    sheet.locator('[data-web-shell-session-pr-refresh-error]'),
  ).toContainText('Refresh failed. Showing the previous snapshot.');
  await expect(sheet).toContainText('Fake GitHub unavailable');
  await expect(
    sheet.locator('[data-web-shell-session-pr-refresh-error]'),
  ).not.toContainText('/workspaces/');
  await expect(sheet).toContainText('Checks failing (3)');
  await expect(sheet).toContainText('Remote head ccccccc');
  await expect(sheet).toBeVisible();
  expect(scenario.sessions[0]!.prs).toHaveLength(2);
  expect(
    scenario.sessions[0]!.prs!.find((entry) => entry.number === 44),
  ).toEqual(terminalBinding);
  await expect(
    sheet.getByRole('link', { name: 'Pull Request #44 · Merged' }),
  ).toBeVisible();
  expect(refreshCalls).toBe(2);

  await page.setViewportSize({ width: 390, height: 640 });
  const copyButton = sheet.getByRole('button', { name: 'Copy session ID' });
  await copyButton.scrollIntoViewIfNeeded();
  await expect(copyButton).toBeInViewport();
  await testInfo.attach(`pr-decision-${testInfo.project.name}-short-height`, {
    body: await sheet.screenshot(),
    contentType: 'image/png',
  });
});

test('promotes remaining open PR when latest PRs are merged and collapses terminal PRs in mobile sheet', async ({
  page,
}, testInfo) => {
  const observedAt = new Date().toISOString();
  const openPr: DaemonSessionPrInfo = {
    number: 17417,
    url: prUrl,
    state: 'open',
    activity: {
      observedAt,
      commentsObservedAt: observedAt,
      headSha: 'a'.repeat(40),
      mergeable: 'mergeable',
      checks: 'failing',
      failingChecks: ['CI / unit'],
      failingChecksTotal: 1,
      reviewDecision: 'changes_requested',
    },
  };
  const scenario = createWebShellDaemonScenario({
    workspaceCwd,
    sessionId: 'mobile-active-pr-priority',
    displayName: 'Mobile active PR priority',
    capabilities: {
      features: [
        'session_events',
        'session_organization',
        'session_archive',
        'session_source_metadata',
        'workspace_session_live_state',
        'workspace_session_metadata',
        'workspace_qualified_rest_core',
        'session_pr_refresh',
      ],
    },
    sessions: [
      {
        sessionId: 'mobile-active-pr-priority',
        workspaceCwd,
        displayName: 'Mobile active PR priority',
        updatedAt: observedAt,
        clientCount: 0,
        hasActivePrompt: false,
        prs: [
          openPr,
          {
            number: 43,
            url: 'https://github.com/QwenLM/qwen-code/pull/43',
            state: 'closed',
          },
          {
            number: 44,
            url: 'https://github.com/QwenLM/qwen-code/pull/44',
            state: 'merged',
          },
        ],
      },
    ],
  });
  await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.route('**/health', (route) =>
    route.fulfill({ status: 200, json: { status: 'ok' } }),
  );

  await page.goto('/');
  await page.getByRole('button', { name: 'Toggle menu', exact: true }).tap();
  const targetRow = page
    .locator('[class*="sessionRow"]')
    .filter({ hasText: 'Mobile active PR priority' })
    .first();
  await expect(targetRow).toBeVisible();

  // Sidebar badge promotes #17417 over the later merged/closed PRs (#44, #43)
  // and opens the Action Sheet directly instead of navigating away to GitHub.
  const badge = targetRow.locator('button[data-web-shell-pr-badge]').first();
  await expect(badge).toBeVisible();
  await expect(targetRow.locator('a[data-web-shell-pr-badge]')).toHaveCount(0);
  await expect(badge).toContainText('#17417 +2');
  await expect(badge.locator('[data-pr-signal="ci"]')).toBeVisible();

  await badge.tap();
  const sheet = page.locator('[data-web-shell-session-action-sheet]');
  await expect(sheet).toBeVisible();
  await expect(
    sheet.locator(`[data-web-shell-session-pr-open-console="17417"]`),
  ).toBeVisible();

  // Active PR #17417 is immediately visible at the top; 2 terminal PRs collapse.
  const groups = sheet.locator('[data-web-shell-session-pr-group]');
  await expect(groups).toHaveCount(1);
  await expect(groups.first()).toHaveAttribute(
    'data-web-shell-session-pr-group',
    '17417',
  );
  const toggle = sheet.locator('[data-web-shell-session-pr-terminal-toggle]');
  await expect(toggle).toBeVisible();
  await expect(toggle).toHaveText('Merged / closed PRs (2)');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');

  const toggleBox = await toggle.boundingBox();
  expect(toggleBox).not.toBeNull();
  expect(toggleBox!.height).toBeGreaterThanOrEqual(44 - TOUCH_TARGET_EPS_PX);

  const collapsedGeometry = await sheet.evaluate((element) => ({
    viewportWidth: window.innerWidth,
    pageWidth: document.documentElement.scrollWidth,
    clientWidth: element.clientWidth,
    scrollWidth: element.scrollWidth,
  }));
  expect(collapsedGeometry.pageWidth).toBeLessThanOrEqual(
    collapsedGeometry.viewportWidth,
  );
  expect(collapsedGeometry.scrollWidth).toBeLessThanOrEqual(
    collapsedGeometry.clientWidth + 1,
  );

  await testInfo.attach(
    `active-pr-priority-${testInfo.project.name}-collapsed`,
    {
      body: await sheet.screenshot(),
      contentType: 'image/png',
    },
  );

  await toggle.tap();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(groups).toHaveCount(3);
  await expect(groups.nth(1)).toHaveAttribute(
    'data-web-shell-session-pr-group',
    '44',
  );
  await expect(groups.nth(2)).toHaveAttribute(
    'data-web-shell-session-pr-group',
    '43',
  );
  await expect(
    sheet.getByRole('link', { name: 'Pull Request #44 · Merged' }),
  ).toBeVisible();
  await expect(
    sheet.getByRole('link', { name: 'Pull Request #43 · Closed' }),
  ).toBeVisible();

  const expandedGeometry = await sheet.evaluate((element) => ({
    viewportWidth: window.innerWidth,
    pageWidth: document.documentElement.scrollWidth,
    clientWidth: element.clientWidth,
    scrollWidth: element.scrollWidth,
  }));
  expect(expandedGeometry.pageWidth).toBeLessThanOrEqual(
    expandedGeometry.viewportWidth,
  );
  expect(expandedGeometry.scrollWidth).toBeLessThanOrEqual(
    expandedGeometry.clientWidth + 1,
  );

  await testInfo.attach(
    `active-pr-priority-${testInfo.project.name}-expanded`,
    {
      body: await sheet.screenshot(),
      contentType: 'image/png',
    },
  );
});
